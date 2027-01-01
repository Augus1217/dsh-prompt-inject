#!/usr/bin/env bash
# Removes the package and the insert block the installer added. Other rows are untouched.
#
#   ./uninstall.sh                      # ~/.dsh + the only profile found (web or desktop)
#   DSH_HOME=/x DSH_PROFILE=web ./uninstall.sh
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
DSH_HOME=${DSH_HOME:-$HOME/.dsh}
PROFILES_DIR="$DSH_HOME/profiles"

if [ -z "${DSH_PROFILE:-}" ]; then
  if [ -d "$PROFILES_DIR/web" ] && [ -d "$PROFILES_DIR/desktop" ]; then
    echo "web 与 desktop 两个 profile 都在，挑一个：桌面版用 DSH_PROFILE=desktop，dsh web 用 DSH_PROFILE=web" >&2
    exit 1
  elif [ -d "$PROFILES_DIR/web" ]; then
    DSH_PROFILE=web
  elif [ -d "$PROFILES_DIR/desktop" ]; then
    DSH_PROFILE=desktop
  else
    echo "找不到可卸载的 profile：$PROFILES_DIR 下有 $(ls -1 "$PROFILES_DIR" 2>/dev/null | tr '\n' ' ')，用 DSH_PROFILE 指定" >&2
    exit 1
  fi
  echo "自动选中 profile：$DSH_PROFILE"
fi

PROFILE_DIR="$PROFILES_DIR/$DSH_PROFILE"
TARGET="$PROFILE_DIR/node_modules/dsh-prompt-inject"
PATCH="$PROFILE_DIR/cordis.patch.yml"

if [ -d "$TARGET" ]; then
  rm -rf "$TARGET"
  echo "已删除 $TARGET"
else
  echo "未找到 $TARGET（可能已经卸载过）"
fi

if [ -f "$PATCH" ] && grep -q "# dsh-prompt-inject (installed by install\." "$PATCH"; then
  cp "$PATCH" "$PATCH.bak-prompt-inject-uninstall-$(date +%Y%m%d-%H%M%S)"
  # 挂载块 = 注释行 + 后面 3 行（- insert: / - id: / name:）；它前面的空行是安装时加的分隔，一并收走。
  awk '
    /^[[:space:]]*$/ { blanks++; next }
    /# dsh-prompt-inject \(installed by install\.(sh|ps1)\)/ { blanks = 0; skip = 3; next }
    skip > 0 { skip--; next }
    { while (blanks > 0) { print ""; blanks-- }; print }
    END { while (blanks > 0) { print ""; blanks-- } }
  ' "$PATCH" > "$PATCH.tmp" && mv "$PATCH.tmp" "$PATCH"
  echo "已移除挂载行（备份保留：$PATCH.bak-prompt-inject-uninstall-*）"
else
  echo "未找到由本安装脚本写入的挂载行；如是手工添加的，请自行删除"
fi
echo "配置数据 $DSH_HOME/prompt-inject/config.json 已保留。重启 dsh web 后生效。"
