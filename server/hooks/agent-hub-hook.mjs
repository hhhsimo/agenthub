// Relais des hooks Claude Code vers agenthub, pour le terminal intégré (Windows, ou Mac sans tmux).
// Lancé par Claude Code : node agent-hub-hook.mjs <événement> <socket ou canal nommé>, JSON du hook sur stdin.
// Muet et sans effet si le serveur ne tourne pas, ou hors d'un terminal d'agenthub : ne gêne jamais Claude Code.
import http from "node:http";

const [event, socketPath] = process.argv.slice(2);
const pane = process.env.AGENT_HUB_PANE;
if (!pane || !socketPath || process.env.AGENT_HUB_SDK) process.exit(0);

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const body = Buffer.concat(chunks);

const req = http.request(
  {
    socketPath,
    method: "POST",
    path: `/hooks/${event}?pane=${encodeURIComponent(pane)}`,
    headers: { "Content-Type": "application/json", "Content-Length": body.length },
    timeout: event === "PermissionRequest" ? 620_000 : 3000,
  },
  (res) => {
    let out = "";
    res.setEncoding("utf8");
    res.on("data", (d) => (out += d));
    // stdout = décision éventuelle (PermissionRequest)
    res.on("end", () => process.stdout.write(res.statusCode === 200 ? out : "", () => process.exit(0)));
  },
);
req.on("timeout", () => req.destroy());
req.on("error", () => process.exit(0));
req.end(body);
