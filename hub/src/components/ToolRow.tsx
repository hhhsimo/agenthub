import { useState } from "react";
import type { Message } from "../api/types";
import { toolIcon } from "../lib/activity";
import { changeOf, type ToolItem } from "../lib/thread";
import { Icon } from "./Icon";
import { tr } from "../lib/i18n";

function DiffBlock({ oldText, newText }: { oldText?: unknown; newText?: unknown }) {
  const o = String(oldText ?? "");
  const n = String(newText ?? "");
  return (
    <pre className="code diff">
      {o &&
        o.split("\n").map((l, i) => (
          <span key={"o" + i} className="del">
            {"- " + l + "\n"}
          </span>
        ))}
      {n &&
        n.split("\n").map((l, i) => (
          <span key={"n" + i} className="add">
            {"+ " + l + "\n"}
          </span>
        ))}
    </pre>
  );
}

function InputView({ m }: { m: Message }) {
  const t = m.tool!;
  const i = t.input ?? {};
  if (t.name === "Bash") return <pre className="code">{"$ " + String(i.command ?? "")}</pre>;
  if (t.name === "Edit") return <DiffBlock oldText={i.old_string} newText={i.new_string} />;
  if (t.name === "MultiEdit" && Array.isArray(i.edits))
    return (
      <>
        {(i.edits as { old_string?: string; new_string?: string }[]).map((e, k) => (
          <DiffBlock key={k} oldText={e.old_string} newText={e.new_string} />
        ))}
      </>
    );
  if (t.name === "Write") {
    const lines = String(i.content ?? "").split("\n");
    return (
      <pre className="code diff">
        {lines.slice(0, 60).map((l, k) => (
          <span key={k} className="add">
            {"+ " + l + "\n"}
          </span>
        ))}
        {lines.length > 60 ? tr`… ${lines.length - 60} lignes de plus\n` : ""}
      </pre>
    );
  }
  if (t.name === "Read") return null;
  return <pre className="code">{JSON.stringify(i, null, 2)}</pre>;
}

/**
 * Plusieurs appels d'outils d'affilée : un bloc replié « 4 actions · Lecture, Recherche, Modification ».
 * Pendant l'exécution, l'en-tête montre l'action en cours ; toucher → la liste détaillée.
 */
export function ToolGroup({ tools }: { tools: ToolItem[] }) {
  const [open, setOpen] = useState(false);
  const running = tools.find((t) => !t.result);
  const errors = tools.filter((t) => t.result?.toolResult?.isError).length;
  let add = 0;
  let del = 0;
  const files = new Set<string>();
  for (const t of tools) {
    const c = !t.result?.toolResult?.isError ? changeOf(t.use) : null;
    if (c) {
      add += c.add;
      del += c.del;
      files.add(c.path);
    }
  }
  const names = [...new Set(tools.map((t) => t.use.tool?.name ?? ""))];
  const icons = names.slice(0, 4);
  const label = running ? running.use.tool?.summary || running.use.tool?.name : `${tools.length} actions`;
  const sub = running
    ? `${tools.length} actions`
    : [files.size ? tr`${files.size} fichier${files.size > 1 ? "s" : ""} · +${add}${del ? ` −${del}` : ""}` : names.slice(0, 3).join(", "), errors ? tr`${errors} erreur${errors > 1 ? "s" : ""}` : ""]
        .filter(Boolean)
        .join(" · ");
  return (
    <div className={`tool tool-group${running ? " tool-running" : ""}${errors ? " has-error" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {running ? (
          <span className="spinner" />
        ) : (
          <span className="tool-icons" aria-hidden="true">
            {icons.map((n) => (
              <Icon key={n} name={toolIcon(n)} size={16} />
            ))}
          </span>
        )}
        <span className="tool-group-text">
          <span className="tool-summary">{label}</span>
          <span className={`tool-group-sub${errors ? " is-error" : ""}`}>{sub}</span>
        </span>
        <Icon name="chevron" size={16} className={`tool-chevron${open ? " rot180" : ""}`} />
      </button>
      {open && (
        <div className="tool-group-body">
          {tools.map((t) => (
            <ToolRow key={t.key} use={t.use} result={t.result} children={t.children} flat />
          ))}
        </div>
      )}
    </div>
  );
}

/** Une ligne compacte par appel d'outil ; toucher pour voir le détail. */
export function ToolRow({ use, result, children, flat = false }: { use: Message; result?: Message; children: Message[]; flat?: boolean }) {
  const [open, setOpen] = useState(false);
  const t = use.tool!;
  const r = result?.toolResult;
  const running = !result;
  const change = changeOf(use);
  const subSteps = children.filter((c) => c.kind === "tool_use").length;

  let detail = "";
  if (r?.isError) detail = tr`erreur`;
  else if (change) detail = change.created ? `+${change.add}` : `+${change.add} −${change.del}`;
  else if (r && t.name === "Read") {
    const n = r.content.split("\n").length;
    detail = tr`${n} ligne${n > 1 ? "s" : ""}`;
  }
  else if (subSteps) detail = tr`${subSteps} étape${subSteps > 1 ? "s" : ""}`;

  return (
    <div className={`tool${flat ? " tool-flat" : ""}${r?.isError ? " tool-error" : ""}${running ? " tool-running" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {running ? <span className="spinner" /> : <Icon name={r?.isError ? "error" : toolIcon(t.name)} size={18} />}
        <span className="tool-summary">{t.summary || t.name}</span>
        <span className="tool-detail">{running ? tr`en cours` : detail}</span>
        <Icon name="chevron" size={16} className={`tool-chevron${open ? " rot180" : ""}`} />
      </button>
      {open && (
        <div className="tool-body">
          <InputView m={use} />
          {children.length > 0 && (
            <div className="tool-children">
              {children
                .filter((c) => c.kind === "tool_use" || (c.kind === "text" && c.text))
                .map((c) =>
                  c.kind === "tool_use" ? (
                    <div key={c.id} className="tool-child">
                      <Icon name={toolIcon(c.tool?.name ?? "")} size={14} />
                      <span>{c.tool?.summary}</span>
                    </div>
                  ) : (
                    <div key={c.id} className="tool-child tool-child-text">
                      {c.text}
                    </div>
                  ),
                )}
            </div>
          )}
          {r && (
            <pre className={`code result${r.isError ? " is-error" : ""}`}>
              {r.content || tr`(vide)`}
              {r.truncated ? tr`\n… (tronqué)` : ""}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
