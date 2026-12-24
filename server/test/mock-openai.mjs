// Fausse API « Responses » d'OpenAI pour tester le vrai Codex sans compte ni modèle.
import http from "node:http";

export function startMockOpenAI() {
  let n = 0;
  const id = (p) => `${p}_${++n}`;
  const say = (text) => ({ type: "message", id: id("msg"), role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
  const exec = (args) => ({ type: "function_call", id: id("fc"), call_id: id("call"), name: "exec_command", status: "completed", arguments: JSON.stringify(args) });
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      if (req.method === "GET") return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ object: "list", data: [], models: [] }));
      const input = JSON.parse(body || "{}").input ?? [];
      const at = input.findLastIndex((x) => x.role === "user");
      const text = (input[at]?.content ?? []).map((c) => c.text ?? "").join("\n");
      const answered = input.slice(at + 1).some((x) => x.type === "function_call_output");
      const outside = text.match(/DEHORS (.+)/)?.[1];
      if (/LENT/.test(text)) await new Promise((r) => setTimeout(r, 15_000));
      const item = answered ? say("mock: fait") : outside ? exec({ cmd: outside, sandbox_permissions: "require_escalated", justification: "hors du projet" }) : say(`mock: ${text}`);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      const response = { id: id("resp"), status: "completed", output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } };
      event("response.created", { response: { id: response.id, status: "in_progress" } });
      event("response.output_item.added", { output_index: 0, item });
      event("response.output_item.done", { output_index: 0, item });
      event("response.completed", { response });
      res.end();
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ url: `http://127.0.0.1:${server.address().port}/v1`, close: () => (server.closeAllConnections(), server.close()) })));
}
