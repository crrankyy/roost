#!/usr/bin/env bash
# Installs the roost-report skill and the `roost` CLI for Claude Code on this machine. Safe to re-run.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
dest="$HOME/.claude/skills/roost-report"
for src in "$here/cli/roost.mjs" "$here/skill/roost-report/SKILL.md"; do
  [ -f "$src" ] || { echo "install.sh: missing $src; nothing was installed" >&2; exit 1; }
done
mkdir -p "$HOME/.claude/skills" "$HOME/.local/bin" "$HOME/.roost/drafts"
# The previous install is moved aside, not deleted, so files the skill no longer ships don't linger in it.
if [ -d "$dest" ]; then
  mkdir -p "$HOME/.roost/skill-backups"
  mv "$dest" "$HOME/.roost/skill-backups/roost-report-$(date +%Y%m%d-%H%M%S)"
fi
mkdir -p "$dest/bin"
# fonts-dist/ and built samples stay in the repo: they are build output (MonoLisa is licensed). bin/ is filled from cli/ below.
cd "$here/skill/roost-report"
find . -type f ! -path './fonts-dist/*' ! -path './bin/*' ! -name '.DS_Store' ! \( -path './samples/*.html' ! -name '*.src.html' \) -print0 |
  while IFS= read -r -d '' f; do
    mkdir -p "$dest/$(dirname "$f")"
    cp "$f" "$dest/$f"
  done
cp "$here/cli/roost.mjs" "$dest/bin/roost.mjs"
chmod +x "$dest/bin/roost.mjs"
ln -sf "$dest/bin/roost.mjs" "$HOME/.local/bin/roost"
echo "Installed the skill at $dest and roost at ~/.local/bin/roost"
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "Add ~/.local/bin to your PATH." ;; esac
if [ ! -f "$HOME/.config/roost/env" ] && [ -z "${CF_ACCESS_CLIENT_ID:-}" ]; then
  echo "Next: create ~/.config/roost/env (chmod 600) with ROOST_URL, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET."
fi
# Best-effort: a first install has no credentials yet, so doctor is expected to fail until the env file exists.
"$HOME/.local/bin/roost" doctor || echo "roost doctor reported problems (above); the install itself succeeded." >&2
