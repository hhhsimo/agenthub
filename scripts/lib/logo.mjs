// Le logo : « agenthub » en police pixel, comme dans un terminal, suivi d'un curseur. Dessiné pour ce projet.
// Sert à la bannière des scripts, aux icônes de l'app et à l'image du README (scripts/make-logo.mjs).

// Chaque lettre : 5 colonnes, 9 lignes (0-1 hampe haute, 2-6 corps, 7-8 jambage).
const L = (from, rows) => Array.from({ length: 9 }, (_, y) => rows[y - from] ?? ".....");
export const GLYPHS = {
  a: L(2, [".###.", "....#", ".####", "#...#", ".####"]),
  g: L(2, [".####", "#...#", "#...#", "#...#", ".####", "....#", ".###."]),
  e: L(2, [".###.", "#...#", "#####", "#....", ".####"]),
  n: L(2, ["####.", "#...#", "#...#", "#...#", "#...#"]),
  t: L(1, [".#...", "####.", ".#...", ".#...", ".#..#", "..##."]),
  h: L(0, ["#....", "#....", "####.", "#...#", "#...#", "#...#", "#...#"]),
  u: L(2, ["#...#", "#...#", "#...#", "#...#", ".####"]),
  b: L(0, ["#....", "#....", "####.", "#...#", "#...#", "#...#", "####."]),
  _: L(0, ["#####", "#####", "#####", "#####", "#####", "#####", "#####"]), // curseur
};

/** Mot → 9 lignes de « # » et « . » ; « c » pour le curseur. */
export function wordRows(word) {
  return Array.from({ length: 9 }, (_, y) => [...word].map((c) => (c === "_" ? GLYPHS._[y].replaceAll("#", "c") : GLYPHS[c][y])).join("."));
}

/** Bannière pour le terminal : demi-blocs, 5 lignes de haut. */
export function banner(color = true) {
  const rows = wordRows("agenthub_");
  const green = color ? "\x1b[32m" : "";
  const off = color ? "\x1b[0m" : "";
  const out = [];
  for (let y = 0; y < 9; y += 2) {
    let line = "  ";
    for (let x = 0; x < rows[0].length; x++) {
      const a = rows[y][x];
      const b = rows[y + 1]?.[x] ?? ".";
      const ch = a !== "." && b !== "." ? "█" : a !== "." ? "▀" : b !== "." ? "▄" : " ";
      line += (a === "c" || b === "c") && ch !== " " ? green + ch + off : ch;
    }
    out.push(line.trimEnd());
  }
  return out.join("\n");
}
