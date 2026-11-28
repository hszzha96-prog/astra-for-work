#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo '需要 Node.js 22 或更新版本（https://nodejs.org）。'; read -n 1 -s -r -p '按任意键关闭'; exit 1
fi
echo '通常不需要单独运行：「启动本地实验.command」已经会一起启动桌面。'
echo '桌面会用 Chrome 打开：http://127.0.0.1:8771 ；结束时关闭此窗口或按 Control-C。'
node serve.cjs --open
