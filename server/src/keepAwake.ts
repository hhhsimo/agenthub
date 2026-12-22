import { spawn } from "node:child_process";
import { env } from "./config.js";
import { IS_MAC, IS_WIN } from "./platform.js";
import { screenHelper } from "./win32/helper.js";
import { tr } from "./i18n.js";

/**
 * Empêche la mise en veille tant que le serveur tourne : une machine endormie est injoignable depuis le téléphone.
 * L'écran, lui, peut s'éteindre. KEEP_AWAKE=0 dans .env pour laisser la machine dormir.
 */
export function startKeepAwake(log: (m: string) => void) {
  if (!env.keepAwake) return;
  if (IS_MAC) {
    // -w : caffeinate s'arrête tout seul avec le serveur
    const p = spawn("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
    p.on("error", (e) => log(tr`veille : ${e.message}`));
    p.unref();
  } else if (IS_WIN) screenHelper.keep("awake");
  else return;
  log(tr`mise en veille suspendue tant que le serveur tourne (KEEP_AWAKE=0 pour l'autoriser)`);
}
