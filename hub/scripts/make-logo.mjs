// Génère le logo et les icônes à partir de scripts/lib/logo.mjs : node scripts/make-logo.mjs
//   public/icon.svg + PNG (iOS ignore les SVG), docs/logo.svg (README). Chrome ou Edge installé est nécessaire pour les PNG.
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { wordRows } from "../../scripts/lib/logo.mjs";
import { browserPath } from "./browser.mjs";

const BG = "#111214", INK = "#ececee", CURSOR = "#5dbb8a";
const pub = fileURLToPath(new URL("../public/", import.meta.url));
const docs = fileURLToPath(new URL("../../docs/", import.meta.url));

function paths(rows, x0, y0, u) {
  const d = { "#": "", c: "" };
  rows.forEach((row, y) => {
    for (const m of row.matchAll(/#+|c+/g)) d[m[0][0]] += `M${x0 + m.index * u} ${y0 + y * u}h${m[0].length * u}v${u}h-${m[0].length * u}z`;
  });
  return `<path fill="${INK}" d="${d["#"]}"/>` + (d.c ? `<path fill="${CURSOR}" d="${d.c}"/>` : "");
}

// icône carrée, sur deux lignes ; tout tient dans le cercle central (icônes « maskable » d'Android)
const u = 12;
const l1 = wordRows("agent"), l2 = wordRows("hub_");
const x0 = (512 - l1[0].length * u) / 2, y0 = (512 - 17 * u) / 2;
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" shape-rendering="crispEdges"><rect width="512" height="512" fill="${BG}"/>${paths(l1, x0, y0, u)}${paths(l2, x0, y0 + 10 * u, u)}</svg>\n`;
writeFileSync(pub + "icon.svg", icon);

// bandeau du README
const word = wordRows("agenthub_"), k = 8;
const w = word[0].length * k + 96, h = 9 * k + 80;
mkdirSync(docs, { recursive: true });
writeFileSync(docs + "logo.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="agenthub" shape-rendering="crispEdges"><rect width="${w}" height="${h}" rx="16" fill="${BG}" shape-rendering="auto"/>${paths(word, 48, 44, k)}</svg>\n`);

const b = await puppeteer.launch({ executablePath: browserPath(), headless: true });
const p = await b.newPage();
for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
  await p.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
  await p.setContent(`<body style="margin:0;background:${BG}">${icon.replace("<svg", `<svg style="display:block" width="${size}" height="${size}"`)}</body>`);
  await p.screenshot({ path: pub + name });
}
await b.close();
console.log("✓ icon.svg, PNG et docs/logo.svg");
