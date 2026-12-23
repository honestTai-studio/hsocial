#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null && [[ -x "$HOME/.local/bin/node" ]]; then
  export PATH="$HOME/.local/bin:$PATH"
fi
if ! command -v node >/dev/null; then
  print -u2 '找不到 Node.js，请按 desktop/README.md 准备本机开发环境。'
  exit 1
fi
if [[ ! -f ../dist/cli/main.js || ! -x node_modules/.bin/vite ]]; then
  print -u2 '请先按 desktop/README.md 构建主仓库并安装桌面端依赖。'
  exit 1
fi
exec node scripts/dev.mjs --workbench --open
