#!/bin/zsh
cd -- "${0:A:h}"
echo 'Starlink V0.4 只读自动连接实验'
echo '打开 http://127.0.0.1:8766；结束时关闭此窗口或按 Control-C。'
python3 server.py --port 8766 --open
