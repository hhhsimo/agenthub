# agenthub : lance `claude` dans tmux pour que le hub (tablette) puisse piloter la session.
# Sur le Mac rien ne change : même onglet, même affichage. Installé par une ligne dans ~/.zshrc :
#   source <dossier agenthub>/server/shell/claude-tmux.zsh
# Contourner une fois : `command claude …` ou `CLAUDE_NO_TMUX=1 claude …`.

AGENT_HUB_DIR="${${(%):-%x}:A:h:h}"

claude() {
  emulate -L zsh
  local a sub=$1
  # Cas où tmux n'apporte rien : déjà dans tmux, pas un vrai terminal, désactivé, tmux absent.
  if [[ -n $TMUX || -n $CLAUDE_NO_TMUX || ! -t 0 || ! -t 1 ]] || (( ! $+commands[tmux] )); then
    command claude "$@"; return
  fi
  # Modes non interactifs et sous-commandes : directement.
  for a in "$@"; do
    case $a in -p|--print|-h|--help|-v|--version) command claude "$@"; return ;; esac
  done
  case $sub in
    agents|attach|auth|auto-mode|config|doctor|gateway|import|install|logs|mcp|plugin|plugins|purge|respawn|rm|sessions|setup-token|stop|kill|ultrareview|update|upgrade|migrate-installer)
      command claude "$@"; return ;;
  esac

  local -a args extra
  args=("$@")
  # Hooks du hub (statuts précis + permissions relayées), si pas déjà installés globalement.
  local hooks=$AGENT_HUB_DIR/data/hooks-settings.json
  if [[ -f $hooks ]] && ! (( ${args[(I)--settings]} )) && ! grep -q agent-hub-hook.sh ~/.claude/settings.json 2>/dev/null; then
    extra=(--settings "$hooks")
  fi

  # L'environnement de ce shell (PATH, clés, nvm…) est transmis tel quel à claude dans tmux.
  local envfile
  envfile=$(mktemp -t agent-hub-env) || { command claude "$@"; return; }
  # (sans les variables d'une éventuelle session Claude Code parente ni celles du serveur agent-hub)
  export -p | grep -vE '^(export )?(TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|TERM_SESSION_ID|TMUX|TMUX_PANE|SHLVL|PWD|OLDPWD|_|CLAUDECODE|CLAUDE_CODE_[A-Z_]*|CLAUDE_PID|CLAUDE_EFFORT|AGENT_HUB_[A-Z_]*)=' >| $envfile

  local name="cc-${${PWD:t}//[^A-Za-z0-9_-]/-}-$RANDOM"
  tmux -f "$AGENT_HUB_DIR/shell/agent-hub.tmux.conf" new-session -s "$name" -c "$PWD" -- \
    /bin/zsh -fc 'source "$1"; rm -f "$1"; shift; unset -m "CLAUDE_CODE_*" "AGENT_HUB_*"; unset CLAUDECODE CLAUDE_PID CLAUDE_EFFORT 2>/dev/null; exec claude "$@"' agent-hub "$envfile" "${extra[@]}" "${args[@]}"
  # Session fermée depuis le hub : on ferme aussi ce shell, le serveur ferme ensuite la fenêtre Terminal vide.
  if [[ -f ~/.agent-hub/closed/$name ]]; then
    rm -f ~/.agent-hub/closed/$name
    exit
  fi
}

# Gemini (`agy`) et Codex : même principe, dans un fichier à part.
[[ -f $AGENT_HUB_DIR/shell/cli-tmux.zsh ]] && source "$AGENT_HUB_DIR/shell/cli-tmux.zsh"
