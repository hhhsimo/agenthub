# agenthub — contrat d'API

**Version : 0.16**

Ce document décrit l'API entre `server/` (le serveur, sur la machine où tournent les agents : macOS ou Windows) et `hub/` (l'interface web). Toute évolution de l'API commence ici : version +0.1, entrée dans le [journal des versions](#9-journal-des-versions), puis `server/src/types.ts` et `hub/src/api/types.ts`. Les ajouts restent rétrocompatibles autant que possible.

« La machine » désigne l'ordinateur qui fait tourner le serveur. *(v0.x)* indique la version qui a introduit un élément.

---

## 0. Conventions générales

| Élément | Valeur |
|---|---|
| Base URL | `http://<ip-du-mac>:8787` (IP LAN ou Tailscale `100.x.y.z` / nom MagicDNS) |
| Format | JSON UTF-8 (`Content-Type: application/json`), sauf `/api/transcribe` |
| Dates | ISO 8601 UTC en chaîne, ex. `"2026-11-27T13:45:12.345Z"` |
| IDs | chaînes opaques (UUID v4 en pratique). Le hub ne doit pas les parser. |
| Champs absents | un champ optionnel (`?`) peut être absent **ou** `null` : traiter les deux pareil. |
| Champs inconnus | le hub **doit ignorer** les champs et types d'événement qu'il ne connaît pas (compatibilité ascendante). |

Notation des schémas : pseudo-TypeScript. `?` = optionnel. Les unions de littéraux (`"a" | "b"`) sont exhaustives pour la version courante.

### 0.1 Authentification

Un token unique, partagé, défini dans le `.env` de la machine (`AGENT_HUB_TOKEN`).

- **REST** : header `Authorization: Bearer <token>`
- **WebSocket** : query param `?token=<token>` (ex. `ws://mac:8787/ws?token=abc`)
- Seule exception : `GET /api/health` est public.

Token absent ou faux → `401` avec une erreur `unauthorized`.

### 0.2 CORS *(v0.2)*

Le hub est une PWA servie depuis une autre origine (ex. `http://localhost:4173`). Sur **toutes** les réponses HTTP, erreurs comprises :

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Headers: Authorization, Content-Type
Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS
Access-Control-Max-Age: 600
```

- `OPTIONS <n'importe quelle route>` → `204`, **sans** token (le preflight n'envoie jamais `Authorization`).
- Si le preflight contient `Access-Control-Request-Private-Network: true` → `Access-Control-Allow-Private-Network: true` en plus.
- Pas de cookies : `*` suffit. Le WebSocket n'est pas concerné.

### 0.3 Format d'erreur (toutes les routes)

```ts
// HTTP 4xx / 5xx
type ErrorResponse = {
  error: {
    code: ErrorCode;
    message: string;        // lisible, en français ou anglais, à afficher tel quel
    details?: unknown;      // debug uniquement
  };
};

type ErrorCode =
  | "unauthorized"          // 401
  | "not_found"             // 404 (session, projet, requête de permission)
  | "bad_request"           // 400 (JSON invalide, champ manquant)
  | "project_not_allowed"   // 403 (projectPath hors des projets configurés)
  | "conflict"              // 409 (ex. permission déjà tranchée, session fermée)
  | "payload_too_large"     // 413 (audio > 25 Mo)
  | "unsupported_media"     // 415 (format audio non géré)
  | "not_supported"         // 501 (action impossible pour ce type de session)
  | "permission_required"   // 403 (v0.4) autorisation macOS manquante (ex. Enregistrement de l'écran)
  | "internal";             // 500
```

---

## 1. Modèles de données

### 1.1 `Project`

```ts
type Project = {
  id: string;               // slug stable dérivé du chemin, ex. "mon-projet"
  name: string;             // nom affiché (config, sinon nom du dossier)
  path: string;             // chemin absolu sur la machine, ex. "/Users/me/code/mon-projet"
  exists: boolean;          // false si le dossier configuré a disparu
  gitBranch?: string;       // branche courante si repo git
  activeSessions: number;   // sessions non "done" dans ce projet
  // (v0.6) — tous optionnels
  git?: boolean;            // dossier .git présent
  group?: string;           // dossier « groupe » parent (ex. "site web"), si le projet est un sous-dossier d'un groupe
  lastActivityAt?: string;  // max(dernière modif des fichiers de premier niveau / .git, lastClaudeAt)
  lastClaudeAt?: string;    // dernière activité Claude Code dans ce dossier (transcript, sinon mémoire du projet si les transcripts ont été purgés)
  claudeConversations?: number; // nombre de conversations Claude Code conservées pour ce dossier
  stack?: string[];         // détecté : "node", "python", "rust", "swift", "go", "web"
  hasClaudeMd?: boolean;
  agents?: { engine: "claude" | "gemini" | "codex"; conversations: number; lastAt?: string }[]; // v0.17, §7 decies
};
```

Les projets viennent de `server/config.json` (non commité ; voir `config.example.json`). Le hub ne peut **pas** créer de projet par l'API en v0.1.

*(v0.6)* Sources, fusionnées par chemin : (1) `config.json` ; (2) **l'historique Claude Code** — chemins de `~/.claude.json` (`projects`) et `cwd` des transcripts de `~/.claude/projects/` (où qu'ils soient : Bureau, Documents, `~`…, hors dossiers temporaires et worktrees) ; (3) **tous les sous-dossiers des `projectRoots`** (ex. `~/code`), git ou non, sauf dossiers cachés, `*.app`, vides, ou ne contenant que des médias sans conversation Claude Code. Un dossier du Bureau sans marqueur de projet (`.git`, `package.json`, `pyproject.toml`, `requirements.txt`, `Cargo.toml`, `Package.swift`, `go.mod`, `*.xcodeproj`, `CLAUDE.md`, `README.md`, `index.html`), sans conversation et avec ≥ 2 sous-dossiers dont un projet est un **groupe** : non listé, ses sous-dossiers le sont avec `group`. Un chemin de l'historique qui a disparu (ou a été vidé) est omis si un projet du même nom existe (projet déplacé), sinon listé avec `exists: false`. **Tous ces projets sont autorisés** pour `POST /api/sessions` (sous-dossiers compris), sauf le dossier perso `~` : lui seul, pas ses sous-dossiers. `name` = nom du dossier sans espaces superflus (`~` → `"~ (dossier perso)"`). Tri : `lastClaudeAt` décroissant, puis `lastActivityAt`. Liste recalculée au plus toutes les 30 s.

### 1.2 `Session`

```ts
type SessionStatus =
  | "running"               // un tour est en cours (Claude réfléchit / exécute des outils)
  | "waiting_permission"    // bloquée sur une demande de permission d'outil
  | "waiting_input"         // tour terminé, ou question posée par Claude (AskUserQuestion) : attend l'utilisateur
  | "done"                  // session fermée (DELETE, ou process terminé). Reprenable : voir §3.5
  | "error";                // le dernier tour a échoué. Un nouveau prompt relance.

type Session = {
  id: string;               // ID hub (stable)
  source: "sdk" | "tmux" | "terminal"; // "sdk" = lancée par le hub sans terminal ; "tmux" = dans tmux (lancée à la main ou par le hub, §7) ;
                            // "terminal" (v0.5) = `claude` ouvert à la main dans un onglet Terminal hors tmux, lecture seule (§7 ter)
  claudeSessionId?: string; // ID de session Claude Code (nom du .jsonl), connu après le 1er message
  projectId: string;
  projectPath: string;
  title: string;            // titre court : fourni, sinon début du premier prompt (80 car. max)
  status: SessionStatus;
  permissionMode: PermissionMode;
  model?: string;           // ex. "claude-opus-5-5", connu après le démarrage
  createdAt: string;
  updatedAt: string;        // dernier événement de la session
  lastMessage?: MessagePreview;
  pendingRequests: PendingRequest[]; // demandes de permission/question en attente (souvent 0 ou 1)
  lastSeq: number;          // seq du dernier Message de la session (0 si aucun)
  stats: {
    turns: number;
    costUsd: number;        // cumul estimé (0 si inconnu)
  };
  tmux?: { target: string; launchedByHub?: boolean }; // uniquement si source = "tmux", ex. "main:2.0" ; launchedByHub (v0.5) = créée par POST /api/sessions runIn "terminal"
  terminal?: { pid: number; tty?: string; app?: string }; // (v0.5) uniquement si source = "terminal", ex. { pid: 1753, tty: "ttys001", app: "Terminal" }
  error?: string;           // dernier message d'erreur si status = "error"
  // (v0.9) — tous optionnels
  engine?: "claude" | "hermes"; // absent = "claude". "hermes" = Hermes Agent sur un modèle local LM Studio (§7 quinquies)
  hermesSessionId?: string; // engine "hermes" : ID de session Hermes (à la place de claudeSessionId)
  context?: { usedTokens: number; sizeTokens: number }; // remplissage du contexte, quand le moteur le donne (Hermes)
  effort?: EffortLevel;     // niveau d'effort demandé (Claude), si choisi
  reasoning?: string;       // (v0.10) Hermes : niveau de réflexion choisi (une des EngineModel.reasoningOptions), absent = défaut du modèle
};

type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max"; // (v0.9)

type PermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions"
  | "auto";                 // (v0.5) un classifieur approuve ou bloque chaque action ; demande au hub (permission.request) seulement quand il ne peut pas trancher

type MessagePreview = {
  role: "user" | "assistant" | "tool" | "system";
  kind: MessageKind;
  text: string;             // 200 car. max, sans retours à la ligne superflus
  ts: string;
};
```

### 1.3 `Message`

Chaque élément d'historique est **normalisé** par le serveur (un bloc de contenu Claude = un `Message`). Le hub n'a jamais à manipuler le format brut du SDK.

```ts
type MessageKind =
  | "text"                  // texte (user ou assistant)
  | "thinking"              // raisonnement visible de l'assistant (peut être vide/masqué)
  | "tool_use"              // appel d'outil par l'assistant
  | "tool_result"           // résultat d'outil
  | "result"                // fin de tour (coût, durée)
  | "system";               // info système (init, compaction, interruption…)

type Message = {
  id: string;
  sessionId: string;
  seq: number;              // 1, 2, 3… strictement croissant PAR session, sans trou
  ts: string;
  role: "user" | "assistant" | "tool" | "system";
  kind: MessageKind;
  parentToolUseId?: string; // non null = message d'un sous-agent (Agent/Task)

  // selon kind :
  text?: string;            // kind = text | thinking | system
  tool?: {                  // kind = tool_use
    toolUseId: string;
    name: string;           // "Bash", "Edit", "Read", "mcp__x__y"…
    input: Record<string, unknown>;
    summary: string;        // une ligne lisible, ex. "Bash: npm test" / "Edit: src/app.ts"
  };
  toolResult?: {            // kind = tool_result
    toolUseId: string;
    isError: boolean;
    content: string;        // texte, tronqué à 20 000 car.
    truncated: boolean;
  };
  result?: {                // kind = result
    subtype: "success" | "error_max_turns" | "error_during_execution" | "interrupted" | string;
    durationMs: number;
    costUsd: number;
    numTurns: number;
  };
  images?: MessageImage[];  // (v0.7) role "user" : images jointes ; (v0.9) aussi assistant/tool : images produites ou citées (§7 septies)
  videos?: MessageVideo[];  // (v0.12) assistant/tool : vidéos produites ou citées (§7 septies bis)
};

type MessageImage = {
  mediaType: string;        // "image/png", "image/jpeg", "image/webp", "image/gif", "image/heic", "image/svg+xml"
  path?: string;            // fichier sur la machine (absolu) → afficher via GET /api/files?path=… (§7 septies)
  url?: string;             // (v0.9) ou image en ligne (https://…) citée par l'agent → afficher directement
  name?: string;            // (v0.9) nom de fichier, pour la légende
};
```

Correspondance rôle/kind : `user` → `text` ; `assistant` → `text | thinking | tool_use` ; `tool` → `tool_result` ; `system` → `system | result`.

Précisions *(v0.2)* :
- `kind: "thinking"` peut avoir `text: ""` (raisonnement masqué par l'API) : afficher replié ou ignorer.
- Après une interruption, le texte déjà streamé est sauvé comme `Message` `assistant/text` terminé par ` […]`.
- `Message.id` est stable pour les sessions `sdk`. Pour les sessions `tmux`, l'historique est relu depuis le transcript au redémarrage du serveur : les `seq` restent identiques mais les `id` changent → **dédoublonner par `(sessionId, seq)`**, jamais par `id`.

### 1.4 `PendingRequest` (permission ou question)

Le serveur intercepte chaque demande d'autorisation du SDK (`canUseTool`) et la **met en attente sans délai d'expiration** jusqu'à la réponse du hub (ou une interruption).

```ts
type PendingRequest = {
  requestId: string;
  sessionId: string;
  kind: "permission" | "question";   // "question" = outil AskUserQuestion
  toolName: string;
  toolUseId?: string;
  input: Record<string, unknown>;    // entrée brute de l'outil (commande, fichier, diff…)
  title: string;                     // phrase prête à afficher, ex. "Claude veut exécuter : npm test"
  description?: string;              // sous-titre éventuel fourni par Claude Code
  decisionReason?: string;           // pourquoi la permission est demandée
  blockedPath?: string;              // chemin hors répertoire autorisé, le cas échéant
  canRemember: boolean;              // true si "Toujours autoriser (session)" est proposable
  questions?: Question[];            // uniquement si kind = "question"
  createdAt: string;
};

type Question = {
  question: string;                  // texte complet ; sert de CLÉ dans la réponse
  header: string;                    // libellé court (≤ 12 car.)
  multiSelect: boolean;
  options: { label: string; description: string; preview?: string }[]; // 2 à 4
  // le hub doit toujours proposer en plus une réponse libre ("Autre")
};
```

---

## 2. REST — Projets & système

### `GET /api/health` (sans auth)

```ts
// 200
{ ok: true; version: string; contractVersion: string /* "0.16" */; serverTime: string } & HostInfo

// (v0.15) système de la machine et ce qu'elle sait faire ; absent = serveur plus ancien
type HostInfo = {
  platform: "darwin" | "win32" | "linux";
  features: {
    terminal: boolean;    // lancer / piloter Claude Code dans un vrai terminal (runIn "terminal", §7 ter)
    screen: boolean;      // écran, fenêtres, applis (§7 bis)
    transcribe: boolean;  // dictée installée (§4)
  };
};
```

Le hub masque ce que `features` annonce à `false`.

### `GET /api/projects`

```ts
// 200
{ projects: Project[] }
```

### `GET /api/projects/:id/conversations` *(v0.6)*

Query : `limit` (défaut 20, max 100). Conversations Claude Code passées du dossier, lues dans `~/.claude/projects/<chemin encodé>/*.jsonl` (y compris celles jamais vues par le hub ; Claude Code n'en garde qu'environ 30 jours par défaut), les plus récentes d'abord.

```ts
// 200
{ conversations: Array<{
    claudeSessionId: string;
    title: string;          // titre Claude Code (ai-title / nom donné), sinon début du 1er prompt, sinon "(sans titre)"
    startedAt: string;
    updatedAt: string;
    messageCount: number;   // prompts + réponses (hors outils)
    sessionId?: string;     // Session hub correspondante si connue (la plus récente)
    open?: boolean;         // déjà ouverte (terminal, tmux ou hub non terminée) : la reprise renverrait 409
  }> }
```

Reprendre : `POST /api/sessions` `{ runIn: "terminal" /* ou "sdk", v0.15 */, resumeFrom: "claude:<claudeSessionId>" }`. Erreurs : `404` projet inconnu.

### `GET /api/system`

```ts
// 200
type SystemInfo = {
  hostname: string;
  uptimeSec: number;
  ts: string;
  cpu: {
    model: string;          // ex. "Apple M3 Pro"
    cores: number;
    usagePercent: number;   // 0–100, moyenne sur ~1 s
    loadAvg: [number, number, number];
  };
  memory: {
    totalBytes: number;
    usedBytes: number;      // "app + wired + compressed", proche du Moniteur d'activité
    usagePercent: number;   // 0–100
  };
  gpu: {
    name: string;           // ex. "Apple M3 Pro (18 cœurs GPU)"
    usagePercent: number | null; // null si non mesurable sans sudo
  };
  ports: DevPort[];         // ports TCP en écoute ouverts par l'utilisateur courant
};

type DevPort = {
  port: number;
  address: string;          // "127.0.0.1", "0.0.0.0", "::"…
  pid: number;
  process: string;          // ex. "node", "python3.12"
  command?: string;         // ligne de commande tronquée à 200 car.
  cwd?: string;             // dossier du process si lisible
  projectId?: string;       // si cwd est dans un projet configuré
  url?: string;             // "http://<ip-du-mac>:<port>" si joignable depuis le réseau, sinon absent
};
```

Les ports système (< 1024, services Apple) et le port 8787 du serveur lui-même sont exclus.

---

## 3. REST — Sessions

### 3.1 `GET /api/sessions`

Query params optionnels : `status` (une valeur ou liste séparée par virgules), `projectId`, `source`, `all`.

*(v0.3)* Par défaut, les sessions `done` dont `updatedAt` a plus de 7 jours sont **masquées**. `?all=1` les inclut. Une session masquée reste accessible par `GET /api/sessions/:id` et peut être reprise.

```ts
// 200 — triées par updatedAt décroissant
{ sessions: Session[] }
```

### 3.2 `POST /api/sessions` — lancer une session

```ts
// Requête
type CreateSessionRequest = {
  projectPath: string;            // doit être un Project.path configuré (ou un sous-dossier)
  prompt: string;                 // premier prompt, non vide
  title?: string;
  permissionMode?: PermissionMode; // défaut : `defaultPermissionMode` de la config, "auto" depuis v0.5 (avant : "default")
  model?: string;                 // défaut : celui de Claude Code
  runIn?: "sdk" | "terminal";     // (v0.5) défaut "sdk". "terminal" : vrai `claude` interactif dans un terminal pilotable de la machine (§7 ter)
  openWindow?: boolean;           // (v0.5) runIn "terminal" seulement, défaut true : ouvre aussi une fenêtre de terminal sur la machine
  resumeFrom?: string;            // (v0.5) Session.id d'une session `done` à reprendre, ou "claude:<id>" (v0.6) ; runIn "sdk" accepté depuis v0.15
                                  //        (`claude --resume`) ; `prompt` devient alors optionnel
  engine?: "claude" | "hermes";   // (v0.9) défaut "claude". "hermes" : voir §7 quinquies (model = id d'un modèle LM Studio)
  effort?: EffortLevel;           // (v0.9) Claude, hub ET terminal (`--effort`) ; défaut : celui de Claude Code. Ignoré pour Hermes.
  reasoning?: string;             // (v0.10) Hermes : niveau de réflexion, une des `EngineModel.reasoningOptions` (sinon 400)
};

// 201
{ session: Session }              // status = "running" (ou "waiting_input" si resumeFrom sans prompt)
```

*(v0.6)* Avec `runIn: "terminal"`, `prompt` est **optionnel** : sans prompt, un `claude` interactif s'ouvre simplement dans le dossier (`status: "waiting_input"`). `resumeFrom` accepte aussi `"claude:<claudeSessionId>"` : une conversation listée par `GET /api/projects/:id/conversations`, même jamais vue par le hub.

*(v0.15)* `resumeFrom` est aussi accepté avec `runIn: "sdk"` (même valeurs) : la conversation se poursuit dans le hub, sans terminal. L'historique est recopié du transcript (1 000 derniers messages au plus) ; `prompt` est optionnel (sans prompt : `status: "waiting_input"`). Si une session `sdk` du hub porte déjà cette conversation, c'est elle qui est rouverte et renvoyée. Non accepté pour Hermes (`400`) : lui envoyer un message suffit.

Erreurs : `400` prompt vide (sauf `runIn: "terminal"` ou `resumeFrom`), `403 project_not_allowed`, `404` dossier inexistant ; *(v0.5)* `404` `resumeFrom` inconnu, `409 conflict` `resumeFrom` pas `done` (ou déjà ouverte ailleurs), `501 not_supported` terminaux pilotables désactivés (`tmuxEnabled: false`).

### 3.3 `GET /api/sessions/:id`

```ts
// 200
{ session: Session }
```

### 3.4 `GET /api/sessions/:id/messages` — historique

Query params : `after` (seq, défaut 0 → depuis le début), `limit` (défaut 500, max 2000).

```ts
// 200
{
  messages: Message[];            // triés par seq croissant, tous > after
  lastSeq: number;                // seq max connue pour la session
  hasMore: boolean;               // true → rappeler avec after = dernier seq reçu
}
```

Usage typique à la reconnexion : `after = dernier seq affiché`.

### 3.5 `POST /api/sessions/:id/messages` — envoyer un prompt

```ts
// Requête
{ text: string; images?: ImageInput[] }   // images : v0.7

type ImageInput = { mediaType: "image/png" | "image/jpeg" | "image/webp"; data: string /* base64, sans préfixe data: */ };

// 202
{ accepted: true; queued: boolean }
```

- `waiting_input` / `error` : démarre un nouveau tour (`queued: false`).
- `running` / `waiting_permission` : le message est mis en file et livré à Claude dès que possible (`queued: true`).
- `done` : la session est **reprise** (resume Claude Code) puis le tour démarre.
- Le message apparaît dans le flux WS comme un `Message` `role: "user"`.
- *(v0.7)* `images` : 5 max, 5 Mo chacune une fois décodée (sinon `413 payload_too_large`, type non accepté → `415`). Chaque image est enregistrée sur la machine (`~/.agent-hub/uploads/`). SDK : envoyée à Claude comme image. tmux : son chemin est ajouté à la fin du texte collé (`[Images jointes : /chemin/a.png | /chemin/b.png]`, séparateur ` | ` depuis la v0.15 car un chemin Windows peut contenir des espaces), Claude la lit. Le `Message` user porte `images: [{ mediaType, path }]`. `text` peut être vide s'il y a des images. Même champ sur `POST /api/sessions` (premier prompt).
- `source: "tmux"` : règles propres, voir §7. `source: "terminal"` *(v0.5)* : `501 not_supported` (lecture seule, §7 ter.3).

### 3.6 `POST /api/sessions/:id/permissions/:requestId` — répondre

```ts
// Requête
type PermissionDecisionRequest = {
  decision: "allow" | "deny";
  message?: string;         // deny : raison transmise à Claude (défaut "Refusé depuis le hub")
  remember?: boolean;       // allow : applique "toujours autoriser" pour cette session (si canRemember)
  interrupt?: boolean;      // deny : arrête aussi le tour en cours (défaut false)
  answers?: Record<string, string>; // kind = "question" : clé = Question.question,
                                    // valeur = label choisi, ou labels séparés par ", " (multiSelect),
                                    // ou texte libre
};

// 200
{ ok: true; request: PendingRequest; decision: "allow" | "deny" }
```

- Pour `kind: "question"` : `decision: "allow"` + `answers` = répondre ; `decision: "deny"` = refuser de répondre.
- `404` si `requestId` inconnu ; `409 conflict` si déjà tranchée (ex. par un autre client).

### 3.7 `POST /api/sessions/:id/interrupt`

Corps vide.

```ts
// 202
{ ok: true }
```

Arrête le tour en cours (équivalent Échap). Les demandes en attente sont refusées automatiquement. La session passe en `waiting_input`. Sans effet (mais `202`) si rien ne tourne.

### 3.8 `PATCH /api/sessions/:id` — modifier *(v0.3)*

```ts
// Requête : au moins un champ
{
  permissionMode?: PermissionMode;   // appliqué tout de suite si la session tourne, sinon au prochain démarrage (reprise)
  title?: string;                    // 80 car. max
  model?: string;                    // (v0.9) EngineModel.id du moteur de la session
  effort?: EffortLevel;              // (v0.9) Claude seulement
  reasoning?: string;                // (v0.10) Hermes seulement, appliqué dès la requête suivante au modèle
}

// 200
{ session: Session }
```

- Changement de `permissionMode` → un `Message` `system` (« Mode de permission : acceptEdits ») et `session.updated`.
- Ne tranche pas les demandes déjà en attente : y répondre normalement.
- `source: "tmux"` : `permissionMode` → `501 not_supported` (se change dans le terminal, Maj+Tab) ; `title` accepté, mais remplacé par le titre de Claude Code s'il en génère un nouveau.
- *(v0.9)* `model` / `effort` → un `Message` `system` (« Modèle : sonnet », « Effort : high ») et `session.updated`. `sdk` : appliqué tout de suite (même en plein tour). `tmux` : le serveur tape `/model <id>` ou `/effort <niveau>` dans Claude Code, **seulement entre deux tours** (`waiting_input`/`error`, sinon `409`). Hermes : `model` seulement (`effort` → `501`). `terminal` → `501`.
- Erreurs : `400` (rien à modifier, mode invalide, titre vide, effort invalide), `404`.

### 3.9 `DELETE /api/sessions/:id` — fermer *(ajout v0.1)*

```ts
// 200
{ ok: true; session: Session }     // status = "done"
```

Ferme le process Claude Code de la session. L'historique reste consultable et la session reprenable (§3.5). Pour `source: "tmux"` → `501 not_supported` (on ne tue pas les sessions manuelles), **sauf** *(v0.5)* `tmux.launchedByHub` : la session tmux créée par le hub est fermée (`/exit` puis fermeture de la fenêtre). `source: "terminal"` → `501`. *(v0.7)* **Toutes les sessions tmux** peuvent être fermées : interruption si un tour tourne, puis `/exit` ; la session tmux est ensuite supprimée **seulement si elle est dédiée** (`hub-…` lancée par le hub, `cc-…` du wrapper `claude`), sinon le pane est laissé tel quel.

---

## 4. REST — Transcription

### `POST /api/transcribe`

Transcription locale (whisper.cpp) sur la machine. Deux formes acceptées :

1. **Corps brut** : `Content-Type: audio/webm` | `audio/ogg` | `audio/wav` | `audio/mp4` | `audio/mpeg`, corps = fichier audio.
2. **multipart/form-data** : champ fichier `audio`.

Query params optionnels : `lang` (défaut `fr` ; `auto` pour détection).

Limites : 25 Mo, ~10 min.

```ts
// 200
{
  text: string;           // transcription nettoyée (trim, sans balises [MUSIC] etc.)
  language: string;       // "fr"
  durationMs: number;     // durée de l'audio
  processingMs: number;   // temps de calcul
  model: string;          // ex. "ggml-large-v3-turbo"
}
```

Erreurs : `413`, `415`, `500 internal` si whisper indisponible (message explicite).

---

## 5. WebSocket — `/ws`

URL : `ws://<ip-du-mac>:8787/ws?token=<token>`

Un seul canal par client, tous les événements de toutes les sessions y sont diffusés.

### 5.1 Enveloppe (serveur → hub)

```ts
type WsEvent<T extends string, D> = {
  type: T;
  eventId: number;          // compteur global du serveur, croissant (repart à 1 au redémarrage du serveur)
  ts: string;
  data: D;
};
```

### 5.2 Événements serveur → hub

| `type` | `data` | Quand |
|---|---|---|
| `hello` | `{ contractVersion: string /* "0.16" */; serverVersion: string; serverStartedAt: string } & HostInfo` *(`HostInfo` : v0.15, §2)* | juste après la connexion |
| `session.created` | `{ session: Session }` | nouvelle session (hub ou tmux détectée) |
| `session.updated` | `{ session: Session }` | titre, modèle, stats, `claudeSessionId`… changent *(ajout)* |
| `session.status` | `{ sessionId: string; status: SessionStatus; previous: SessionStatus; error?: string }` | à chaque changement de statut |
| `message` | `{ message: Message }` | chaque nouveau message, **y compris `kind: "tool_use"`** |
| `tool_use` | `{ sessionId: string; messageId: string; tool: Message["tool"] }` | en plus de `message`, pour chaque appel d'outil — **notification seulement, ne pas l'ajouter à l'historique** |
| `message.delta` | `{ sessionId: string; streamId: string; kind: "text" \| "thinking"; delta: string }` | texte en cours de frappe *(ajout, optionnel à gérer)* |
| `permission.request` | `{ request: PendingRequest }` | Claude demande une autorisation ou pose une question |
| `permission.resolved` | `{ sessionId: string; requestId: string; decision: "allow" \| "deny"; by: "hub" \| "interrupt" \| "terminal" }` | demande tranchée (par n'importe quel client) *(ajout)* |
| `session.done` | `{ sessionId: string; reason: "closed" \| "process_exit" \| "error" }` | la session passe à `done` |
| `error` | `{ sessionId?: string; code: ErrorCode \| "sdk_error" \| "transcribe_error"; message: string }` | erreur asynchrone |
| `pong` | `{}` | réponse à `ping` |
| `usage.updated` | `{ usage: ClaudeUsage }` | *(v0.9)* les limites Claude ont changé (§7 sexies) |
| `lmstudio.updated` | `LocalModelsState` | *(v0.11)* un modèle a été chargé ou éjecté (par le hub ou directement dans LM Studio) (§7 octies) |

Règles :
- **Historique = événements `message` uniquement**, dédoublonnés par `(sessionId, seq)`. Si un `seq` saute (ex. reconnexion), recharger via `GET /messages?after=…`.
- `message.delta` : concaténer les `delta` d'un même `streamId` pour un affichage live ; le `message` final (`kind: text`/`thinking`) **remplace** le texte en cours. Un hub peut ignorer `message.delta`.
- `session.done` est toujours précédé d'un `session.status` vers `done`.

### 5.3 Messages hub → serveur

```ts
{ type: "ping" }                  // → pong ; recommandé toutes les 25 s
{ type: "presence"; deviceId: string; visible: boolean; sessionId?: string } // (v0.8) à la connexion et à chaque changement de visibilité (§7 quater)
```

Toutes les actions passent par REST. Les autres messages entrants sont ignorés.

### 5.4 Reconnexion (recommandé côté hub)

1. Reconnexion avec backoff (1 s → 30 s).
2. À la réception de `hello` : `GET /api/sessions`, puis pour la session ouverte `GET /messages?after=<dernier seq>`.
3. Les `pendingRequests` de chaque `Session` font foi pour les permissions en attente.

---

## 6. Exemples

**Lancer une session**

```http
POST /api/sessions
Authorization: Bearer abc
Content-Type: application/json

{ "projectPath": "/Users/me/code/mon-projet", "prompt": "Liste les fichiers du repo" }
```

**Flux WS correspondant (abrégé)**

```json
{"type":"session.created","eventId":12,"ts":"…","data":{"session":{"id":"s1","status":"running", "…":"…"}}}
{"type":"message","eventId":13,"ts":"…","data":{"message":{"id":"m1","sessionId":"s1","seq":1,"role":"user","kind":"text","text":"Liste les fichiers du repo"}}}
{"type":"message","eventId":14,"ts":"…","data":{"message":{"id":"m2","sessionId":"s1","seq":2,"role":"assistant","kind":"tool_use","tool":{"toolUseId":"tu_1","name":"Bash","input":{"command":"ls -la"},"summary":"Bash: ls -la"}}}}
{"type":"tool_use","eventId":15,"ts":"…","data":{"sessionId":"s1","messageId":"m2","tool":{"toolUseId":"tu_1","name":"Bash","input":{"command":"ls -la"},"summary":"Bash: ls -la"}}}
{"type":"permission.request","eventId":16,"ts":"…","data":{"request":{"requestId":"r1","sessionId":"s1","kind":"permission","toolName":"Bash","toolUseId":"tu_1","input":{"command":"ls -la"},"title":"Claude veut exécuter : ls -la","canRemember":true,"createdAt":"…"}}}
{"type":"session.status","eventId":17,"ts":"…","data":{"sessionId":"s1","status":"waiting_permission","previous":"running"}}
```

**Autoriser**

```http
POST /api/sessions/s1/permissions/r1
{ "decision": "allow" }
```

**Répondre à une question (AskUserQuestion)**

```http
POST /api/sessions/s1/permissions/r2
{ "decision": "allow", "answers": { "Quelle base de données utiliser ?": "SQLite" } }
```

---

## 7. Sessions tmux *(v0.2, implémenté)*

Sessions Claude Code qui tournent dans un **terminal pilotable** de la machine, lancées par le hub (§7 ter) ou à la main.

*(v0.15)* Deux moteurs, une seule API (`source: "tmux"` dans les deux cas) :

- **tmux**, s'il est installé (macOS) : les sessions `claude` ouvertes à la main dans tmux sont suivies aussi ;
- **le terminal intégré** (`server/src/ptymux/`), sous Windows (ConPTY) et sur un Mac sans tmux : un process par terminal, indépendant du serveur, donc un terminal survit à un redémarrage du serveur. `Session.tmux.target` vaut `"<nom>:0.0"`.
 Elles utilisent les mêmes modèles et les mêmes événements WS que les sessions SDK, avec ces différences :

| Élément | Sessions `tmux` |
|---|---|
| `Session.id` | `"tmux-" + claudeSessionId` (stable, y compris après redémarrage du serveur) |
| `Session.tmux.target` | `"session:fenêtre.pane"`, ex. `"main:2.0"` (peut changer si l'utilisateur déplace le pane → `session.updated`) |
| `Session.title` | titre généré par Claude Code (`ai-title`), sinon début du 1er prompt, sinon `"(tmux) <dossier>"` |
| `Session.projectId` | projet configuré contenant le cwd, sinon slug du nom du dossier (le projet peut ne pas figurer dans `/api/projects`) |
| `Session.permissionMode` | toujours `"default"` (non observable) |
| `Session.stats` | `{ turns: 0, costUsd: 0 }` (non disponible) |
| Détection | à l'apparition d'un process `claude` dans un pane (scan ~3 s) ou au premier hook ; `session.created` |
| Fin | `/exit`, pane fermé, `claude` arrêté → `session.done { reason: "process_exit" }` ; `/clear` ou `/resume` dans le pane → l'ancienne session passe `done` (`reason: "closed"`) et une nouvelle est créée |
| Messages | lus en continu depuis le transcript `~/.claude/projects/…/<claudeSessionId>.jsonl` (latence ≤ 1 s). Pas de `message.delta`. Les messages de sous-agents ne sont pas remontés. |

**`POST /api/sessions/:id/messages`** (texte collé dans le terminal puis Entrée) :
- `waiting_input` / `error` → `202 { queued: false }` ; `running` → `202 { queued: true }` (Claude Code met en file).
- `waiting_permission` → `409 conflict` (une boîte de dialogue est ouverte dans le terminal : répondre d'abord). Avant de refuser, le serveur relit l'écran : si la boîte a déjà été fermée (Échap…), le statut est corrigé et le message part.
- `done` → `409 conflict` (relancer `claude` dans le terminal).
- Le message `user` apparaît via le transcript (pas d'écho immédiat).

**Permissions** (hook Claude Code `PermissionRequest`) :
- `permission.request` avec `kind: "permission"` uniquement. `canRemember` = Claude Code propose « toujours autoriser ».
- La boîte de dialogue s'affiche **aussi** dans le terminal. Premier qui répond gagne :
  - réponse du hub → `permission.resolved { by: "hub" }` ;
  - réponse dans le terminal → `permission.resolved { by: "terminal", decision: "deny" }` (la décision réelle n'est pas connue : se fier aux messages suivants).
- La demande n'attend le hub que si au moins un client WS est connecté, et au plus `tmuxPermissionWaitSec` (config, défaut 120 s). Au-delà : `permission.resolved { by: "terminal" }`, le statut reste `waiting_permission` jusqu'à la réponse dans le terminal.
- Statut corrigé d'après l'écran (sans changement d'API) : Claude Code n'envoie pas de hook `Stop` quand une boîte est fermée par Échap ou qu'un tour est coupé ; le serveur relit le pied de l'écran du terminal (après `POST /keys`, avant un `POST /messages` refusé, et toutes les 3 s) et émet un `session.status` normal (`running`, `waiting_input` ou `waiting_permission`).
- `AskUserQuestion` n'est **pas** relayée pour tmux : statut `waiting_input`, aucune `PendingRequest` ; répondre dans le terminal.

**`POST …/interrupt`** → touche Échap dans le pane → statut `waiting_input`. **`DELETE`** → `501 not_supported`.

Sessions lancées **à la main dans tmux** : `server/scripts/install-hooks.sh` (ajoute les hooks à `~/.claude/settings.json`) ; les sessions `claude` ouvertes avant l'installation doivent être relancées pour avoir des statuts précis (sinon statut estimé depuis le transcript).

---

## 7 ter. Terminal *(v0.5)*

### 7 ter.1 Lancer dans un terminal — `POST /api/sessions` avec `runIn: "terminal"`

Pour avoir un vrai Claude Code interactif (même réglages, connecteurs, skills, statusline… qu'à la main) **et** le voir sur la machine.

- Le serveur crée un terminal `hub-<projet>-<4 car.>` (tmux, ou terminal intégré) dans `projectPath` et y lance `claude --session-id <uuid> [--permission-mode] [--model] [-n <title>] "<prompt>"` (ou `claude --resume <claudeSessionId>` avec `resumeFrom`).
- La réponse est immédiate : `Session` `source: "tmux"`, `id: "tmux-<uuid>"` (connu tout de suite grâce à `--session-id`), `tmux: { target, launchedByHub: true }`. Ensuite tout se passe comme §7 (messages via transcript, statuts, prompts, permissions, interruption).
- **Hooks fournis automatiquement** (`--settings`) : statuts précis et permissions relayées au hub même si les hooks ne sont pas installés globalement. Les `alwaysAsk` de la config sont appliqués (règles `ask`).
- `openWindow` (défaut `true`) : une fenêtre s'ouvre sur la machine (Terminal sous macOS ; Windows Terminal ou console sous Windows), attachée au terminal. La fermer n'arrête pas Claude. Ce qu'on tape là et ce qu'on envoie depuis le hub vont au même Claude.
- `resumeFrom` : reprend une session `done` (SDK ou tmux) dans le terminal. Même conversation Claude (même `.jsonl`), mais **nouvelle** `Session` hub (`tmux-<claudeSessionId>`). Tant qu'elle est ouverte, envoyer un prompt à l'ancienne session → `409 conflict` (une seule à la fois).
- Pas de `message.delta` (comme tout tmux) ; le texte arrive par blocs via le transcript.

### 7 ter.2 Montrer sur la machine — `POST /api/sessions/:id/terminal`

```ts
// 200
{ ok: true }
```

Met la session au premier plan sur la machine : `tmux` → fenêtre attachée à la session (ouverte si besoin) ; `terminal` → l'onglet Terminal correspondant (par `tty`, macOS ; sous Windows, `501` si la fenêtre n'est pas retrouvée). `sdk` → `501 not_supported` (utiliser `runIn: "terminal"` + `resumeFrom`).

### 7 ter.2 bis Voir le terminal et envoyer des touches *(v0.7, sessions `tmux`)*

**`GET /api/sessions/:id/screen?lines=N`**

```ts
// 200
{ text: string;     // écran visible du pane (texte brut, sans couleurs ; lignes repliées rejointes), précédé de N lignes d'historique
  cols: number; rows: number;
  cursorX?: number; cursorY?: number; // position du curseur dans l'écran visible
  ts: string }
```

`lines` : 0 par défaut, max 2000. `sdk` / `terminal` → `501`, session `done` → `409`. Prévu pour un rafraîchissement chaque seconde.

**`POST /api/sessions/:id/keys`** `{ keys: string[] }` (20 max) → `200 { ok: true }`. Pour répondre aux menus de Claude Code dans le terminal (permissions, `/resume`, questions). Valeurs acceptées : `Up`, `Down`, `Left`, `Right`, `Enter`, `Escape`, `Tab`, `BTab`, `Space`, `BSpace`, `PageUp`, `PageDown`, `Home`, `End`, `C-c`, ou **un seul caractère** imprimable (`"1"`, `"y"`…). Tout le reste → `400` (le texte passe par `POST /messages`). `sdk` / `terminal` → `501`, `done` → `409`.

### 7 ter.3 Sessions Terminal hors tmux — `source: "terminal"` (lecture seule)

Les `claude` ouverts à la main dans un onglet Terminal **sans tmux** apparaissent aussi dans `GET /api/sessions`, pour les voir depuis le hub.

| Élément | Sessions `terminal` |
|---|---|
| `Session.id` | `"term-" + claudeSessionId` |
| Détection | fichiers d'état de Claude Code (`~/.claude/sessions/<pid>.json`), scan ~3 s ; process vivant, hors tmux, hors SDK |
| `status` | `busy` → `running` ; `waiting` → `waiting_permission` si Claude attend une approbation, sinon `waiting_input` ; `idle` → `waiting_input` ; process terminé → `done` (`reason: "process_exit"`) |
| `title` | nom de session Claude Code, sinon `ai-title`, sinon début du 1er message (60 car.), sinon `"(terminal) <dossier>"` (v0.7 : idem pour tmux, `"(tmux) <dossier>"` tant qu'il n'y a aucun message) |
| `terminal` | `{ pid, tty, app }` |
| Messages | depuis le transcript, comme §7 |
| `pendingRequests` | toujours `[]` : la permission se donne dans le terminal de la machine (le statut le signale) |
| Prompts, permissions, interruption, `PATCH`, `DELETE` | `501 not_supported`. Pour piloter depuis le hub : la fermer sur la machine et la rouvrir avec `runIn: "terminal"` + `resumeFrom` |

## 7 bis. Écran & lancement *(v0.4)*

Contrôle de la machine depuis la tablette, **étape 1** : voir l'écran ou une fenêtre, et ouvrir des choses sur la machine. Le contrôle complet (vidéo + souris/clavier) passe pour l'instant par RustDesk (bouton « bureau à distance » existant du hub, lien `rustdesk://<ip-du-mac>`) ; un flux vidéo intégré viendra dans une version ultérieure.

### `GET /api/screen/displays`

```ts
// 200
{ displays: Display[] }    // écran principal en premier

type Display = {
  id: number;              // identifiant macOS (CGDirectDisplayID), stable tant que l'écran est branché
  name: string;            // ex. "S34C65xU"
  main: boolean;           // écran avec la barre des menus
  x: number; y: number;    // position dans l'espace global (points, origine = coin haut-gauche de l'écran principal)
  width: number; height: number;            // points
  pixelWidth: number; pixelHeight: number;  // pixels (= points × scale)
  scale: number;           // 1 ou 2 (Retina)
};
```

### `GET /api/screen/windows`

Query param optionnel : `app` (filtre sur le nom de l'appli, insensible à la casse).

```ts
// 200 — fenêtres visibles, de la plus en avant à la plus en arrière
{ windows: ScreenWindow[] }

type ScreenWindow = {
  id: number;              // CGWindowID, valable tant que la fenêtre existe
  app: string;             // ex. "Terminal", "Google Chrome"
  pid: number;
  title: string;           // peut être "" (certaines applis n'exposent pas de titre)
  bounds: { x: number; y: number; width: number; height: number }; // points, espace global
  displayId?: number;      // écran qui contient le centre de la fenêtre
};
```

Les fenêtres de moins de 80×80 points, les éléments système (barre des menus, Dock) et les fenêtres hors écran ne sont pas listés.

### `GET /api/screen/shot` → image JPEG

Query params (tous optionnels, `display` et `window` exclusifs) :

| Param | Défaut | Rôle |
|---|---|---|
| `display` | écran principal | `Display.id` à capturer |
| `window` | — | `ScreenWindow.id` à capturer (sans ombre) |
| `maxWidth` | `1600` | largeur max en pixels (160–4096) ; l'image est réduite proportionnellement si besoin |
| `quality` | `70` | qualité JPEG 1–100 |
| `cursor` | `0` | `1` = inclure le pointeur |

- `200` : corps = `image/jpeg`, `Cache-Control: no-store`. Côté hub : `fetch` avec le header `Authorization` → `blob` → `URL.createObjectURL` (pas de token dans une URL d'`<img>`).
- `404 not_found` : écran ou fenêtre inconnu (fenêtre fermée entre-temps) ; `403 permission_required` : macOS n'autorise pas encore la capture (réglages → Confidentialité → Enregistrement de l'écran) ; `400` : paramètres invalides.
- Coût : ~0,2–0,4 s par capture. Pour un aperçu « live », rafraîchir au plus toutes les 1–2 s, et seulement quand l'écran est visible.

### `GET /api/apps`

```ts
// 200 — applis installées (/Applications, /System/Applications, ~/Applications), triées par nom
{ apps: { name: string; path: string; running: boolean }[] }
```

### `POST /api/open`

Un seul des trois champs `url`, `app`, `path` (sinon `400`).

```ts
// Requête
{ url: string }                    // http:// ou https:// uniquement → navigateur par défaut de la machine
| { app: string }                  // nom (ex. "Visual Studio Code") ou chemin d'un .app listé par /api/apps → lance ou met au premier plan
| { path: string; app?: string }   // fichier/dossier DANS un projet configuré → Finder, ou l'appli donnée

// 200
{ ok: true }
```

Erreurs : `400` (schéma d'URL refusé, paramètres), `403 project_not_allowed` (chemin hors projets), `404 not_found` (appli ou chemin inconnu).

Usage typique : depuis `/api/system` → `ports[].url`, bouton « ouvrir sur la machine » ; depuis une session, « ouvrir le projet dans VS Code » (`{ path: session.projectPath, app: "Visual Studio Code" }`).

## 7 quater. Notifications push *(v0.8)*

Une notification sur l'iPhone (PWA installée, iOS ≥ 16.4) ou le PC quand une conversation **attend l'utilisateur**, même app fermée. Toucher la notification ouvre cette conversation. Standard Web Push (VAPID), clés gardées sur la machine (`~/.agent-hub/vapid.json`), abonnements persistants (`~/.agent-hub/push-subscriptions.json`).

**`GET /api/push/vapid`** → `200 { publicKey: string }` (base64url, à passer à `pushManager.subscribe({ applicationServerKey })`).

**`POST /api/push/subscriptions`** `{ subscription: PushSubscriptionJSON /* endpoint, keys.p256dh, keys.auth */; deviceId: string; label?: string /* "iPhone", "PC" */ }` → `201 { ok: true }`. Idempotent par `endpoint` (remplace). Un même `deviceId` ne garde que son dernier `endpoint`. `400` si `endpoint`/`keys` manquent.

**`DELETE /api/push/subscriptions`** `{ endpoint: string }` → `200 { ok: true }` (inconnu → `200` aussi).

**`POST /api/push/test`** `{ endpoint: string }` → envoie tout de suite une notification `kind: "test"` → `200 { ok: true }` ; `404` abonnement inconnu ; `502` + message du service push si l'envoi échoue.

**Quand** (une notification par transition) :

| Événement | `kind` | `body` |
|---|---|---|
| `permission.request` `kind: "permission"` | `"permission"` | `request.title` (ex. « Claude veut exécuter : npm test ») |
| `permission.request` `kind: "question"` | `"question"` | la 1ʳᵉ question |
| `session.status` `running → waiting_input` (fin de tour), hors question | `"input"` | début du dernier texte assistant (120 car.) |
| `session.status` → `waiting_permission` d'une session `source: "terminal"` | `"permission"` | « Attend une validation dans un terminal de la machine / du PC » |

Rien pour `error`/`done`. Les sessions `source: "terminal"` ne notifient que l'attente de validation.

*(v0.10)* Fin de tour (`kind: "input"`) d'une session **`tmux`** : pas de notification si l'utilisateur a touché le clavier ou la souris **de la machine** dans les 2 dernières minutes (il est devant le terminal). Les validations et questions sont toujours notifiées.

**Contenu** (chiffré, `TTL` 3600, `Urgency: high`, `Topic` = sessionId sans tirets tronqué à 32 car. : une nouvelle notification de la même session remplace l'ancienne chez le service push) :

```ts
type PushPayload = {
  v: 1;
  kind: "permission" | "question" | "input" | "test";
  sessionId: string;        // "" pour "test"
  title: string;            // titre de la session (« agent-hub » pour "test")
  body: string;
  url: string;              // "/#/s/<sessionId>" ("/" pour "test")
  ts: string;
};
```

Le service worker du hub affiche `title`/`body`, `tag` = sessionId, et ouvre `url` au toucher.

**Pas de doublon quand l'utilisateur regarde** : le hub envoie sur le WebSocket `{ type: "presence", deviceId, visible, sessionId? }` à la connexion et à chaque changement de visibilité. Aucune notification n'est envoyée aux abonnements d'un `deviceId` dont un WebSocket **ouvert** a dit `visible: true` en dernier. Socket fermé = pas visible.

Abonnement qui répond `404`/`410` → supprimé. Les clés ne sont jamais journalisées.

## 7 quinquies. Moteurs : Hermes Agent + LM Studio *(v0.9)*

Claude Code reste le moteur principal. En option, une session peut tourner avec **Hermes Agent** (Nous Research, installé sur la machine) sur un **modèle local de LM Studio** (Qwen, Gemma…) : gratuit, hors limites Claude. Le serveur pilote `hermes acp` (Agent Client Protocol, un process par session).

### `GET /api/engines`

```ts
// 200
{ engines: Engine[] }      // v0.17 : IA choisies (config.json `engines`), la préférée en premier

type Engine = {
  id: "claude" | "hermes" | "gemini" | "codex"; // gemini, codex : v0.17, §7 decies
  name: string;            // "Claude Code", "Hermes · LM Studio"
  available: boolean;      // hermes : binaire présent ET serveur LM Studio joignable
  reason?: string;         // si !available, phrase à afficher (ex. « LM Studio n'est pas lancé sur la machine »)
  version?: string;        // ex. "0.17.0"
  runIn: ("sdk" | "terminal")[];           // hermes : ["sdk"] (dans le hub uniquement)
  permissionModes: PermissionMode[];       // hermes : ["default", "acceptEdits", "auto", "bypassPermissions"]
  defaultPermissionMode: PermissionMode;   // hermes : "default" (v0.15, avant : "bypassPermissions") ; réglable : `hermes.defaultPermissionMode`
  defaultModel?: string;   // hermes : modèle par défaut de Hermes
  models?: EngineModel[];  // hermes : modèles de chat de LM Studio (embeddings et whisper exclus), chargés d'abord
};

type EngineModel = {
  id: string;              // à passer tel quel dans POST /api/sessions { model }, ex. "qwen/qwen3.8-27b"
  name: string;            // affichage
  loaded: boolean;         // déjà en mémoire dans LM Studio (sinon le 1er message attend le chargement : 10 s à 1 min)
  vision: boolean;         // accepte les images
  contextLength?: number;  // tokens
  quantization?: string;   // ex. "4bit", "Q8_0"
  arch?: string;           // ex. "qwen3_5", "gemma4"
  sizeBytes?: number;
};
```

**Moteur `claude`** : `models` = les modèles de l'abonnement, comme `/model` dans Claude Code (`id` = `"default"`, `"opus"`, `"sonnet"`, `"fable"`, `"haiku"` ou un id complet), avec en plus `description`, `resolvedModel` (ex. `"claude-opus-5-5"`), `effortLevels` (niveaux acceptés par ce modèle ; absent = pas de réglage d'effort), `defaultEffort` (celui des réglages Claude Code de l'utilisateur), `fastMode`. `loaded`/`vision` valent `true`. Liste donnée par le Claude Code **installé** sur la machine, relue dès qu'il change de version et au plus toutes les 10 min (un nouveau modèle apparaît donc tout seul). Si `~/.claude/settings.json` fixe `model` (ex. `"opus"` = toujours le dernier Opus), l'entrée `"default"` décrit ce modèle-là (`name` « Par défaut · Opus 5.6 », `resolvedModel`, `effortLevels`) : c'est lui qu'utilise une session lancée sans `model`. À passer dans `POST /api/sessions { model, effort }` (hub et `runIn: "terminal"`) et `PATCH`.

**Vitesse (Hermes)** : un modèle local doit d'abord « lire » le prompt de Hermes : consignes + outils (~8 000 tokens, identiques pour **tous** les projets depuis v0.10 ; le serveur retire les outils lourds) puis le contexte du projet (dossier, `CLAUDE.md`/`AGENTS.md`, état git : de ~100 à ~6 000 tokens). Sur un Mac Apple Silicon récent, un 27B lit ~100 tokens/s. LM Studio garde en cache ce qu'il a déjà lu tant que le modèle reste chargé : une fois consignes + outils préchauffés (route ci-dessous ; automatique avec `hermes.autoWarm: true`, coupé par défaut depuis v0.15), on a **1ʳᵉ action en ~20 s** sur un 27B (au lieu de 160 s), plus ~1 s par 100 tokens de contexte la 1ʳᵉ fois dans un projet. `EngineModel.cache` : `"warm"`, `"warming"`, absent (froid : ~1–2 min la 1ʳᵉ fois).

**`POST /api/engines/hermes/warmup`** `{ model?: string; projectPath?: string; reasoning?: string /* v0.10 */ }` → `202 { ok: true, model, started: boolean }` : lance en arrière-plan une conversation jetable pour mettre le prompt en cache. À appeler quand l'utilisateur choisit un modèle Hermes dans le lanceur (avant d'avoir fini de taper). `started: false` si déjà en cours. `503` si Hermes indisponible, `400` modèle inconnu.

### Lancer : `POST /api/sessions` `{ engine: "hermes", projectPath, prompt, model?, permissionMode?, images? }`

- `runIn` doit être `"sdk"` (sinon `501 not_supported`). `resumeFrom` non accepté.
- `model` : `EngineModel.id` (défaut : `defaultModel`). Inconnu → `400`. Images : seulement si `vision`.
- `Session` : `source: "sdk"`, `engine: "hermes"`, `model` = id LM Studio, `hermesSessionId`, `stats.costUsd = 0`, `context` mis à jour à chaque tour.
- Ensuite **tout le reste du contrat s'applique** : messages (`text`, `thinking`, `tool_use`, `tool_result`, `result`, `message.delta` en direct), `permission.request`, `interrupt`, `PATCH permissionMode`, `DELETE`, reprise d'une session `done` par `POST /messages` (même conversation Hermes), push.
- `tool.name` = outil Hermes (`terminal`, `read_file`, `write_file`, `patch`, `search_files`, `web_search`, `browser_*`…), `tool.summary` = titre donné par Hermes (ex. « terminal: npm test »).
- **Permissions** (`permissionMode`) :
  - `bypassPermissions` : **tout est accepté par le serveur**, aucune demande au hub (seules les commandes que Hermes interdit en dur restent bloquées).
  - `auto` : fichiers modifiés sans demander ; commandes jugées dangereuses par Hermes → `permission.request`.
  - `acceptEdits` : modifications dans le projet sans demander ; fichiers sensibles et commandes dangereuses → `permission.request`.
  - `default` : demande avant chaque modification de fichier et commande dangereuse.
  - `plan` → `400`.
- `permission.request` Hermes : `canRemember: true` (« toujours pour cette session »). `kind: "question"` n'existe pas pour Hermes.
- Les premiers messages peuvent être lents (chargement du modèle par LM Studio, prompt système de ~14 000 tokens).

## 7 sexies. Limites Claude en direct *(v0.9)*

Où en est l'abonnement Claude (comme `/usage` dans Claude Code).

### `GET /api/usage` (`?refresh=1` force une nouvelle lecture)

```ts
// 200
{ usage: ClaudeUsage }

type ClaudeUsage = {
  available: boolean;       // false : limites inconnues (clé API, pas de forfait, lecture impossible → voir error)
  plan?: string;            // "pro" | "max" | "team" | "enterprise"
  windows: UsageWindow[];   // dans l'ordre donné par Anthropic (session d'abord)
  extraUsage?: { enabled: boolean; usedCredits?: number; monthlyLimit?: number; currency?: string };
  breakdown?: { label: string; percent: number }[]; // répartition de l'usage de la semaine (Claude Code, Chats, Cowork…), percent = part de la limite
  fetchedAt: string;        // date de la lecture
  error?: string;
};

type UsageWindow = {
  kind: string;             // "session" (5 h glissantes) | "weekly_all" | "weekly_scoped" | … (ne pas classer sur le label)
  group: string;            // "session" | "weekly" | …
  label: string;            // prêt à afficher : « Session (5 h) », « Semaine », « Semaine · Opus »…
  percent: number;          // 0–100, part utilisée
  resetsAt?: string;        // ISO, remise à zéro
  severity?: string;        // "normal" | "warning" | "critical" (couleur de la jauge)
  active?: boolean;         // la limite qui s'applique en ce moment
  projectedFullAt?: string; // (v0.10) au rythme de la dernière heure, date où la fenêtre atteindrait 100 % — seulement si c'est AVANT resetsAt
  ratePerHour?: number;     // (v0.10) points de % consommés par heure sur la dernière heure (≥ 2 mesures)
};
```

Fraîcheur : cache 60 s ; relu toutes les 2 min tant qu'au moins un hub est connecté, et ~5 s après chaque fin de tour Claude. Chaque changement → événement WS `usage.updated { usage }`. Lecture ≈ 1 s (lance brièvement Claude Code, sans consommer de quota).

## 7 septies. Images produites par l'agent *(v0.9)*

Quand l'agent crée, capture, lit ou cite une image (ex. « voici la photo : /Users/…/photo.png », capture d'écran, image générée par un outil MCP, `Read` d'une image), le serveur l'attache au `Message` : `images: MessageImage[]` sur les messages `assistant` (`text`) et `tool` (`tool_result`), toutes sources confondues (sdk, tmux, terminal, hermes).

Détection (au plus 8 images par message, dédoublonnées) :
- chemins de fichiers image **existants** sur la machine (`.png .jpg .jpeg .gif .webp .heic .svg`) cités dans le texte (absolus, `~/…`, `file://…`, ou relatifs au dossier de la session, y compris dans `![](…)` et entre backticks) ;
- dans un `tool_result` : **images renvoyées en contenu** (base64 : `Read` d'une image, outils MCP) enregistrées dans `~/.agent-hub/uploads/` ; sinon chemins cités dans le résultat **ou dans l'entrée de l'outil** (`file_path`, `path`, commande `screencapture …` : le fichier n'existe qu'après l'outil, donc l'image est attachée au `tool_result`, jamais au `tool_use`) ;
- URLs `https://…` d'images (extension image, ou `![](https://…)`) → `{ url }`.

### `GET /api/files?path=<chemin absolu>[&maxWidth=N]` → l'image

- Corps = le fichier, `Content-Type` = son type, `Cache-Control: private, max-age=86400`, `Content-Security-Policy: default-src 'none'`.
- `maxWidth` (160–4096) : réduite en JPEG (vignettes, téléphone) ; sans effet sur SVG/GIF.
- Uniquement les images (extensions ci-dessus, 50 Mo max) : autre chose → `415`, absent → `404`.
- Auth : header `Authorization` (fetch → blob, comme `/api/screen/shot`), **ou** `?token=` pour pouvoir l'utiliser directement dans `<img src>`.
- Sert aussi pour les images jointes par l'utilisateur (v0.7, `Message.images[].path`).

Côté hub (proposition) : vignettes sous le message, toucher → visionneuse plein écran (zoom, glisser entre les images du fil, enregistrer/partager).

## 7 septies bis. Vidéos de l'agent, images figées, commandes « / » *(v0.12)*

But : voir sur le téléphone les vidéos que l'agent annonce (« l'aperçu est prêt : `livrables/x/apercu.mp4` »), ne plus voir une image en double dont une vide, et ne plus voir « réfléchit » après une commande `/…` qui ne lance pas de tour.

### Vidéos : `Message.videos`

```ts
type MessageVideo = { mediaType: string /* video/mp4, video/quicktime, video/webm */; path: string; name: string; sizeBytes: number };
```

- Mêmes règles de détection que les images (§7 septies) pour les fichiers **existants** `.mp4 .m4v .mov .webm` (absolus, `~/…`, relatifs au dossier de la session, entre backticks…), sur les messages `assistant` (`text`) et `tool` (`tool_result`), 4 max par message.
- Les messages `assistant` déjà enregistrés sont relus une fois au chargement de la session (les vidéos annoncées avant la v0.12 apparaissent aussi).
- Le fichier n'est **pas** copié (taille) : s'il est supprimé, `GET /api/files` répond `404`.

### `GET /api/files` étendu

- Vidéo : corps = le fichier, avec **`Range`** (`206 Partial Content`, `Accept-Ranges: bytes`) — indispensable pour Safari iOS. Jusqu'à 4 Go. Auth : `?token=` (une balise `<video src>` ne peut pas envoyer de header).
- Vidéo **avec `maxWidth`** : une image JPEG tirée de la vidéo (vers 1 s), pour la vignette.

### Images figées

- Une image citée par chemin (§7 septies) est **copiée** dans `~/.agent-hub/uploads/` (nom = empreinte du contenu) au moment du message : `path` pointe vers la copie, `name` garde le nom d'origine. L'image reste celle du moment même si l'agent écrase ou supprime le fichier ensuite (`/tmp/_c.png` réécrit trois fois → trois images différentes).
- `Read` d'une image déjà attachée dans les 40 messages précédents (même contenu) : rien n'est ajouté (avant : la même image deux fois).

### Commandes « / » (sessions `tmux`)

`POST /api/sessions/:id/messages` avec un texte qui commence par `/` (ex. `/clear`, `/compact`, `/cost`, une commande perso) : le statut ne passe **pas** d'office à `running`. Le serveur regarde le terminal (≈ 1,5 s, 4 s, 10 s) : Claude travaille (« esc to interrupt ») → `running`, sinon → `waiting_input`. Les commandes qui lancent un tour (skills, commandes perso) passent bien en `running`.

## 7 octies. Modèles locaux chargés (LM Studio) *(v0.11)*

Voir ce qui occupe la mémoire de la machine et **éjecter** un modèle pour libérer de la RAM (ou en charger un à l'avance).

### `GET /api/lmstudio/models`

```ts
// 200
LocalModelsState

type LocalModelsState = {
  running: boolean;            // serveur LM Studio joignable
  reason?: string;             // si !running
  memory: { totalBytes: number; usedBytes: number }; // RAM de la machine (comme /api/system)
  loadedBytes: number;         // somme des sizeBytes des modèles chargés (poids seulement ; le contexte ajoute un peu)
  models: LocalModel[];        // chargés d'abord, puis par nom ; embeddings inclus (type "embedding")
};

type LocalModel = {
  id: string;                  // clé LM Studio = EngineModel.id (§7 quinquies)
  name: string;                // ex. "Gemma 4 31B Instruct"
  type: "llm" | "vlm" | "embedding" | string;
  sizeBytes: number;           // taille des poids ≈ RAM occupée une fois chargé
  params?: string;             // ex. "31B"
  quantization?: string;       // ex. "Q4_K_S", "4bit"
  format?: string;             // "gguf" | "mlx"
  loaded: boolean;
  maxContextLength?: number;   // (v0.13) contexte maximal du modèle = taille par défaut au chargement
  instances: {                 // vide si non chargé (en général 0 ou 1)
    id: string;                // à passer à unload
    contextLength?: number;
    ttlSeconds?: number;       // éjection automatique par LM Studio dans N s (si configurée)
  }[];
  activeSessions: number;      // sessions Hermes non terminées sur ce modèle
  busy: boolean;               // une session Hermes est en train de l'utiliser (running / waiting_permission)
  warming?: boolean;           // préchauffage Hermes en cours (annulé automatiquement si on éjecte)
};
```

### `POST /api/lmstudio/models/unload` `{ model: string; instanceId?: string; force?: boolean }`

→ `200 { ok: true; unloaded: string[]; state: LocalModelsState }`. Sans `instanceId` : toutes les instances du modèle.
- `409 conflict` si `busy` (une session Hermes travaille dessus) sauf `force: true` (le tour en cours échouera). Une session Hermes **au repos** sur ce modèle reste utilisable : LM Studio le rechargera au prochain message (lent).
- `404` modèle non chargé, `503` LM Studio injoignable.

### `POST /api/lmstudio/models/load` `{ model: string; contextLength?: number }`

→ `200 { ok: true; state: LocalModelsState; contextLength?: number /* v0.13 : taille chargée */; reduced?: true /* v0.13 */ }` **une fois le modèle chargé** (10 s à 2 min selon la taille : afficher un indicateur). Le serveur lance ensuite le préchauffage Hermes de ce modèle. `400` modèle inconnu, `409` déjà chargé, `507` (`internal`) pas assez de mémoire selon LM Studio (message tel quel), `503` LM Studio injoignable.

*(v0.13)* **Taille du contexte** : sans `contextLength`, le modèle est chargé à son **maximum** (`maxContextLength`, souvent 262 144) ; si LM Studio refuse faute de mémoire, le serveur réessaie à 131 072 puis 65 536 (minimum de Hermes) et répond `reduced: true` (le hub le signale). Avec `contextLength` (choisi par l'utilisateur, ex. 131 072, 65 536, 32 768 ; plafonné au maximum du modèle) : exactement cette taille, `507` si elle ne tient pas. Hermes ne charge plus de modèle lui-même : quand une session Hermes (ou un préchauffage) a besoin d'un modèle non chargé, **le serveur le charge au maximum** de la même façon, avec un message `system` « Chargement de … (contexte maximal)… » puis « … chargé · contexte 256k » (avant, Hermes chargeait à 64 000 et chargeait aussi son modèle par défaut à chaque nouvelle session).

Événement WS `lmstudio.updated` (données = `LocalModelsState`) après un chargement/une éjection, et quand l'état change dans LM Studio (vérifié toutes les 15 s tant qu'un hub est connecté).

Proposition d'UI (page de la machine) : *(v0.13)* sous « Charger un modèle… », un choix **Contexte** (Maximum par défaut, 128k, 64k, 32k) et « jusqu'à 256k » sur chaque modèle non chargé. Section « Modèles locaux » : barre RAM (`memory`) avec la part des modèles (`loadedBytes`), une ligne par modèle chargé (nom, taille, contexte, « utilisé par N sessions », bouton **Éjecter**, confirmation si `activeSessions > 0`), puis « Charger un modèle… » (liste des non chargés, taille affichée).

---

## 7 nonies. Widget iPhone *(v0.14)*

### `GET /api/widget`

Résumé en **lecture seule** des conversations, pour le widget d'écran d'accueil. Aucun contenu de message, aucune commande entière.

```ts
// 200 (triées : ce qui attend l'utilisateur d'abord ; 30 max)
{
  ts: string;
  sessions: Array<{
    id: string;
    title: string;          // 80 car. max
    project: string;        // 40 car. max
    state: "permission" | "question" | "reply" | "error" | "running" | "idle" | "done";
    detail?: string;        // 60 car. max, ex. "Modifie Thread.tsx" (permission et running)
    updatedAt: string;
  }>
}
```

`reply` = tour terminé, attend une réponse. `idle` = au repos (> 12 h) ou ouverte dans un terminal de la machine / du PC. `done` : dernières 24 h seulement.

**Accès** : token habituel, **ou** identité Tailscale (un widget ne peut pas garder de token). `tailscale serve` ajoute `Tailscale-User-Login` ; il est accepté seulement si la connexion vient de la machine elle-même (le relais de `tailscale serve`) et s'il vaut `WIDGET_TAILSCALE_LOGIN` (`.env`). Variable vide → token obligatoire. Aucune autre route n'accepte cette identité.

## 7 decies. Choix des IA, Gemini, Codex, « Continuer avec… » *(v0.17)*

**Choix.** `engines` dans `server/config.json` : IA proposées, la préférée d'abord. Absent : Claude et Hermes, plus Gemini et Codex s'ils sont installés. `GET /api/engines` ne rend que celles-là ; lancer Gemini ou Codex sans l'avoir choisi → `400`.

**Gemini** (Antigravity CLI, `agy`) et **Codex** (Codex CLI) tournent toujours dans un vrai terminal.

- `Engine` : `runIn: ["terminal"]`, `available: false` et `reason` si l'outil n'est pas installé ou pas connecté. `permissionModes` : Gemini `auto`, `acceptEdits`, `default`, `plan` ; Codex `auto`, `acceptEdits`, `default`. `models` peut manquer juste après le démarrage. Pour Gemini, l'effort fait partie de l'id du modèle ; pour Codex, `effortLevels`.
- `POST /api/sessions` `{ engine, projectPath, prompt?, title?, model?, effort?, permissionMode?, images?, openWindow? }`. `runIn: "sdk"` → `501`. Reprise : `resumeFrom` = id d'une session terminée, le moteur est déduit.
- `Session` : `source: "tmux"`, `engine`, `geminiConversationId?` / `codexSessionId?` (connus après le premier message).
- `/screen`, `/keys`, `/terminal`, `/interrupt`, `/messages`, `DELETE` : comme les autres sessions `tmux`. `POST /messages` → `409` si une boîte de dialogue est ouverte.
- Permissions lues à l'écran → `permission.request`. `toolName` : `"Folder"` (dossier à approuver, une fois par projet), `"Chrome"` (`input.url` = domaine ; `remember` l'autorise pour toutes les sessions Gemini), `"Subagent"`, sinon `"Bash"`. Codex : `canRemember` = ne plus demander pour les commandes qui commencent ainsi. Un autre dialogue donne `waiting_permission` sans demande : y répondre par `/keys`.
- `PATCH` : `title` seulement ; `model`, `effort`, `permissionMode` → `501`. `stats` reste à 0.

**« Continuer avec… »** `POST /api/sessions/:id/handoff` `{ engine: "claude" | "gemini" | "codex", prompt?, model?, permissionMode?, openWindow? }` → `201 { session }` : nouvelle session de l'autre IA, même projet ; celle de départ reste inchangée. Le serveur écrit un résumé dans `~/.agent-hub/handoffs/` depuis l'historique et git, sans appeler l'IA de départ ; secrets reconnus retirés, au mieux. Sans `prompt`, la nouvelle IA fait le point et attend. `409` si un tour est en cours ou si la conversation est vide ; `400` si `engine` est inconnu ou déjà celui de la session.

**Projets.** `Project.agents` : IA déjà utilisées dans ce dossier (parmi celles choisies). Un tel dossier est un projet, comme avec l'historique Claude Code (§1.1). `conversations: 0` = dossier ouvert dans l'app Antigravity, nombre inconnu.

---

## 8. Sécurité & réseau

*(v0.7)* **HTTPS pour le téléphone** : `tailscale serve --bg 8787` publie `https://<machine>.<tailnet>.ts.net`, joignable seulement depuis le tailnet, avec un certificat valide. Le serveur y sert **le hub lui-même** (`server/hub-dist/`) et l'API et le WebSocket (`wss://…/ws`) sur la même adresse. Les fichiers du hub sont publics (sans token) ; `/api` et `/ws` demandent toujours le token.

- Le serveur coupe toute connexion dont l'IP source n'est pas loopback, un réseau local privé (10/8, 172.16/12, 192.168/16, 169.254/16), Tailscale (100.64/10) ou une adresse IPv6 locale.
- Pas de TLS intégré (réseau privé / tunnel WireGuard de Tailscale). Recommandé : passer par Tailscale.
- `projectPath` est validé contre la liste des projets configurés.

---

## 9. Journal des versions

| Version | Changements |
|---|---|
| 0.17 | **Choix des IA, Gemini, Codex** (§7 decies) : `engines` dans `config.json` ; `engine: "gemini"` et `"codex"` ; `POST /api/sessions/:id/handoff` ; `Project.agents`, `Session.geminiConversationId`, `Session.codexSessionId`. Rien de cassant. |
| 0.16 | **Langues** : les messages du serveur (`error.message`, titres de demandes, messages système, notifications) sont en français ou en anglais selon l'en-tête `Accept-Language` de la dernière requête `/api` (hors `/api/files`) ; toute langue autre que le français donne l'anglais. Charge utile des notifications : `lang: "fr" \| "en"` en plus. `error.code` ne change pas : c'est lui qu'un client doit tester. |
| 0.15 | **macOS et Windows** : `platform` et `features` dans `GET /api/health` et `hello` (§2) ; terminaux pilotables sous Windows et sur un Mac sans tmux, par le terminal intégré (§7) ; `resumeFrom` avec `runIn: "sdk"` (§3.2) ; images jointes à un terminal séparées par ` \| ` (§3.5) ; Hermes : mode par défaut `default`, préchauffage automatique coupé par défaut. Rien de cassant. |
| 0.14 | **Widget iPhone** (§7 nonies) : `GET /api/widget`, lecture seule, accès par identité Tailscale (`WIDGET_TAILSCALE_LOGIN`). Rien de cassant. |
| 0.13 | (§7 octies) chargement au contexte maximal par défaut (repli 131 072 → 65 536 si la mémoire manque, `reduced`), `contextLength` choisi respecté à l'identique, `LocalModel.maxContextLength`, `contextLength`/`reduced` dans la réponse de `load` ; le serveur charge lui-même les modèles des sessions Hermes (au maximum). Rien de cassant. |
| 0.12 | (§7 septies bis) `Message.videos` + `GET /api/files` pour les vidéos (Range, vignette avec `maxWidth`) ; images citées figées (copie) et `Read` sans doublon ; statut juste après une commande `/` (tmux). Rien de cassant. |
| 0.11 | **Modèles locaux** (§7 octies) : `GET /api/lmstudio/models`, `POST /api/lmstudio/models/unload`, `POST /api/lmstudio/models/load`, événement `lmstudio.updated`. Rien de cassant. |
| 0.10 | **Optimisations** : réflexion Hermes (`EngineModel.reasoningOptions`/`defaultReasoning`, `reasoning` sur `POST /api/sessions`, `PATCH` et `Session`) ; préchauffage automatique des modèles chargés ; prévision des limites (`UsageWindow.projectedFullAt`, `ratePerHour`) ; push : pas de notification de fin de tour quand l'utilisateur est actif sur la machine (§7 quater). Rien de cassant. |
| 0.9 | **choix du modèle et de l'effort** (Claude : `GET /api/engines` → modèles + `effortLevels`, `effort` sur `POST /api/sessions` hub et terminal, `PATCH { model, effort }`, `Session.effort` ; Hermes : modèles LM Studio, `PATCH { model }`), préchauffage `POST /api/engines/hermes/warmup` ; moteur **Hermes + LM Studio** (§7 quinquies : `GET /api/engines`, `engine` sur `POST /api/sessions` et `Session`, `hermesSessionId`, `context`) ; **limites Claude** (§7 sexies : `GET /api/usage`, événement `usage.updated`) ; **images produites par l'agent** (§7 septies : `Message.images` sur assistant/tool, `MessageImage.url`/`name`, `GET /api/files`). Rien de cassant. |
| 0.8 | **Notifications Web Push** (§7 quater) : `GET /api/push/vapid`, `POST`/`DELETE /api/push/subscriptions`, `POST /api/push/test`, message WS `presence` (§5.3). Rien de cassant. |
| 0.7 | **Ergonomie** : `DELETE` sur toutes les sessions tmux ; `GET /api/sessions/:id/screen` ; `POST /api/sessions/:id/keys` ; titres tmux/terminal = ai-title sinon 1er message ; `images` sur `POST /messages` et `POST /api/sessions`, `Message.images`. Rien de cassant. |
| 0.6 | **Projets = historique Claude Code + Bureau** : dossiers de `~/.claude.json` et `~/.claude/projects`, tous les dossiers des `projectRoots` (git ou non, groupes), tous autorisés, champs `git`, `group`, `lastActivityAt`, `lastClaudeAt`, `claudeConversations`, `stack`, `hasClaudeMd`, tri par activité ; `runIn: "terminal"` sans prompt ; `GET /api/projects/:id/conversations` ; `resumeFrom: "claude:<id>"`. Rien de cassant. |
| 0.5 | **Mode `auto`** : nouvelle valeur de `PermissionMode`, **défaut du serveur** (config `defaultPermissionMode`) ; une action bloquée sans demande produit un `Message` `system` « Action bloquée … ». **Terminal** (§7 ter) : `POST /api/sessions` `runIn: "terminal"` (+ `openWindow`, `resumeFrom`) ; `POST /api/sessions/:id/terminal` ; nouvelle source `"terminal"` (sessions Terminal hors tmux, lecture seule) ; `Session.tmux.launchedByHub`, `Session.terminal` ; `DELETE` possible sur les sessions tmux créées par le hub. Rien de cassant (le hub doit juste accepter la nouvelle valeur de `source`). |
| 0.4 | **Écran & lancement** (§7 bis) : `GET /api/screen/displays`, `GET /api/screen/windows`, `GET /api/screen/shot` (JPEG), `GET /api/apps`, `POST /api/open` ; nouveau code d'erreur `permission_required` (403). Rien de cassant. |
| 0.3 | `GET /api/sessions` masque les `done` de plus de 7 jours sauf `?all=1` (§3.1) ; **`PATCH /api/sessions/:id`** `{permissionMode?, title?}` (§3.8, l'ancien §3.8 DELETE devient §3.9) ; CORS autorise `PATCH`. Rien de cassant. |
| 0.2 | **CORS** (§0.2) ; **sessions tmux** figées (§7) ; précisions `thinking` vide, texte partiel après interruption, dédoublonnage par `(sessionId, seq)` (§1.3) ; `contractVersion` devient une chaîne libre |
| 0.1 | Version initiale |
