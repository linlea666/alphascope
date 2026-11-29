#!/usr/bin/env bash
# Copies the extension as it is now into the folder one browser loads it from (newsroom/extension-stable/<browser>),
# after its tests pass. Each browser runs its own copy, so a change is tried in one before the other gets it.
#   newsroom/extension/stage.sh edge      then click 重新加载 on the extension in edge://extensions
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
target=${1:-}
[[ "$target" == chrome || "$target" == edge ]] || { echo '用法：newsroom/extension/stage.sh chrome|edge'; exit 1; }
(cd "$here" && node --test test/ >/dev/null 2>&1) || { echo '插件测试没通过，没有复制（cd newsroom/extension && node --test test/ 查看）'; exit 1; }
dest="$(cd -- "$here/.." && pwd -P)/extension-stable/$target"
mkdir -p "$dest"
rsync -a --delete --exclude test --exclude stage.sh "$here/" "$dest/"
version=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$dest/manifest.json")
echo "${target} 用的插件已更新到 ${version}：${dest}"
echo "到浏览器的扩展页点这个插件的「重新加载」就生效了。"
