# Assistants IA : Claude, Gemini, Codex, modèles locaux

[English](assistants.md)

agenthub ne contient pas d'IA. Il pilote les assistants installés sur ton ordinateur, avec tes propres comptes. **Tous sont facultatifs : prends-en un, ou plusieurs.**

| Assistant | Passe par | Compte | Où il tourne |
|---|---|---|---|
| **Claude** | [Claude Code](https://code.claude.com/docs/en/setup) | Anthropic | dans l'app, ou dans un terminal |
| **Gemini** | [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`) | Google | dans un terminal |
| **Codex** | [Codex CLI](https://developers.openai.com/codex/cli) | OpenAI | dans un terminal |
| **Modèles locaux** | [Hermes Agent](https://github.com/NousResearch/hermes-agent) et [LM Studio](https://lmstudio.ai) | aucun | dans l'app |

## Choisir

`npm run setup` demande lesquels tu veux. Pour changer d'avis plus tard :

```bash
npm run agents                          # repose les questions
npm run agents -- --agents codex,claude # sans question
```

Le premier de la liste est celui qu'ouvre le bouton de lancement rapide de chaque projet. Le choix est enregistré dans `engines`, dans `server/config.json` ; les assistants que tu laisses de côté n'apparaissent pas dans l'app.

Si un assistant choisi n'est pas installé, l'installeur montre la commande officielle de son éditeur et ne la lance que si tu dis oui. Rien n'est installé avec `--yes` ou `--agents`.

## Se connecter

Une seule fois, sur l'ordinateur :

| Assistant | Commande |
|---|---|
| Claude | `claude` |
| Gemini | `agy login` |
| Codex | `codex login` |

agenthub ne voit jamais ces identifiants : chaque outil garde les siens. À l'heure où c'est écrit, l'écran de connexion de Codex indique que l'usage est inclus dans ChatGPT Plus, Pro, Business et Enterprise ; une clé API marche aussi. Les limites et les prix sont ceux de chaque compte.

C'est à toi de respecter les conditions de chaque fournisseur. Les [conditions d'Antigravity](https://antigravity.google/terms) de Google permettent d'appeler l'outil non modifié depuis un autre outil ou une autre interface, et interdisent de réutiliser ses identifiants ailleurs ou de partager un compte à plusieurs. Pour Claude, voir « Connexion à Claude » dans le [README](../README.fr.md#connexion-à-claude). Pour Codex, lis [les conditions d'OpenAI](https://openai.com/policies/).

## Utiliser Gemini et Codex

Choisis un projet, puis l'assistant sous « Moteur ». Le vrai outil s'ouvre dans une fenêtre de terminal sur l'ordinateur, et tu le suis depuis l'app : messages, écran du terminal et touches, images, interruption, fermeture, reprise.

**Permissions**

| Mode | Gemini | Codex |
|---|---|---|
| Auto (par défaut) | mode auto d'Antigravity : modifications et commandes sûres sans demander | Codex relit lui-même ses demandes (`--approve-for-me`) |
| Modifs auto | modifications sans demander, commandes validées | peut écrire dans le projet, le reste se demande |
| Tout valider | mode par défaut d'Antigravity | lecture seule, tout le reste se demande |
| Plan | prépare un plan avant de modifier | pas disponible |

Les demandes arrivent dans l'app avec Accepter et Refuser. La première fois dans un dossier, les deux outils demandent si tu lui fais confiance. Pour Codex, « Toujours » arrête de demander pour les commandes qui commencent de la même façon. L'app ne propose volontairement pas de mode « ne jamais demander » pour ces deux-là.

En mode auto, les serveurs MCP que tu as ajoutés à `agy` s'utilisent sans demande.

**Codex sous Windows.** La première fois, Codex demande quelle protection (« sandbox ») installer. Celle qu'il recommande demande un accord administrateur sur le PC : lances-y `codex` une fois et choisis. Depuis l'app, la question se voit dans l'onglet Terminal.

**Dans ton propre terminal (macOS, avec tmux).** Ajoute cette ligne à `~/.zshrc`. `claude`, `agy` et `codex` s'ouvrent alors dans tmux, et les sessions que tu lances toi-même se pilotent aussi depuis l'app :

```bash
source ~/agenthub/server/shell/claude-tmux.zsh   # à adapter au dossier d'agenthub
```

## Continuer avec un autre assistant

Dans une conversation, ouvre **…** en haut à droite, puis **Continuer avec…**. Une nouvelle session démarre avec l'autre assistant, dans le même projet, avec un résumé du travail. La première reste telle quelle.

- Le résumé est fait sur ton ordinateur, depuis l'historique et git, sans appeler le premier assistant. Il marche donc même quand celui-ci a atteint sa limite.
- Il contient tes demandes, les réponses, les fichiers modifiés, les dernières commandes et l'état git. Les résultats des outils n'y sont pas. La conversation elle-même n'est pas transférée : des détails peuvent se perdre.
- Les valeurs des fichiers `.env` et ce qui ressemble à une clé ou à un jeton sont retirés. **C'est fait au mieux** : un mot de passe écrit au milieu d'une phrase peut passer.
- Le résumé part chez l'autre fournisseur, et le nouvel assistant peut ensuite lire le projet. Ne l'utilise pas sur un projet que ce fournisseur ne doit pas voir.
- Ne laisse pas deux sessions modifier les mêmes fichiers en même temps. Le bouton est désactivé pendant un tour.

Ça marche depuis n'importe quel assistant vers Claude, Gemini ou Codex. Passer un travail *à* un modèle local n'est pas encore possible.

## Projets

Un dossier où Claude Code, Gemini ou Codex a déjà travaillé apparaît comme projet, même en dehors de tes dossiers de projets, et peut donc être lancé depuis l'app. Seuls les assistants activés sont regardés.

## Partager les mêmes règles

Chaque outil lit son propre fichier d'instructions. Pour garder un seul `CLAUDE.md` par projet :

- **Codex**, dans `~/.codex/config.toml` : `project_doc_fallback_filenames = ["CLAUDE.md"]`
- **Gemini**, dans `~/.gemini/GEMINI.md` : « Si le projet a un CLAUDE.md, lis-le et suis-le. »

Les serveurs MCP s'ajoutent dans chaque outil : `claude mcp add`, `agy mcp add`, `codex mcp add`.

## Chrome avec Gemini

Commence un message par `/browser` pour laisser Gemini utiliser Chrome (144 ou plus récent). Tu dois d'abord autoriser toi-même le contrôle à distance dans `chrome://inspect/#remote-debugging`. L'app demande ensuite pour chaque site : Refuser, Toujours ce site, ou Accepter.

**Gemini a alors accès aux sites où tu es connecté, et une page malveillante peut essayer de le piéger.** Préfère un profil Chrome séparé, avec seulement les comptes utiles. Sous macOS, le système peut aussi empêcher le terminal de lire les données de Chrome tant que tu ne l'as pas autorisé dans Confidentialité et sécurité.

## Limites

- Gemini et Codex n'offrent pas d'interface stable pour ça : agenthub lit leur écran et leurs fichiers d'historique. **Une mise à jour de l'un des deux peut casser l'affichage** dans l'app ; le terminal, lui, continue de marcher. Écrit pour `agy` 1.6.3 et Codex 0.180.0.
- Leur modèle se choisit au lancement. Ensuite, utilise `/model` dans le terminal. Le coût et le contexte ne sont pas affichés.
- Après `/new` dans Codex, l'app continue de suivre la conversation précédente.

| | macOS | Windows |
|---|---|---|
| Claude | testé | testé |
| Codex | testé avec une API simulée | testé avec une API simulée |
| Gemini | testé | **pas encore testé** |

Les retours sont bienvenus : [ouvre un ticket](https://github.com/hhhsimo/agenthub/issues) avec le résultat de `npm run doctor`.

## En cas de problème

| Problème | Que faire |
|---|---|
| L'assistant n'est pas dans l'app | `npm run agents` |
| Il est grisé | La raison est écrite sous son nom, souvent « pas connecté » |
| Il vient d'être installé et reste introuvable | Ouvre un nouveau terminal, ou fixe `AGY_BIN` / `CODEX_BIN` dans `server/.env`, puis redémarre |
| Le statut semble faux | Ouvre l'onglet Terminal : il montre le vrai écran |
