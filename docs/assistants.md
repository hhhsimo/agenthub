# AI assistants: Claude, Gemini, Codex, local models

[Français](assistants.fr.md)

agenthub does not come with an AI. It drives the assistants installed on your computer, with your own accounts. **All of them are optional: use one, or several.**

| Assistant | Runs through | Account | Where it runs |
|---|---|---|---|
| **Claude** | [Claude Code](https://code.claude.com/docs/en/setup) | Anthropic | in the app, or in a terminal |
| **Gemini** | [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`) | Google | in a terminal |
| **Codex** | [Codex CLI](https://developers.openai.com/codex/cli) | OpenAI | in a terminal |
| **Local models** | [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [LM Studio](https://lmstudio.ai) | none | in the app |

## Choosing

`npm run setup` asks which ones you want. To change your mind later:

```bash
npm run agents                          # asks again
npm run agents -- --agents codex,claude # without questions
```

The first one in the list is the one the quick launch button of each project opens. The choice is stored as `engines` in `server/config.json`; assistants you leave out are not shown in the app.

If an assistant you pick is missing, setup shows its publisher's official install command and runs it only if you say yes. Nothing is installed with `--yes` or `--agents`.

## Signing in

Sign in once, on the computer:

| Assistant | Command |
|---|---|
| Claude | `claude` |
| Gemini | `agy login` |
| Codex | `codex login` |

agenthub never sees these credentials: each tool keeps its own. At the time of writing, Codex's sign-in screen says usage is included with ChatGPT Plus, Pro, Business and Enterprise, or you can use an API key. Limits and prices are those of each account.

You are responsible for following each provider's terms. Google's [Antigravity terms](https://antigravity.google/terms) allow calling the unmodified CLI from another tool or interface, and forbid reusing its credentials elsewhere or sharing one account between people. For Claude, see "Signing in to Claude" in the [README](../README.md#signing-in-to-claude). For Codex, read [OpenAI's terms](https://openai.com/policies/).

## Using Gemini and Codex

Pick a project, then the assistant under "Engine". The real tool opens in a terminal window on the computer, and you follow it from the app: messages, terminal screen and keys, images, interrupting, closing, resuming.

**Permissions**

| Mode | Gemini | Codex |
|---|---|---|
| Auto (default) | Antigravity's auto mode: edits and safe commands run without asking | Codex reviews its own requests (`--approve-for-me`) |
| Auto-edits | edits run, commands ask | can write in the project, the rest asks |
| Approve all | Antigravity's default mode | read-only, everything else asks |
| Plan | plans before changing anything | not available |

Requests appear in the app with Accept and Deny. The first time in a folder, both tools ask whether you trust it. For Codex, "Always" stops asking about commands that start the same way. There is no "never ask" mode for these two in the app, on purpose.

In auto mode, the MCP servers you added to `agy` run without asking.

**Codex on Windows.** The first time, Codex asks which sandbox to set up. The recommended one needs administrator approval on the PC, so run `codex` there once and choose. From the app, the question shows in the Terminal tab.

**In your own terminal (macOS, with tmux).** Add this line to `~/.zshrc`. `claude`, `agy` and `codex` then open in tmux, so the sessions you start yourself can be driven from the app too:

```bash
source ~/agenthub/server/shell/claude-tmux.zsh   # adjust to where you installed agenthub
```

## Continue with another assistant

In a conversation, open **…** at the top right, then **Continue with…**. A new session starts with the other assistant, in the same project, with a summary of the work. The first session stays as it is.

- The summary is built on your computer from the history and git, without calling the first assistant. It works even when that one has reached its limit.
- It holds your requests, the answers, the files changed, the last commands and the git status. Tool results are left out. The conversation itself is not transferred, so details can be lost.
- Values from `.env` files, and strings that look like keys or tokens, are removed. **This is best effort**: a password written in the middle of a sentence can get through.
- The summary goes to the other provider, and the new assistant can then read the project. Do not use this on a project that provider should not see.
- Do not let two sessions change the same files at once. The button is disabled while a turn is running.

It works from any assistant to Claude, Gemini or Codex. Handing over *to* local models is not supported yet.

## Projects

A folder where Claude Code, Gemini or Codex has already worked shows up as a project, even outside your project folders, and can therefore be launched from the app. Only the assistants you enabled are looked at.

## Sharing one set of rules

Each tool reads its own instruction file. To keep a single `CLAUDE.md` per project:

- **Codex**, in `~/.codex/config.toml`: `project_doc_fallback_filenames = ["CLAUDE.md"]`
- **Gemini**, in `~/.gemini/GEMINI.md`: "If the project has a CLAUDE.md, read it and follow it."

MCP servers are added in each tool: `claude mcp add`, `agy mcp add`, `codex mcp add`.

## Chrome with Gemini

Start a message with `/browser` to let Gemini use Chrome (144 or later). You first have to allow remote debugging yourself at `chrome://inspect/#remote-debugging`. The app then asks for each site: Deny, Always for this site, or Accept.

**Gemini gets access to the sites you are signed in to, and a malicious page can try to trick it.** Prefer a separate Chrome profile holding only the accounts it needs. On macOS, the system may also block the terminal from reading Chrome's data until you allow it in Privacy & Security.

## Limits

- Gemini and Codex offer no stable interface for this, so agenthub reads their screen and their history files. **An update of either tool can break the display** in the app; the terminal itself keeps working. Written for `agy` 1.6.3 and Codex 0.180.0.
- Their model is chosen at launch. Afterwards, use `/model` in the terminal. Cost and context are not shown.
- After `/new` in Codex, the app keeps following the previous conversation.

| | macOS | Windows |
|---|---|---|
| Claude | tested | tested |
| Codex | tested against a simulated API | tested against a simulated API |
| Gemini | tested | **not tested yet** |

Reports are welcome: [open an issue](https://github.com/hhhsimo/agenthub/issues) with the output of `npm run doctor`.

## Troubleshooting

| Problem | What to do |
|---|---|
| The assistant is missing from the app | `npm run agents` |
| It is greyed out | The reason is written under its name, usually "not signed in" |
| It was just installed and is not found | Open a new terminal, or set `AGY_BIN` / `CODEX_BIN` in `server/.env`, then restart |
| The status looks wrong | Open the Terminal tab: it shows the real screen |
