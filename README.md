<p align="center"><img src="docs/logo.svg" alt="agenthub" width="420"></p>

<p align="center"><b>Launch and drive Claude Code on your computer, from your phone.</b><br>macOS and Windows · self-hosted · <a href="README.fr.md">Français</a></p>

---

agenthub runs on the computer where you code. Open it from your phone, tablet or another PC, pick a project, and a real Claude Code terminal starts on your machine. You follow it, answer it and approve what it does from wherever you are.

## What it does

- **Remote terminals.** One tap opens the real, interactive Claude Code in a project folder, with your own settings, skills and connectors. A window opens on the computer too, and both sides drive the same session. Read the terminal screen, send text or keys, close it, resume a past conversation.
- **Agents without a terminal.** Same thing, streamed live as a chat, with nothing opening on the computer.
- **Approvals.** When Claude asks for permission or has a question, you answer from the phone.
- **Projects.** Finds your folders and your past Claude Code conversations.
- **Your computer at a glance.** Live view of a screen or window, CPU, memory, GPU, dev servers, and launching apps.
- **Dictation** (optional). Hold to talk; speech is transcribed on your computer by whisper.cpp.
- **Notifications** when an agent needs you or has finished.
- **Local models** (optional), with [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [LM Studio](https://lmstudio.ai).

The app, the server messages and the installer speak **English and French**. The app follows your browser's language; you can change it in Settings.

## Install

You need [Node.js](https://nodejs.org) 22 or later and [Git](https://git-scm.com). [Claude Code](https://code.claude.com/docs/en/setup) is recommended; without it, agenthub uses the copy that ships with the Claude Agent SDK.

**macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/hhhsimo/agenthub/main/install.sh | bash
```

**Windows** (PowerShell, Windows 10 1809 or later)

```powershell
irm https://raw.githubusercontent.com/hhhsimo/agenthub/main/install.ps1 | iex
```

**Or by hand, on either**

```bash
git clone https://github.com/hhhsimo/agenthub.git
cd agenthub
npm run setup
```

Setup asks where your projects are, creates a secret token, builds everything, and offers the optional parts: dictation and starting with your session. At the end it prints a link and a QR code: scan it with your phone and you are connected.

## Everyday commands

Run these in the agenthub folder.

| Command | What it does |
|---|---|
| `npm run link` | Shows the connection link and QR code |
| `npm start` | Runs the server in this window |
| `npm run service -- install` | Runs it in the background and at every login |
| `npm run service -- status` | Also `start`, `stop`, `restart`, `logs`, `uninstall` |
| `npm run voice` | Installs dictation (whisper.cpp and a speech model) |
| `npm run update` | Gets the latest version, rebuilds, restarts |
| `npm run doctor` | Checks the installation and says what to fix |

Nothing updates by itself: you decide when to run `npm run update`.

## macOS and Windows

| | macOS | Windows |
|---|---|---|
| Remote terminals | tmux if installed, otherwise built in | built in (ConPTY) |
| Window on the computer | Terminal | Windows Terminal, otherwise the console |
| `claude` sessions you open yourself | read-only; fully controllable if opened in tmux | read-only |
| Screen, windows, apps | yes; needs the Screen Recording permission | yes; not while the session is locked |
| Dictation | whisper.cpp through Homebrew | whisper.cpp release build |
| Start at login | LaunchAgent | Startup folder |
| Hermes and LM Studio | yes | untested |

With the built-in terminal, a session keeps running when you close its window or restart the server.

## Remote access

On the same Wi-Fi, the link printed by `npm run link` is enough. For everywhere else, use [Tailscale](https://tailscale.com): install it on the computer and on the phone with the same account, then run this on the computer:

```bash
tailscale serve --bg 8787
```

Your phone then reaches agenthub at `https://<computer>.<tailnet>.ts.net`, visible only to your own devices. Browsers require HTTPS for dictation, notifications and installing the app on the home screen, so this is worth doing even at home.

**Never open the port to the internet.** Anyone with the token controls your computer. See [SECURITY.md](SECURITY.md).

## Signing in to Claude

agenthub never sees, stores or asks for your Claude credentials. It drives the Claude Code installed on your machine, and Claude Code handles authentication.

Anthropic's terms say that products built on the Claude Agent SDK should use **API key** authentication, and that developers may not offer claude.ai login or route requests through users' subscription plans. To use an API key, put it in `server/.env` and restart:

```ini
ANTHROPIC_API_KEY=sk-ant-...
```

Without a key, Claude Code uses whatever login it already has on your machine. Read [Anthropic's rules](https://code.claude.com/docs/en/legal-and-compliance) and decide what applies to your use.

## Configuration

Setup writes both files. Neither is ever committed.

**`server/.env`** (restart after a change)

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_HUB_TOKEN` | created by setup | Secret shared with your devices (16 characters or more) |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | Where the server listens |
| `ANTHROPIC_API_KEY` | none | See "Signing in to Claude" |
| `CLAUDE_PATH` | found automatically | Use a specific Claude Code executable |
| `KEEP_AWAKE` | on | `0` lets the computer sleep while the server runs |
| `WHISPER_BIN`, `WHISPER_SERVER_BIN`, `WHISPER_MODEL`, `FFMPEG_BIN`, `WHISPER_THREADS` | found automatically | Dictation |
| `WIDGET_TAILSCALE_LOGIN` | none | Tailscale account allowed to read `GET /api/widget` without a token |
| `LMSTUDIO_URL`, `HERMES_BIN` | found automatically | Local models |
| `CONFIG_PATH`, `DATA_DIR`, `AGENT_HUB_HOME` | `./config.json`, `./data`, `~/.agent-hub` | Where things are stored |

**`server/config.json`** (read again on every request)

| Key | Default | Purpose |
|---|---|---|
| `projectRoots` | `[]` | Folders whose subfolders are your projects |
| `projects` | `[]` | Extra projects: `{ "path": "~/code/site", "name": "Site" }` |
| `defaultPermissionMode` | `"auto"` | `default`, `acceptEdits`, `plan`, `auto` or `bypassPermissions`, when the app does not choose |
| `alwaysAsk` | `[]` | Tools that always need your approval, such as `["Bash"]`, or `["*"]` |
| `tmuxEnabled` | `true` | Remote terminals on or off |
| `tmuxPermissionWaitSec` | `120` | How long a terminal waits for your answer from the app before asking on the computer |
| `ignoreProcesses` | `[]` | Processes to hide from the list of dev servers |
| `transcribeVocabulary` | `[]` | Names and jargon to help dictation |
| `hermes` | `{}` | `defaultPermissionMode` (`"default"`), `lite` (`true`), `autoWarm` (`false`), `drop` |

Folders where you have already used Claude Code appear as projects too.

## How it works

`server/` is a Node server that runs agents through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) or in terminals, and serves the web app in `hub/`. The API is described in [docs/API.md](docs/API.md) (French). To contribute, start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). The Claude Agent SDK and Claude Code are installed separately and have their own terms.

agenthub is an independent project. It is not affiliated with, endorsed by or sponsored by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.
