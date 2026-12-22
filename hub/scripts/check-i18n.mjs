// Vérifie que chaque texte tr`…` de l'app et du serveur a sa traduction anglaise, et qu'aucune n'est inutile : npm run i18n
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const slots = (s) => new Set(s.match(/\{\d+\}/g) ?? []);
let bad = 0;
const complain = (m) => (bad++, console.log(`  ✗ ${m}`));

for (const [src, dictFile] of [["hub/src", "hub/src/lib/i18n.en.ts"], ["server/src", "server/src/i18n.en.ts"]]) {
  const parse = (f) => ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const dict = new Map();
  (function visit(n) {
    if (ts.isPropertyAssignment(n)) dict.set(n.name.text, n.initializer.text);
    ts.forEachChild(n, visit);
  })(parse(path.join(ROOT, dictFile)));
  const used = new Set();
  for (const e of readdirSync(path.join(ROOT, src), { recursive: true })) {
    const f = path.join(ROOT, src, String(e));
    if (!/\.tsx?$/.test(f) || /i18n/.test(f)) continue;
    const file = parse(f);
    (function visit(n) {
      if (ts.isTaggedTemplateExpression(n) && n.tag.getText() === "tr") {
        const t = n.template;
        const key = ts.isTemplateExpression(t) ? t.templateSpans.reduce((a, s, i) => `${a}{${i}}${s.literal.text}`, t.head.text) : t.text;
        used.add(key);
        if (!dict.has(key)) complain(`${path.relative(ROOT, f)}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1} sans traduction : ${JSON.stringify(key)}`);
      }
      ts.forEachChild(n, visit);
    })(file);
  }
  for (const [k, v] of dict) {
    if (!used.has(k)) complain(`${dictFile} : inutilisé : ${JSON.stringify(k)}`);
    for (const s of slots(v)) if (!slots(k).has(s)) complain(`${dictFile} : ${s} n'existe pas dans ${JSON.stringify(k)}`);
  }
  console.log(`${src} : ${used.size} textes`);
}
process.exit(bad ? 1 : 0);
