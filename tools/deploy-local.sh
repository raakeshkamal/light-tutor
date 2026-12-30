#!/bin/zsh
# Deploy the LightTutor MCP server (Bun + bun:sqlite) from this repo into the
# non-TCC-protected runtime copy under the new home folder and (re)start the launchd agent.
# macOS blocks launchd-started processes from reading ~/Documents, so the daemon runs
# from <light-tutor-home>/app.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="${LIGHT_TUTOR_HOME:-$HOME/light-tutor}"
APP="$HOME_DIR/app"
PLIST="${LIGHT_TUTOR_PLIST:-$HOME/Library/LaunchAgents/com.light-tutor.mcp.plist}"
LABEL="com.light-tutor.mcp"
BUN="${BUN:-$HOME/.bun/bin/bun}"
[[ -x "$BUN" ]] || { echo "bun not found at $BUN" >&2; exit 1; }
rsync -a --delete --exclude '.git' --exclude '.jj' --exclude '*.log' --exclude 'data' "$REPO/" "$APP/"
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$(id -u)/$LABEL"
else
  sleep 1
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
fi
echo "LightTutor MCP deployed to $APP (Bun + bun:sqlite) and restarted on http://127.0.0.1:8765/mcp"
