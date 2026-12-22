import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
process.env.AGENT_HUB_TOKEN ??= "token-de-test-0123456789";
const { baseName, isInside, resolveUserPath } = await import("../dist/platform.js");
const { isAllowedAddress } = await import("../dist/net.js");

test("chemins cités", () => {
  assert.equal(resolveUserPath("~/a.png"), path.join(os.homedir(), "a.png"));
  assert.equal(baseName("C:\\Users\\me\\proj"), "proj");
  assert.equal(baseName("/Users/me/proj/"), "proj");
  if (process.platform === "win32") assert.equal(resolveUserPath("file:///C:/x/a.png"), "C:\\x\\a.png");
});
test("un dossier n'en contient pas un autre au nom voisin", () => {
  const p = path.resolve("/x/proj");
  assert.ok(isInside(p, path.join(p, "a")));
  assert.ok(!isInside(p, `${p}-autre`));
  assert.ok(!isInside(p, path.dirname(p)));
});
test("seuls le réseau local, Tailscale et la machine sont acceptés", () => {
  for (const a of ["127.0.0.1", "::1", "192.168.0.5", "10.1.2.3", "::ffff:100.64.0.9"]) assert.ok(isAllowedAddress(a), a);
  for (const a of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2001:db8::1", undefined]) assert.ok(!isAllowedAddress(a), String(a));
});
