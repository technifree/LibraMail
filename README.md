# LibraMail

[![Version](https://img.shields.io/badge/version-0.7.1-4f8bd8)](https://github.com/technifree/LibraMail/releases)
[![Verification](https://github.com/technifree/LibraMail/actions/workflows/verify.yml/badge.svg)](https://github.com/technifree/LibraMail/actions/workflows/verify.yml)
[![Builds](https://github.com/technifree/LibraMail/actions/workflows/build.yml/badge.svg)](https://github.com/technifree/LibraMail/actions/workflows/build.yml)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

> **English** · [Français](#français)

LibraMail is a lightweight, local-first desktop email client built with
Neutralinojs and a self-contained Node.js engine. It manages several IMAP/POP3/SMTP
accounts without requiring Node.js to be installed on the target computer.

![LibraMail main window](docs/screenshots/libramail-main.png)

<!-- LIBRAMAIL:RELEASE-EN:START -->
## Latest version — 0.7.1 (2026-11-30)

- Isolate system keyring entries by data profile, verify existing keys before migration and preserve legacy secrets; never automatically regenerate a key when encrypted data already exists.
- Respect trusted senders and reduce false positives: Bayesian classification requires at least 20 examples in each class before automatically classifying messages.
- Improve foreground handling for native file dialogs on Linux and Windows.
- Before upgrading, close all LibraMail instances and retain a verified encrypted backup and the previous profile. Do not start an older version on a migrated profile without an appropriate rollback procedure.

[Full release notes](https://github.com/technifree/LibraMail/releases/tag/v0.7.1) · [CHANGELOG](CHANGELOG.md)
<!-- LIBRAMAIL:RELEASE-EN:END -->

## Highlights

- Multiple IMAP, POP3 and SMTP accounts with a unified inbox; account setup assistant and Gmail app-password guidance.
- Incremental synchronisation, IMAP batching/recovery, POP3 STARTTLS, automatic startup check and cancellable activity.
- Conversations, search, date groups, unread/total counters, quick sender filtering and bulk operations.
- Sent, spam and trash folders, labels, nested local folders, EML import/export and address/domain spam rules.
- Contacts, groups, avatars, trusted senders, address autocompletion and CSV statistics.
- Compose, reply, reply all, forward, Cc, Bcc, attachments, per-account signatures, read receipt and delivery status requests; local drafts and scheduled sending.
- Local planner with month, week, work-week and year views, categories, local attachments, ICS/ICAL/VCS/CSV import, startup summary and collapsible agenda pane.
- Read-only Internet ICS subscriptions, authenticated Google Calendar synchronisation and Apple iCloud/CalDAV connections. Two-way synchronisation where permissions and supported event types allow it.
- IMAP mailbox copying with imapsync, folder discovery, mandatory dry run, filters, history and protected optional mirroring (destination only).
- Encrypted local message store, credential vault, optional master password, remote-content blocking, link confirmation and backup/restore.
- Provider logos or custom account icons; light/dark themes, French/English UI and embedded Node.js runtime. No LibraMail subscription or cloud account.

**Compatibility:** Gmail requires an app password where permitted. Google Calendar OAuth2 is separate from Gmail; a user-provided desktop OAuth client is required for Calendar. Outlook, Hotmail, Live and Microsoft 365 email are not supported in 0.7.1. macOS remains experimental.

**Documentation:** [French user guide (PDF)](docs/DEX_LibraMail_0.7.0.pdf) · 42 pages, 21 illustrations.

## Privacy

Messages and settings are stored locally: `data/` in portable packages, `~/.local/share/libramail/data/` (or `$XDG_DATA_HOME/libramail/data/`) for DEB installations, and `~/Library/Application Support/LibraMail/data/` on macOS. Passwords are protected by the system vault or optional master password. Backups exclude account passwords; the recovery password protects the key needed to read encrypted messages on another computer. The ZIP is not necessarily fully encrypted. Disk encryption is recommended.

Public builds contain no personal data. There is no LibraMail cloud account or telemetry. **Never publish `data/`, unredacted logs, personal backups or private builds created with `--with-data`.**

## Download

[Official downloads](https://github.com/technifree/LibraMail/releases). Choose the architecture, verify the supplied SHA-256 checksums and back up your data before upgrading.

### Linux portable (x86_64)

Extract the complete archive to a writable folder and run:

```bash
./check_portable.sh
./libramail
```

GTK/WebKitGTK is required. If executable permissions were lost, verify the archive and use the TAR.GZ package. Start from your normal graphical session, without sudo.

### Linux DEB (amd64)

```bash
sudo apt install ./libramail_0.7.1_amd64.deb
```

Start from the applications menu or run `libramail` without sudo. APT handles system dependencies.

### Windows (x86_64)

Extract the entire archive and double-click `LibraMail.exe`. The embedded Node.js runtime needs no separate installation; Microsoft Edge WebView2 is required.

### macOS (experimental)

Choose the Intel x86_64 or Apple Silicon arm64 ZIP containing `LibraMail.app`. Packages are not Developer ID signed or notarized. Do not disable Gatekeeper. See [macOS preview](docs/MACOS_PREVIEW.md).

**Upgrade:** keep your previous profile and a verified backup until all data, credentials and functions have been checked. DEB startup and migration from 0.6.4 are not fully qualified; Windows manual testing is partial. See the [user guide](docs/DEX_LibraMail_0.7.0.pdf) for the full procedure and limitations.

## Build from source

```bash
# Linux public package, without personal data
./build_linux.sh --fresh-npm

# Windows public package, from Windows PowerShell
.\build_windows.ps1 --fresh-npm
```

Personal local packages may be built with `--with-data`, but must never be
uploaded to GitHub.

## Automated GitHub publication

This repository includes one command centre:

```bash
./github.sh check
./github.sh init
./github.sh build
./github.sh notes "$(cat VERSION)"
./github.sh release "$(cat VERSION)"
```

- `init` creates/configures the GitHub repository and pushes the source
- `build` asks GitHub Actions to build Linux and Windows, then downloads them
- `notes` refreshes bilingual release notes and the README from `CHANGELOG.md`
- `release` validates bilingual notes, updates the version, pushes a tag and publishes all five distributions (including both experimental Mac packages from 0.6.3)
- `check` verifies versions and prevents personal data from being tracked

Detailed instructions are available in [docs/PUBLISHING.md](docs/PUBLISHING.md).

## Project structure

```text
resources/             Neutralino HTML/CSS/JavaScript interface
engine/                Node.js IMAP/SMTP/SQLite engine
data/                  local private data, ignored by Git
build_linux.sh         self-contained Linux packaging
build_windows.ps1      self-contained Windows packaging
.github/workflows/     verification, builds and releases
```

## License

LibraMail is distributed under the [MIT License](LICENSE).

---

# Français

LibraMail est un client de messagerie de bureau léger et local, construit avec
Neutralinojs et un moteur Node.js autonome. Il gère plusieurs comptes IMAP/POP3/SMTP
sans exiger l'installation de Node.js sur l'ordinateur cible.

![Fenêtre principale de LibraMail](docs/screenshots/libramail-main.png)

<!-- LIBRAMAIL:RELEASE-FR:START -->
## Dernière version — 0.7.1 (2026-11-30)

- Cloisonnement du trousseau système par profil de données, avec migration vérifiée des clés existantes et conservation des anciens secrets ; aucune régénération automatique d'une clé lorsque des données chiffrées existent.
- Respect des expéditeurs autorisés et limitation des faux positifs : le filtre bayésien attend au moins 20 exemples de chaque catégorie avant de classifier automatiquement.
- Amélioration du premier plan des sélecteurs natifs sous Linux et Windows.
- Avant mise à jour, fermer toutes les instances de LibraMail et conserver une sauvegarde chiffrée vérifiée ainsi que le profil précédent. Ne pas relancer une ancienne version sur un profil migré sans procédure de retour arrière adaptée.

[Notes de version complètes](https://github.com/technifree/LibraMail/releases/tag/v0.7.1) · [CHANGELOG](CHANGELOG.md)
<!-- LIBRAMAIL:RELEASE-FR:END -->

## Fonctions principales

- Plusieurs comptes IMAP, POP3 et SMTP avec boîte unifiée, assistant de configuration et aide Gmail pour les mots de passe d’application.
- Synchronisation incrémentale, traitement IMAP par lots avec reprise, POP3 STARTTLS, relève au démarrage et activité interruptible.
- Conversations, recherche, regroupement par période, compteurs de non-lus et totaux, filtrage rapide par expéditeur et actions groupées.
- Dossiers Envoyés, Indésirables et Corbeille, étiquettes, dossiers locaux hiérarchiques, import/export EML et règles antispam par adresse/domaine.
- Contacts, groupes, avatars, expéditeurs de confiance, autocomplétion et statistiques CSV.
- Rédaction, réponses, transferts, Cc/Cci, pièces jointes, signatures par compte, accusés, brouillons locaux et envois différés.
- Planning local (mois, semaine, semaine de travail, année), catégories, pièces jointes locales, import ICS/ICAL/VCS/CSV, résumé du jour et volet agenda rétractable.
- Abonnements ICS Internet en lecture seule, synchronisation Google Calendar authentifiée et connexion Apple iCloud/CalDAV. Synchronisation bidirectionnelle selon les droits et les types d’événements pris en charge.
- Copie de boîtes IMAP avec imapsync, découverte des dossiers, simulation obligatoire, filtres, historique et miroir optionnel protégé (destination uniquement).
- Magasin local de messages chiffrés, coffre d’identifiants, mot de passe principal facultatif, blocage des contenus distants, confirmation des liens et sauvegarde/restauration.
- Logos fournisseurs ou icônes de compte personnalisées, thèmes clair/sombre, interface FR/EN et Node.js embarqué. Aucun abonnement ni compte cloud LibraMail.

**Compatibilité :** Gmail utilise un mot de passe d’application si Google l’autorise. L’autorisation OAuth2 de Google Calendar est distincte du courrier Gmail ; un client OAuth de bureau fourni par l’utilisateur est nécessaire pour Calendar. Outlook, Hotmail, Live et Microsoft 365 ne sont pas pris en charge pour le courrier en 0.7.1. macOS reste expérimental.

**Documentation :** [Guide utilisateur officiel en français (PDF)](docs/DEX_LibraMail_0.7.0.pdf) · 42 pages, 21 illustrations.

## Confidentialité

Les messages et paramètres sont stockés localement : `data/` en portable, `~/.local/share/libramail/data/` (ou `$XDG_DATA_HOME/libramail/data/`) en DEB et `~/Library/Application Support/LibraMail/data/` sous macOS. Les mots de passe sont protégés par le coffre système ou le mot de passe principal facultatif. Les sauvegardes n’exportent pas les mots de passe des comptes ; le mot de passe de récupération protège la clé nécessaire à la lecture des messages chiffrés sur un autre ordinateur. Le ZIP n’est pas nécessairement entièrement chiffré. Le chiffrement du disque est recommandé.

Les paquets publics ne contiennent aucune donnée personnelle. LibraMail n’utilise ni compte cloud propre ni télémétrie. **Ne publiez jamais `data/`, les journaux non anonymisés, les sauvegardes personnelles ou une compilation privée `--with-data`.**

## Téléchargement

[Téléchargements officiels](https://github.com/technifree/LibraMail/releases). Choisissez l’architecture, vérifiez les empreintes SHA-256 fournies et sauvegardez vos données avant toute mise à niveau.

### Linux portable (x86_64)

Décompressez l’archive complète dans un dossier accessible en écriture puis lancez :

```bash
./check_portable.sh
./libramail
```

GTK/WebKitGTK est requis. Si les permissions d’exécution ont été perdues, vérifiez l’archive et privilégiez le TAR.GZ. Lancez depuis votre session graphique habituelle, sans sudo.

### Linux DEB (amd64)

```bash
sudo apt install ./libramail_0.7.1_amd64.deb
```

Démarrez depuis le menu des applications ou avec `libramail`, sans sudo. APT gère les dépendances système.

### Windows (x86_64)

Décompressez l’archive complète puis double-cliquez sur `LibraMail.exe`. Le runtime Node.js est embarqué ; Microsoft Edge WebView2 est requis.

### macOS (expérimental)

Choisissez le ZIP Intel x86_64 ou Apple Silicon arm64 contenant `LibraMail.app`. Paquets non signés Developer ID et non notarisés. Ne désactivez pas Gatekeeper. Voir la [préversion macOS](docs/MACOS_PREVIEW.md).

**Mise à niveau :** conservez l’ancien profil et une sauvegarde vérifiée jusqu’au contrôle des données, des identifiants et des fonctions. Le lancement DEB et la migration depuis la 0.6.4 ne sont pas entièrement qualifiés ; les essais manuels Windows sont partiels. Voir le [guide utilisateur](docs/DEX_LibraMail_0.7.0.pdf) pour les procédures et limitations.

## Compilation depuis les sources

```bash
# Paquet Linux public, sans donnée personnelle
./build_linux.sh --fresh-npm

# Paquet Windows public, depuis PowerShell sous Windows
.\build_windows.ps1 --fresh-npm
```

Les compilations privées peuvent utiliser `--with-data`, mais ne doivent jamais
être envoyées sur GitHub.

## Publication GitHub automatisée

Un seul script sert de tableau de commande :

```bash
./github.sh check
./github.sh init
./github.sh build
./github.sh notes "$(cat VERSION)"
./github.sh release "$(cat VERSION)"
```

- `init` crée et configure le dépôt GitHub, puis envoie les sources
- `build` demande à GitHub Actions de compiler Linux et Windows et les télécharge
- `notes` actualise les notes FR/EN et le README depuis `CHANGELOG.md`
- `release` vérifie les notes bilingues, met à jour la version, pousse un tag et publie les cinq distributions (dont les deux paquets Mac expérimentaux dès la 0.6.3)
- `check` contrôle les versions et bloque les données personnelles suivies par Git

Le mode d'emploi détaillé se trouve dans
[docs/PUBLISHING.md](docs/PUBLISHING.md).

## Licence

LibraMail est distribué sous [licence MIT](LICENSE).

_Last documentation update / Dernière mise à jour : 2026-11-30._
