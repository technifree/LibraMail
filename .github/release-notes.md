# LibraMail 0.7.0 — 2026-11-29

## Français

### Configuration des comptes

- Nouvel assistant de configuration avec détection du fournisseur, paramètres avancés et aide Gmail pour les mots de passe d’application.
- Tests de connexion IMAP et SMTP avec diagnostics plus explicites, notamment pour l’authentification, TLS et le réseau.
- Prise en compte des dossiers spéciaux Gmail et prévention des copies supplémentaires dans Envoyés.
- Identification explicite des comptes Outlook, Hotmail, Live et Microsoft 365 : ces comptes de messagerie ne sont pas pris en charge dans cette version malgré le socle OAuth2 préparatoire.

### Planning et calendriers

- Connexion authentifiée Apple iCloud / CalDAV, découverte des calendriers et synchronisation selon les droits de lecture et d’écriture.
- Création, modification et suppression des événements distants compatibles avec protection contre les conflits ; prise en charge des récurrences et exceptions courantes en lecture. Certains événements complexes restent non modifiables.
- Gestion individuelle des agendas CalDAV : activation, couleur locale, actualisation, redécouverte et modification des identifiants.
- Import du fichier JSON OAuth2 de type Application de bureau pour Google Calendar, en complément de la saisie manuelle. Aucun client Google universel n’est fourni.
- Gestion améliorée des agendas Google, des conflits de synchronisation et des événements historiques.
- Distinction claire entre les abonnements ICS en lecture seule et les connexions authentifiées autorisant l’écriture. Les événements du Planning local ne sont pas publiés automatiquement.
- Présentation simplifiée du résumé du jour.

### Courrier

- Filtrage rapide par adresse réelle d’expéditeur, depuis la liste ou le lecteur, pour un compte ou tous les comptes.
- Sélection globale et suppression protégée des messages filtrés, avec déplacement vers la corbeille et gestion des erreurs partielles.
- Restauration de la vue précédente après retrait du filtre.
- Consolidation du traitement des pièces jointes et de l’envoi SMTP.

### Sécurité et maintenance

- Renforcement de l’isolation des opérations en cours, du verrouillage et de la cohérence des mutations IMAP.
- Durcissement des échanges HTTP/OAuth, des diagnostics et des contrôles de restauration d’archives.
- Mise à jour d’imapflow, mailparser et Nodemailer, avec adaptation du transport SMTP à Nodemailer 10.
- 112 tests automatisés réussis et aucun avis de vulnérabilité détecté lors du dernier audit npm des dépendances de production. Ce résultat ne constitue pas un audit de sécurité exhaustif.

### Documentation et plateformes

- Guide utilisateur français entièrement révisé depuis la 0.2.18 : 42 pages et 21 illustrations. [Guide PDF](https://github.com/technifree/LibraMail/blob/v0.7.0/docs/DEX_LibraMail_0.7.0.pdf).
- Paquets Linux x86_64 (portable ZIP, TAR.GZ et DEB amd64) et Windows x86_64.
- Paquets macOS Intel et Apple Silicon expérimentaux, non signés Developer ID et non notarisés. Compilation et tests natifs du moteur réussis ; essais graphiques et Gatekeeper non qualifiés.
- Intégrité SHA-256 vérifiée sur les six paquets de qualification. Linux portable : 14/14 contrôles fonctionnels réussis ; Windows : fonctionnement constaté lors d’essais partiels.
- Qualification du lancement DEB et de la migration depuis 0.6.4 incomplète. Sauvegardez vos données et conservez l’ancienne installation avant toute mise à niveau.

### Téléchargements

- Linux x86_64 : archive portable et paquet Debian (`.deb`)
- Windows x86_64 : archive portable
- macOS Intel x86_64 et Apple Silicon arm64 : paquets ZIP **EXPÉRIMENTAUX** (non signés, non notarisés, sans validation graphique sur Mac physique)
- Empreintes SHA-256 pour vérifier les téléchargements

Les paquets publics ne contiennent aucun compte, mot de passe ou message.

## English

### Account setup

- New account setup assistant with provider detection, advanced settings and guidance for Gmail app passwords.
- IMAP and SMTP connection tests with clearer authentication, TLS and network diagnostics.
- Improved Gmail special-folder handling and prevention of redundant Sent copies.
- Explicit detection of Outlook, Hotmail, Live and Microsoft 365 accounts: Microsoft email is not supported in this release despite the preparatory OAuth2 foundations.

### Planner and calendars

- Authenticated Apple iCloud / CalDAV connections, calendar discovery and synchronization according to read/write permissions.
- Creation, editing and deletion of compatible remote events with conflict protection; reading common recurrence rules and exceptions. Some complex events remain non-editable.
- Per-calendar CalDAV management: enablement, local colors, refresh, rediscovery and credential updates.
- Import of Google Calendar Desktop app OAuth2 JSON credentials, alongside manual setup. No universal Google OAuth client is provided.
- Improved Google calendar management, conflict handling and historical events.
- Clear distinction between read-only ICS subscriptions and authenticated connections that permit writing. Local planner events are not automatically published.
- Simplified startup summary.

### Mail

- Quick filtering by actual sender address from the message list or reader, for one account or all accounts.
- Global selection and protected bulk moves to Trash within the sender filter, with partial-failure handling.
- Previous view restored when the sender filter is cleared.
- Improved attachment and SMTP processing.

### Security and maintenance

- Stronger isolation of ongoing operations, locking and IMAP mutation consistency.
- Hardened HTTP/OAuth requests, diagnostics and archive restoration checks.
- Updated imapflow, mailparser and Nodemailer, with SMTP adapted to Nodemailer 10.
- 112 automated tests passed and no vulnerability advisories detected in the latest production-dependency npm audit. This is not a comprehensive security audit.

### Documentation and platforms

- Fully revised French user guide since 0.2.18: 42 pages and 21 illustrations. [PDF guide (French)](https://github.com/technifree/LibraMail/blob/v0.7.0/docs/DEX_LibraMail_0.7.0.pdf).
- Linux x86_64 packages (portable ZIP, TAR.GZ and amd64 DEB) and Windows x86_64.
- Experimental macOS Intel and Apple Silicon packages, without Developer ID signing or notarization. Native builds and engine smoke tests passed; graphical and Gatekeeper tests remain outstanding.
- SHA-256 checks passed for all six qualification packages. Linux portable: 14/14 functional checks passed; partial Windows testing showed successful operation.
- DEB startup and migration from 0.6.4 are not fully qualified. Back up your data and retain your previous installation before upgrading.

### Downloads

- Linux x86_64 portable archive and Debian package (`.deb`)
- Windows x86_64 portable archive
- macOS Intel x86_64 and Apple Silicon arm64: **EXPERIMENTAL** ZIP packages (unsigned, not notarized, no physical-Mac GUI validation)
- SHA-256 checksums for download verification

Public packages contain no account, password or message data.
