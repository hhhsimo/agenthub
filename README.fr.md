<p align="center"><img src="docs/logo.svg" alt="agenthub" width="420"></p>

<p align="center"><b>Lance et pilote Claude Code, Gemini et Codex sur ton ordinateur, depuis ton téléphone.</b><br>macOS et Windows · hébergé chez toi · <a href="README.md">English</a></p>

---

agenthub tourne sur l'ordinateur où tu codes. Ouvre-le depuis ton téléphone, une tablette ou un autre PC, choisis un projet, et un vrai terminal Claude Code, Gemini ou Codex démarre sur ta machine. Tu le suis, tu lui réponds et tu valides ce qu'il fait, où que tu sois.

## Ce que ça fait

- **L'IA de ton choix.** Claude Code, Gemini (Antigravity CLI), Codex, ou des modèles locaux. Un seul ou plusieurs, avec tes propres comptes. [Comment ça marche](docs/assistants.fr.md)
- **Changer d'IA en cours de route.** « Continuer avec… » passe une conversation à une autre IA, avec un résumé préparé sur ton ordinateur.
- **Terminaux à distance.** Un toucher ouvre le vrai outil interactif dans le dossier d'un projet, avec tes réglages, tes skills et tes connecteurs. Une fenêtre s'ouvre aussi sur l'ordinateur, et les deux côtés pilotent la même session. Tu peux lire l'écran du terminal, envoyer du texte ou des touches, le fermer, reprendre une conversation passée.
- **Agents sans terminal** (Claude et modèles locaux). La même chose en direct sous forme de conversation, sans rien ouvrir sur l'ordinateur.
- **Validations.** Quand un agent demande une permission ou pose une question, tu réponds depuis le téléphone.
- **Projets.** Retrouve tes dossiers, et ceux où Claude Code, Gemini ou Codex a déjà travaillé.
- **Ton ordinateur en un coup d'œil.** Écran ou fenêtre en direct, processeur, mémoire, GPU, serveurs de dev, lancement d'applis.
- **Dictée** (facultatif). Maintiens pour parler ; la transcription se fait sur ton ordinateur avec whisper.cpp.
- **Notifications** quand un agent a besoin de toi ou a fini.
- **Modèles locaux** (facultatif), avec [Hermes Agent](https://github.com/NousResearch/hermes-agent) et [LM Studio](https://lmstudio.ai).

L'app, les messages du serveur et l'installeur parlent **français et anglais**. L'app suit la langue de ton navigateur ; tu peux la changer dans les Réglages.

## Installer

Il faut [Node.js](https://nodejs.org) 22 ou plus récent et [Git](https://git-scm.com). L'installeur t'aide pour les assistants IA.

**macOS**

```bash
curl -fsSL https://raw.githubusercontent.com/hhhsimo/agenthub/main/install.sh | bash
```

**Windows** (PowerShell, Windows 10 1809 ou plus récent)

```powershell
irm https://raw.githubusercontent.com/hhhsimo/agenthub/main/install.ps1 | iex
```

**Ou à la main, sur les deux**

```bash
git clone https://github.com/hhhsimo/agenthub.git
cd agenthub
npm run setup
```

L'installeur demande où sont tes projets et **quels assistants IA tu veux**, crée un token secret, construit le tout, et propose les parties facultatives : la dictée et le démarrage avec ta session. À la fin, il affiche un lien et un QR code : scanne-le avec ton téléphone et tu es connecté.

## Commandes utiles

À lancer dans le dossier d'agenthub.

| Commande | Effet |
|---|---|
| `npm run link` | Affiche le lien de connexion et le QR code |
| `npm start` | Lance le serveur dans cette fenêtre |
| `npm run service -- install` | Le lance en arrière-plan et à chaque ouverture de session |
| `npm run service -- status` | Aussi `start`, `stop`, `restart`, `logs`, `uninstall` |
| `npm run agents` | Choisit les assistants IA : Claude, Gemini, Codex, modèles locaux |
| `npm run voice` | Installe la dictée (whisper.cpp et un modèle) |
| `npm run update` | Récupère la dernière version, reconstruit, redémarre |
| `npm run doctor` | Vérifie l'installation et dit quoi corriger |

Rien ne se met à jour tout seul : c'est toi qui décides quand lancer `npm run update`.

## macOS et Windows

| | macOS | Windows |
|---|---|---|
| Terminaux à distance | tmux s'il est installé, sinon intégrés | intégrés (ConPTY) |
| Fenêtre sur l'ordinateur | Terminal | Windows Terminal, sinon la console |
| Sessions `claude` ouvertes à la main | lecture seule ; pilotables si ouvertes dans tmux | lecture seule |
| Codex | oui | oui |
| Gemini | oui | non testé |
| Écran, fenêtres, applis | oui ; demande l'autorisation Enregistrement de l'écran | oui ; pas quand la session est verrouillée |
| Dictée | whisper.cpp par Homebrew | version compilée de whisper.cpp |
| Démarrage avec la session | LaunchAgent | dossier Démarrage |
| Hermes et LM Studio | oui | non testé |

Avec le terminal intégré, une session continue quand tu fermes sa fenêtre ou que tu redémarres le serveur.

## Accès à distance

Sur le même Wi-Fi, le lien affiché par `npm run link` suffit. Pour partout ailleurs, utilise [Tailscale](https://tailscale.com) : installe-le sur l'ordinateur et sur le téléphone avec le même compte, puis lance ceci sur l'ordinateur :

```bash
tailscale serve --bg 8787
```

Ton téléphone atteint alors agenthub à l'adresse `https://<ordinateur>.<tailnet>.ts.net`, visible seulement par tes appareils. Les navigateurs exigent HTTPS pour la dictée, les notifications et l'installation sur l'écran d'accueil : ça vaut donc le coup même à la maison.

**N'ouvre jamais le port sur internet.** Quiconque a le token contrôle ton ordinateur. Voir [SECURITY.md](SECURITY.md) (en anglais).

## Connexion à Gemini et à Codex

Lance `agy login` ou `codex login` une fois sur l'ordinateur. Chaque outil garde ses identifiants ; agenthub ne les voit jamais. Détails, limites et conditions de chaque fournisseur : [docs/assistants.fr.md](docs/assistants.fr.md).

## Connexion à Claude

agenthub ne voit pas, n'enregistre pas et ne demande pas tes identifiants Claude. Il pilote le Claude Code installé sur ta machine, et c'est Claude Code qui gère l'authentification.

Les conditions d'Anthropic indiquent que les produits construits sur le Claude Agent SDK doivent utiliser une **clé API**, et que les développeurs ne peuvent pas proposer la connexion claude.ai ni faire passer des requêtes par l'abonnement de leurs utilisateurs. Pour utiliser une clé API, mets-la dans `server/.env` et redémarre :

```ini
ANTHROPIC_API_KEY=sk-ant-...
```

Sans clé, Claude Code utilise la connexion qu'il a déjà sur ta machine. Lis [les règles d'Anthropic](https://code.claude.com/docs/en/legal-and-compliance) et décide de ce qui s'applique à ton usage.

## Configuration

L'installeur écrit les deux fichiers. Aucun n'est jamais commité.

**`server/.env`** (redémarrer après un changement)

| Variable | Défaut | Rôle |
|---|---|---|
| `AGENT_HUB_TOKEN` | créé à l'installation | Secret partagé avec tes appareils (16 caractères ou plus) |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | Écoute du serveur |
| `ANTHROPIC_API_KEY` | aucun | Voir « Connexion à Claude » |
| `CLAUDE_PATH` | trouvé tout seul | Imposer un exécutable Claude Code |
| `KEEP_AWAKE` | activé | `0` laisse l'ordinateur se mettre en veille pendant que le serveur tourne |
| `WHISPER_BIN`, `WHISPER_SERVER_BIN`, `WHISPER_MODEL`, `FFMPEG_BIN`, `WHISPER_THREADS` | trouvés tout seuls | Dictée |
| `WIDGET_TAILSCALE_LOGIN` | aucun | Compte Tailscale autorisé à lire `GET /api/widget` sans token |
| `AGY_BIN`, `CODEX_BIN` | trouvés tout seuls | Imposer un exécutable Gemini ou Codex |
| `LMSTUDIO_URL`, `HERMES_BIN` | trouvés tout seuls | Modèles locaux |
| `CONFIG_PATH`, `DATA_DIR`, `AGENT_HUB_HOME` | `./config.json`, `./data`, `~/.agent-hub` | Emplacements de stockage |

**`server/config.json`** (relu à chaque requête)

| Clé | Défaut | Rôle |
|---|---|---|
| `projectRoots` | `[]` | Dossiers dont les sous-dossiers sont tes projets |
| `projects` | `[]` | Projets en plus : `{ "path": "~/code/site", "name": "Site" }` |
| `engines` | Claude, plus ceux installés | Assistants IA proposés, le préféré d'abord : `["claude", "gemini", "codex", "hermes"]` |
| `defaultPermissionMode` | `"auto"` | `default`, `acceptEdits`, `plan`, `auto` ou `bypassPermissions`, quand l'app ne choisit pas |
| `alwaysAsk` | `[]` | Outils à toujours valider, par exemple `["Bash"]`, ou `["*"]` |
| `tmuxEnabled` | `true` | Terminaux à distance activés ou non |
| `tmuxPermissionWaitSec` | `120` | Temps pendant lequel un terminal attend ta réponse depuis l'app avant de demander sur l'ordinateur |
| `ignoreProcesses` | `[]` | Programmes à masquer de la liste des serveurs de dev |
| `transcribeVocabulary` | `[]` | Noms et jargon pour aider la dictée |
| `hermes` | `{}` | `defaultPermissionMode` (`"default"`), `lite` (`true`), `autoWarm` (`false`), `drop` |

Les dossiers où tu as déjà utilisé Claude Code, Gemini ou Codex apparaissent aussi comme projets.

## Comment ça marche

`server/` est un serveur Node qui fait tourner les agents avec le [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) ou dans des terminaux, et qui sert l'app web de `hub/`. L'API est décrite dans [docs/API.md](docs/API.md). Pour contribuer, commence par [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE). Le Claude Agent SDK, Claude Code, Antigravity CLI et Codex s'installent à part et ont leurs propres conditions.

agenthub est un projet indépendant. Il n'est ni affilié à Anthropic, Google ou OpenAI, ni approuvé ou parrainé par eux. « Claude » et « Claude Code » sont des marques d'Anthropic ; « Gemini » et « Antigravity », de Google ; « ChatGPT » et « Codex », d'OpenAI.
