#!/usr/bin/env bash
# Ajoute (ou retire) les hooks agent-hub dans ~/.claude/settings.json, avec sauvegarde.
# Usage : scripts/install-hooks.sh            → installe / met à jour
#         scripts/install-hooks.sh uninstall  → retire uniquement les hooks agent-hub
# Les sessions Claude Code déjà ouvertes doivent être relancées pour prendre les hooks en compte.
set -euo pipefail
cd "$(dirname "$0")/.."
HOOK="$(pwd)/hooks/agent-hub-hook.sh"
SETTINGS="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
MODE="${1:-install}"
mkdir -p "$(dirname "$SETTINGS")"
[ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
cp "$SETTINGS" "$SETTINGS.agent-hub-backup-$(date +%Y%m%d-%H%M%S)"

node - "$SETTINGS" "$HOOK" "$MODE" <<'JS'
const fs = require("fs");
const [file, hook, mode] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(file, "utf8"));
s.hooks ??= {};
const events = {
  SessionStart: {}, UserPromptSubmit: {}, Notification: {}, Stop: {}, StopFailure: {}, SessionEnd: {},
  PostToolUse: { matcher: "*" }, PostToolUseFailure: { matcher: "*" },
  PermissionRequest: { matcher: "*", timeout: 630 },
};
const ours = (h) => typeof h?.command === "string" && h.command.includes("agent-hub-hook.sh");
// retire nos anciennes entrées partout
for (const ev of Object.keys(s.hooks)) {
  s.hooks[ev] = (s.hooks[ev] ?? [])
    .map((m) => ({ ...m, hooks: (m.hooks ?? []).filter((h) => !ours(h)) }))
    .filter((m) => m.hooks.length);
  if (!s.hooks[ev].length) delete s.hooks[ev];
}
if (mode !== "uninstall") {
  for (const [ev, o] of Object.entries(events)) {
    const entry = { hooks: [{ type: "command", command: `"${hook}" ${ev}`, timeout: o.timeout ?? 5 }] };
    if (o.matcher) entry.matcher = o.matcher;
    (s.hooks[ev] ??= []).push(entry);
  }
}
if (!Object.keys(s.hooks).length) delete s.hooks;
fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
console.log(mode === "uninstall" ? "✓ hooks agent-hub retirés" : `✓ hooks agent-hub installés (${Object.keys(events).length} événements)`);
JS
echo "  fichier : $SETTINGS (sauvegarde : $SETTINGS.agent-hub-backup-*)"
