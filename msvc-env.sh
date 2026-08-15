# msvc-env.sh — 把 MSVC x64 工具链导入当前持久 bash。
# 用法（在持久 bash 里执行）：source msvc-env.sh
#
# 导入后可用：cl.exe、link.exe、rc.exe、dxc.exe（HLSL）、cmake、MSBuild，
# 以及 Windows SDK 的 INCLUDE/LIB 路径。
# 仅影响当前 shell 会话；shell 因 exit/超时重置后需重新 source。
#
# 注意：cl/link/rc/dxc 已包装为函数，调用时局部禁用 MSYS 参数转换
# （否则 /EHsc 之类开关会被误转成路径）。给 cl 传源文件请用相对路径或
# Windows 形式路径（cl 本来就不认 /c/... 这种 POSIX 路径）。

# VS 路径查找顺序：
#   1. 环境变量 MSVC_VSVARS（直接指定 vcvars64.bat 完整 Windows 路径）
#   2. vswhere.exe（Visual Studio Installer 自带，能定位任意盘符的 VS）
#   3. 常见安装位置兜底
# 找不到时请先设置 MSVC_VSVARS，例如：
#   export MSVC_VSVARS='C:\Program Files\Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat'
if [ -n "${MSVC_VSVARS:-}" ]; then
  VSVARS="$MSVC_VSVARS"
else
  VSVARS=""
  VSWHERE='C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe'
  VSWHERE_U="$(cygpath -u "$VSWHERE" 2>/dev/null || printf '%s' "$VSWHERE")"
  if [ -x "$VSWHERE_U" ]; then
    VSVARS="$("$VSWHERE_U" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'VC\Auxiliary\Build\vcvars64.bat' 2>/dev/null | tr -d '\r' | head -n 1)"
  fi
  if [ -z "$VSVARS" ]; then
    for candidate in \
      'C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files\Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files\Microsoft Visual Studio\2022\Enterprise\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files (x86)\Microsoft Visual Studio\2019\Community\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files (x86)\Microsoft Visual Studio\2019\Professional\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files (x86)\Microsoft Visual Studio\2019\Enterprise\VC\Auxiliary\Build\vcvars64.bat' \
      'C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
    do
      if [ -f "$(cygpath -u "$candidate" 2>/dev/null || printf '%s' "$candidate")" ]; then
        VSVARS="$candidate"
        break
      fi
    done
  fi
fi

if [ -z "$VSVARS" ] || [ ! -f "$(cygpath -u "$VSVARS" 2>/dev/null || printf '%s' "$VSVARS")" ]; then
  echo "msvc-env: vcvars64.bat not found. Set MSVC_VSVARS to its full Windows path, e.g.:" >&2
  echo "  export MSVC_VSVARS='C:\\Program Files\\Microsoft Visual Studio\\2022\\Professional\\VC\\Auxiliary\\Build\\vcvars64.bat'" >&2
  return 1 2>/dev/null || exit 1
fi

BAT="$TMP/vsvars_dump.bat"
cat > "$BAT" <<EOF
@echo off
call "$VSVARS" >nul 2>&1
set
EOF

while IFS='=' read -r k v; do
  case "$k" in
    PATH)
      # Windows PATH（分号/反斜杠）-> MSYS POSIX 形式，前缀合并到现有 PATH
      p=""
      IFS=';' read -r -a _es <<< "$v"
      for _e in "${_es[@]}"; do
        [ -z "$_e" ] && continue
        _u="$(cygpath -u "$_e" 2>/dev/null || printf '%s' "$_e")"
        [ -n "$_u" ] && p="$p${p:+:}$_u"
      done
      export PATH="$p:$PATH"
      ;;
    INCLUDE|LIB|LIBPATH|VCINSTALLDIR|VSINSTALLDIR|WindowsSdkDir|VCToolsInstallDir|UniversalCRTSdkDir|UCRTVersion|WindowsSDKVersion)
      # 这些被 cl/link 直接消费，保持 Windows 原生形式
      export "$k=$v"
      ;;
  esac
done < <(cmd //c "$(cygpath -w "$BAT")" | tr -d '\r' | grep -E '^(PATH|INCLUDE|LIB|LIBPATH|VCINSTALLDIR|VSINSTALLDIR|WindowsSdkDir|VCToolsInstallDir|UniversalCRTSdkDir|UCRTVersion|WindowsSDKVersion)=')

rm -f "$BAT"

# 包装 MSVC 工具：调用时局部禁用 MSYS 参数转换
cl()   { MSYS2_ARG_CONV_EXCL='*' command cl   "$@"; }
link() { MSYS2_ARG_CONV_EXCL='*' command link "$@"; }
rc()   { MSYS2_ARG_CONV_EXCL='*' command rc   "$@"; }
dxc()  { MSYS2_ARG_CONV_EXCL='*' command dxc  "$@"; }

if command -v cl >/dev/null 2>&1; then
  echo "msvc-env: ok  cl=$(type -P cl)  dxc=$(type -P dxc 2>/dev/null || echo MISSING)"
else
  echo "msvc-env: WARNING cl not found on PATH" >&2
fi
