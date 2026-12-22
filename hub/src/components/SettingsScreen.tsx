import { useState } from "react";
import { useHub } from "../store";
import { applySettings, testConnection } from "../hub";
import { MOCK_SETTINGS, normalizeBaseUrl, servedByMacOrigin } from "../settings";

const sameOrigin = servedByMacOrigin();
import { backToChat } from "../router";
import { Icon } from "./Icon";
import { useFixedHead } from "../lib/fixedHead";
import { ApiError } from "../api/client";
import { buildLabel } from "../lib/update";
import { contractAtLeast } from "../api/types";
import { PushSettings } from "./PushSettings";
import { Wordmark } from "./Wordmark";
import { hostName } from "../lib/host";
import { langChoice, setLang, tr, type Lang } from "../lib/i18n";

export function SettingsScreen() {
  const pageHeadRef = useFixedHead<HTMLElement>();
  const settings = useHub((s) => s.settings);
  const server = useHub((s) => s.server);
  const conn = useHub((s) => s.conn);
  const [baseUrl, setBaseUrl] = useState(settings.baseUrl);
  const [token, setToken] = useState(settings.token);
  const [rd, setRd] = useState(settings.remoteDesktopUrl);
  const [quick, setQuick] = useState(settings.quickReplies.join("\n"));
  const [sound, setSound] = useState(settings.sound);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const configured = !!settings.baseUrl && !!settings.token;
  const [notif, setNotif] = useState(typeof Notification !== "undefined" ? Notification.permission : "denied");

  const save = () => {
    applySettings({
      ...settings, // garde ce qui ne se règle pas ici (projets épinglés…)
      baseUrl: normalizeBaseUrl(baseUrl),
      token: token.trim(),
      remoteDesktopUrl: rd.trim(),
      quickReplies: quick
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
      sound,
    });
    backToChat();
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      setTest({ ok: true, text: await testConnection(normalizeBaseUrl(baseUrl), token.trim()) });
    } catch (e) {
      const msg = e instanceof ApiError ? (e.code === "unauthorized" ? tr`Token refusé par le ${hostName()}` : e.message) : String(e);
      setTest({ ok: false, text: msg });
    } finally {
      setTesting(false);
    }
  };

  return (
    <section className="page has-fixed-head">
      <header className="page-head fixed-head" ref={pageHeadRef}>
        <button type="button" className="icon-btn" aria-label={tr`Retour`} onClick={backToChat}>
          <Icon name="back" />
        </button>
        <h2 className="page-title">{tr`Réglages`}</h2>
      </header>
      <div className="page-body">
        {/* en premier : ce qu'on vient régler le plus souvent depuis le téléphone */}
        {configured && (
          <>
            <h3 className="section-title">{tr`Notifications et son`}</h3>
            <PushSettings />
            {notif !== "granted" && typeof Notification !== "undefined" && !contractAtLeast(server?.contractVersion, 8) && (
              <button type="button" className="btn btn-outline" onClick={() => Notification.requestPermission().then(setNotif)}>
                {tr`Activer les notifications`}
              </button>
            )}
            <label className="switch">
              <input
                type="checkbox"
                checked={sound}
                onChange={(e) => {
                  // appliqué tout de suite (pas besoin d'« Enregistrer » pour un interrupteur)
                  setSound(e.target.checked);
                  applySettings({ ...settings, sound: e.target.checked });
                }}
              />
              <span>{tr`Son quand un agent attend une validation ou une réponse (app ouverte)`}</span>
            </label>
          </>
        )}

        <h3 className="section-title">{tr`Connexion au ${hostName()}`}</h3>
        <label className="label" htmlFor="set-url">
          {tr`Adresse du ${hostName()}`}
        </label>
        <input
          id="set-url"
          className="field"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder={tr`100.64.0.2:8787 ou mon-mac.tailnet.ts.net`}
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
        <label className="label" htmlFor="set-token">
          Token
        </label>
        <input
          id="set-token"
          className="field"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={tr`npm run link, sur la machine du serveur, l'affiche`}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <div className="row-actions">
          <button type="button" className="btn btn-outline" onClick={runTest} disabled={testing || !baseUrl || !token}>
            {testing ? "Test…" : tr`Tester la connexion`}
          </button>
          {import.meta.env.DEV && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setBaseUrl(MOCK_SETTINGS.baseUrl);
                setToken(MOCK_SETTINGS.token);
              }}
            >
              {tr`Utiliser le mock local`}
            </button>
          )}
        </div>
        {sameOrigin && baseUrl === sameOrigin && <p className="hint">{tr`Adresse trouvée automatiquement (l'app est servie par le ${hostName()}). Il ne reste que le token.`}</p>}
        {test && <p className={`test-result ${test.ok ? "ok" : "ko"}`}>{test.text}</p>}
        <p className="hint">
          {tr`État : ${conn === "connected" ? tr`connecté${server ? tr` · serveur ${server.serverVersion} · contrat v${server.contractVersion}` : ""}` : conn}`}
        </p>

        <h3 className="section-title">{tr`Bouton « Ouvrir le ${hostName()} »`}</h3>
        <label className="label" htmlFor="set-rd">
          {tr`Lien ou protocole du bureau à distance`}
        </label>
        <input
          id="set-rd"
          className="field"
          autoComplete="off"
          spellCheck={false}
          placeholder={tr`vide = rustdesk://<ip du ${hostName()}>  ·  ou vnc://…, parsec://…`}
          value={rd}
          onChange={(e) => setRd(e.target.value)}
        />

        <h3 className="section-title">{tr`Langue`}</h3>
        <label className="sr-only" htmlFor="set-lang">
          {tr`Langue`}
        </label>
        <select id="set-lang" className="field" value={langChoice} onChange={(e) => setLang(e.target.value as Lang | "auto")}>
          <option value="auto">{tr`Celle du navigateur`}</option>
          <option value="en">English</option>
          <option value="fr">Français</option>
        </select>

        <h3 className="section-title">{tr`Réponses rapides`}</h3>
        <label className="label" htmlFor="set-quick">
          {tr`Une par ligne`}
        </label>
        <textarea id="set-quick" className="field field-area" rows={5} value={quick} onChange={(e) => setQuick(e.target.value)} />

        <div className="page-actions">
          <button type="button" className="btn btn-primary btn-lg" onClick={save}>
            {tr`Enregistrer`}
          </button>
        </div>
        <p className="hint">{tr`Ces réglages restent sur cet appareil (stockage local du navigateur) et ne sont jamais envoyés ailleurs que vers ton ${hostName()}.`}</p>
        <Wordmark />
        <p className="hint">{tr`Version de l'app : ${buildLabel()} · se met à jour toute seule.`}</p>
      </div>
    </section>
  );
}
