// Fausse API Anthropic pour les tests : le vrai Claude Code tourne contre elle, sans compte ni dépense.
// Le dernier message de l'utilisateur décide de la réponse :
//   « OUTIL <commande> » → Claude demande à exécuter la commande, puis confirme ; sinon → « mock: <message> ».
import http from "node:http";

const textOf = (c) => (typeof c === "string" ? c : (c ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n"));

export function startMockAnthropic() {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.method !== "POST" || !/\/v1\/messages(\?|$)/.test(req.url)) {
      res.writeHead(/count_tokens/.test(req.url) ? 200 : 404, { "Content-Type": "application/json" });
      return res.end(/count_tokens/.test(req.url) ? '{"input_tokens":10}' : '{"type":"error","error":{"type":"not_found_error","message":"mock"}}');
    }
    const body = JSON.parse(raw);
    const last = body.messages.at(-1);
    const results = Array.isArray(last.content) ? last.content.filter((b) => b.type === "tool_result") : [];
    const clean = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    // tout ce que l'utilisateur a envoyé depuis la dernière réponse : ce qui a été tapé, plus un long contexte à ignorer
    const turn = body.messages.slice(body.messages.findLastIndex((m) => m.role === "assistant") + 1);
    const parts = turn.flatMap((m) => (typeof m.content === "string" ? [m.content] : m.content.filter((b) => b.type === "text").map((b) => b.text))).map(clean).filter((p) => p && !p.startsWith("[Request interrupted"));
    const typed = parts.filter((p) => p.length < 1500 && !p.startsWith("# "));
    const asked = (typed.length ? typed : parts).join("\n");
    const order = parts.join("\n").match(/^OUTIL (.+)$/m);
    const hasShell = (body.tools ?? []).find((t) => t.name === "Bash" || t.name === "PowerShell");
    let block;
    // outil annulé (Échap) puis nouveau message : c'est au message qu'il faut répondre
    if (results.length && !typed.length) block = { type: "text", text: `outil terminé: ${clean(typeof results[0].content === "string" ? results[0].content : textOf(results[0].content)).slice(0, 200)}` };
    else if (order && hasShell) block = { type: "tool_use", id: `toolu_${Date.now()}`, name: hasShell.name, input: { command: order[1].trim(), description: "test" } };
    else block = { type: "text", text: `mock: ${asked.slice(0, 400)}` };
    seen.push({ model: body.model, asked, tools: (body.tools ?? []).map((t) => t.name) });

    const message = { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
    const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
    if (!body.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("message_start", { message });
    ev("content_block_start", { index: 0, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } });
    ev("content_block_delta", { index: 0, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
    ev("message_stop", {});
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, seen, close: () => (server.closeAllConnections(), server.close()) })));
}
