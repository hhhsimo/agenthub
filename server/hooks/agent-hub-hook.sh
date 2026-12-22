#!/bin/sh
# Relais des hooks Claude Code vers agent-hub (sessions lancées à la main dans tmux).
# Installé par scripts/install-hooks.sh. Usage (par Claude Code) : agent-hub-hook.sh <événement> [socket]  (JSON du hook sur stdin)
# Ne fait rien hors tmux, pour les sessions pilotées par le SDK, ou si le serveur ne tourne pas.
[ -n "$TMUX_PANE" ] || exit 0
[ -z "$AGENT_HUB_SDK" ] || exit 0
SOCK="${2:-$(cd "$(dirname "$0")/.." && pwd)/data/hooks.sock}"
[ -S "$SOCK" ] || exit 0
EVENT="$1"
PANE=$(printf %s "$TMUX_PANE" | sed 's/%/%25/g')
if [ "$EVENT" = "PermissionRequest" ]; then MAXT=620; else MAXT=3; fi
# stdout = éventuelle décision JSON (PermissionRequest) ; erreurs ignorées pour ne jamais gêner Claude Code.
curl -s -m "$MAXT" --unix-socket "$SOCK" -X POST -H 'Content-Type: application/json' \
  --data-binary @- "http://agent-hub/hooks/$EVENT?pane=$PANE" 2>/dev/null
exit 0
