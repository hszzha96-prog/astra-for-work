#!/bin/bash
cd "$(dirname "$0")"
echo '通常不需要单独运行：「启动本地实验.command」已经会一起启动桌面。'
echo '桌面会用 Chrome 打开：http://127.0.0.1:8771 ；结束时关闭此窗口或按 Control-C。'
python3 serve.py --open
