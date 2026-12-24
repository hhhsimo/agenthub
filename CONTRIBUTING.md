# Contributing

Issues and pull requests are welcome, in English or French.

## Layout

| Folder | What it is |
|---|---|
| `server/` | Node/TypeScript server: sessions, terminals, screen, dictation |
| `server/src/ptymux/` | Built-in terminal multiplexer (Windows, and macOS without tmux) |
| `server/src/win32/`, `server/scripts/win-helper.ps1` | Windows screen, windows, apps, metrics |
| `server/src/cli/` | What Gemini and Codex share: sessions read from the screen, detection, launch. To add a tool: one adapter in `adapters.ts` and one folder like `server/src/codex/` |
| `hub/` | React web app (PWA), plus a mock server in `hub/mock/` |
| `scripts/` | Setup, service, dictation, update. Plain Node, no dependencies |
| `docs/API.md` | The API contract between server and hub (in French) |

## Working on it

```bash
npm run build                 # install dependencies and build both halves
npm test                      # tests
cd server && npm run dev      # server with reload
cd hub && npm run mock        # fake server on :8788, token "dev" (MOCK_CONTRACT=0.15, MOCK_PLATFORM=win32, MOCK_ENGINES=codex,claude)
cd hub && npm run dev         # app on :5173, wired to the mock
```

The server tests run the real Claude Code against a fake local API, in a throwaway home folder: no account, no cost, nothing read from your own setup. The Codex tests do the same with the real Codex, and are skipped if it is not installed (`npm install -g @openai/codex`). Gemini has no such test yet.

## Ground rules

- Changing the API? Update `docs/API.md` first (version +0.1 and a changelog line), then `server/src/types.ts` and `hub/src/api/types.ts`. Prefer additions that older clients can ignore.
- Anything specific to an operating system goes through `server/src/platform.ts` or its own module, and must work on macOS **and** Windows, or fail with a clear message.
- Keep `.ps1` files ASCII only: Windows PowerShell 5.1 misreads UTF-8 files without a BOM.
- Never commit `server/.env`, `server/config.json`, logs, or screenshots showing personal data.
- The logo is drawn by `hub/scripts/make-logo.mjs`. Do not add artwork that imitates Claude Code or any Anthropic product.

## Texts and translations

Texts are written in French in the code, inside ``tr`…` ``, and translated in `hub/src/lib/i18n.en.ts` (app) and `server/src/i18n.en.ts` (server). When you add or change one, add its English version there. `npm --prefix hub run i18n` lists anything missing; CI runs it too.
