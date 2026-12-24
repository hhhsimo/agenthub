# Security

## What the token gives access to

agenthub exists to run coding agents remotely, so **whoever holds the token controls the machine**: they can start agents that run commands, type in terminals, see the screen and open applications, with the rights of the user who runs the server. Treat the token, and the link and QR code printed by `npm run link`, like a password.

- The token lives in `server/.env`, which git ignores. To revoke it, change `AGENT_HUB_TOKEN` there and restart the server; every device then has to connect again.
- The server drops any connection that does not come from the machine itself, a private network, or Tailscale. This limits exposure; it does not replace the token.
- There is no built-in TLS. On a network you do not trust, connect through Tailscale.
- **Never forward the port to the internet**, and do not publish it with a public tunnel (including Tailscale Funnel).
- The hub's own files (HTML, JS, icons) are served without a token. Everything under `/api` and `/ws` requires it, except `GET /api/health`, which returns the version and the platform. If you set `WIDGET_TAILSCALE_LOGIN`, `GET /api/widget` (a read-only summary) also accepts that Tailscale identity.
- `bypassPermissions` lets an agent act without asking. Use it only where you accept that.

- "Continue with…" sends a summary of a conversation to another AI provider. Keys and tokens it recognises are removed, on a best-effort basis. Summaries stay in `~/.agent-hub/handoffs/`, readable only by your user; delete them whenever you like.
- Folders where an enabled assistant has already worked become projects, so agents can be started in them from the app.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private reporting: **Security → Report a vulnerability** on this repository. Include the version, the operating system, and the steps to reproduce. Remove your token and personal paths from any logs first.

Only the latest version on `main` receives fixes.
