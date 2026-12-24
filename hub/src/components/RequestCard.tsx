import { useState } from "react";
import type { PendingRequest, Question } from "../api/types";
import { decide } from "../hub";
import { Icon } from "./Icon";
import { tr } from "../lib/i18n";

function PermissionBody({ r }: { r: PendingRequest }) {
  const i = r.input ?? {};
  if (r.toolName === "Bash") return <pre className="code">{"$ " + String(i.command ?? "")}</pre>;
  if (r.toolName === "Edit")
    return (
      <pre className="code diff">
        <span className="path">{String(i.file_path ?? "") + "\n"}</span>
        {String(i.old_string ?? "")
          .split("\n")
          .map((l, k) => (
            <span key={"o" + k} className="del">
              {"- " + l + "\n"}
            </span>
          ))}
        {String(i.new_string ?? "")
          .split("\n")
          .map((l, k) => (
            <span key={"n" + k} className="add">
              {"+ " + l + "\n"}
            </span>
          ))}
      </pre>
    );
  if (r.toolName === "Write")
    return (
      <pre className="code diff">
        <span className="path">{String(i.file_path ?? "") + "\n"}</span>
        {String(i.content ?? "")
          .split("\n")
          .slice(0, 40)
          .map((l, k) => (
            <span key={k} className="add">
              {"+ " + l + "\n"}
            </span>
          ))}
      </pre>
    );
  return <pre className="code">{JSON.stringify(i, null, 2)}</pre>;
}

function PermissionCard({ r }: { r: PendingRequest }) {
  const [busy, setBusy] = useState(false);
  const go = async (body: Parameters<typeof decide>[2]) => {
    setBusy(true);
    const ok = await decide(r.sessionId, r.requestId, body);
    if (!ok) setBusy(false);
  };
  return (
    <section className="request" aria-label={tr`Demande de permission`}>
      <div className="request-head">
        <Icon name="permission" size={20} />
        <span className="request-title">{r.title}</span>
      </div>
      {r.description && <p className="request-sub">{r.description}</p>}
      {r.decisionReason && <p className="request-sub">{r.decisionReason}</p>}
      {r.blockedPath && <p className="request-sub">{tr`Hors du dossier autorisé : ${r.blockedPath}`}</p>}
      <PermissionBody r={r} />
      <div className="request-actions">
        <button type="button" className="btn btn-outline btn-lg" disabled={busy} onClick={() => go({ decision: "deny" })}>
          {tr`Refuser`}
        </button>
        {r.canRemember && (
          <button type="button" className="btn btn-outline btn-lg" disabled={busy} onClick={() => go({ decision: "allow", remember: true })}>
            {r.toolName === "Chrome" ? tr`Toujours ce site` : tr`Toujours (cette session)`}
          </button>
        )}
        <button type="button" className="btn btn-accent btn-lg" disabled={busy} onClick={() => go({ decision: "allow" })}>
          {tr`Accepter`}
        </button>
      </div>
    </section>
  );
}

function QuestionBlock({ q, value, onChange }: { q: Question; value: string[]; onChange: (v: string[]) => void }) {
  const [other, setOther] = useState("");
  const [showOther, setShowOther] = useState(false);
  const toggle = (label: string) => {
    if (q.multiSelect) onChange(value.includes(label) ? value.filter((x) => x !== label) : [...value, label]);
    else onChange([label]);
  };
  return (
    <fieldset className="question">
      <legend className="question-text">{q.question}</legend>
      <div className="question-options">
        {q.options.map((o) => {
          const on = value.includes(o.label);
          return (
            <button key={o.label} type="button" className={`option${on ? " on" : ""}`} aria-pressed={on} onClick={() => toggle(o.label)}>
              <span className={`option-mark${q.multiSelect ? " multi" : ""}`} aria-hidden="true">
                {on && <Icon name="done" size={14} />}
              </span>
              <span className="option-text">
                <span className="option-label">{o.label}</span>
                {o.description && <span className="option-desc">{o.description}</span>}
              </span>
            </button>
          );
        })}
      </div>
      {showOther ? (
        <label className="question-other">
          <span>{tr`Autre réponse`}</span>
          <input
            type="text"
            value={other}
            autoFocus
            placeholder={tr`Écrire une réponse libre…`}
            onChange={(e) => {
              setOther(e.target.value);
              onChange(e.target.value.trim() ? [e.target.value.trim()] : []);
            }}
          />
        </label>
      ) : (
        <button type="button" className="question-other-btn" onClick={() => setShowOther(true)}>
          {tr`Autre réponse…`}
        </button>
      )}
    </fieldset>
  );
}

function QuestionCard({ r }: { r: PendingRequest }) {
  const qs = r.questions ?? [];
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const complete = qs.every((q) => (answers[q.question] ?? []).length > 0);
  const submit = async () => {
    setBusy(true);
    const payload: Record<string, string> = {};
    for (const q of qs) payload[q.question] = (answers[q.question] ?? []).join(", ");
    const ok = await decide(r.sessionId, r.requestId, { decision: "allow", answers: payload });
    if (!ok) setBusy(false);
  };
  return (
    <section className="request" aria-label={tr`Question de Claude`}>
      <div className="request-head">
        <Icon name="reply" size={20} />
        <span className="request-title">{tr`Claude te pose ${qs.length > 1 ? tr`des questions` : tr`une question`}`}</span>
      </div>
      {qs.map((q) => (
        <QuestionBlock key={q.question} q={q} value={answers[q.question] ?? []} onChange={(v) => setAnswers((a) => ({ ...a, [q.question]: v }))} />
      ))}
      <div className="request-actions">
        <button type="button" className="btn btn-outline btn-lg" disabled={busy} onClick={() => decide(r.sessionId, r.requestId, { decision: "deny" })}>
          {tr`Ne pas répondre`}
        </button>
        <button type="button" className="btn btn-accent btn-lg" disabled={busy || !complete} onClick={submit}>
          {tr`Répondre`}
        </button>
      </div>
    </section>
  );
}

export function RequestCard({ r }: { r: PendingRequest }) {
  return r.kind === "question" ? <QuestionCard r={r} /> : <PermissionCard r={r} />;
}
