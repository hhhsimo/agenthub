import { useEffect, useState } from "react";
import { useHub } from "../store";
import { contractAtLeast } from "../api/types";
import { currentSubscription, deviceLabel, disablePush, enablePush, pushSupport, refreshPushActive, testPush } from "../lib/push";
import { hostName } from "../lib/host";
import { tr } from "../lib/i18n";

/** Réglages › Notifications : push du Mac vers cet appareil quand une conversation attend une réponse (v0.8). */
export function PushSettings() {
  const settings = useHub((s) => s.settings);
  const server = useHub((s) => s.server);
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const support = pushSupport();
  const serverOk = contractAtLeast(server?.contractVersion, 8);
  const conn = { baseUrl: settings.baseUrl, token: settings.token };
  const where = deviceLabel() === "PC" ? tr`ce PC` : tr`cet ${deviceLabel()}`;

  useEffect(() => {
    void currentSubscription().then((s) => setOn(!!s && Notification.permission === "granted"));
  }, []);

  const run = async (fn: () => Promise<void>, ok: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ ok: true, text: ok });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message || String(e) });
    } finally {
      setOn(await refreshPushActive());
      setBusy(false);
    }
  };

  if (support === "dev") return <p className="hint">{tr`Notifications push : disponibles dans l'app construite (pas en mode développement).`}</p>;
  if (support === "ios-not-installed")
    return (
      <p className="hint">
        {tr`Pour recevoir les notifications sur l'iPhone : dans Safari, Partager › « Sur l'écran d'accueil », puis ouvre l'app depuis l'écran d'accueil et reviens ici.`}
      </p>
    );
  if (support === "unsupported") return <p className="hint">{tr`Ce navigateur ne gère pas les notifications push.`}</p>;
  if (!serverOk)
    return <p className="hint">{tr`Notifications push : le ${hostName()} ne les propose pas encore (contrat v${server?.contractVersion ?? "?"}, il faut v0.8).`}</p>;

  return (
    <>
      <p className="hint">
        {tr`Une notification sur ${where} quand un agent attend ta validation, te pose une question ou a fini et attend ta réponse — même app fermée. La toucher ouvre la conversation.`}
      </p>
      <div className="row-actions">
        {on ? (
          <>
            <button type="button" className="btn btn-outline" disabled={busy} onClick={() => run(() => testPush(conn), tr`Notification de test envoyée`)}>
              {tr`Envoyer un test`}
            </button>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => run(() => disablePush(conn), tr`Notifications coupées sur cet appareil`)}>
              {tr`Désactiver`}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-outline" disabled={busy || on === null} onClick={() => run(() => enablePush(conn), tr`Notifications activées`)}>
            {busy ? tr`Activation…` : tr`Activer les notifications sur ${where}`}
          </button>
        )}
      </div>
      {msg && <p className={`test-result ${msg.ok ? "ok" : "ko"}`}>{msg.text}</p>}
    </>
  );
}
