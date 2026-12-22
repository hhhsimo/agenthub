#!/usr/bin/env bash
# agenthub: installer for macOS.  curl -fsSL https://raw.githubusercontent.com/hhhsimo/agenthub/main/install.sh | bash
# Downloads the project into ~/agenthub-app (AGENTHUB_DIR to change), then runs the guided setup.
set -euo pipefail

main() {
  local repo="https://github.com/hhhsimo/agenthub.git" dir="${AGENTHUB_DIR:-$HOME/agenthub-app}"
  local fr=0; case "${LC_ALL:-${LANG:-}}" in fr*) fr=1 ;; esac
  say() { if [ "$fr" = 1 ]; then printf '%s\n' "$1"; else printf '%s\n' "$2"; fi; }
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

  if ! git --version >/dev/null 2>&1; then
    say "Git est nécessaire : lance « xcode-select --install », puis recommence." "Git is required: run “xcode-select --install”, then try again."; exit 1
  fi
  if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
    if command -v brew >/dev/null; then
      say "Installation de Node.js avec Homebrew…" "Installing Node.js with Homebrew…"
      brew install node || brew upgrade node
    else
      say "Node.js 22 ou plus récent est nécessaire : https://nodejs.org" "Node.js 22 or later is required: https://nodejs.org"; exit 1
    fi
  fi
  if [ -d "$dir/.git" ]; then git -C "$dir" pull --ff-only
  else git clone --depth 50 "$repo" "$dir"; fi
  cd "$dir"
  # piped into bash, stdin is this script: give the keyboard back to the questions
  if [ -t 0 ] || ! { : </dev/tty; } 2>/dev/null; then node scripts/setup.mjs "$@"; else node scripts/setup.mjs "$@" </dev/tty; fi
}
main "$@"
