# LibraMail 0.7.2 — 2026-12-06

## Français

### Fiabilité et démarrage

- Récupération automatique des verrous de profil orphelins après un arrêt brutal ou un redémarrage, lorsque leur ancien propriétaire peut être identifié comme inactif.
- Correction des blocages au démarrage liés aux verrous résiduels des versions précédentes.
- Prise en compte des profils locaux stockés sur un système de fichiers eCryptfs.
- Renforcement de l'identification des processus sous Windows.

### Sécurité

- Identification du propriétaire du verrou par la machine, la session de démarrage et le processus.
- Protection contre la réutilisation des PID et les tentatives concurrentes de récupération.
- Maintien du refus de récupération automatique lorsque l'origine du verrou ou la nature du stockage ne peut pas être établie avec suffisamment de certitude.

### Arrêt de l'application

- Amélioration de la fermeture des connexions, des bases de données et des ressources du moteur.
- Libération explicite du verrou du profil lors de l'arrêt.
- Amélioration des mécanismes de fermeture des lanceurs Linux, Debian et macOS.
- Arrêt contrôlé du moteur en cas d'exception non interceptée.

### Vérification

- 122 fichiers de tests automatisés réussis sous Linux sur la branche de développement.
- 11 contrôles d'intégration réussis, incluant les arrêts SIGTERM, RPC et SIGKILL ainsi que la récupération effective du profil.
- Qualification du paquet Debian sur Linux Mint avec eCryptfs encore à confirmer.
- macOS reste expérimental.

### Téléchargements

- Linux x86_64 : archive portable et paquet Debian (`.deb`)
- Windows x86_64 : archive portable
- macOS Intel x86_64 et Apple Silicon arm64 : paquets ZIP **EXPÉRIMENTAUX** (non signés, non notarisés, sans validation graphique sur Mac physique)
- Empreintes SHA-256 pour vérifier les téléchargements

Les paquets publics ne contiennent aucun compte, mot de passe ou message.

## English

### Reliability and startup

- Automatic recovery of orphaned profile locks after an unexpected shutdown or reboot, when their previous owner can be conclusively identified as inactive.
- Fix startup failures caused by residual locks from earlier versions.
- Support local profiles stored on eCryptfs filesystems.
- Improved process identification on Windows.

### Security

- Identify lock owners using machine, boot session and process identities.
- Protection against PID reuse and concurrent recovery attempts.
- Automatic recovery remains blocked when lock ownership or storage locality cannot be established with sufficient certainty.

### Application shutdown

- Improved shutdown of connections, databases and engine resources.
- Explicit profile lock release during shutdown.
- Improved shutdown handling in Linux, Debian and macOS launchers.
- Controlled engine termination following an uncaught exception.

### Verification

- 122 automated test files passed on Linux on the development branch.
- 11 successful integration checks covering SIGTERM, RPC shutdown, SIGKILL and actual profile recovery.
- Debian package qualification on Linux Mint with eCryptfs remains outstanding.
- macOS remains experimental.

### Downloads

- Linux x86_64 portable archive and Debian package (`.deb`)
- Windows x86_64 portable archive
- macOS Intel x86_64 and Apple Silicon arm64: **EXPERIMENTAL** ZIP packages (unsigned, not notarized, no physical-Mac GUI validation)
- SHA-256 checksums for download verification

Public packages contain no account, password or message data.
