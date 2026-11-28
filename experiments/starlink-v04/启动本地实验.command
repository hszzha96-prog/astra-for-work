#!/bin/zsh
cd -- "${0:A:h}"
echo 'Starlink V0.5 本机实验（工作台连接 · 桌面可完成）'
echo '打开 http://127.0.0.1:8766；结束时关闭此窗口或按 Control-C。'
python3 server.py --port 8766 --open
