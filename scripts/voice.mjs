// Installe la dictée : whisper.cpp, ffmpeg et un modèle. Tout tourne sur la machine, aucun son n'est envoyé ailleurs.
// Usage : npm run voice [-- <modèle>]   (large-v3-turbo, large-v3-turbo-q5_0, medium, small, base)
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { IS_MAC, IS_WIN, run, SERVER, which } from "./lib/env.mjs";
import { confirm, fail, info, ok, step, t } from "./lib/ui.mjs";

// Version fixe et vérifiée : la dernière publication de whisper.cpp n'a pas toujours de binaires Windows.
const WIN_ZIP = {
  url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
  sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
};
const SIZES = { "large-v3-turbo": "1,6 Go", "large-v3-turbo-q5_0": "550 Mo", medium: "1,5 Go", small: "470 Mo", base: "142 Mo" };

async function download(url, file, sha256) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} : ${url}`);
  const total = Number(r.headers.get("content-length") ?? 0);
  const hash = createHash("sha256");
  let done = 0, shown = -1;
  const body = Readable.fromWeb(r.body);
  body.on("data", (c) => {
    hash.update(c);
    done += c.length;
    const pct = total ? Math.floor((done / total) * 100) : 0;
    if (process.stdout.isTTY && pct !== shown) process.stdout.write(`\r  ${(shown = pct)} %  `);
  });
  await pipeline(body, fs.createWriteStream(`${file}.part`));
  if (process.stdout.isTTY) process.stdout.write("\r          \r");
  if (sha256 && hash.digest("hex") !== sha256) {
    fs.rmSync(`${file}.part`, { force: true });
    throw new Error(t(`empreinte inattendue pour ${url} : fichier refusé`, `unexpected checksum for ${url}: file rejected`));
  }
  fs.renameSync(`${file}.part`, file);
}

export async function installVoice(model = IS_MAC ? "large-v3-turbo" : "small") {
  if (!SIZES[model]) throw new Error(t(`modèle inconnu : ${model}`, `unknown model: ${model}`));
  if (IS_MAC) {
    const brew = which("brew");
    if (!brew) throw new Error(t("Homebrew est nécessaire : https://brew.sh", "Homebrew is required: https://brew.sh"));
    for (const [bin, pkg] of [["whisper-cli", "whisper-cpp"], ["ffmpeg", "ffmpeg"]]) {
      if (which(bin)) continue;
      info(`brew install ${pkg}`);
      const r = run(brew, ["install", pkg], { stdio: "inherit" });
      if (!r.ok) throw new Error(`brew install ${pkg}`);
    }
  } else if (IS_WIN) {
    const dir = path.join(SERVER, "tools", "whisper");
    if (!fs.existsSync(path.join(dir, "whisper-cli.exe"))) {
      fs.mkdirSync(dir, { recursive: true });
      const zip = path.join(dir, "whisper.zip"), tmp = path.join(dir, "zip");
      info("whisper.cpp (8 Mo)");
      await download(WIN_ZIP.url, zip, WIN_ZIP.sha256);
      const r = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Expand-Archive -LiteralPath $env:AH_ZIP -DestinationPath $env:AH_OUT -Force"], { env: { ...process.env, AH_ZIP: zip, AH_OUT: tmp } });
      if (!r.ok) throw new Error(r.err);
      const exe = fs.readdirSync(tmp, { recursive: true }).find((f) => path.basename(String(f)) === "whisper-cli.exe");
      if (!exe) throw new Error("whisper-cli.exe ?");
      fs.cpSync(path.dirname(path.join(tmp, String(exe))), dir, { recursive: true });
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(zip, { force: true });
    }
    if (!which("ffmpeg")) {
      info("winget install Gyan.FFmpeg");
      run("winget", ["install", "--id", "Gyan.FFmpeg", "-e", "--accept-source-agreements", "--accept-package-agreements"], { stdio: "inherit" });
      if (!which("ffmpeg")) throw new Error(t("ffmpeg introuvable après installation : ouvre un nouveau terminal et relance `npm run voice`", "ffmpeg not found after install: open a new terminal and run `npm run voice` again"));
    }
  } else throw new Error(t("installation automatique : macOS et Windows seulement", "automatic install: macOS and Windows only"));
  const file = path.join(SERVER, "models", `ggml-${model}.bin`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    info(`${model} (${SIZES[model]})`);
    await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${model}.bin`, file);
  }
  ok(t(`dictée prête (${model})`, `dictation ready (${model})`));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  step(t("Dictée", "Dictation"));
  const model = process.argv.slice(2).find((a) => !a.startsWith("-"));
  await installVoice(model).then(
    () => info(t("redémarre le serveur : npm run service -- restart", "restart the server: npm run service -- restart")),
    (e) => (fail(e.message), process.exit(1)),
  );
}
