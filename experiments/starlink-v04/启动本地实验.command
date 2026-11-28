#!/bin/zsh
cd -- "${0:A:h}"
echo 'Starlink V0.5 本机实验（工作台连接 · 桌面可完成）'
# 桌面（8771）随 Starlink 一起启动；关闭此窗口或按 Control-C 时一并结束。
python3 desktop/serve.py &
DESK_PID=$!
trap 'kill $DESK_PID 2>/dev/null' EXIT INT TERM
echo '桌面：http://127.0.0.1:8771 （稍后会自动用 Chrome 打开）'
# 等两个服务都起来，再用 Chrome 打开桌面（写入要经过 Chrome 里的连接器）。
(sleep 2; open -a 'Google Chrome' 'http://127.0.0.1:8771/' 2>/dev/null || open 'http://127.0.0.1:8771/') &
echo '打开 http://127.0.0.1:8766；结束时关闭此窗口或按 Control-C。'
python3 server.py --port 8766 --open
