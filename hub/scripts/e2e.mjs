// Test de bout en bout contre le mock : node scripts/e2e.mjs
// Lancé par `npm run test:e2e` (scripts/run-e2e.mjs), ou à la main avec `npm run mock` et `npm run dev` ouverts. Utilise Chrome ou Edge installé (puppeteer-core).
import puppeteer from "puppeteer-core";
import { browserPath } from "./browser.mjs";

const URL = process.env.HUB_URL || "http://localhost:5173/";
const SHOT = process.env.SHOT_DIR;
const HOST = (process.env.MOCK_PLATFORM || "darwin") === "darwin" ? "Mac" : "PC"; // nom de la machine dans les textes

const browser = await puppeteer.launch({
  executablePath: browserPath(),
  headless: true,
  defaultViewport: { width: 1280, height: 800 },
  // faux micro (bip) sans demande d'autorisation
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
});
const page = await browser.newPage();
await page.evaluateOnNewDocument(() => localStorage.setItem("agent-hub.lang", "fr")); // les étapes cherchent les textes français
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("dialog", (d) => d.accept()); // confirmations (« Fermer … ? »)

let failed = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name} — ${e.message.split("\n")[0]}`);
    // de quoi comprendre un échec vu seulement sur une autre machine
    const line = /e2e\.mjs:(\d+)/.exec(e.stack ?? "")?.[1];
    const seen = await page.evaluate(() => `${location.hash} | ${document.querySelector("main, .main, #root")?.innerText ?? ""}`).catch((x) => x.message);
    console.log(`       ligne ${line ?? "?"} · page : ${seen.replace(/\s+/g, " ").slice(-1500)}`);
    if (SHOT) await page.screenshot({ path: `${SHOT}/fail-${failed}.png` });
  }
}
const clickText = async (selector, text) => {
  await page.waitForFunction(
    (s, t) => [...document.querySelectorAll(s)].some((el) => el.textContent.includes(t) && !el.disabled),
    { timeout: 8000 },
    selector,
    text,
  );
  await page.evaluate(
    (s, t) => [...document.querySelectorAll(s)].find((el) => el.textContent.includes(t) && !el.disabled).click(),
    selector,
    text,
  );
};
const waitText = (text, timeout = 10000) =>
  page.waitForFunction((t) => document.body.innerText.includes(t), { timeout }, text);
const waitNoSelector = (sel, timeout = 8000) => page.waitForFunction((s) => !document.querySelector(s), { timeout }, sel);

await page.goto(URL, { waitUntil: "networkidle0" });

await step("liste des agents chargée", async () => {
  await page.waitForFunction(() => document.querySelectorAll(".agent-row").length >= 5, { timeout: 8000 });
});

await step("icône d'activité de l'agent en cours = phrase « Exécute … »", async () => {
  await waitText("Exécute npm run test");
});

await step("permission : Accepter débloque l'agent", async () => {
  await clickText(".agent-row", "Ajouter la colonne users.plan");
  await page.waitForSelector(".request", { timeout: 8000 });
  await clickText(".request button", "Accepter");
  await waitNoSelector(".request");
  await waitText("Migration appliquée", 10000);
});

await step("le bandeau de permission disparaît quand plus rien n'attend", async () => {
  await waitNoSelector(".banner", 5000);
});

await step("question : choisir des options puis Répondre", async () => {
  await clickText(".agent-row", "Retry exponentiel");
  await page.waitForSelector(".question", { timeout: 8000 });
  await clickText(".option", "3");
  await clickText(".option", "5xx");
  await clickText(".option", "429");
  await clickText(".request button", "Répondre");
  await waitText("Compris, j'implémente ça.", 10000);
});

await step("envoyer un message (Entrée) et suivre le tour en direct", async () => {
  // « Corriger le build Vercel » n'a que Bash pré-autorisé : Edit passera par le hub
  await clickText(".agent-row", "Corriger le build Vercel");
  await page.waitForSelector("#composer");
  await page.type("#composer", "Ajoute une option de port");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".bubble")].some((b) => b.textContent.includes("Ajoute une option de port")), { timeout: 8000 });
  await page.waitForSelector(".request", { timeout: 15000 }); // Edit
  await clickText(".request button", "Toujours (cette session)");
  await waitText("Je commit ?", 20000);
  await page.waitForFunction(() => document.querySelector(".files-head")?.textContent.includes("1 fichier modifié"), { timeout: 5000 });
});

await step("réponse rapide « Commit » envoyée", async () => {
  await clickText(".chip", "Commit");
  await page.waitForFunction(() => [...document.querySelectorAll(".bubble")].some((b) => b.textContent.trim() === "Commit"), { timeout: 8000 });
});

await step("écran Mac : jauges, ports, capture, appli", async () => {
  await clickText(".tab", HOST);
  await page.waitForSelector(".meter", { timeout: 8000 });
  const meters = await page.$$eval(".meter-label", (x) => x.map((m) => m.textContent));
  if (meters.join(",") !== "CPU,Mémoire,GPU") throw new Error(`jauges : ${meters}`);
  await waitText(":3000", 5000);
  await page.waitForFunction(() => document.querySelector(".shot img")?.naturalWidth > 0, { timeout: 8000 });
  await page.select("#win-pick", "101");
  await page.waitForFunction(() => document.querySelector(".shot img")?.src, { timeout: 8000 });
  await clickText(".mac-app", "Visual Studio Code");
  await waitText(`Visual Studio Code ouvert sur le ${HOST}`, 5000);
});

await step("lanceur : onglet Projets, ouvrir dans VS Code", async () => {
  await clickText(".tab", "Projets");
  await clickText(".project", "api-server");
  await clickText(".launch-head button", "Ouvrir dans VS Code");
  await waitText(`Ouvert dans VS Code sur le ${HOST}`, 5000);
  await clickText(".tab", "Agents");
});

await step("nouvel agent puis Interrompre", async () => {
  await clickText(".sidebar-head button", "Nouvel agent");
  await clickText(".project", "docs-site");
  await page.type("#new-prompt", "Corrige les liens morts");
  const def = await page.$eval('[aria-label="Mode de permission"] [aria-checked="true"]', (x) => x.textContent);
  if (def.includes("Tout valider")) throw new Error(`mode par défaut trop manuel : ${def}`);
  await clickText(".segmented button", "Tout valider"); // ce test veut une demande de permission
  await clickText(".page-actions button", "Lancer l'agent");
  await page.waitForFunction(() => location.hash.startsWith("#/s/"), { timeout: 8000 });
  await page.waitForSelector(".request", { timeout: 15000 });
  await clickText(".conv-head button", "Interrompre");
  await waitText("Interrompu", 10000);
});

await step("refuser une permission", async () => {
  await page.type("#composer", "Recommence");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".request", { timeout: 15000 });
  await clickText(".request button", "Refuser");
  await waitText("je n'applique pas cette action", 10000);
});

await step("session tmux : étiquette terminal, pas de Fermer, envoi possible", async () => {
  await clickText(".agent-row", "Relecture du README");
  await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("terminal main:2.0"), { timeout: 8000 });
  await page.click('.conv-head [aria-label="Plus d\'actions"]');
  const items = await page.$$eval(".menu-item", (x) => x.map((i) => i.textContent));
  const v7menu = Number(String(await page.evaluate(() => window.__hub.get().server?.contractVersion)).split(".")[1]) >= 7;
  if (items.some((t) => (!v7menu && t.includes("Fermer")) || t.includes("Modifs auto"))) throw new Error(`menu tmux : ${items.join(" / ")}`);
  if (v7menu && !items.some((t) => t.includes("Fermer"))) throw new Error(`v0.7 : Fermer absent du menu tmux : ${items.join(" / ")}`);
  await page.keyboard.press("Escape");
  await page.type("#composer", "Oui ajoute-les");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => [...document.querySelectorAll(".bubble")].some((b) => b.textContent.includes("Oui ajoute-les")), { timeout: 8000 });
});

await step("menu « … » : passer en « Plan » (PATCH v0.3)", async () => {
  await clickText(".agent-row", "Serveur WebSocket");
  await page.click('.conv-head [aria-label="Plus d\'actions"]');
  await clickText(".menu-item", "Plan");
  await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("Plan"), { timeout: 5000 });
  await waitText("Mode de permission : plan", 5000);
});

await step("sessions de plus de 7 jours : masquées puis affichées", async () => {
  if ((await page.content()).includes("Première version du scraper")) throw new Error("ancienne session visible par défaut");
  await clickText(".done-toggle", "Terminés");
  await clickText(".done-toggle", "plus de 7 jours");
  await waitText("Première version du scraper", 5000);
});

// ---------- v0.5 : terminal ----------
await step(`v0.5 session Terminal : lecture seule, pas de saisie, Voir sur le ${HOST}`, async () => {
  await clickText(".agent-row", "Navigation de l'app");
  await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("lecture seule"), { timeout: 8000 });
  if (await page.$("#composer")) throw new Error("champ de saisie présent sur une session Terminal");
  if ((await page.$$eval(".conv-head button", (x) => x.map((b) => b.textContent))).some((t) => t.includes("Interrompre"))) throw new Error("Interrompre proposé");
  await clickText(".composer button", `Voir sur le ${HOST}`);
  await waitText(`Session affichée sur le ${HOST}`, 5000);
});

await step("v0.5 lanceur : « Dans un terminal » → session tmux du hub, fermable", async () => {
  await clickText(".sidebar-head button", "Nouvel agent");
  await clickText(".project", "landing-v2");
  await page.type("#new-prompt", "Vérifie le build");
  const def = await page.$eval('[aria-label="Mode de permission"] [aria-checked="true"]', (x) => x.textContent);
  if (!def.includes("Auto")) throw new Error(`mode par défaut en v0.5 : ${def}`);
  await clickText(".segmented button", "Dans un terminal");
  await clickText(".page-actions button", "Lancer l'agent");
  await page.waitForFunction(() => location.hash.startsWith("#/s/tmux-"), { timeout: 8000 });
  await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("terminal hub-landing-v2"), { timeout: 5000 });
  await page.click('.conv-head [aria-label="Plus d\'actions"]');
  const items = await page.$$eval(".menu-item", (x) => x.map((i) => i.textContent));
  if (!items.some((t) => t.includes("Fermer")) || !items.some((t) => t.includes(`Voir sur le ${HOST}`))) throw new Error(`menu : ${items.join(" / ")}`);
  await page.keyboard.press("Escape");
});

await step("v0.5 reprendre une session terminée dans un terminal", async () => {
  await clickText(".agent-row", "Mettre à jour le README");
  await page.waitForFunction(() => document.querySelector(".conv-title")?.textContent.includes("Mettre à jour le README"), { timeout: 5000 });
  const oldHash = await page.evaluate(() => location.hash);
  await page.click('.conv-head [aria-label="Plus d\'actions"]');
  await clickText(".menu-item", "Reprendre dans un terminal");
  await page.waitForFunction((h) => location.hash.startsWith("#/s/tmux-") && location.hash !== h, { timeout: 8000 }, oldHash);
  await waitText(`Reprise dans un terminal sur le ${HOST}`, 5000);
  await waitText("README mis à jour", 5000); // historique de la conversation reprise
});

// ---------- liste des agents : au repos, titres ----------
await step("agents : « Au repos » replié, « Fermer tout » ferme les sessions inactives", async () => {
  await clickText(".tab", "Agents");
  if (await page.evaluate(() => [...document.querySelectorAll(".agent-row")].some((r) => r.textContent.includes("Ancienne piste scraper"))))
    throw new Error("session inactive visible en haut");
  await clickText(".done-toggle", "Au repos");
  await page.waitForFunction(() => [...document.querySelectorAll(".agent-row")].some((r) => r.textContent.includes("Ancienne piste scraper")), { timeout: 3000 });
  await clickText(".done-row button", "Fermer");
  await page.waitForFunction(() => !document.body.innerText.includes("Au repos"), { timeout: 5000 });
});

// ---------- projets ----------
const contract = await page.evaluate(() => window.__hub.get().server?.contractVersion);
const v6 = Number(String(contract).split(".")[1]) >= 6;
const v7 = Number(String(contract).split(".")[1]) >= 7;

await step("projets : épingler un projet le met en haut", async () => {
  await clickText(".tab", "Projets");
  await clickText(".project", "scraper");
  await clickText(".launch-head button", "Épingler");
  await page.waitForFunction(() => {
    const first = document.querySelector(".proj-section");
    return first?.textContent === "Épinglés" && first.nextElementSibling?.textContent.includes("scraper");
  }, { timeout: 3000 });
  await clickText(".launch-head button", "Épinglé"); // désépingler : état initial pour la suite
  await clickText(".tab", "Agents");
});

if (v7) {
  await step("v0.7 tmux : onglet Terminal (écran + touches), puis retour au fil", async () => {
    await clickText(".agent-row", "Relecture du README");
    await clickText(".view-switch button", "Terminal");
    await page.waitForFunction(() => document.querySelector(".term-screen")?.textContent.includes("Claude Code (mock)"), { timeout: 5000 });
    await clickText(".term-key", "Entrée");
    await page.waitForFunction(() => document.querySelector(".term-screen")?.textContent.includes("touches reçues : Enter"), { timeout: 5000 });
    await clickText(".view-switch button", "Fil");
    await page.waitForSelector(".bubble", { timeout: 3000 });
  });

  await step("v0.7 image jointe : aperçu, envoi, « 1 image jointe » dans le fil", async () => {
    await clickText(".agent-row", "Serveur WebSocket");
    const input = await page.waitForSelector('.composer input[type="file"]', { timeout: 3000 });
    await input.uploadFile(new globalThis.URL("../public/icon.svg", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    await page.waitForSelector(".attach img", { timeout: 5000 });
    await page.type("#composer", "Voici la capture");
    await page.keyboard.press("Enter");
    // v0.9 : vignette sous la bulle (servie par GET /api/files) ; avant : mention « 1 image jointe »
    const v9 = Number(String(contract).split(".")[1]) >= 9;
    await page.waitForFunction(
      (v9) =>
        [...document.querySelectorAll(".msg-user")].some(
          (u) => u.querySelector(".bubble")?.textContent.includes("Voici la capture") && (v9 ? !!u.querySelector(".img-thumb img") : u.textContent.includes("1 image jointe")),
        ),
      { timeout: 8000 },
      v9,
    );
    // l'aperçu se vide à la réponse du POST, qui peut arriver juste après la bulle (WebSocket)
    await waitNoSelector(".attach img", 3000).catch(() => {
      throw new Error("aperçu resté après l'envoi");
    });
  });
}

await step("projets : recherche, sections, bouton « Claude » par ligne", async () => {
  await clickText(".tab", "Projets");
  await page.waitForSelector(".proj-row");
  const sections = await page.$$eval(".proj-section", (x) => x.map((s) => s.textContent));
  if (!sections.length) throw new Error("aucune section");
  await page.type(".proj-search input", "docs");
  await page.waitForFunction(() => document.querySelectorAll(".proj-row").length === 1, { timeout: 3000 });
  if (!v6) {
    // v0.5 : « Claude » ouvre le détail, « Dans un terminal » choisi, curseur dans le prompt
    await clickText(".project-go", "Claude");
    await page.waitForSelector("#new-prompt", { timeout: 3000 });
    const where = await page.$$eval('.segmented [aria-checked="true"]', (x) => x.map((b) => b.textContent).join(" | "));
    if (!where.includes("Dans un terminal")) throw new Error(`choix : ${where}`);
    if (!(await page.evaluate(() => document.activeElement?.id === "new-prompt"))) throw new Error("le prompt n'a pas le focus");
  }
  await page.click(".proj-search input", { clickCount: 3 });
  await page.keyboard.press("Backspace");
  await page.waitForFunction(() => document.querySelectorAll(".proj-row").length > 1, { timeout: 3000 });
});

if (v6) {
  await step("v0.6 projets : tout l'historique Claude Code, classé par date, recherche par chemin", async () => {
    await page.waitForFunction(() => [...document.querySelectorAll(".proj-row")].some((r) => r.textContent.includes("price-alerts") && r.textContent.includes("pas de git")), { timeout: 3000 });
    const sections = await page.$$eval(".proj-section", (x) => x.map((s) => s.textContent));
    for (const t of ["Cette semaine", "Ce mois-ci", "Plus ancien", "Dossiers introuvables"])
      if (!sections.includes(t)) throw new Error(`section « ${t} » absente : ${sections.join(" / ")}`);
    await page.type(".proj-search input", "clients");
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll(".proj-row")].map((r) => r.textContent);
      return rows.length === 2 && rows.every((t) => /~[\\/]Documents[\\/]clients/.test(t));
    }, { timeout: 3000 });
    await page.click(".proj-search input", { clickCount: 3 });
    await page.keyboard.press("Backspace");
  });

  await step("v0.6 projets : « Claude » en un toucher", async () => {
    await page.evaluate(() => [...document.querySelectorAll(".proj-row")].find((r) => r.textContent.includes("price-alerts")).querySelector(".project-go").click());
    await page.waitForFunction(() => location.hash.startsWith("#/s/tmux-"), { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector(".conv-title")?.textContent.includes("Claude · price-alerts"), { timeout: 5000 });
  });

  await step("v0.6 projets : conversations passées → Reprendre dans un terminal", async () => {
    await clickText(".tab", "Projets");
    await clickText(".project", "api-server");
    await page.waitForFunction(() => document.querySelector(".conv-item")?.textContent.includes("Migration Postgres 16"), { timeout: 5000 });
    await clickText(".conv-item", "Migration Postgres 16");
    await page.waitForFunction(() => document.querySelector(".conv-title")?.textContent.includes("Migration Postgres 16"), { timeout: 8000 });
    await waitText(`Reprise dans un terminal sur le ${HOST}`, 5000);
    await clickText(".tab", "Agents");
  });
} else {
  await clickText(".tab", "Agents");
}

const hold = async (selector, ms) => {
  const box = await (await page.waitForSelector(selector, { visible: true })).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await new Promise((r) => setTimeout(r, ms));
  await page.mouse.up();
};

await step("dictée : appui trop court → consigne, rien n'est ouvert", async () => {
  await hold(".voice-big", 120);
  await waitText("aintiens le bouton", 5000);
  if (await page.$(".sheet")) throw new Error("le panneau s'est ouvert");
});

await step("dictée : maintenir → relecture modifiable → choisir l'agent → envoyer", async () => {
  await clickText(".agent-row", "Serveur WebSocket");
  await hold(".voice-big", 1500);
  await page.waitForSelector("#voice-text", { timeout: 10000 });
  const pre = await page.$eval(".target.on .target-title", (x) => x.textContent);
  if (!pre.includes("Serveur WebSocket")) throw new Error(`agent présélectionné : ${pre}`);
  // jamais d'envoi automatique : la conversation n'a pas reçu le texte
  const leaked = await page.evaluate(() => [...document.querySelectorAll(".bubble")].some((b) => b.textContent.includes("transcription factice")));
  if (leaked) throw new Error("texte envoyé sans validation");
  await page.click("#voice-text", { clickCount: 3 });
  await page.type("#voice-text", "Texte dicté puis corrigé");
  // la session terminal attend une validation (étape tmux) : elle doit être désactivée comme cible
  await page.waitForFunction(
    () => Object.values(window.__hub.get().sessions).some((s) => s.source === "tmux" && s.status === "waiting_permission"),
    { timeout: 15000 },
  );
  const tmuxDisabled = await page.evaluate(() => [...document.querySelectorAll(".target")].find((t) => t.textContent.includes("Relecture du README"))?.disabled);
  if (!tmuxDisabled) throw new Error("la session terminal occupée reste sélectionnable");
  await clickText(".target", "Corriger le build Vercel");
  await clickText(".sheet-send", "Envoyer à");
  await page.waitForFunction(() => [...document.querySelectorAll(".bubble")].some((b) => b.textContent.includes("Texte dicté puis corrigé")), { timeout: 8000 });
  const title = await page.$eval(".conv-title", (x) => x.textContent);
  if (!title.includes("Corriger le build Vercel")) throw new Error(`mauvaise conversation : ${title}`);
});

await step("dictée vers « Nouvel agent » : prompt prérempli", async () => {
  await hold(".composer .voice-btn", 1200);
  await page.waitForSelector("#voice-text", { timeout: 10000 });
  await clickText(".target", "Nouvel agent");
  await clickText(".sheet-send", "Créer un agent");
  await waitText("Texte dicté prêt", 5000);
  await clickText(".project", "docs-site");
  await page.waitForSelector("#new-prompt", { timeout: 5000 });
  const v = await page.$eval("#new-prompt", (x) => x.value);
  if (!v.includes("transcription factice")) throw new Error(`prompt : ${v}`);
  await clickText(".page-head button", "");
});

if (Number(String(contract).split(".")[1]) >= 9) {
  await step("v0.9 limites Claude : barre dans la liste, détail sur la page Mac", async () => {
    await page.waitForFunction(() => document.querySelector(".usage-strip")?.textContent.includes("Session (5 h)"), { timeout: 5000 });
    await page.click(".usage-strip");
    await waitText("Semaine · Opus", 5000);
    await waitText("remise à zéro", 3000);
    await waitText("À ce rythme, pleine vers", 3000);
    await clickText(".tab", "Agents");
  });

  await step("v0.9 Hermes : lancer sur un modèle local, badge et contexte", async () => {
    await clickText(".tab", "Projets");
    await clickText(".project", "docs-site");
    await clickText(".segmented button", "Hermes · LM Studio");
    await page.waitForSelector("#hermes-model", { timeout: 3000 });
    if (await page.evaluate(() => document.body.innerText.includes("Dans un terminal"))) throw new Error("choix du terminal proposé pour Hermes");
    await page.select("#hermes-model", "google/gemma-4-12b");
    // préchauffage lancé dès le choix du modèle, puis « Prêt » quand le cache est chaud
    await waitText("Préchauffage en cours", 4000);
    await waitText("Prêt : le modèle répondra vite", 12000);
    // v0.10 : niveaux de réflexion du modèle
    if (Number(String(contract).split(".")[1]) >= 10) await clickText('[aria-label="Réflexion"] button', "Élevée");
    await page.type("#new-prompt", "Résume le README");
    await clickText(".page-actions button", "Lancer l'agent");
    await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("Hermes · gemma-4-12b"), { timeout: 8000 });
    await waitText("Je commit ?", 20000);
    await page.waitForFunction(() => /contexte \d+ %/.test(document.querySelector(".conv-meta")?.textContent ?? ""), { timeout: 5000 });
    const s = await page.evaluate(() => Object.values(window.__hub.get().sessions).find((x) => x.engine === "hermes"));
    if (s.permissionMode !== "bypassPermissions") throw new Error(`mode ${s.permissionMode}`);
  });

  await step("v0.17 Gemini : lancer dans un terminal, badge, pas de réglage Claude", async () => {
    await clickText(".tab", "Projets");
    await clickText(".project", "docs-site");
    await clickText(".segmented button", "Gemini · Antigravity");
    await page.waitForSelector("#cli-model", { timeout: 3000 });
    if (await page.$("#claude-model")) throw new Error("modèles Claude proposés pour Gemini");
    if (await page.evaluate(() => document.body.innerText.includes("Dans un terminal"))) throw new Error("choix du lieu proposé pour Gemini");
    await page.select("#cli-model", "gemini-helium-low");
    await page.type("#new-prompt", "Relis le README");
    await clickText(".page-actions button", "Lancer l'agent");
    await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("Gemini · helium-low"), { timeout: 8000 });
    const s = await page.evaluate(() => Object.values(window.__hub.get().sessions).find((x) => x.engine === "gemini"));
    if (s.source !== "tmux" || s.permissionMode !== "auto") throw new Error(`${s.source} ${s.permissionMode}`);
  });

  await step("v0.17 Codex : modèle, effort, badge ; projet déjà utilisé avec Codex", async () => {
    await clickText(".tab", "Projets");
    await page.waitForFunction(() => /Codex/.test([...document.querySelectorAll(".project")].find((x) => x.textContent.includes("docs-site"))?.textContent ?? ""), { timeout: 4000 });
    await clickText(".project", "docs-site");
    await clickText(".segmented button", "Codex · ChatGPT");
    await page.waitForSelector("#cli-model", { timeout: 3000 });
    await page.select("#cli-model", "gpt-6-sol");
    await clickText('[aria-label="Effort"] button', "Élevé");
    await page.type("#new-prompt", "Relis les tests");
    await clickText(".page-actions button", "Lancer l'agent");
    await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("Codex · gpt-6-sol"), { timeout: 8000 });
    const s = await page.evaluate(() => Object.values(window.__hub.get().sessions).find((x) => x.engine === "codex"));
    if (s.source !== "tmux" || s.effort !== "high") throw new Error(`${s.source} ${s.effort}`);
  });

  if (Number(String(contract).split(".")[1]) >= 17)
    await step("v0.17 menu « … » : Continuer avec Claude, Gemini, Codex", async () => {
      const current = () => page.evaluate(() => window.__hub.get().sessions[location.hash.split("/").pop()]);
      const idle = () => page.waitForFunction(() => window.__hub.get().sessions[location.hash.split("/").pop()]?.status === "waiting_input", { timeout: 30000 });
      for (const [label, engine] of [["Continuer avec Claude", "claude"], ["Continuer avec Gemini", "gemini"], ["Continuer avec Codex", "codex"]]) {
        await idle();
        const before = await current();
        await page.click('[aria-label="Plus d\'actions"]');
        if (await page.evaluate((e) => document.querySelector(".menu").innerText.includes(`Continuer avec ${e}…`), { claude: "Claude", gemini: "Gemini", codex: "Codex" }[before.engine ?? "claude"])) throw new Error("propose l'IA déjà utilisée");
        await clickText(".menu-item", label);
        await page.waitForFunction((id) => location.hash.split("/").pop() !== id, { timeout: 8000 }, before.id);
        const s = await current();
        if ((s.engine ?? "claude") !== engine || !s.title.startsWith("Suite · ")) throw new Error(`${s.engine} ${s.title}`);
      }
    });

  await step("v0.9 images de l'agent : vignettes, visionneuse, image suivante", async () => {
    await page.evaluate(() => {
      navigator.canShare = () => true;
      navigator.share = async ({ files }) => {
        window.__shared = { active: navigator.userActivation?.isActive ?? true, name: files[0].name, size: files[0].size, type: files[0].type };
      };
    });
    await page.type("#composer", "Fais une capture d'image");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => [...document.querySelectorAll(".img-thumb img")].filter((i) => i.complete && i.naturalWidth > 0).length >= 3, { timeout: 15000 });
    // capture seule (groupe d'actions) : la visionneuse ne montre que cette image, sans « 1/N »
    await page.click(".img-thumb");
    await page.waitForFunction(() => document.querySelector(".viewer-img")?.naturalWidth > 0, { timeout: 5000 });
    if (await page.evaluate(() => /\d\/\d/.test(document.querySelector(".viewer-name")?.textContent ?? ""))) throw new Error("défile dans toute la conversation");
    // « Enregistrer » : fichier préparé à l'avance, share() appelé dans le geste (sinon iOS refuse : NotAllowedError)
    await page.waitForSelector(".viewer-save.btn-primary", { timeout: 5000 });
    await page.click(".viewer-save");
    const shared = await page.waitForFunction(() => window.__shared, { timeout: 2000 }).then((h) => h.jsonValue());
    if (!shared.active || !shared.size || !shared.type.startsWith("image/")) throw new Error(`partage ${JSON.stringify(shared)}`);
    await page.keyboard.press("Escape");
    await waitNoSelector(".viewer", 2000);
    // message avec 2 images : on passe de l'une à l'autre, et seulement entre elles
    await page.evaluate(() => [...document.querySelectorAll(".img-row")].find((r) => r.querySelectorAll(".img-thumb").length === 2).querySelector(".img-thumb").click());
    await page.waitForFunction(() => document.querySelector(".viewer-img")?.naturalWidth > 0, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector(".viewer-name")?.textContent.includes("1/2"), { timeout: 2000 });
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector(".viewer-name")?.textContent.includes("logo.png · 2/2"), { timeout: 2000 });
    await page.keyboard.press("Escape");
    await waitNoSelector(".viewer", 2000);
  });

  await step("v0.9 Claude : modèle + effort au lancement, puis changer l'effort depuis le menu", async () => {
    await clickText(".tab", "Projets");
    await clickText(".project", "scraper");
    await page.waitForSelector("#claude-model", { timeout: 3000 });
    await page.select("#claude-model", "sonnet");
    await page.waitForFunction(() => document.querySelectorAll('[aria-label="Effort"] button').length === 3, { timeout: 2000 });
    await clickText('[aria-label="Effort"] button', "Élevé");
    await page.type("#new-prompt", "Ajoute un test");
    await clickText(".page-actions button", "Lancer l'agent");
    await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("effort élevé"), { timeout: 8000 });
    const s = await page.evaluate(() => Object.values(window.__hub.get().sessions).find((x) => x.title.includes("Ajoute un test")));
    if (s.model !== "sonnet") throw new Error(`modèle ${s.model}`);
    await page.click('.conv-head [aria-label="Plus d\'actions"]');
    await page.select('.menu select[aria-label="Effort"]', "low");
    await page.waitForFunction(() => document.querySelector(".conv-meta")?.textContent.includes("effort bas"), { timeout: 5000 });
    await waitText("Effort : low", 3000);
  });
}

await step("écran étroit (tablette portrait) : liste puis conversation", async () => {
  await page.setViewport({ width: 600, height: 900 });
  await page.goto(URL + "#/", { waitUntil: "networkidle0" });
  await page.waitForSelector(".agent-row", { visible: true });
  await clickText(".agent-row", "Serveur WebSocket");
  await page.waitForSelector(".back-btn", { visible: true });
  const sidebarHidden = await page.evaluate(() => getComputedStyle(document.querySelector(".sidebar")).display === "none");
  if (!sidebarHidden) throw new Error("la liste reste visible");
});

if (Number(String(contract).split(".")[1]) >= 11) {
  await step("v0.11 modèles locaux : RAM, éjecter puis recharger un modèle", async () => {
    await page.goto(URL + "#/mac", { waitUntil: "networkidle0" });
    await waitText("Modèles locaux (LM Studio)", 5000);
    await waitText("modèles chargés", 8000);
    const row = () => page.evaluate(() => [...document.querySelectorAll(".lm-row")].find((r) => r.textContent.includes("Qwen3.8 27B"))?.textContent ?? "");
    if (!(await row()).includes("Éjecter")) throw new Error("Qwen pas listé comme chargé");
    await page.evaluate(() => [...document.querySelectorAll(".lm-row")].find((r) => r.textContent.includes("Qwen3.8 27B")).querySelector("button").click());
    await page.waitForFunction(() => ![...document.querySelectorAll(".lm-row")].some((r) => r.textContent.includes("Qwen3.8 27B") && r.textContent.includes("Éjecter")), { timeout: 5000 });
    await clickText(".opts-toggle", "Charger un modèle");
    await page.waitForFunction(() => [...document.querySelectorAll(".lm-row")].some((r) => r.textContent.includes("Qwen3.8 27B") && r.textContent.includes("Charger")), { timeout: 8000 });
    const v13 = Number(String(contract).split(".")[1]) >= 13;
    if (v13) {
      // v0.13 : contexte maximal affiché, choix de la taille avant de charger
      if (!(await row()).includes("jusqu'à 256k")) throw new Error("contexte maximal non affiché : " + (await row()));
      await page.select(".lm-ctx select", "65536");
    }
    await page.evaluate(() => [...document.querySelectorAll(".lm-row")].find((r) => r.textContent.includes("Qwen3.8 27B") && r.textContent.includes("Charger")).querySelector("button").click());
    await page.waitForFunction(() => [...document.querySelectorAll(".lm-row")].some((r) => r.textContent.includes("Qwen3.8 27B") && r.textContent.includes("Éjecter")), { timeout: 8000 });
    if (v13 && !(await row()).includes("contexte 64k")) throw new Error("contexte choisi non appliqué : " + (await row()));
  });
}

await step("téléphone : onglets en bas, saisie en pastille, glisser depuis le bord pour revenir", async () => {
  await page.setViewport({ width: 393, height: 852, isMobile: true, hasTouch: true });
  await page.goto(URL + "#/", { waitUntil: "networkidle0" });
  await page.waitForSelector(".sidebar .phone-tabs", { visible: true, timeout: 5000 });
  if (await page.evaluate(() => getComputedStyle(document.querySelector(".sidebar-nav")).display !== "none")) throw new Error("ancienne barre du bas visible");
  await clickText(".agent-row", "Serveur WebSocket");
  await page.waitForSelector(".composer-box", { visible: true, timeout: 5000 });
  if (await page.evaluate(() => getComputedStyle(document.querySelector(".meta-extra")).display !== "none")) throw new Error("en-tête trop chargé");
  await page.touchscreen.touchStart(6, 400);
  for (let x = 30; x <= 300; x += 30) await page.touchscreen.touchMove(x, 404);
  await page.touchscreen.touchEnd();
  await page.waitForFunction(() => location.hash === "#/" || location.hash === "", { timeout: 3000 });
});

if (SHOT) await page.screenshot({ path: `${SHOT}/e2e-end.png` });
await browser.close();
if (errors.length) console.log("Erreurs navigateur :\n  " + errors.join("\n  "));
console.log(failed ? `${failed} étape(s) en échec` : "Tout est passé");
process.exit(failed ? 1 : 0);
