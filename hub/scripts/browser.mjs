import { existsSync } from "node:fs";
import path from "node:path";

/** Chrome, Edge ou Chromium installé (puppeteer-core n'en télécharge pas). CHROME=<chemin> pour en imposer un. */
export function browserPath() {
  const env = process.env;
  const win = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean);
  const list = [
    env.CHROME,
    ...win.flatMap((d) => [path.join(d, "Google/Chrome/Application/chrome.exe"), path.join(d, "Microsoft/Edge/Application/msedge.exe")]),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter(Boolean);
  const found = list.find((p) => existsSync(p));
  if (!found) throw new Error("Chrome ou Edge introuvable : indique son chemin dans la variable CHROME");
  return found;
}
