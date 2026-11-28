#!/bin/zsh
cd -- "${0:A:h}"
echo 'Starlink V0.5 本机实验（工作台连接 · 桌面可完成）'
# 桌面（8771）随 Starlink 一起启动；关闭此窗口或按 Control-C 时一并结束。
if command -v node >/dev/null 2>&1; then
  node desktop/serve.cjs &
  DESK_PID=$!
  trap 'kill $DESK_PID 2>/dev/null' EXIT INT TERM
  echo '桌面：http://127.0.0.1:8771 （请用装了 Starlink 连接器的 Chrome 打开）'
else
  echo '没有找到 Node.js，桌面暂时无法启动。安装 Node.js 22 或更新版本后重新打开：https://nodejs.org'
fi
echo '打开 http://127.0.0.1:8766；结束时关闭此窗口或按 Control-C。'
python3 server.py --port 8766 --open
