import { HOST, IS_MAC, IS_WIN } from "../platform.js";
import { focusTerminalTty, focusWindowsConsole } from "../terminalApp.js";
import { ApiError, type Session } from "../types.js";
import { openTmuxWindow } from "./launch.js";
import { attachedWindows, tmuxClientTtys } from "./tmux.js";
import { tr } from "../i18n.js";

/** §7 ter.2 — POST /api/sessions/:id/terminal : met la session au premier plan sur la machine. */
export async function showOnHost(s: Session): Promise<void> {
  if (!IS_MAC && !IS_WIN) throw new ApiError(501, "not_supported", tr`Afficher un terminal : macOS et Windows seulement`);
  if (s.status === "done") throw new ApiError(409, "conflict", tr`Session terminée : rien à afficher sur le ${HOST}`);
  if (s.source === "tmux") {
    const name = (s.tmux?.target ?? "").split(":")[0];
    if (!name) throw new ApiError(409, "conflict", tr`Session tmux introuvable`);
    // Déjà affichée dans un onglet Terminal ? on le met devant, sinon nouvelle fenêtre attachée.
    for (const tty of await tmuxClientTtys(name)) if (await focusTerminalTty(tty)) return;
    if (IS_WIN) {
      const w = await attachedWindows(name);
      if (w.pids.length && (await focusWindowsConsole(w.pids, w.title))) return;
    }
    await openTmuxWindow(name, s.title);
    return;
  }
  if (s.source === "terminal") {
    if (IS_WIN) {
      if (s.terminal && (await focusWindowsConsole([s.terminal.pid], ""))) return;
      throw new ApiError(501, "not_supported", tr`Fenêtre introuvable : terminal ouvert à la main (onglet de Windows Terminal ?)`);
    }
    const tty = s.terminal?.tty;
    if (!tty) throw new ApiError(409, "conflict", tr`Terminal de la session inconnu`);
    if (s.terminal?.app && s.terminal.app !== "Terminal") {
      throw new ApiError(501, "not_supported", tr`Session ouverte dans ${s.terminal.app} : seul Terminal est pris en charge`);
    }
    if (!(await focusTerminalTty(tty))) throw new ApiError(404, "not_found", tr`Onglet Terminal introuvable`);
    return;
  }
  throw new ApiError(501, "not_supported", tr`Session sans terminal : la reprendre avec runIn "terminal" + resumeFrom`);
}
