#!/usr/bin/env sh
set -eu

REPO="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
PLUGIN_DIR="${OPENROUTER_PROVIDERS_PLUGIN_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/openrouter-providers}"
BIN_DIR="${BUN_INSTALL:-$HOME/.bun}/bin"
NO_SHELL_CONFIG="${OPENROUTER_PROVIDERS_NO_SHELL_CONFIG:-0}"

BEGIN_MARKER="# >>> openrouter-providers >>>"
END_MARKER="# <<< openrouter-providers <<<"
MANAGED_NOTE="# Managed by openrouter-providers install.sh; remove this block to uninstall PATH integration."

usage() {
  cat <<'EOF'
Usage: install.sh [--no-shell-config]

Installs the openrouter-providers OpenCode plugin and the `openrouter-provider` CLI.
On Linux and macOS the installer adds the CLI directory to PATH for the shells in use:
  bash  -> ~/.bashrc
  zsh   -> ${ZDOTDIR:-$HOME}/.zshrc
  fish  -> ${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/openrouter-providers.fish

Options:
  --no-shell-config   Do not modify any shell configuration file
  -h, --help          Show this help

Environment:
  OPENROUTER_PROVIDERS_SHELLS      Force the shells to configure, e.g. "zsh fish" (use "none" to skip)
  OPENROUTER_PROVIDERS_PLUGIN_DIR  Override the plugin install directory
  OPENROUTER_PROVIDERS_NO_SHELL_CONFIG  Set to 1 to skip shell configuration
  XDG_CONFIG_HOME, ZDOTDIR, BUN_INSTALL  Standard overrides (respected)
EOF
}

for arg in "$@"; do
  case "$arg" in
    --no-shell-config) NO_SHELL_CONFIG=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

if ! command -v bun >/dev/null 2>&1; then
  echo "bun is required to install this plugin: https://bun.sh" >&2
  exit 1
fi

# Escape a value for use inside a double-quoted string in POSIX shells and fish.
dq_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g'
}

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/openrouter-providers.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' 0 1 2 3 15

if [ "$PLUGIN_DIR" = "${HOME:-}" ] || [ "$PLUGIN_DIR" = "/" ]; then
  echo "Refusing to install into $PLUGIN_DIR" >&2
  exit 1
fi
mkdir -p "$PLUGIN_DIR" "$BIN_DIR"
for file in index.ts auto.ts core.ts cli.ts savings.ts package.json bun.lock README.md LICENSE; do
  cp "$REPO/$file" "$PLUGIN_DIR/$file"
done

(cd "$PLUGIN_DIR" && bun install --production)

BIN_ESCAPED="$(dq_escape "$BIN_DIR")"
PLUGIN_ESCAPED="$(dq_escape "$PLUGIN_DIR")"
cat > "$BIN_DIR/openrouter-provider" <<EOF
#!/usr/bin/env sh
exec bun "$PLUGIN_ESCAPED/cli.ts" "\$@"
EOF
chmod +x "$BIN_DIR/openrouter-provider"

# Replace an existing marker block in $1 with the contents of $2, or append it.
write_block() {
  rc_file="$1"
  block_file="$2"
  mkdir -p "$(dirname -- "$rc_file")"
  if [ -f "$rc_file" ] && grep -qF -- "$BEGIN_MARKER" "$rc_file"; then
    tmp_file="${rc_file}.openrouter-providers.$$"
    awk -v begin="$BEGIN_MARKER" -v end="$END_MARKER" -v blockfile="$block_file" '
      BEGIN { while ((getline line < blockfile) > 0) block = block line "\n" }
      $0 == begin { printf "%s", block; skip = 1; next }
      skip && $0 == end { skip = 0; next }
      !skip { print }
    ' "$rc_file" > "$tmp_file"
    mv "$tmp_file" "$rc_file"
  else
    if [ -s "$rc_file" ]; then
      printf '\n' >> "$rc_file"
    fi
    cat "$block_file" >> "$rc_file"
  fi
}

configure_posix_shell() {
  shell_name="$1"
  rc_file="$2"
  block_file="$TMP_DIR/$shell_name.block"
  {
    printf '%s\n' "$BEGIN_MARKER"
    printf '%s\n' "$MANAGED_NOTE"
    printf 'export PATH="%s:$PATH"\n' "$BIN_ESCAPED"
    printf '%s\n' "$END_MARKER"
  } > "$block_file"
  write_block "$rc_file" "$block_file"
  CONFIGURED="${CONFIGURED}  - $shell_name : $rc_file
"
}

configure_fish() {
  fish_dir="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d"
  fish_file="$fish_dir/openrouter-providers.fish"
  mkdir -p "$fish_dir"
  cat > "$fish_file" <<EOF
$MANAGED_NOTE
if not contains -- "$BIN_ESCAPED" \$PATH
    set -gx PATH "$BIN_ESCAPED" \$PATH
end
EOF
  CONFIGURED="${CONFIGURED}  - fish : $fish_file
"
}

forced_has() {
  for item in $(printf '%s' "$FORCED" | tr ',;' '  '); do
    if [ "$item" = "$1" ]; then
      return 0
    fi
  done
  return 1
}

CURRENT_SHELL="$(basename "${SHELL:-}")"
FORCED="${OPENROUTER_PROVIDERS_SHELLS:-}"
CONFIGURED=""

if [ "$NO_SHELL_CONFIG" != "1" ] && [ "$FORCED" != "none" ]; then
  # bash
  bash_rc="$HOME/.bashrc"
  if [ -n "$FORCED" ]; then
    if forced_has bash; then configure_posix_shell bash "$bash_rc"; fi
  elif [ "$CURRENT_SHELL" = "bash" ] || [ -f "$bash_rc" ] || { [ -z "${SHELL:-}" ] && command -v bash >/dev/null 2>&1; }; then
    configure_posix_shell bash "$bash_rc"
  fi

  # zsh
  zsh_rc="${ZDOTDIR:-$HOME}/.zshrc"
  if [ -n "$FORCED" ]; then
    if forced_has zsh; then configure_posix_shell zsh "$zsh_rc"; fi
  elif [ "$CURRENT_SHELL" = "zsh" ] || [ -f "$zsh_rc" ] || { [ -z "${SHELL:-}" ] && command -v zsh >/dev/null 2>&1; }; then
    configure_posix_shell zsh "$zsh_rc"
  fi

  # fish (auto-loaded conf.d snippet, no edit of config.fish)
  fish_root="${XDG_CONFIG_HOME:-$HOME/.config}/fish"
  if [ -n "$FORCED" ]; then
    if forced_has fish; then configure_fish; fi
  elif [ "$CURRENT_SHELL" = "fish" ] || [ -d "$fish_root" ] || { [ -z "${SHELL:-}" ] && command -v fish >/dev/null 2>&1; }; then
    configure_fish
  fi
fi

echo "Plugin installed in: $PLUGIN_DIR"
echo "CLI wrapper installed: $BIN_DIR/openrouter-provider"
if [ -n "$CONFIGURED" ]; then
  echo "Shell PATH integration:"
  printf '%s' "$CONFIGURED"
  echo "Restart your shell (or reload its config, e.g. 'source ~/.zshrc' or 'exec fish'),"
  echo "then run: openrouter-provider --status"
elif [ "$NO_SHELL_CONFIG" = "1" ] || [ "$FORCED" = "none" ]; then
  echo "Shell configuration skipped. Add this directory to PATH manually: $BIN_DIR"
else
  echo "No supported shell configuration detected (bash, zsh, fish)."
  echo "Add this directory to PATH manually: export PATH=\"$BIN_DIR:\$PATH\""
  echo "Or rerun with: OPENROUTER_PROVIDERS_SHELLS=\"bash zsh fish\" sh $0"
fi
echo "OpenCode reloads local plugins automatically."
echo "Check status with: openrouter-provider --status"