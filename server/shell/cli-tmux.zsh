# agent-hub : lance `agy` (Gemini) et `codex` dans tmux, pour les retrouver dans le hub. Même principe que `claude`.
# Chargé par claude-tmux.zsh. Contourner une fois : `command agy …`, ou `AGY_NO_TMUX=1 agy …` / `CODEX_NO_TMUX=1 codex …`.

# _agent_hub_in_tmux <commande> <préfixe de session> [arguments…]
_agent_hub_in_tmux() {
  emulate -L zsh
  local cmd=$1 prefix=$2; shift 2
  # L'environnement de ce shell (PATH, clés, nvm…) est transmis tel quel, sans les variables de Claude Code ni du serveur.
  local envfile
  envfile=$(mktemp -t agent-hub-env) || { command $cmd "$@"; return; }
  export -p | grep -vE '^(export )?(TERM|TERM_PROGRAM|TERM_PROGRAM_VERSION|TERM_SESSION_ID|TMUX|TMUX_PANE|SHLVL|PWD|OLDPWD|_|CLAUDECODE|CLAUDE_CODE_[A-Z_]*|CLAUDE_PID|CLAUDE_EFFORT|AGENT_HUB_[A-Z_]*)=' >| $envfile

  local name="$prefix-${${PWD:t}//[^A-Za-z0-9_-]/-}-$RANDOM"
  tmux -f "$AGENT_HUB_DIR/shell/agent-hub.tmux.conf" new-session -s "$name" -c "$PWD" -- \
    /bin/zsh -fc 'source "$1"; rm -f "$1"; shift; unset -m "CLAUDE_CODE_*" "AGENT_HUB_*"; unset CLAUDECODE CLAUDE_PID CLAUDE_EFFORT 2>/dev/null; exec "$@"' agent-hub "$envfile" "$cmd" "$@"
  # Session fermée depuis le hub : on ferme aussi ce shell, le serveur ferme ensuite la fenêtre Terminal vide.
  if [[ -f ~/.agent-hub/closed/$name ]]; then
    rm -f ~/.agent-hub/closed/$name
    exit
  fi
}

agy() {
  emulate -L zsh
  local a
  if [[ -n $TMUX || -n $AGY_NO_TMUX || ! -t 0 || ! -t 1 ]] || (( ! $+commands[tmux] )); then
    command agy "$@"; return
  fi
  # Modes non interactifs : directement.
  for a in "$@"; do
    case $a in -p|--print|--print=*|--prompt|--prompt=*|-h|--help|--version|--hub) command agy "$@"; return ;; esac
  done
  # Sous-commandes (login, mcp, models…) : le premier mot n'est pas une option.
  if [[ -n $1 && $1 != -* ]]; then command agy "$@"; return; fi

  local -a extra
  local settings=$AGENT_HUB_DIR/data/gemini-settings.json
  # Outils MCP de l'utilisateur sans demande, seulement dans le mode automatique (pas si un mode est choisi).
  if [[ -f $settings ]] && ! (( ${@[(I)--settings*]} + ${@[(I)--mode*]} )); then extra=(--settings "$settings"); fi
  _agent_hub_in_tmux agy ag "${extra[@]}" "$@"
}

codex() {
  emulate -L zsh
  local a
  if [[ -n $TMUX || -n $CODEX_NO_TMUX || ! -t 0 || ! -t 1 ]] || (( ! $+commands[tmux] )); then
    command codex "$@"; return
  fi
  for a in "$@"; do
    case $a in --) break ;; -h|--help|-V|--version) command codex "$@"; return ;; esac
  done
  # Sous-commandes : directement, sauf `resume` et `fork` qui ouvrent une session. Un autre premier mot = une consigne.
  case $1 in
    agents|exec|e|review|login|logout|mcp|plugin|app-server|remote-control|app|completion|update|doctor|sandbox|debug|queue|archive|unarchive|delete|migrate-rollouts|migrate-nfs-db|cloud|exec-server|features|help)
      command codex "$@"; return ;;
  esac
  _agent_hub_in_tmux codex cx "$@"
}
