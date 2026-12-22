"""
agent-hub — lance `hermes acp` avec une liste d'outils allégée (prompt plus court → modèle local plus rapide).

Lancé par le serveur avec le python du venv de Hermes :
  ~/.hermes/hermes-agent/venv/bin/python scripts/hermes-acp-lite.py [--accept-hooks]

Hermes impose en ACP le bundle "hermes-acp" (29 outils, ~46 Ko de schémas, ~11 000 tokens à chaque nouvelle
conversation) et ignore `agent.disabled_toolsets`. On retire ici, sans toucher à l'installation de Hermes,
les outils les plus lourds et les moins utiles pour un agent de code local.
AGENT_HUB_HERMES_DROP (liste séparée par des virgules) remplace la liste par défaut ; "none" garde tout.
"""

import os
import re
import sys

DEFAULT_DROP = [
    "delegate_task",     # sous-agents (7,8 Ko) : relance le modèle local, très lent
    "session_search",    # recherche dans l'historique Hermes (5,9 Ko)
    "skill_manage",      # créer/modifier des skills (4,1 Ko)
    "execute_code",      # bac à sable Python (2,4 Ko) : terminal suffit
    "browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_scroll",
    "browser_back", "browser_press", "browser_get_images", "browser_vision", "browser_console",
    "browser_cdp", "browser_dialog",
    "todo",              # liste de tâches : les modèles locaux bouclaient dessus (bancs d'essai du 2026-11-29 :
                         # 85 % puis 41 % des appels). Le plan reste dans le texte, les commits et la compression.
]


def _drop_list():
    raw = os.environ.get("AGENT_HUB_HERMES_DROP")
    if raw is None:
        return DEFAULT_DROP
    if raw.strip().lower() in ("", "none"):
        return []
    return [t.strip() for t in raw.split(",") if t.strip()]


def _reasoning_config(effort):
    """Vocabulaire LM Studio : off, minimal, low, medium, high, xhigh, on."""
    e = (effort or "").strip().lower()
    if not e:
        return None
    if e in ("off", "none"):
        return {"enabled": False}
    return {"enabled": True, "effort": e}


def _patch_reasoning():
    """
    Niveau de réflexion par session (ACP n'en a pas) : option de session "reasoning_effort"
    (session/set_config_option) + valeur de départ AGENT_HUB_HERMES_REASONING.
    Hermes relit agent.reasoning_config à chaque requête ; il faut le reposer quand l'agent est recréé
    (changement de modèle).
    """
    from acp_adapter import server as acp_server
    from acp_adapter import session as acp_session

    chosen = {}
    default = os.environ.get("AGENT_HUB_HERMES_REASONING")

    orig_make = acp_session.SessionManager._make_agent

    def _make_agent(self, *args, **kwargs):
        agent = orig_make(self, *args, **kwargs)
        cfg = _reasoning_config(chosen.get(kwargs.get("session_id"), default))
        if cfg is not None and agent is not None:
            agent.reasoning_config = cfg
        return agent

    acp_session.SessionManager._make_agent = _make_agent

    orig_set = acp_server.HermesACPAgent.set_config_option

    async def set_config_option(self, config_id, session_id, value, **kwargs):
        if str(config_id) == "reasoning_effort":
            chosen[session_id] = str(value)
            state = self.session_manager.get_session(session_id)
            if state is not None and getattr(state, "agent", None) is not None:
                state.agent.reasoning_config = _reasoning_config(str(value))
            from acp.schema import SetSessionConfigOptionResponse

            return SetSessionConfigOptionResponse(config_options=[])
        return await orig_set(self, config_id, session_id, value, **kwargs)

    acp_server.HermesACPAgent.set_config_option = set_config_option


METHOD = "" if os.environ.get("AGENT_HUB_HERMES_METHOD", "1") == "0" else (
    # Méthode de travail ajoutée au contexte de session (pas au prompt système : le cache reste commun).
    # Bancs d'essai du 2026-11-29 : le modèle lisait des fichiers de 300 Ko en entier, citait des chiffres jamais
    # mesurés et déclarait « fini » avec des exigences ratées (mois accentués, emplacement d'un fichier).
    "Working method for this session:\n"
    "- Large files: inspect them with `wc -l`, `head` or `grep` before reading them in full.\n"
    "- After each change, run the relevant command or tests and read the real output.\n"
    "- Never state a number, count or result you have not measured in this session: measure it first.\n"
    "- Before saying the work is finished, go through every requirement of the task one by one and check each "
    "with a command (inputs with accents, exact file locations, exact output formats); fix the gaps first.\n"
    "- If a test contradicts the specification, fix the test, never bend the code to the test."
)


def _patch_stable_prompt():
    """
    Cache de LM Studio commun à TOUS les projets : Hermes met dans le prompt système des parties propres au
    dossier (consignes « code » + état git, AGENTS.md/CLAUDE.md…, mémoire, date). Placées avant les outils,
    elles empêchent LM Studio de réutiliser le prompt d'un projet à l'autre (seuls ~3 500 tokens communs).
    On les déplace dans un échange préfixé (prefill_messages : ajouté à chaque appel juste après le système,
    jamais enregistré). Le système + les outils deviennent identiques partout → ~8 000 tokens en cache.
    AGENT_HUB_HERMES_STABLE_PROMPT=0 pour désactiver.
    """
    if os.environ.get("AGENT_HUB_HERMES_STABLE_PROMPT", "1") == "0":
        return
    from agent import coding_context
    from agent import system_prompt as sp

    captured = []
    orig_blocks = coding_context.coding_system_blocks

    def coding_system_blocks(*args, **kwargs):
        blocks = orig_blocks(*args, **kwargs) or []
        captured.extend(b for b in blocks if b and str(b).strip())
        return []

    coding_context.coding_system_blocks = coding_system_blocks

    orig_parts = sp.build_system_prompt_parts

    def build_system_prompt_parts(agent, system_message=None):
        captured.clear()
        parts = orig_parts(agent, system_message=system_message)
        # La ligne « Current working directory: … » des indications d'environnement change selon le projet.
        stable = parts.get("stable") or ""
        cwd_lines = re.findall(r"^Current working directory: .*$", stable, flags=re.M)
        stable = re.sub(r"^Current working directory: .*\n?", "", stable, flags=re.M)
        session_ctx = [*cwd_lines, *captured, parts.get("context") or "", parts.get("volatile") or "", METHOD]
        text = "\n\n".join(str(p).strip() for p in session_ctx if p and str(p).strip())
        parts = dict(parts)
        parts["stable"] = stable
        parts["context"] = ""
        parts["volatile"] = ""
        try:
            agent.prefill_messages = (
                [
                    {"role": "user", "content": "[Contexte de cette session : dossier, projet, mémoire, date]\n\n" + text},
                    {"role": "assistant", "content": "Compris, j'ai le contexte de la session."},
                ]
                if text
                else []
            )
        except Exception:
            pass
        return parts

    sp.build_system_prompt_parts = build_system_prompt_parts


def _patch_no_autoload():
    """Hermes ne charge plus de modèle dans LM Studio : le hub s'en charge, au contexte maximal.

    Sans ce correctif, chaque session (même sur un autre modèle) chargeait d'abord le modèle
    par défaut de Hermes à 64 000 tokens, et dupliquait un modèle chargé avec moins de contexte.
    On renvoie simplement le contexte d'une instance déjà chargée (ou None).
    """
    from hermes_cli import models as hm

    def ensure(model, base_url, api_key, target_context_length, timeout=120.0):
        try:
            raw = hm._lmstudio_fetch_raw_models(api_key=api_key, base_url=base_url, timeout=10) or []
        except Exception:
            return None
        for r in raw:
            if isinstance(r, dict) and model in (r.get("key"), r.get("id")):
                ctxs = [
                    (i.get("config") or {}).get("context_length")
                    for i in (r.get("loaded_instances") or [])
                    if isinstance(i, dict)
                ]
                ctxs = [c for c in ctxs if isinstance(c, int)]
                return max(ctxs) if ctxs else None
        return None

    hm.ensure_lmstudio_model_loaded = ensure


PLANNING_TOOLS = frozenset({"todo"})
# Outils qui ne font rien avancer : ils ne remettent pas le compteur de planification à zéro
# (le 1er banc d'essai : le modèle glissait un read_file entre deux séries de todo).
PASSIVE_TOOLS = frozenset({
    "read_file", "search_files", "session_search", "vision_analyze", "web_search", "web_extract",
    "memory", "clarify", "read_terminal", "skill_view", "skills_list",
})
PLANNING_ACTS_PER_TODO = 3  # todo accepté seulement après 3 vraies actions (écriture, patch, commande…)
PLANNING_HALT_AFTER = 12    # filet de sécurité : 12 todo refusés d'affilée → arrêt du tour


def _patch_planning_loop():
    """
    Boucle de planification : le modèle local rappelle `todo` encore et encore sans rien exécuter
    (banc d'essai du 2026-11-29 : 240 todo sur 284 appels, après une compression du contexte).
    Le garde-fou de Hermes ne surveille pas `todo` (outil « mutating »). Ici :
      - `todo` n'est accepté qu'après 3 vraies actions (les lectures ne comptent pas), compteur gardé entre les tours ;
      - sinon refus qui donne la dernière commande lancée (une action concrète à refaire) ; 12 refus d'affilée → arrêt ;
      - on ne retire plus l'outil de la liste (v2) : ça changeait le début du prompt et LM Studio relisait tout.
    Depuis le 3e banc, `todo` est retiré d'office (DEFAULT_DROP) ; ce garde-fou sert si on le remet
    (AGENT_HUB_HERMES_DROP). AGENT_HUB_HERMES_PLANNING_GUARD=0 pour le désactiver.
    """
    if os.environ.get("AGENT_HUB_HERMES_PLANNING_GUARD", "1") == "0":
        return
    from agent import tool_guardrails as tg
    from tools import todo_tool

    C = tg.ToolCallGuardrailController
    orig_init, orig_reset, orig_before, orig_after = C.__init__, C.reset_for_turn, C.before_call, C.after_call

    def __init__(self, *a, **kw):
        self._acts_since_todo = PLANNING_ACTS_PER_TODO
        self._last_command = None
        orig_init(self, *a, **kw)

    def reset_for_turn(self):
        orig_reset(self)
        self._planning_streak = 0  # _acts_since_todo est gardé d'un tour à l'autre

    def _hint(self):
        if self._last_command:
            return (f"Your last real command was: `{self._last_command[:300]}`. Run it again now with the "
                    "terminal tool to see the current state, then fix the FIRST error with patch or write_file.")
        return ("Run the test suite now with the terminal tool (for example `python3 -m unittest discover -s tests`) "
                "to see the current state, then fix the FIRST error with patch or write_file.")

    def before_call(self, tool_name, args):
        a = tg._coerce_args(args)
        if tool_name not in PLANNING_TOOLS:
            if tool_name not in PASSIVE_TOOLS:
                self._planning_streak = 0
                self._acts_since_todo = getattr(self, "_acts_since_todo", PLANNING_ACTS_PER_TODO) + 1
                if tool_name == "terminal" and isinstance(a.get("command"), str):
                    self._last_command = a["command"].strip()
            return orig_before(self, tool_name, args)
        sig = tg.ToolCallSignature.from_call(tool_name, a)
        if getattr(self, "_acts_since_todo", PLANNING_ACTS_PER_TODO) >= PLANNING_ACTS_PER_TODO:
            self._acts_since_todo = 0
            self._planning_streak = 0
            return orig_before(self, tool_name, args)
        n = getattr(self, "_planning_streak", 0) + 1
        self._planning_streak = n
        if n >= PLANNING_HALT_AFTER:
            d = tg.ToolGuardrailDecision(
                action="block", code="planning_loop_halt", tool_name=tool_name, count=n, signature=sig,
                message=f"Stopped: {tool_name} was refused {n} times in a row without any real action.",
            )
            self._halt_decision = d
            return d
        # action "deny" : ni allow/warn (pas exécuté) ni block/halt (le tour continue)
        return tg.ToolGuardrailDecision(
            action="deny", code="planning_loop_block", tool_name=tool_name, count=n, signature=sig,
            message=(
                f"Refused: the plan can be updated once every {PLANNING_ACTS_PER_TODO} real actions "
                "(write_file, patch, terminal...). It is already saved; do not call todo now. " + _hint(self)
            ),
        )

    def after_call(self, tool_name, args, result, *, failed=None):
        return orig_after(self, tool_name, args, result, failed=failed)

    C.__init__, C.reset_for_turn, C.before_call, C.after_call = __init__, reset_for_turn, before_call, after_call

    # Après une compression, Hermes réinjecte la liste de tâches : le modèle, qui a perdu le détail de
    # ses erreurs, se remettait à la réécrire. On ajoute la marche à suivre.
    orig_fmt = todo_tool.TodoStore.format_for_injection

    def format_for_injection(self):
        text = orig_fmt(self)
        if text:
            text += ("\n\nTo resume after this compression: do NOT rewrite this list. First run a real command "
                     "(for example the test suite) to see the current state, then act on the in_progress item.")
        return text

    todo_tool.TodoStore.format_for_injection = format_for_injection


def _sampling_from_env():
    raw = os.environ.get("AGENT_HUB_HERMES_SAMPLING", "temperature=0.6,top_p=0.95,top_k=20,min_p=0,presence_penalty=1.0")
    if raw.strip().lower() in ("", "off", "none", "0"):
        return {}
    out = {}
    for part in raw.split(","):
        if "=" in part:
            k, v = part.split("=", 1)
            try:
                out[k.strip()] = float(v)
            except ValueError:
                pass
    if "top_k" in out:
        out["top_k"] = int(out["top_k"])
    return out


def _patch_request():
    """
    Chaque requête de Hermes vers LM Studio :
      - réglages d'échantillonnage recommandés par Qwen pour le code en mode réflexion (temp 0.6, top_p 0.95,
        top_k 20, min_p 0) + presence_penalty contre les répétitions (AGENT_HUB_HERMES_SAMPLING, "off" = rien) ;
      - réflexions des anciens messages retirées (AGENT_HUB_HERMES_KEEP_THINKING, défaut 2 derniers) : le
        modèle de chat (preserve_thinking) les réinjecte, et le modèle relisait vingt fois la même pensée ;
      - longueur d'une réponse plafonnée (AGENT_HUB_HERMES_MAX_TOKENS, défaut 16384, 0 = sans limite) : au 2e banc,
        trois réponses ont tourné 14 à 22 min sans fin.
    """
    import run_agent

    sampling = _sampling_from_env()
    keep = int(os.environ.get("AGENT_HUB_HERMES_KEEP_THINKING", "2"))
    max_tokens = int(os.environ.get("AGENT_HUB_HERMES_MAX_TOKENS", "16384"))
    std = {"temperature", "top_p", "presence_penalty", "frequency_penalty"}
    orig = run_agent.AIAgent._build_api_kwargs

    def _build_api_kwargs(self, api_messages):
        kw = orig(self, api_messages)
        if not isinstance(kw, dict) or "messages" not in kw:
            return kw
        if ":1234" in str(getattr(self, "base_url", "") or "") or getattr(self, "provider", "") == "lmstudio":
            extra = dict(kw.get("extra_body") or {})
            for k, v in sampling.items():
                if k in std:
                    kw[k] = v
                else:
                    extra[k] = v
            if extra:
                kw["extra_body"] = extra
        if keep >= 0:
            idx = [i for i, m in enumerate(kw["messages"]) if isinstance(m, dict) and m.get("role") == "assistant"]
            old = idx[:-keep] if keep else idx
            if old:
                msgs = list(kw["messages"])
                for i in old:
                    m = msgs[i]
                    if m.get("reasoning_content") or m.get("reasoning"):
                        m = dict(m)
                        m.pop("reasoning", None)
                        m.pop("reasoning_details", None)
                        if "reasoning_content" in m:
                            m["reasoning_content"] = " "  # certains serveurs l'exigent sur les tool calls
                        msgs[i] = m
                kw["messages"] = msgs
        if max_tokens > 0 and (not kw.get("max_tokens") or kw["max_tokens"] > max_tokens):
            kw["max_tokens"] = max_tokens
        return kw

    run_agent.AIAgent._build_api_kwargs = _build_api_kwargs


def main():
    import toolsets

    drop = set(_drop_list())
    bundle = toolsets.TOOLSETS.get("hermes-acp")
    if bundle and drop:
        bundle["tools"] = [t for t in bundle["tools"] if t not in drop]
    try:
        _patch_reasoning()
    except Exception as e:  # une mise à jour de Hermes ne doit pas empêcher la session de démarrer
        sys.stderr.write(f"agent-hub: réglage de la réflexion indisponible ({e})\n")
    try:
        _patch_stable_prompt()
    except Exception as e:
        sys.stderr.write(f"agent-hub: prompt stable indisponible ({e})\n")
    try:
        _patch_planning_loop()
    except Exception as e:
        sys.stderr.write(f"agent-hub: garde-fou de planification indisponible ({e})\n")
    try:
        _patch_request()
    except Exception as e:
        sys.stderr.write(f"agent-hub: réglages de requête indisponibles ({e})\n")
    if os.environ.get("AGENT_HUB_HERMES_AUTOLOAD") != "1":
        try:
            _patch_no_autoload()
        except Exception as e:
            sys.stderr.write(f"agent-hub: chargement des modèles laissé à Hermes ({e})\n")
    from acp_adapter.entry import main as acp_main

    acp_main(sys.argv[1:])


if __name__ == "__main__":
    main()
