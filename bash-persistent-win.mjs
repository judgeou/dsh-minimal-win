// bash-persistent-win.mjs
//
// Windows 持久 bash 工具插件（agent 平面）。纯 JS 实现，不再依赖 C++
// 转接层（shell_server.exe）——直接用 ctx.subprocess.spawn 起一个 Git Bash
// 子进程，用「自插标记」协议在 JS 里判断命令边界，让 cwd / 环境变量 /
// 目录状态跨命令保持。
//
// 为什么可以纯 JS：ctx.subprocess.spawn 的 `stdio.stdout: 'pipe'` 给的是
// 原始 Readable（不截断、不落盘），正好够做逐字节标记匹配；它是为「长驻 +
// 持续写 stdin」设计的，所以能直接持有 bash。
//
// 为什么不用 DSH 自带的 PTY 持久 shell：dsh-subprocess-local 的
// ProcessInspector 不支持 win32，spawnTerminal 会 throw。本实现走普通管道，
// 不碰 PTY。
//
// 关键点：preset 是 standing mount，插件实例跨会话共享，所以必须
// 「按会话 id 各起一个 bash」，否则多个会话共用同一 bash，cwd/环境/目录
// 状态串台。会话销毁（session/disposed）或空闲超时都会回收对应 bash。

import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))

// 把 Windows 形式路径（C:\Users\...）转成 Git Bash 形式（/c/Users/...），
// 方便 bash 工具描述里直接给出可执行的 source 路径。
function toGitBashPath(p) {
  let s = String(p).replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(s)) s = '/' + s[0].toLowerCase() + s.slice(2)
  return s
}

function bashSingleQuote(s) {
  return "'" + String(s).replace(/'/g, `'\\''`) + "'"
}

const BASH = process.env.BASH_PATH || 'C:\\Program Files\\Git\\bin\\bash.exe'
// msvc-env.sh 默认与插件同目录；可用 MSVC_ENV_SH 覆盖（Windows 或 Git Bash 路径均可）。
const MSVC_ENV_SH_SOURCE = bashSingleQuote(toGitBashPath(process.env.MSVC_ENV_SH || (__dirname + '/msvc-env.sh')))
const COMMAND_TIMEOUT_MS = 300000 // 单条命令超时（5 分钟）

// 兜底回收：空闲超时 + 进程数硬上限。
const MAX_SHELLS = 64
const IDLE_EVICT_MS = 30 * 60 * 1000
const REAP_INTERVAL_MS = 5 * 60 * 1000

// 与旧 shell_server 的 quoteForBash 逐字符一致：$'...' 转义。
function quoteForBash(s) {
  let out = "$'"
  for (const c of s) {
    switch (c) {
      case '\\': out += '\\\\'; break
      case "'": out += "\\'"; break
      case '\r': out += '\\r'; break
      case '\n': out += '\\n'; break
      default: out += c
    }
  }
  return out + "'"
}

// 每条命令的标记协议：BEGIN 与 END 之间是命令输出，END 后跟退出码。
// token 是每个 shell 的随机串，避免命令输出里恰好含相同标记。
let nonce = 0
function wrapCommand(command, token) {
  const n = ++nonce
  const begin = '__DSH_BEGIN_' + token + '_' + n + '__'
  const end = '__DSH_END_' + token + '_' + n + ':'
  const script =
    "printf '%s\\n' '" + begin + "'; eval -- " + quoteForBash(command) +
    "; __rc=$?; printf '%s%s\\n' '" + end + "' \"$__rc\"\n"
  return { begin, end, script }
}

export default {
  name: 'bash-persistent-win',
  inject: ['tools', 'subprocess'],
  apply(ctx) {
    // sessionKey -> shell 实例
    const shells = new Map()

    const failInstance = (entry, message) => {
      if (entry.current === null) return
      if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
      const resolve = entry.current.resolve
      entry.current = null
      entry.outBuf = ''
      resolve({ exitCode: -1, output: message })
    }

    const terminateInstance = (entry, message) => {
      if (entry.handle !== null) {
        const h = entry.handle
        entry.handle = null
        try { h.terminate() } catch (e) {}
      }
      if (message !== undefined) failInstance(entry, message)
    }

    const dropShell = (key) => {
      const entry = shells.get(key)
      if (entry === undefined) return
      shells.delete(key)
      terminateInstance(entry, '[shell_server: session ended; shell closed]')
    }

    // 从累积缓冲里取出「当前命令」已经产生的输出（剥掉 BEGIN 标记与开头换行）。
    const partialOf = (entry, cur) => {
      const bIdx = entry.outBuf.indexOf(cur.begin)
      let out = bIdx < 0 ? entry.outBuf : entry.outBuf.slice(bIdx + cur.begin.length)
      while (out.length > 0 && (out[0] === '\n' || out[0] === '\r')) out = out.slice(1)
      return out
    }

    const onStdout = (entry, chunk) => {
      entry.outBuf += chunk.toString('utf8')
      const cur = entry.current
      if (cur === null) return
      const endIdx = entry.outBuf.indexOf(cur.end)
      if (endIdx < 0) return // END 标记还没到齐
      // 解析 END 后面的退出码数字
      let i = endIdx + cur.end.length
      let code = 0
      while (i < entry.outBuf.length && entry.outBuf[i] >= '0' && entry.outBuf[i] <= '9') {
        code = code * 10 + (entry.outBuf.charCodeAt(i) - 48)
        i++
      }
      const bIdx = entry.outBuf.indexOf(cur.begin)
      let outStart = bIdx < 0 ? 0 : bIdx + cur.begin.length
      if (outStart < endIdx && entry.outBuf[outStart] === '\n') outStart++
      const output = entry.outBuf.slice(outStart, endIdx)
      entry.outBuf = entry.outBuf.slice(i)
      if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
      entry.current = null
      cur.resolve({ exitCode: code, output })
    }

    const onBashClosed = (entry, h) => {
      if (entry.handle !== h) return // 已被有意替换/回收
      entry.handle = null
      const cur = entry.current
      if (cur === null) return
      if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
      entry.current = null
      const partial = partialOf(entry, cur)
      entry.outBuf = ''
      cur.resolve({
        exitCode: -1,
        output: (partial.length > 0 ? partial + '\n' : '') + '[shell_server: bash exited; state was reset]',
      })
    }

    const onBashSpawnError = (entry, h, err) => {
      if (entry.handle !== h) return
      entry.handle = null
      const cur = entry.current
      if (cur === null) return
      if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
      entry.current = null
      entry.outBuf = ''
      cur.resolve({
        exitCode: -1,
        output: '[shell_server: spawn failed: ' + (err && err.message ? err.message : String(err)) + ']',
      })
    }

    const onTimeout = (entry) => {
      entry.timer = null
      const cur = entry.current
      if (cur === null) return
      entry.current = null
      const partial = partialOf(entry, cur)
      entry.outBuf = ''
      terminateInstance(entry) // 杀掉 bash，下一条命令重新 spawn
      cur.resolve({
        exitCode: -1,
        output: (partial.length > 0 ? partial + '\n' : '') + '[shell_server: command timed out; state was reset]',
      })
    }

    const spawnBash = (entry, cwd) => {
      try {
        // 外层 bash 立即 exec 到内层 bash，并把 stderr 重定向进 stdout（2>&1）：
        // 这样命令的 stdout/stderr 在 FD 层就合成一条流，标记协议只有一条管道，
        // 顺序天然正确，也不会漏掉 cl/link 写进 stderr 的报错。
        const h = ctx.subprocess.spawn({
          argv: [BASH, '-c', 'exec bash --noprofile --norc -s 2>&1'],
          cwd,
          stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
          graceMs: 3000,
        })
        entry.handle = h
        h.stdout.on('data', (chunk) => onStdout(entry, chunk))
        h.stderr.on('data', (chunk) => console.error('bash stderr: ' + chunk.toString('utf8')))
        h.stdout.on('error', () => {})
        h.stderr.on('error', () => {})
        h.stdin.on('error', () => {})
        h.done.then(
          () => onBashClosed(entry, h),
          (err) => onBashSpawnError(entry, h, err),
        )
        return true
      } catch (err) {
        entry.handle = null
        return false
      }
    }

    // 每个会话一个独立 bash，命令在其内部串行化。
    const runCommand = (entry, command, cwd) => {
      const task = entry.chain.then(() => new Promise((resolve) => {
        if (entry.handle === null && !spawnBash(entry, cwd)) {
          resolve({ exitCode: -1, output: '[shell_server: spawn failed]' })
          return
        }
        const { begin, end, script } = wrapCommand(command, entry.token)
        entry.current = { resolve, begin, end }
        entry.timer = setTimeout(() => onTimeout(entry), COMMAND_TIMEOUT_MS)
        try {
          entry.handle.stdin.write(script)
        } catch (err) {
          if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null }
          entry.current = null
          entry.handle = null
          resolve({ exitCode: -1, output: '[shell_server: write failed: ' + (err && err.message ? err.message : String(err)) + ']' })
        }
      }))
      entry.chain = task.then(() => {}, () => {})
      return task
    }

    const getOrCreateShell = (key) => {
      let entry = shells.get(key)
      if (entry === undefined) {
        entry = {
          handle: null,
          chain: Promise.resolve(),
          lastUsed: Date.now(),
          outBuf: '',
          current: null,
          timer: null,
          token: Math.random().toString(36).slice(2, 10),
        }
        shells.set(key, entry)
      }
      return entry
    }

    // 回收：空闲超时 + 超出上限的最久未用实例。
    const prune = () => {
      const now = Date.now()
      const idleKeys = []
      for (const [key, entry] of shells) {
        if (now - entry.lastUsed > IDLE_EVICT_MS) idleKeys.push(key)
      }
      for (const key of idleKeys) dropShell(key)
      while (shells.size > MAX_SHELLS) {
        let oldestKey = null
        let oldestTime = Infinity
        for (const [key, entry] of shells) {
          if (entry.lastUsed < oldestTime) { oldestTime = entry.lastUsed; oldestKey = key }
        }
        if (oldestKey === null) break
        dropShell(oldestKey)
      }
    }

    // 会话销毁 → 立即回收该会话的 bash（standing 组合位于外层作用域，
    // 会收到每个后代 agent/session 的 dispose 事件）。
    ctx.on('session/disposed', (session) => {
      const id = session && session.header ? session.header.id : undefined
      if (id !== undefined) dropShell(id)
    })

    // 主动回收器：用户通常只「切换」不显式关闭会话，session/disposed 未必
    // 触发，所以用定时器周期清扫空闲 bash，不依赖任何用户动作。
    ctx.effect(() => {
      const timer = setInterval(prune, REAP_INTERVAL_MS)
      return () => clearInterval(timer)
    }, 'bash idle reaper')

    ctx.effect(() => () => {
      for (const key of [...shells.keys()]) dropShell(key)
    }, 'bash cleanup')

    ctx.tools.register({
      name: 'bash',
      description:
        'Run commands in a persistent bash shell (Git Bash on Windows). ' +
        'The shell starts in the session working directory; state, including the current ' +
        'directory and exported environment variables, persists across calls. ' +
        'Use this tool ONLY to run commands (inspect, build, test, git, and other shell work). ' +
        'Do NOT use it to create, modify, or write file contents — no `python`, heredocs ' +
        '(`cat > file <<\'EOF\' ... EOF`), `printf`, or `echo` to write files. For any file ' +
        'editing (create/overwrite/edit), use the str_replace_editor tool instead. ' +
        'Standard GNU tools (sed, grep, awk, find) are available; apt/pip are not. ' +
        'Paths may be written in Git Bash form (/c/Users/...) or Windows form. ' +
        'To compile native Windows C/C++ or D3D12 code, first run: ' +
        'source ' + MSVC_ENV_SH_SOURCE + ' ' +
        'This enables cl, link, rc, dxc (HLSL), and cmake. Pass source files to cl via ' +
        'relative or Windows paths, not /c/... POSIX paths. Re-run the source command after ' +
        'the shell resets (after an exit or timeout).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The bash command to run.' },
        },
        required: ['command'],
      },
      output: {
        schema: { type: 'string' },
        render(_args, value) { return [{ type: 'text', text: value }] },
      },
      async execute(args, exec) {
        const command = args.command
        if (typeof command !== 'string' || command.trim() === '')
          throw new Error('command must be a non-empty string')
        const session = exec && exec.agent ? exec.agent.session : undefined
        const header = session ? session.header : undefined
        const cwd = header && header.cwd ? header.cwd : process.cwd()
        // 会话 id 作为隔离键；非 agent 调用方退回用 cwd 隔离。
        const key = header && header.id !== undefined ? header.id : String(cwd)
        prune()
        const entry = getOrCreateShell(key)
        entry.lastUsed = Date.now()
        const result = await runCommand(entry, command, cwd)
        const exitCode = result.exitCode
        const output = result.output || ''
        if (exitCode === 0 || exitCode === undefined) return output
        return output +
          (output.length > 0 && !output.endsWith('\n') ? '\n' : '') +
          '[exit code: ' + exitCode + ']'
      },
    })
  },
}
