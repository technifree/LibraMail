# LibraMail 0.7.3 - 2026-12-20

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

---

# LibraMail 0.7.2 - 2026-12-06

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

---

# LibraMail 0.7.1 - 2026-11-30

## Français

### Sécurité et restauration

- Cloisonnement du trousseau système par profil de données, avec migration vérifiée des clés existantes et conservation des anciens secrets ; aucune régénération automatique d'une clé lorsque des données chiffrées existent.
- Prévalidation des archives et des messages chiffrés avant restauration, puis remplacement transactionnel des données, conservation des secrets compatibles, retour arrière en cas d'échec et reprise des transactions interrompues.
- Redémarrage complet obligatoire après restauration ; les mots de passe des comptes ne sont pas inclus dans les archives ZIP et une nouvelle authentification peut être nécessaire.

### Messagerie

- Respect des expéditeurs autorisés et limitation des faux positifs : le filtre bayésien attend au moins 20 exemples de chaque catégorie avant de classifier automatiquement.
- Correction de l'action « Pas indésirable », notamment pour les messages classés localement et les dossiers indésirables IMAP ; autorisation de l'adresse exacte sans effacer l'apprentissage existant.

### Interface et calendriers

- Amélioration du premier plan des sélecteurs natifs sous Linux et Windows.
- Respect du caractère non modifiable des abonnements ICS et confirmation des suppressions distantes avant annonce de succès.

### Mise à niveau et limites

- Avant mise à jour, fermer toutes les instances de LibraMail et conserver une sauvegarde chiffrée vérifiée ainsi que le profil précédent. Ne pas relancer une ancienne version sur un profil migré sans procédure de retour arrière adaptée.
- Un profil dont les secrets historiques sont déjà incompatibles ou inaccessibles peut nécessiter une récupération préalable ; la restauration directe depuis un coffre non migré n'est pas prise en charge. Ne pas supprimer le trousseau ni les données existantes pour contourner ce blocage.
- Les comptes Outlook/Hotmail/Live/Microsoft 365 restent non pris en charge pour le courrier. macOS reste expérimental.

### Vérification

- 120 fichiers de tests automatisés réussis sous LMDE ; qualification applicative sur un profil indépendant (lecture, pièces jointes, chiffrement, restauration, antispam, fenêtres Linux et calendriers ICS).
- Envoi, réception, action « Pas indésirable » et cycle de vie Google Calendar testés en ligne. Qualification graphique Windows/macOS et migration avec le paquet DEB 0.7.1 encore à confirmer.

## English

### Security and restore

- Isolate system keyring entries by data profile, verify existing keys before migration and preserve legacy secrets; never automatically regenerate a key when encrypted data already exists.
- Validate backup archives and encrypted messages before restoring; replace data transactionally, retain compatible secrets, roll back on failure and recover interrupted transactions.
- A full restart is required after restoring. ZIP backups do not contain account passwords, so signing in again may be necessary.

### Email

- Respect trusted senders and reduce false positives: Bayesian classification requires at least 20 examples in each class before automatically classifying messages.
- Fix the Not Junk action for locally classified messages and IMAP junk folders; allow the exact sender address without clearing existing training data.

### Interface and calendars

- Improve foreground handling for native file dialogs on Linux and Windows.
- Enforce read-only ICS subscriptions and confirm remote deletion before reporting success.

### Upgrade and limitations

- Before upgrading, close all LibraMail instances and retain a verified encrypted backup and the previous profile. Do not start an older version on a migrated profile without an appropriate rollback procedure.
- Profiles with incompatible or inaccessible legacy secrets may require prior recovery; direct restore from an unmigrated keyring is not supported. Do not delete the keyring or existing data to bypass this safeguard.
- Outlook/Hotmail/Live/Microsoft 365 mail remains unsupported. macOS remains experimental.

### Verification

- 120 automated test files passed on LMDE; application checks on an independent profile covered reading, attachments, encryption, restore, spam filtering, Linux dialogs and ICS calendars.
- Online sending, receiving, Not Junk and the Google Calendar event lifecycle were tested. Windows/macOS GUI qualification and migration using the 0.7.1 DEB package remain to be confirmed.

---

# LibraMail 0.7.0 - 2026-11-29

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

---

# LibraMail 0.6.4 - 2026-11-10

## Français

### Correction des pièces jointes

- L'ajout d'une ou plusieurs pièces jointes à un nouveau message utilise désormais le répertoire de données réel de LibraMail, y compris avec une installation Debian.
- Le transfert d'un message reprend automatiquement ses pièces jointes depuis le contenu MIME d'origine, sans imposer de les ajouter à nouveau.
- Il est possible de retirer une pièce jointe depuis la fenêtre de rédaction avant l'envoi.

### Sécurisation des envois

- L'envoi, l'enregistrement d'un brouillon et la programmation d'un envoi différé attendent la préparation des fichiers joints.
- Lorsqu'une pièce jointe est manquante ou inaccessible, l'envoi SMTP est bloqué au lieu d'expédier silencieusement un message incomplet.
- Les copies temporaires gérées par LibraMail sont nettoyées lorsqu'elles ne sont plus nécessaires.

### Vérifications

- Tests de non-régression couvrant plusieurs pièces jointes, le transfert MIME et l'intégrité binaire d'un PDF et d'une image.

## English

### Attachment fixes

- Adding one or more attachments to a new message now uses LibraMail's actual writable data directory, including Debian installations.
- Forwarding a message automatically carries over its attachments from the original MIME message; recipients no longer receive a forward without the original files.
- Attachments can now be removed from the compose window before sending.

### Safer sending

- Sending, saving a draft and scheduling a message wait until attachment preparation has completed.
- If an attachment is missing or unreadable, SMTP sending is blocked instead of silently delivering an incomplete message.
- Temporary copies managed by LibraMail are cleaned up when no longer needed.

### Verification

- Regression tests cover multiple attachments, MIME forwarding and byte-for-byte integrity of PDF and image files.

---

# LibraMail 0.6.3 - 2026-11-08

## Français

### Correction de lecture

- Le **délai de 0 seconde** marque le message comme lu et actualise aussi le compteur de la conversation, y compris lorsque celle-ci ne contient qu’un seul courriel.
- Les listes de messages mémorisées sont invalidées après un changement de lecture pour éviter de réafficher un ancien point vert au retour dans la boîte unifiée.
- Nouveau test de non-régression de lecture simple et des conversations à plusieurs messages.

### Notification des nouvelles versions

- Indicateur discret dans la barre supérieure lorsqu'une nouvelle version est publiée sur GitHub.
- Un clic sur cet indicateur ou sur « Nouvelle version disponible » dans « À propos » ouvre directement la page de téléchargement de la Release concernée, dans le navigateur par défaut.
- Le statut « LibraMail est à jour » dans « À propos » ouvre également la liste des téléchargements officiels, même lorsqu'aucune mise à jour n'est disponible.
- Contrôle automatique silencieux au démarrage et toutes les six heures lorsque LibraMail reste ouvert, avec vérification du numéro de version et d'une URL GitHub officielle.

### Distribution macOS expérimentale

- Deux archives macOS expérimentales, pour Intel x86_64 et Apple Silicon arm64, rejoignent les téléchargements GitHub, avec Node.js, SQLite et imapsync embarqués et les données utilisateur conservées hors de l’application.
- Les compilations macOS Intel et Apple Silicon ont été validées dans GitHub Actions, avec des tests automatisés du paquet, de SQLite, du moteur Node.js et d’imapsync.
- Les archives macOS sont intégrées à la publication GitHub sous l’intitulé **expérimental** : elles restent non signées, non notarisées et non testées graphiquement sur un Mac physique. Un échec sur une architecture bloque la publication complète.

## English

### Read-state fixes

- A **0-second read delay** now updates both the message and its conversation unread count, including single-message threads.
- Cached message lists are invalidated after read-state changes to prevent a stale unread dot when returning to the unified inbox.
- Added regression tests for single-message and multi-message conversations.

### Update notifications

- A discreet header indicator appears when a newer GitHub Release is available.
- Clicking the indicator or the “New version available” label in About opens that release's download page in the default browser.
- Clicking “LibraMail is up to date” in About also opens the official downloads list, even when no update is available.
- Silent checks run at startup and every six hours while the app stays open, using version validation and the official GitHub release URL.

### Experimental macOS distribution

- Two experimental macOS packages for Intel x86_64 and Apple Silicon arm64 are now included in GitHub downloads, with bundled Node.js, SQLite and imapsync and user data stored outside the application bundle.
- Both macOS architectures now pass CI builds and automated smoke tests of the app package, native SQLite, Node.js engine and imapsync.
- macOS archives are included in the GitHub release as clearly labeled **experimental** assets: they remain unsigned, unnotarized and not visually tested on physical Macs. A failing architecture blocks the complete release.

---

# LibraMail 0.6.2 - 2026-11-04

## Français

### Réactivité et suppression

- Accélération de l'affichage des conversations grâce à un index SQLite dédié, y compris sur les bases existantes (créé automatiquement au démarrage).
- Une seule requête agrégée pour les compteurs de la barre latérale et des comptes, au lieu de relire plusieurs listes de messages.
- Suppressions par lots traitées avec trois groupes de dossiers au maximum en parallèle pour ne pas saturer les serveurs IMAP.
- Une fois le déplacement IMAP confirmé, la réponse de suppression ne reste plus bloquée par la relève du dossier Corbeille : celle-ci est différée, puis la vue est actualisée.
- Retour visuel pendant une suppression multiple ; réconciliation des lignes en cas d'erreur partielle.
- Propagation des changements de lecture d'une conversation par lots de UID, sans ouvrir une connexion IMAP par message.

### Marquage comme lu

- Le délai de lecture **0 seconde** marque le message comme lu dès son ouverture effective dans le lecteur.
- L'ouverture d'une conversation marque tous ses messages comme lus si l'option est activée, même si le dernier message était déjà lu.
- Une modification du délai ou de l'activation du marquage automatique est immédiatement réappliquée au message déjà affiché.

### Vérifications

- Ajout de tests SQLite des compteurs/index et de tests du marquage immédiat, différé et désactivé.
- Les tests automatisés ne se substituent pas à une validation IMAP en conditions réelles auprès de différents fournisseurs.


## English

### Responsiveness and deletion

- Faster conversation display thanks to a dedicated SQLite index, automatically created for existing databases at startup.
- Sidebar and account counters are now calculated with one aggregated query instead of loading several message lists.
- Bulk deletions process up to three folder groups concurrently to avoid overwhelming IMAP servers.
- Once an IMAP move is confirmed, deletion no longer waits for the Trash folder to synchronize. That refresh takes place later, followed by a view update.
- Better visual feedback during bulk deletion, with list reconciliation after a partial failure.
- Read-state updates in a conversation use batches of UIDs instead of opening an IMAP connection per message.

### Mark as read

- A **0-second** delay marks a message as read immediately when it is effectively opened in the reader.
- Opening a conversation marks all its messages as read when the option is enabled, even if the newest message was already read.
- Changing the read delay or the automatic-read setting takes effect immediately on the message currently displayed.

### Verification

- Added SQLite counter/index tests and coverage for immediate, delayed and disabled read marking.
- Automated tests do not replace real-world IMAP checks with different providers.

---

# LibraMail 0.6.0 - 2026-09-27

LibraMail 0.6.0 améliore la robustesse des synchronisations de courrier, ajoute une synchronisation Google Calendar authentifiée et bidirectionnelle, enrichit les diagnostics et renforce la chaîne de construction avant publication.

## Courrier et synchronisation

- Ajout de STARTTLS pour les comptes POP3 lorsqu'il est requis par le serveur.
- Amélioration de la relève IMAP des grosses boîtes avec traitement par lots, checkpoints, reprise et reconnexion plus robuste.
- Le rafraîchissement de la boîte unifiée ne bloque plus inutilement l'affichage de la liste pendant une relève.
- Les diagnostics de synchronisation indiquent désormais les principales phases, les durées et les catégories d'erreurs utiles pour IMAP, POP3 et Google Calendar.
- Les diagnostics structurés masquent les mots de passe, jetons OAuth et secrets et n'ajoutent ni sujet, ni corps de mail, ni contenu d'événement.

## Google Calendar

- Ajout d'une connexion Google Calendar authentifiée par OAuth2 avec PKCE et retour local sur `127.0.0.1`.
- Découverte des agendas principaux, secondaires et partagés avec prise en compte des rôles et des calendriers en lecture seule.
- Synchronisation incrémentale des événements avec prise en charge des `syncToken` et resynchronisation complète lorsqu'un jeton Google a expiré.
- Création, modification et suppression bidirectionnelles pour les agendas autorisant l'écriture.
- Protection contre l'écrasement silencieux des modifications concurrentes grâce aux ETag : en cas de conflit HTTP 412, la version distante est rechargée avant une nouvelle validation explicite.
- Les jetons d'accès restent en mémoire ; le jeton de rafraîchissement et le Client secret OAuth sont conservés dans le stockage protégé des identifiants.
- Le verrouillage de LibraMail annule une autorisation OAuth en cours et nettoie l'état OAuth temporaire en mémoire.
- La connexion et les métadonnées de synchronisation persistent après redémarrage sans rouvrir le navigateur.
- Le simulateur Google Calendar reste strictement désactivé sauf activation explicite par variable d'environnement.
- Les pièces jointes des rendez-vous LibraMail restent locales et ne sont pas synchronisées vers Google Calendar.

## Planning et interface

- Ajout d'une légende dynamique des catégories et couleurs du Planning.
- Les calendriers Google en lecture seule sont clairement identifiés et leurs champs d'édition sont désactivés.
- Les confirmations du Planning utilisent les dialogues LibraMail au lieu des boîtes JavaScript natives.
- Ajout d'un révélateur de mot de passe pour les identifiants IMAP, POP3 et SMTP, les mots de passe de sauvegarde et le Client secret Google OAuth.

## Construction, sécurité et publication

- Alignement des runtimes Linux et Windows sur Node.js 22.23.1 afin de conserver l'ABI 127 utilisée par `better-sqlite3`.
- Les builds GitHub Linux et Windows sont désormais précédés d'un job de vérification complet.
- Le workflow de publication rejoue la suite de tests avant de compiler et publier un tag.
- `release.sh` exécute le préflight complet avant de créer le commit et le tag de release.
- Le contrôle de sécurité du dépôt détecte plusieurs signatures fortes de secrets accidentellement suivis sans utiliser de règles génériques trop sujettes aux faux positifs.
- Les paquets publics Linux et Windows ont été construits puis contrôlés sans données utilisateur embarquées.

## Qualification

- Validation de la synchronisation Google Calendar sur un compte Google réel : connexion, persistance, synchronisation dans les deux sens, suppression, conflits ETag et calendriers en lecture seule.
- Validation des artefacts GitHub Linux x86_64 et Windows x86_64.
- Sous Linux, le runtime embarqué Node.js 22.23.1 et `better-sqlite3` ABI 127 ont été chargés et testés directement depuis le paquet produit.
- Le paquet Windows a été lancé et contrôlé sur Windows avec le runtime et le module natif embarqués.

# LibraMail 0.5.1 - 2026-09-12

LibraMail 0.5.1 est une version de durcissement qui renforce le stockage local, sécurise davantage les abonnements Planning, fiabilise la validation Linux/Windows et clarifie les compteurs de messages.

## Sécurité et stockage local

- Le stockage des nouveaux messages devient fail-secure : si la clé de chiffrement n'est pas disponible, LibraMail refuse l'écriture au lieu de créer un fichier EML en clair.
- Les extraits de messages (`snippet`) deviennent eux aussi fail-secure et ne peuvent plus être insérés en clair dans l'index lorsque le coffre est indisponible.
- Les chemins IMAP et POP3 n'utilisent plus de fallback de snippet en clair.
- Sous POSIX, `index.db` et les bases du `mailstore` sont créés ou resserrés en `0600`, le répertoire `mailstore` en `0700`, et les fichiers SQLite WAL/SHM sont également resserrés lorsqu'ils existent.
- Sous Windows, le durcissement des permissions reste appliqué en best-effort, les ACL du profil utilisateur restant gérées par Windows.
- Les écritures JSON persistantes importantes sont désormais atomiques : fichier temporaire privé, écriture, synchronisation, renommage puis synchronisation du répertoire sous POSIX.
- Les échecs simulés d'écriture, de synchronisation ou de renommage conservent l'ancien fichier intact et nettoient le temporaire.

## Abonnements Planning et SSRF

- Les nouveaux abonnements distants sont limités à HTTPS / `webcal`.
- Les destinations localhost, loopback, privées, link-local, CGNAT et autres plages réservées sont bloquées.
- La résolution DNS est contrôlée avant connexion afin de limiter les risques de rebinding.
- Chaque redirection est revalidée et une redirection vers HTTP ou une destination interne est refusée.
- Le nombre de redirections reste borné et la limite de taille des calendriers distants est conservée.

## OAuth2 / XOAUTH2

- Ajout d'un socle générique d'authentification OAuth2/XOAUTH2 pour IMAP et SMTP.
- Le chemin historique par mot de passe reste inchangé tant qu'un compte n'est pas explicitement configuré en OAuth2.
- Les jetons d'accès sont destinés à rester en mémoire et ne sont pas enregistrés dans `accounts.json`.
- Les jetons de rafraîchissement utilisent le stockage protégé des identifiants et sont pris en compte dans les migrations liées au mot de passe principal.
- Aucun flux fournisseur complet n'est activé dans cette version : Microsoft et les autres fournisseurs nécessitent toujours leur propre inscription d'application et leur propre mécanisme d'autorisation.

## Tests et intégration continue

- Ajout d'un runner qui découvre automatiquement tous les fichiers `tools/test_*.js` et les exécute avec `node:test`.
- `npm test` et `./github.sh check` exécutent désormais la suite complète.
- Vérification GitHub Actions sous Linux et Windows.
- Alignement de la CI sur Node.js 22.23.1, identique au runtime Node.js embarqué de LibraMail, afin d'éviter les incompatibilités ABI avec `better-sqlite3`.
- Le runner local peut relancer automatiquement les tests avec le Node.js embarqué lorsqu'un Node.js système incompatible est détecté.
- Ajout de tests dédiés au stockage fail-secure, aux abonnements calendrier SSRF, aux écritures JSON atomiques, au durcissement SQLite local, au socle OAuth2 et à la lisibilité des compteurs.

## Interface

- Clarification des compteurs dans les groupes de messages.
- Le nombre total de messages est identifié séparément du nombre de non-lus.
- Le compteur de non-lus n'est affiché que lorsqu'il est utile, sans modification de la logique de lecture ou de conversation.

# LibraMail 0.5.0 - 2026-09-07

LibraMail 0.5.0 améliore la fiabilité du courrier, enrichit fortement le planning, réorganise les paramètres et renforce la sécurité de l’API locale utilisée entre l’interface et le moteur.

## Sécurité locale

- Authentification de session pour l’API WebSocket locale du moteur LibraMail.
- Jeton éphémère renouvelé à chaque démarrage et conservé hors des données sauvegardées.
- Contrôle des origines et limitation stricte aux connexions locales autorisées.
- Limitation de la taille des requêtes WebSocket et refus des connexions non authentifiées.
- Améliorations de l’ergonomie et du comportement du mot de passe principal et du verrouillage.

## Planning

- Ajout de catégories de rendez-vous avec couleur et icône personnalisables.
- Gestion des pièces jointes dans les rendez-vous, stockées localement et intégrées aux sauvegardes complètes.
- Indicateur de pièce jointe dans les différentes vues du planning.
- Amélioration de l’affichage et de l’organisation des événements.

## Résumé au démarrage

- Nouveau résumé de la journée affichable au lancement de LibraMail.
- Affichage des messages non lus par compte, des rendez-vous du jour et de l’état de synchronisation.
- Mise à jour du résumé pendant la relève des comptes.
- Option activée par défaut, désactivable directement depuis le résumé ou dans les paramètres.

## Courrier et stabilité

- Renforcement de la stabilité des synchronisations IMAP et du cycle de relève.
- Indicateur de chargement plus clair pendant les opérations longues.
- Sélection globale étendue à l’ensemble de la vue courante, et pas uniquement aux lignes déjà chargées.
- Amélioration du classement de messages depuis la corbeille vers les dossiers locaux.
- Nettoyage du transport SMTP et de plusieurs chemins d’erreur associés.

## Paramètres et interface

- Réorganisation des paramètres en sections dédiées : Général, Courrier, Indésirables, Planning, Sécurité et Données & sauvegarde.
- Nouvelle section de réglages pour les indésirables.
- Intégration des catégories de planning dans les paramètres.
- Harmonisation de plusieurs messages, états de chargement et comportements d’interface.

## Linux et Windows

- Publication des archives portables Linux x86_64 et du paquet Debian amd64.
- Publication du paquet portable Windows x86_64.
- Les constructions Linux et Windows sont vérifiées séparément par GitHub Actions avant la publication de la release.

## Tests

- Ajout de tests ciblés pour les pièces jointes du planning, le résumé de démarrage et la sécurisation de l’API WebSocket locale.
- Maintien des contrôles de syntaxe JavaScript, JSON, sécurité du dépôt et cohérence des numéros de version.

# LibraMail 0.4.8 - 2026-08-29

LibraMail 0.4.8 renforce la sécurité locale, ajoute une action globale de lecture et introduit un paquet Debian natif en complément des archives portables.

## Mot de passe principal et verrouillage

- Ajout d’un mot de passe principal facultatif, désactivé par défaut.
- Possibilité de verrouiller manuellement LibraMail et de demander le mot de passe au démarrage.
- Lorsque l’application est verrouillée, le runtime métier n’est pas initialisé et les opérations sur les comptes et messages restent indisponibles.
- Les secrets de comptes et la clé maître du magasin local sont protégés par le coffre cryptographique du mot de passe principal.
- Le mot de passe principal peut être modifié ou désactivé depuis les paramètres.
- Le verrouillage ferme les accès à la base et au magasin local avant de revenir à l’écran de déverrouillage.

## Tout marquer comme lu

- Ajout d’une action « Tout marquer comme lu » pour la vue courante.
- L’opération traite tous les messages non lus correspondant à la vue, et pas seulement les lignes actuellement chargées.
- Prise en charge de la boîte unifiée, des comptes/dossiers, des dossiers locaux et des étiquettes.
- L’action est masquée pendant une recherche afin d’éviter de modifier involontairement toute la vue structurelle.
- Les lignes visibles et les compteurs sont mis à jour immédiatement sans reconstruction complète de la liste.
- Les erreurs IMAP partielles conservent les messages concernés en non-lu et provoquent une réconciliation ciblée.

## Paquet Debian

- Ajout de la génération d’un paquet `.deb` amd64 en plus des archives Linux portables.
- Installation du programme sous `/opt/libramail` avec lanceur `/usr/bin/libramail`.
- Ajout d’une entrée de menu et de l’icône système.
- Le runtime Node.js reste embarqué : aucune installation de Node.js système n’est nécessaire.
- Les données utilisateur d’une installation Debian sont stockées sous `$XDG_DATA_HOME/libramail` ou `~/.local/share/libramail`.
- Le mode portable conserve ses chemins historiques et reste compatible avec les installations existantes.
- Les données d’une version portable ne sont pas migrées automatiquement ; la sauvegarde/restauration complète reste la méthode recommandée.

## Construction et publication

- GitHub Actions construit désormais le portable Linux et le paquet Debian dans la même chaîne.
- Les fichiers `.deb` et leurs sommes SHA-256 sont ajoutés aux artefacts Linux et aux releases.
- Les permissions du paquet Debian sont normalisées et les fichiers de développement `.old`, `.bak` et `.orig` sont exclus.

## Tests

- Ajout de tests dédiés au mot de passe principal, au runtime verrouillé, à la protection des secrets, à l’interface de sécurité, à l’action globale « lu », aux chemins de données et au packaging Debian.
- Le paquet Debian a été installé et lancé avec un profil XDG isolé afin de vérifier qu’aucune donnée utilisateur n’est écrite sous `/opt/libramail`.

# LibraMail 0.4.7 - 2026-08-28

LibraMail 0.4.7 améliore la réactivité de l’interface et rétablit un lecteur de messages en fenêtre dédiée avec gestion des onglets.

## Étiquettes

- L’ajout ou le retrait d’une étiquette sur un message est visible immédiatement dans la liste.
- L’ajout ou le retrait d’une étiquette sur une discussion est propagé immédiatement aux messages déjà dépliés.
- La ligne racine de la discussion, les messages enfants affichés et l’état courant de la conversation restent synchronisés.
- L’étiquetage d’un message individuel reste indépendant de celui de l’ensemble de la discussion.

## Suppression de messages

- Un message supprimé disparaît immédiatement de la liste.
- Suppression du rafraîchissement complet et bloquant de toute la liste après chaque suppression.
- Les compteurs sont réconciliés en arrière-plan afin de limiter les opérations coûteuses.

## Lecteur modal et onglets

- Un simple clic conserve l’aperçu dans le volet de lecture.
- Un double-clic sur la ligne d’un message ouvre le lecteur dans une fenêtre modale dédiée.
- Le double-clic fonctionne sur toute la zone non interactive de la ligne, même lorsque la preview provoque un rerender.
- Le système d’onglets de lecture est réutilisé dans la fenêtre modale afin d’ouvrir plusieurs messages.
- L’onglet « Aperçu » est masqué dans la modale pour éviter d’afficher deux fois le même message.
- Fermer le dernier onglet de la modale ferme également la fenêtre et revient proprement à l’aperçu principal.

## Tests

- Ajout de tests dédiés au lecteur modal, au double-clic, aux étiquettes de discussions et à la suppression légère.
- Les tests de non-régression 0.4.6 restent applicables.

# LibraMail 0.4.6 - 2026-08-27

LibraMail 0.4.6 est une version corrective centrée sur la cohérence des vues, la sélection multiple, l’export EML et la réactivité de l’interface.

## Suppression et cohérence des vues

- Correction du rafraîchissement après suppression simple ou multiple de messages.
- Invalidation renforcée des caches afin d’éviter qu’un message supprimé ou déplacé vers la corbeille réapparaisse temporairement.
- Réinitialisation de la sélection multiple après suppression.
- Rafraîchissement immédiat des compteurs après les opérations de suppression.
- Meilleure cohérence des vues après suppression d’un dossier local, sans modifier le principe existant : supprimer un dossier local ne supprime pas les messages qu’il classe.

## Démarrage et arrêt sous Windows

- Conservation de l’historique des sessions dans `data/engine-startup.log` au lieu d’écraser le journal à chaque démarrage.
- Journal borné afin d’éviter une croissance illimitée.
- Amélioration de l’arrêt du moteur embarqué sous Windows.
- En cas d’échec de l’arrêt normal, utilisation d’un arrêt de secours ciblé exclusivement sur le PID du moteur lancé par LibraMail.
- Aucun arrêt global de processus `node.exe` n’est utilisé.

## Sélection multiple

- `Ctrl+A` sélectionne désormais tous les messages de la vue courante.
- Le raccourci conserve son comportement natif dans les champs de saisie, la recherche, les zones éditables et les fenêtres modales.
- Le bouton « Tout sélectionner » est repositionné au-dessus de la liste des messages pour être plus visible.

## Export EML multiple

- Ajout d’une action permettant d’exporter plusieurs messages sélectionnés au format `.eml`.
- Le dossier de destination est choisi une seule fois pour toute la sélection.
- Les conversations sélectionnées sont développées afin d’exporter les messages qu’elles contiennent.
- Les exports utilisent toujours le MIME brut stocké par LibraMail, sans reconstruction du message.
- Les fichiers existants ne sont jamais écrasés : un suffixe numérique est ajouté automatiquement en cas de doublon de nom.
- Ajout d’un sélecteur de dossier compatible Linux, Windows et macOS.

## Réactivité de l’interface

- Réduction des rafraîchissements complets lors de l’ajout ou du retrait d’étiquettes.
- Mise à jour ciblée des vues d’étiquette lorsque leur contenu change réellement.
- Mise à jour locale des actions multiples « lu/non lu » et « favori » sans reconstruction complète de la liste.
- Regroupement et différé de certains rafraîchissements de compteurs.
- Conservation du mécanisme optimiste existant pour le classement dans les dossiers locaux.

## Tests

- Ajout de tests dédiés au rafraîchissement après suppression.
- Ajout de tests du cycle de vie du moteur Windows.
- Ajout de tests pour `Ctrl+A` et l’export EML multiple.
- Ajout de tests de non-régression sur les optimisations des mutations courantes.
- Les tests existants d’import/export EML, dossiers locaux, IMAP IDLE, calendrier, interface et sécurité restent applicables.

# LibraMail 0.4.5 - 2026-08-25

LibraMail 0.4.5 est une version corrective centrée sur Windows et les échanges de messages au format EML.

## Démarrage Windows

- Le délai d’attente du moteur embarqué passe de 12 à 30 secondes.
- Une dernière vérification WebSocket est effectuée avant de déclarer un échec de démarrage.
- En cas d’échec réel, LibraMail tente désormais d’arrêter proprement le processus `node.exe` qu’il a lancé.
- Le journal `data/engine-startup.log` est rendu plus exploitable sous Windows.

## Import EML

- Ajout d’un diagnostic détaillé par étape lors d’un échec d’import : validation, lecture, détection de doublon, parsing, snippet, base de données, stockage, indexation ou classement.
- Création de `data/eml-import.log` après chaque import afin de faciliter les retours de test et le diagnostic sous Windows.
- Affichage de la première erreur directement dans l’interface.
- Rafraîchissement immédiat des compteurs de dossiers locaux après import.
- Invalidation renforcée du cache et des préchargements afin d’éviter l’affichage d’un ancien état après import.

## Export EML

- Ajout d’une action « Exporter .eml » dans le lecteur de message.
- Le message est exporté depuis son MIME brut stocké par LibraMail, sans reconstruction par le parseur.
- Les en-têtes, le `Message-ID`, les parties texte/HTML et les pièces jointes sont donc conservés tels qu’ils sont enregistrés.
- Le nom de fichier proposé est basé sur l’objet du message et nettoyé pour rester compatible avec Windows, Linux et macOS.
- L’extension `.eml` est ajoutée automatiquement si nécessaire.

## Tests

- Ajout de tests dédiés au démarrage Windows, au diagnostic EML, au rafraîchissement post-import et à l’export EML.
- Les tests existants de dossiers locaux, sauvegarde/restauration, import EML, IMAP IDLE, calendrier et interface restent validés.

# LibraMail 0.4.4 - 2026-08-23

LibraMail 0.4.4 étend l'organisation locale des messages, améliore la gestion des pièces jointes et renforce la robustesse des relèves IMAP.

## Dossiers locaux

- Ajout de dossiers locaux indépendants des comptes de messagerie.
- Classement de messages dans des dossiers locaux sans déplacement côté serveur IMAP.
- Arborescence multi-niveaux avec sous-dossiers de profondeur libre.
- Compteurs récursifs : un dossier parent affiche le total de toute sa branche.
- Déplacement des messages vers un dossier local par glisser-déposer.
- Déplacement d'un dossier local complet dans l'arborescence par glisser-déposer.
- Retour d'un dossier à la racine par glisser-déposer.
- Protection contre les cycles et les déplacements créant des doublons entre dossiers frères.
- Autorisation de noms identiques dans des branches différentes.
- Navigation accélérée entre dossiers locaux grâce au cache, à la révalidation différée et au préchargement des dossiers voisins.
- Sauvegarde et restauration de la hiérarchie et des affectations de messages.

## Import EML

- Possibilité de choisir directement un dossier local lors de l'import de messages EML.
- Les messages importés restent stockés localement et chiffrés.
- Les doublons détectés lors de l'import ne sont pas reclassés automatiquement.

## Pièces jointes

- Ouverture directe d'une pièce jointe avec l'application associée du système.
- Conservation de l'action « Enregistrer sous ».
- Blocage de l'ouverture directe pour les extensions potentiellement dangereuses ; l'enregistrement reste disponible.
- Correction de l'indicateur de pièce jointe dans la liste des messages afin qu'il reste visible au survol.

## Interface

- Les dates des anciens messages affichent désormais l'année.
- Mise en évidence et organisation améliorées autour des dossiers locaux.
- Correction du comportement responsive du volet Planning afin d'éviter les textes et boutons tronqués sur les fenêtres étroites.

## IMAP

- Ajout de limites de temps sur les différentes phases de synchronisation IMAP.
- Interruption et reconnexion contrôlées lorsqu'une opération IMAP reste bloquée.
- Meilleure récupération après arrêt ou perte de connexion.
- Gestion locale des erreurs réseau des connexions IDLE persistantes (`ETIMEDOUT`, `ECONNRESET`, etc.).
- Reconnexion automatique d'une connexion IDLE interrompue sans remontée en erreur non interceptée.

## Tests et robustesse

- Ajout de tests dédiés à l'arborescence, aux compteurs récursifs, à l'unicité des noms par parent, au déplacement des dossiers, à la navigation locale, à la sauvegarde/restauration et au comportement responsive.
- Ajout d'un test spécifique de récupération des connexions IMAP IDLE.

# LibraMail 0.4.3 - 2026-08-21

LibraMail 0.4.3 est une version corrective qui rétablit le glisser-déposer des pièces jointes dans la fenêtre de rédaction.

## Corrections

- Correction du glisser-déposer des fichiers dans un nouveau message ou une réponse.
- Les fichiers déposés sont désormais ajoutés comme véritables pièces jointes.
- Un fichier PDF déposé n'est plus ouvert directement dans LibraMail.
- Les chemins locaux `file://` ne sont plus insérés dans le corps du message.
- Prise en charge des fichiers PDF, ZIP, images, documents et autres types de fichiers.
- Prise en charge du dépôt simultané de plusieurs fichiers.

## Technique

- Mise à jour de Neutralino vers la version 6.8.0.
- Utilisation du mécanisme natif `filesDropped`.
- Activation de `emitDropEvents` afin que le WebView n'interprète plus directement les fichiers déposés.

---


# LibraMail 0.4.2 - 2026-08-21

LibraMail 0.4.2 améliore la gestion de la relève du courrier et ajoute une nouvelle fonction d'import de messages au format EML.

## Nouveautés

### Import de messages EML

LibraMail peut désormais importer un ou plusieurs messages `.eml` provenant d'un autre logiciel de messagerie ou d'une archive existante.

- Import de plusieurs fichiers en une seule opération.
- Choix du compte de destination.
- Détection automatique des messages reçus ou envoyés.
- Possibilité de forcer le classement en « Reçus » ou « Envoyés ».
- Détection des messages déjà présents afin d'éviter les doublons.
- Gestion normale des messages importés dans LibraMail.

Les messages importés restent entièrement locaux : aucune copie n'est envoyée vers le serveur IMAP ou POP3.

Ils sont stockés dans le magasin chiffré de LibraMail et restent isolés de la synchronisation avec le serveur de messagerie.

## Relève du courrier

Cette version apporte également plusieurs corrections au moteur de relève :

- amélioration de l'arrêt d'une relève en cours ;
- correction des relèves pouvant rester actives après un arrêt ;
- amélioration de la réactivité du moteur lors des opérations longues ;
- réduction de l'impact d'une relève lente ou bloquée sur les autres opérations de LibraMail.

## Stockage et sécurité

Les messages EML importés utilisent le même stockage local chiffré que les messages récupérés normalement par LibraMail.

Aucun fichier EML importé n'est conservé en clair dans le répertoire de données de l'application.

## [0.3.7] - 2026-08-15

### Sécurité et Windows
- Correction du démarrage du moteur embarqué sous Windows avec `--use-system-ca` et détection explicite du runtime.
- Ajout de `data/engine-startup.log` pour diagnostiquer un moteur Windows qui ne démarre pas.
- Les mots de passe IMAP/SMTP sont désormais stockés dans le coffre-fort système via `@napi-rs/keyring` et ne sont plus conservés en clair dans `accounts.json` après migration réussie.
- Migration automatique et prudente des anciens mots de passe : le texte en clair n’est supprimé qu’après écriture et relecture réussies dans le coffre-fort.
- Les nouvelles sauvegardes LibraMail excluent les mots de passe des comptes.

## [0.3.6] - 2026-08-15

### Windows / TLS
- le moteur Node.js embarqué utilise désormais également le magasin de certificats approuvés par Windows ;
- amélioration de la compatibilité IMAP/SMTP avec les antivirus réalisant une inspection TLS, les proxys d'entreprise et les PKI locales ;
- la validation TLS reste active : aucun contournement de type `rejectUnauthorized: false` n'est utilisé.

## [0.3.5] - 2026-08-15

### Windows
- Suppression du lanceur `LibraMail.vbs` et des lanceurs PowerShell/CMD distribués.
- Lancement direct de LibraMail via `LibraMail.exe`.
- Démarrage et arrêt automatiques du moteur Node.js embarqué.
- Intégration des ressources de l'interface directement dans l'exécutable Windows.
- Simplification du paquet portable Windows afin de limiter les faux positifs antivirus liés aux scripts de lancement.

## [0.3.3] - 2026-08-13

### Calendrier / Planning
- Ajout direct au planning des invitations ICS reçues par e-mail.
- Détection des invitations `text/calendar`, même sans pièce jointe `.ics` explicite.
- Mémorisation des invitations déjà ajoutées au planning et possibilité de les actualiser.
- Possibilité de modifier un abonnement calendrier existant : nom, URL, calendrier associé et couleur.
- La couleur choisie dans LibraMail devient prioritaire sur celle éventuellement fournie par le calendrier distant.
- Réapplication de la couleur choisie aux événements déjà synchronisés.
- Amélioration de la confirmation lors de la suppression d'un abonnement calendrier.
- Ajout d'un indicateur visuel de la couleur de chaque abonnement.

### Corrections
- Divers ajustements de l'intégration du planning et des abonnements calendriers.

## [0.3.2] - 2026-08-13

### Ajouté
- abonnements de calendriers Internet via URL `https://` ou `webcal://`, synchronisés en lecture seule au démarrage puis périodiquement ;
- gestion des abonnements (ajout, actualisation, suppression) depuis le planning ;
- volet planning rétractable sur la page principale avec rendez-vous du jour et prochains événements ;
- indicateur sur l’icône Planning lorsqu’un prochain rendez-vous existe.

### Amélioré
- les événements supprimés d’un calendrier Internet disparaissent lors de la synchronisation ;
- les abonnements utilisent ETag/Last-Modified lorsqu’ils sont fournis par le serveur distant ;
- les calendriers `webcal://` sont normalisés automatiquement en HTTPS.

## [0.3.1] - 2026-08-13

- Import de calendriers iCalendar (`.ics`, `.ical`, `.vcs`) et CSV depuis le planning.
- Prise en charge des rendez-vous récurrents iCalendar usuels, des journées entières, fuseaux horaires et exceptions courantes.
- Réimport sans doublon des événements identifiés : les occurrences déjà importées sont mises à jour.
- Ajout des vues Mois, Semaine, Semaine de travail (lundi à vendredi) et Année.
- Vue semaine horaire avec création rapide d’un rendez-vous par double-clic dans une tranche.
- Cohérence automatique entre début et fin : la date de fin ne peut plus précéder la date de début et l’heure de fin est recalée si nécessaire.
- Possibilité de déposer directement un fichier de calendrier sur le planning pour l’importer.

## [0.3.0] - 2026-08-13

- Ajout d’un planning local intégré à LibraMail.
- Vue mensuelle avec navigation, sélection d’une journée et affichage des rendez-vous.
- Création, modification et suppression des rendez-vous, avec journée entière ou horaires, lieu et notes.
- Association facultative d’un rendez-vous à un compte mail et reprise de sa couleur.
- Stockage des rendez-vous dans SQLite : ils sont inclus dans la sauvegarde complète LibraMail.
- Interface du planning disponible en français et en anglais.

## 0.2.24 — 30 juillet 2026

## 0.2.25 — 1 août 2026

- La restauration depuis la corbeille traite toute la conversation et est disponible directement dans la liste des messages.

- Restauration d’un message ou d’une sélection depuis la corbeille vers la boîte de réception.
- Réorganisation des règles anti-spam en groupes distincts : adresses et domaines bloqués ou autorisés.
- Recherche dans les règles anti-spam et compteurs par catégorie.
- Ajout de l’autorisation complète d’un domaine depuis les adresses collectées.
- Retrait automatique des adresses collectées déjà couvertes par une règle d’adresse ou de domaine.

- Gestion locale des brouillons, y compris les réponses et transferts.
- Programmation d’un envoi à une date et une heure définies.
- Affichage et autorisation distincte des liens dans les contenus distants.
- Confirmation sécurisée avant ouverture des liens autorisés.
- Création automatique d’une règle de blocage pour les expéditeurs déclarés manuellement comme indésirables.
- Correction de l’ouverture de la liste des adresses collectées.

## [0.2.23] - 2026-07-27

- Restauration de l’affichage des étiquettes dans la liste des messages.
- Amélioration du contraste des avatars et logos de comptes en thème clair.
- Correction de l’export CSV des statistiques avec solution de repli par téléchargement.
- Blocage propre des opérations lourdes pendant une relève pour éviter les ralentissements et conflits.

## [0.2.22] - 2026-07-27

- Gestion enrichie des indésirables : règles d’adresses/domaines bloqués ou autorisés, expéditeurs collectés et application aux messages existants.
- Icônes des comptes renforcées : logo personnalisé réellement sauvegardé et détection de fournisseurs étendue.
- Icônes d’expéditeurs : avatar de contact, fournisseur reconnu ou favicon de domaine mis en cache localement quand c’est possible.

# Changelog

## [0.2.21] - 2026-07-27

- Reprise depuis la base stable 0.2.19.
- Ajout d’une fenêtre À propos simplifiée : auteur Vincent / technifree.com, licence MIT, stockage local, moteur intégré.
- Ajout d’une vérification de version et d’un avertissement discret si une nouvelle release existe.
- Ajout d’une jauge dédiée aux opérations longues de nettoyage.
- Correction des sauvegardes/imports bloqués par les nettoyages automatiques.
- Correction du lanceur Windows et des journaux moteur.
- Ajout d’icônes automatiques et de logos personnalisés par compte.

All notable changes to LibraMail are documented here.

## [0.2.18] - 2026-07-24

### Added

- Portable Linux and Windows packaging with an embedded Node.js runtime
- Multi-account provider icons and custom account images
- Incremental IMAP synchronisation and cancellable activity
- Complete ZIP backup and restore
- Contacts, groups, avatars and trusted senders
- Reply all, Bcc, read receipts and delivery status requests
- Secure external-link confirmation
- Bilingual French and English interface

### Notes

Public packages never contain the local `data/` directory.
