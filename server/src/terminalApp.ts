import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { IS_WIN } from "./platform.js";
import { ApiError } from "./types.js";
import { screenHelper } from "./win32/helper.js";
import { tr } from "./i18n.js";

const run = promisify(execFile);

/** Échappe une chaîne pour un littéral AppleScript "…". */
function asString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function osascript(lines: string[]): Promise<string> {
  try {
    const { stdout } = await run("osascript", lines.flatMap((l) => ["-e", l]), { timeout: 10_000 });
    return stdout.trim();
  } catch (e) {
    const err = e as { stderr?: string; killed?: boolean; message?: string };
    const msg = String(err.stderr?.trim() || err.message || "");
    // killed = délai dépassé : en général une fenêtre d'autorisation macOS attend une réponse sur le Mac.
    if (err.killed || /-1743|not authori[sz]ed|Not authorised/i.test(msg)) {
      throw new ApiError(
        403,
        "permission_required",
        tr`macOS refuse au serveur de piloter Terminal : Réglages Système → Confidentialité et sécurité → Automatisation → autoriser Terminal.`,
      );
    }
    throw new ApiError(500, "internal", `Terminal : ${msg.trim().slice(0, 300)}`);
  }
}

/** Windows : ouvre une fenêtre (Windows Terminal s'il est installé, sinon la console) qui lance node avec `args`. */
export async function openWindowsConsole(title: string, args: string[]): Promise<void> {
  if (!IS_WIN) throw new ApiError(501, "not_supported", tr`Windows seulement`);
  const quoted = [process.execPath, ...args].map((a) => `"${a}"`);
  const apps = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps");
  let wt = false;
  try {
    wt = fs.readdirSync(apps).includes("wt.exe"); // alias d'application : stat échoue dessus, pas la liste du dossier
  } catch {
    /* pas de Windows Terminal */
  }
  const open = (target: string, line: string) => screenHelper.call("open", { target, args: line });
  try {
    if (wt) return void (await open(path.join(apps, "wt.exe"), `-w new new-tab --title "${title.replace(/["';\\]/g, " ")}" ${quoted.join(" ")}`));
  } catch {
    /* alias désactivé dans les réglages de Windows → console */
  }
  await open(process.execPath, quoted.slice(1).join(" "));
}

/** Windows : met au premier plan la fenêtre de l'un de ces process, ou celle qui porte ce titre. false si introuvable. */
export async function focusWindowsConsole(pids: number[], title: string): Promise<boolean> {
  return screenHelper.call<boolean>("focus", { pids, title }).catch(() => false);
}

/** Ouvre une nouvelle fenêtre Terminal qui exécute `command` (ligne shell), et la met au premier plan. */
export async function openTerminalWindow(command: string): Promise<void> {
  await osascript(['tell application "Terminal"', "activate", `do script ${asString(command)}`, "end tell"]);
}

/** Met au premier plan l'onglet Terminal attaché à ce tty ("ttys004" ou "/dev/ttys004"). false si introuvable. */
export async function focusTerminalTty(tty: string): Promise<boolean> {
  const dev = tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
  const out = await osascript([
    'tell application "Terminal"',
    "repeat with w in windows",
    "repeat with t in tabs of w",
    `if tty of t is ${asString(dev)} then`,
    "set selected of t to true",
    "set index of w to 1",
    "activate",
    'return "ok"',
    "end if",
    "end repeat",
    "end repeat",
    'return "missing"',
    "end tell",
  ]);
  return out === "ok";
}

/**
 * Ferme les fenêtres Terminal mortes (un seul onglet, plus aucun processus : « [Opération terminée] ») dont
 * l'onglet était sur l'un de ces ttys. Ne touche jamais une fenêtre où quelque chose tourne encore.
 */
export async function closeDeadTerminalWindows(ttys: string[]): Promise<number> {
  const devs = ttys.map((t) => (t.startsWith("/dev/") ? t : `/dev/${t}`));
  if (!devs.length) return 0;
  const out = await osascript([
    `set targets to {${devs.map(asString).join(", ")}}`,
    "set n to 0",
    'tell application "Terminal"',
    "repeat with w in (windows as list)",
    "try",
    "if (count of tabs of w) is 1 then",
    "set t to tab 1 of w",
    "if (targets contains (tty of t)) and ((count of processes of t) is 0) then",
    "close w",
    "set n to n + 1",
    "end if",
    "end if",
    "end try",
    "end repeat",
    "end tell",
    "return n",
  ]).catch(() => "0");
  return Number(out) || 0;
}
