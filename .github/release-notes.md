# LibraMail 0.7.3 — 2026-12-20

## Français

### Sécurité et maintenance

- Mise à jour du runtime embarqué vers Node.js 22.24.0 LTS, intégrant les correctifs de sécurité publiés en décembre 2026.
- Mise à jour d'OpenSSL vers la version 3.5.10 via le runtime Node.js.
- Mise à jour de ws vers la version 8.23.0, corrigeant une vulnérabilité de déni de service par épuisement de la mémoire.
- Mise à jour de semver vers la version 7.8.6, corrigeant une vulnérabilité de déni de service par expression régulière.
- Harmonisation des runtimes Linux, Windows et macOS ainsi que des workflows GitHub Actions.
- Actualisation des empreintes SHA-256 des runtimes macOS Intel et Apple Silicon.

### Google Calendar

- Reconnexion du même compte Google sans création d’une connexion supplémentaire : identification par le calendrier principal renvoyé par Google, et non par le nom affiché ou le compte saisi.
- Regroupement transactionnel des connexions et rendez-vous réellement identiques, conservation des identifiants canoniques, des couleurs et des rendez-vous distincts en cache ; aucun effacement sur les serveurs Google. En cas d’identité non vérifiable ou de conflit de données, la fusion n’est pas effectuée.
- La reconnexion sans nouveau doublon est validée en conditions réelles. Certaines anciennes connexions en double peuvent nécessiter une déconnexion manuelle.
- Messages explicites lors d’une autorisation expirée et d’une synchronisation partielle ; aide actualisée pour le mode personnel Google.

### Validation

- Audit npm des dépendances de production : aucune vulnérabilité signalée.
- Compatibilité SQLite et ABI Node.js 127 préservée.
- Suite de 123 tests automatisés, incluant le nouveau test de reconnexion Google et les contrôles de non-régression Linux/Windows.
- 11 contrôles d'intégration du moteur réussis sous Linux.
- Mise à jour de sécurité et correctif Google Calendar, sans migration du schéma des données utilisateur.
- Les versions macOS conservent leur statut expérimental.

### Téléchargements

- Linux x86_64 : archive portable et paquet Debian (`.deb`)
- Windows x86_64 : archive portable
- macOS Intel x86_64 et Apple Silicon arm64 : paquets ZIP **EXPÉRIMENTAUX** (non signés, non notarisés, sans validation graphique sur Mac physique)
- Empreintes SHA-256 pour vérifier les téléchargements

Les paquets publics ne contiennent aucun compte, mot de passe ou message.

## English

### Security and maintenance

- Updated the embedded runtime to Node.js 22.24.0 LTS, including the December 2026 security fixes.
- Updated OpenSSL to version 3.5.10 through the Node.js runtime.
- Updated ws to version 8.23.0, addressing a memory exhaustion denial-of-service vulnerability.
- Updated semver to version 7.8.6, addressing a regular expression denial-of-service vulnerability.
- Aligned Linux, Windows and macOS runtimes and GitHub Actions workflows.
- Updated SHA-256 checksums for Intel and Apple Silicon macOS runtimes.

### Google Calendar

- Reconnecting the same Google account reuses its existing connection: identification relies on the primary calendar returned by Google, not the display name or entered account hint.
- Transactional merging of genuinely identical connections and cached events, preserving canonical local IDs, colors and distinct cached events; no deletions on Google servers. Unverified identities or conflicting data are not merged.
- Reconnection without creating new duplicates has been validated in real-world use. Some legacy duplicate connections may require manual disconnection.
- Clearer messages for expired authorization and partial synchronization; updated help for Google personal mode.

### Validation

- Production npm dependency audit: no reported vulnerabilities.
- Preserved SQLite compatibility and Node.js ABI 127.
- Suite of 123 automated tests, including the new Google reconnection test and Linux/Windows regression checks.
- All 11 engine integration checks passed on Linux.
- Security update and Google Calendar fix, without a user data schema migration.
- macOS builds retain their experimental status.

### Downloads

- Linux x86_64 portable archive and Debian package (`.deb`)
- Windows x86_64 portable archive
- macOS Intel x86_64 and Apple Silicon arm64: **EXPERIMENTAL** ZIP packages (unsigned, not notarized, no physical-Mac GUI validation)
- SHA-256 checksums for download verification

Public packages contain no account, password or message data.
