# LibraMail 0.7.3 — 2026-12-20

## Français

### Sécurité et maintenance

- Mise à jour du runtime embarqué vers Node.js 22.24.0 LTS, intégrant les correctifs de sécurité publiés en décembre 2026.
- Mise à jour d'OpenSSL vers la version 3.5.10 via le runtime Node.js.
- Mise à jour de ws vers la version 8.23.0, corrigeant une vulnérabilité de déni de service par épuisement de la mémoire.
- Mise à jour de semver vers la version 7.8.6, corrigeant une vulnérabilité de déni de service par expression régulière.
- Harmonisation des runtimes Linux, Windows et macOS ainsi que des workflows GitHub Actions.
- Actualisation des empreintes SHA-256 des runtimes macOS Intel et Apple Silicon.

### Validation

- Audit npm des dépendances de production : aucune vulnérabilité signalée.
- Compatibilité SQLite et ABI Node.js 127 préservée.
- 122 tests automatisés réussis sous Linux et CI Linux/Windows validée.
- 11 contrôles d'intégration du moteur réussis sous Linux.
- Aucune nouvelle fonctionnalité ni modification volontaire du format des données utilisateur.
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

### Validation

- Production npm dependency audit: no reported vulnerabilities.
- Preserved SQLite compatibility and Node.js ABI 127.
- All 122 automated tests passed on Linux, with successful Linux and Windows CI.
- All 11 engine integration checks passed on Linux.
- No new features or intentional changes to user data formats.
- macOS builds retain their experimental status.

### Downloads

- Linux x86_64 portable archive and Debian package (`.deb`)
- Windows x86_64 portable archive
- macOS Intel x86_64 and Apple Silicon arm64: **EXPERIMENTAL** ZIP packages (unsigned, not notarized, no physical-Mac GUI validation)
- SHA-256 checksums for download verification

Public packages contain no account, password or message data.
