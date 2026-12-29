#!/usr/bin/env sh
set -eu

REPO="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
PLUGIN_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/openrouter-providers"
BIN_DIR="${BUN_INSTALL:-$HOME/.bun}/bin"

if ! command -v bun >/dev/null 2>&1; then
  echo "bun is required to install this plugin: https://bun.sh" >&2
  exit 1
fi

mkdir -p "$PLUGIN_DIR" "$BIN_DIR"
for file in index.ts auto.ts core.ts cli.ts savings.ts package.json bun.lock README.md LICENSE; do
  cp "$REPO/$file" "$PLUGIN_DIR/$file"
done

(cd "$PLUGIN_DIR" && bun install --production)

cat > "$BIN_DIR/openrouter-provider" <<EOF
#!/usr/bin/env sh
exec bun "$PLUGIN_DIR/cli.ts" "\$@"
EOF
chmod +x "$BIN_DIR/openrouter-provider"

echo "Plugin installed in: $PLUGIN_DIR"
echo "CLI wrapper installed: $BIN_DIR/openrouter-provider"
echo "OpenCode reloads local plugins automatically."
echo "Check status with: openrouter-provider --status"
