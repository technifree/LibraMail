# LibraMail 0.7.1 — 2026-11-30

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

### Téléchargements

- Linux x86_64 : archive portable et paquet Debian (`.deb`)
- Windows x86_64 : archive portable
- macOS Intel x86_64 et Apple Silicon arm64 : paquets ZIP **EXPÉRIMENTAUX** (non signés, non notarisés, sans validation graphique sur Mac physique)
- Empreintes SHA-256 pour vérifier les téléchargements

Les paquets publics ne contiennent aucun compte, mot de passe ou message.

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

### Downloads

- Linux x86_64 portable archive and Debian package (`.deb`)
- Windows x86_64 portable archive
- macOS Intel x86_64 and Apple Silicon arm64: **EXPERIMENTAL** ZIP packages (unsigned, not notarized, no physical-Mac GUI validation)
- SHA-256 checksums for download verification

Public packages contain no account, password or message data.
