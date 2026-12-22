// Lance le serveur factice et l'app sur des ports libres, puis le test de bout en bout. Usage : npm run test:e2e
// MOCK_PLATFORM=win32 : comme face à un PC Windows. Les autres variables MOCK_* sont transmises au serveur factice.
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const children = [];
// node + le fichier js de vite : pas de shell ni de vite.cmd, donc pareil sous Windows
function run(args, env, quiet = true) {
  const p = spawn(process.execPath, args, { cwd: HUB, env: { ...process.env, ...env }, stdio: quiet ? ["ignore", "ignore", "inherit"] : "inherit", windowsHide: true });
  children.push(p);
  return p;
}
async function ready(url) {
  for (let i = 0; i < 150; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`pas de réponse : ${url}`);
}

let code = 1;
try {
  const [mock, dev] = [await freePort(), await freePort()];
  run(["mock/server.mjs"], { PORT: String(mock), TOKEN: "dev" });
  run([path.join(HUB, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(dev), "--strictPort"], { VITE_MOCK_URL: `http://127.0.0.1:${mock}` });
  await Promise.all([ready(`http://127.0.0.1:${mock}/api/health`), ready(`http://127.0.0.1:${dev}/`)]);
  const test = run(["scripts/e2e.mjs"], { HUB_URL: `http://127.0.0.1:${dev}/` }, false);
  code = await new Promise((resolve) => test.on("exit", (c) => resolve(c ?? 1)));
} catch (e) {
  console.error(e.message);
} finally {
  for (const p of children) p.kill();
}
process.exit(code);
