#!/bin/zsh
cd "${0:A:h}" || exit 1
for runtime in node /opt/homebrew/bin/node /usr/local/bin/node \
  /opt/homebrew/opt/node@22/bin/node /usr/local/opt/node@22/bin/node \
  "$HOME/.local/share/mise/shims/node" "$HOME"/.local/share/mise/installs/node/*/bin/node(NOn); do
  if command -v "$runtime" >/dev/null && "$runtime" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' 2>/dev/null; then
    export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
    exec "$runtime" src/cli.mjs setup
  fi
done
echo '未找到 Node.js 22 或更高版本。请先安装，再打开本文件。'
exit 1
