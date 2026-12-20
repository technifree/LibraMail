/**
 * LibraMail — Index SQLite (better-sqlite3, WAL, FTS5)
 * La liste, les dossiers virtuels et les statistiques travaillent uniquement
 * sur l'index local. Depuis la 0.4.0, le message MIME brut peut être stocké
 * dans un magasin SQLite chiffré par compte; les anciens .eml restent lisibles
 * pendant la migration de compatibilité.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const mailStore = require('./mail_store');
const sqliteSecurity = require('./sqlite_security');

let db;
let dbFile = '';

function normalizeSubject(subject) {
  return String(subject || '(sans objet)')
    .replace(/^\s*((re|fw|fwd|tr|aw|sv)\s*:\s*)+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('fr');
}

function fallbackThreadKey(subject, id = '', fromAddr = '', toAddr = '', accountId = '') {
  const normalized = normalizeSubject(subject);
  const participants = [fromAddr, ...String(toAddr || '').split(',')]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(Boolean);
  const participantKey = [...new Set(participants)].sort().join('|') || accountId;
  return normalized ? `subject:${normalized}|${participantKey}` : `message:${id}`;
}

function ensureColumn(table, name, sqlType) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(column => column.name === name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${sqlType}`);
  }
}

// LibraMail 0.4.4 — noms de dossiers uniques par parent.
//
// Le premier schéma des dossiers locaux imposait UNIQUE(name), donc un nom
// ne pouvait apparaître qu'une seule fois dans toute l'arborescence.
// Désormais l'unicité porte sur (parent_id, name), avec parent_id NULL
// normalisé à 0 pour les dossiers racine.
function migrateLocalFolderNameScope() {
  const table = db.prepare(`
    SELECT sql
      FROM sqlite_master
     WHERE type='table' AND name='local_folders'
  `).get();

  if (!table?.sql) return;

  const createIndexes = () => {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_local_folders_parent
        ON local_folders(parent_id, name COLLATE NOCASE);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_local_folders_parent_name
        ON local_folders(COALESCE(parent_id, 0), name COLLATE NOCASE);

      CREATE INDEX IF NOT EXISTS idx_message_local_folder_folder
        ON message_local_folder(folder_id, message_id);
    `);
  };

  const hasGlobalUnique =
    /name\s+TEXT\s+NOT\s+NULL\s+COLLATE\s+NOCASE\s+UNIQUE/i
      .test(String(table.sql));

  if (!hasGlobalUnique) {
    createIndexes();
    return;
  }

  const beforeFolders = Number(
    db.prepare('SELECT COUNT(*) AS n FROM local_folders').get()?.n
  ) || 0;
  const beforeAssignments = Number(
    db.prepare('SELECT COUNT(*) AS n FROM message_local_folder').get()?.n
  ) || 0;

  const foreignKeysEnabled =
    Number(db.pragma('foreign_keys', { simple: true })) === 1;

  if (foreignKeysEnabled) db.pragma('foreign_keys = OFF');

  try {
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS message_local_folder_v044_scope;
        DROP TABLE IF EXISTS local_folders_v044_scope;

        CREATE TABLE local_folders_v044_scope (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL COLLATE NOCASE,
          color TEXT NOT NULL DEFAULT '#4f8bd6',
          parent_id INTEGER REFERENCES local_folders_v044_scope(id) ON DELETE RESTRICT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        INSERT INTO local_folders_v044_scope
          (id, name, color, parent_id, created_at, updated_at)
        SELECT id, name, color, parent_id, created_at, updated_at
          FROM local_folders;

        CREATE TABLE message_local_folder_v044_scope (
          message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
          folder_id INTEGER NOT NULL REFERENCES local_folders_v044_scope(id) ON DELETE CASCADE,
          assigned_at INTEGER NOT NULL
        );

        INSERT INTO message_local_folder_v044_scope
          (message_id, folder_id, assigned_at)
        SELECT message_id, folder_id, assigned_at
          FROM message_local_folder;

        DROP TABLE message_local_folder;
        DROP TABLE local_folders;

        ALTER TABLE local_folders_v044_scope
          RENAME TO local_folders;

        ALTER TABLE message_local_folder_v044_scope
          RENAME TO message_local_folder;
      `);
    })();

    createIndexes();

    const afterFolders = Number(
      db.prepare('SELECT COUNT(*) AS n FROM local_folders').get()?.n
    ) || 0;
    const afterAssignments = Number(
      db.prepare('SELECT COUNT(*) AS n FROM message_local_folder').get()?.n
    ) || 0;

    if (afterFolders !== beforeFolders || afterAssignments !== beforeAssignments) {
      throw new Error(
        `Migration dossiers locaux incomplète : `
        + `${afterFolders}/${beforeFolders} dossiers, `
        + `${afterAssignments}/${beforeAssignments} affectations`
      );
    }
  } finally {
    if (foreignKeysEnabled) db.pragma('foreign_keys = ON');
  }

  const fkErrors = db.pragma('foreign_key_check');
  if (fkErrors.length) {
    throw new Error(
      `Migration dossiers locaux : ${fkErrors.length} erreur(s) de clé étrangère`
    );
  }
}

function migrateMessageData() {
  ensureColumn('messages', 'thread_key', "TEXT DEFAULT ''");
  ensureColumn('messages', 'in_reply_to', 'TEXT');
  ensureColumn('messages', 'references_json', "TEXT DEFAULT '[]'");
  ensureColumn('messages', 'folder_role', "TEXT DEFAULT 'inbox'");
  ensureColumn('messages', 'storage_kind', "TEXT DEFAULT 'eml'");
  ensureColumn('messages', 'storage_ref', "TEXT DEFAULT ''");
  ensureColumn('messages', 'storage_sha256', "TEXT DEFAULT ''");
  // NULL = no attributable training, including messages from older versions.
  ensureColumn('messages', 'spam_training', 'INTEGER');

  db.exec(`
    UPDATE messages
       SET folder_role = CASE
         WHEN upper(folder) = 'INBOX' THEN 'inbox'
         WHEN folder_role IS NULL OR folder_role = '' OR folder_role = 'inbox' THEN 'other'
         ELSE folder_role
       END;
    CREATE INDEX IF NOT EXISTS idx_msg_thread ON messages(thread_key, date DESC);
    -- Les conversations emploient cette expression dans les sous-requêtes.
    -- Sans cet index SQLite rescannait tous les messages pour chaque ligne.
    CREATE INDEX IF NOT EXISTS idx_msg_conversation_key
      ON messages(COALESCE(NULLIF(thread_key, ''), 'message:' || id));
    CREATE INDEX IF NOT EXISTS idx_msg_role ON messages(folder_role, is_spam, date DESC);
  `);

  const missing = db.prepare(`
    SELECT id, subject, from_addr, to_addr, account_id
      FROM messages
     WHERE thread_key IS NULL OR thread_key = ''
  `).all();
  if (!missing.length) return;

  const update = db.prepare('UPDATE messages SET thread_key=? WHERE id=?');
  db.transaction(rows => {
    for (const row of rows) {
      update.run(
        fallbackThreadKey(row.subject, row.id, row.from_addr, row.to_addr, row.account_id),
        row.id
      );
    }
  })(missing);
}

function expectedEmlPath(dataDir, row) {
  const folder = String(row.folder || 'INBOX').replace(/[^\w.-]/g, '_');
  return path.join(dataDir, 'mail', String(row.account_id || ''), folder, `${row.uid}.eml`);
}

/**
 * Retourne d'abord le chemin du message dans le dossier data courant.
 * Un ancien chemin absolu n'est utilisé qu'en dernier recours, notamment
 * pendant la migration d'une version historique.
 */
function resolveEmlPath(dataDir, row) {
  const expected = path.normalize(expectedEmlPath(dataDir, row));
  if (fs.existsSync(expected)) return expected;

  const stored = String(row?.eml_path || '');
  if (!stored) return expected;
  const storedPath = path.isAbsolute(stored)
    ? path.normalize(stored)
    : path.resolve(dataDir, stored);
  return fs.existsSync(storedPath) ? storedPath : expected;
}

/**
 * Répare les chemins enregistrés par les anciennes versions.
 *
 * Point important : le chemin local du paquet courant est toujours prioritaire,
 * même si l'ancien dossier source existe encore. L'ancienne migration gardait
 * alors le chemin d'origine, ce qui donnait une application « portable » aussi
 * longtemps qu'on ne la déplaçait pas, performance conceptuelle remarquable.
 *
 * Si le fichier local n'a pas été copié mais que l'ancien fichier existe encore,
 * il est rapatrié dans data/mail afin de rendre l'instance autonome.
 */
function migrateEmlPaths(dataDir) {
  const rows = db.prepare(`
    SELECT id, account_id, folder, uid, eml_path
      FROM messages
     WHERE eml_path IS NOT NULL AND eml_path <> ''
  `).all();
  if (!rows.length) return { repaired: 0, copied: 0, missing: 0 };

  const update = db.prepare('UPDATE messages SET eml_path=? WHERE id=?');
  let repaired = 0;
  let copied = 0;
  let missing = 0;

  db.transaction(items => {
    for (const row of items) {
      const expected = path.normalize(expectedEmlPath(dataDir, row));
      const stored = String(row.eml_path || '');
      const storedPath = path.isAbsolute(stored)
        ? path.normalize(stored)
        : path.resolve(dataDir, stored);

      if (fs.existsSync(expected)) {
        if (stored !== expected) {
          update.run(expected, row.id);
          repaired++;
        }
        continue;
      }

      if (storedPath !== expected && fs.existsSync(storedPath)) {
        try {
          fs.mkdirSync(path.dirname(expected), { recursive: true });
          fs.copyFileSync(storedPath, expected);
          update.run(expected, row.id);
          copied++;
          continue;
        } catch (error) {
          console.warn(`[LibraMail] Copie impossible pour le message ${row.id}: ${error.message}`);
        }
      }

      missing++;
    }
  })(rows);

  if (repaired || copied || missing) {
    console.log(`[LibraMail] Chemins des messages : ${repaired} rebasés; ${copied} copiés; ${missing} introuvables`);
  }
  return { repaired, copied, missing };
}


function close() {
  if (!db) return;
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
  if (dbFile) sqliteSecurity.hardenDatabaseArtifacts(dbFile);
  try { db.close(); } finally {
    db = null;
    if (dbFile) sqliteSecurity.hardenDatabaseArtifacts(dbFile);
    dbFile = '';
  }
}

function init(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  dbFile = sqliteSecurity.prepareDatabaseFile(path.join(dataDir, 'index.db'));
  db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -64000');
  db.pragma('foreign_keys = ON');

  db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    account_id TEXT NOT NULL,
    folder TEXT NOT NULL,
    folder_role TEXT DEFAULT 'inbox',
    uid INTEGER NOT NULL,
    message_id TEXT,
    subject TEXT,
    from_name TEXT, from_addr TEXT,
    to_addr TEXT,
    date INTEGER,
    snippet TEXT,
    seen INTEGER DEFAULT 0,
    flagged INTEGER DEFAULT 0,
    answered INTEGER DEFAULT 0,
    has_attach INTEGER DEFAULT 0,
    is_spam INTEGER DEFAULT 0,
    size INTEGER DEFAULT 0,
    eml_path TEXT,
    storage_kind TEXT DEFAULT 'eml',
    storage_ref TEXT DEFAULT '',
    storage_sha256 TEXT DEFAULT '',
    thread_key TEXT DEFAULT '',
    in_reply_to TEXT,
    references_json TEXT DEFAULT '[]',
    UNIQUE(account_id, folder, uid)
  );
  CREATE INDEX IF NOT EXISTS idx_msg_list ON messages(account_id, folder, date DESC);
  CREATE INDEX IF NOT EXISTS idx_msg_unified ON messages(folder, is_spam, date DESC);
  CREATE INDEX IF NOT EXISTS idx_msg_from_addr ON messages(from_addr COLLATE NOCASE);

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    subject, from_addr, to_addr, body,
    content=''
  );

  CREATE TABLE IF NOT EXISTS secure_body_tokens (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    PRIMARY KEY (message_id, token)
  );
  CREATE INDEX IF NOT EXISTS idx_secure_body_token ON secure_body_tokens(token, message_id);

  CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS labels (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    color TEXT NOT NULL DEFAULT '#8b7dd8'
  );
  CREATE TABLE IF NOT EXISTS message_labels (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    label_id INTEGER NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
    PRIMARY KEY (message_id, label_id)
  );


  CREATE TABLE IF NOT EXISTS local_folders (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT '#4f8bd6',
    parent_id INTEGER REFERENCES local_folders(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS message_local_folder (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    folder_id INTEGER NOT NULL REFERENCES local_folders(id) ON DELETE CASCADE,
    assigned_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_message_local_folder_folder
    ON message_local_folder(folder_id, message_id);

  CREATE TABLE IF NOT EXISTS message_remote_permissions (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    allowed_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (message_id, url)
  );

  CREATE TABLE IF NOT EXISTS spam_tokens (
    token TEXT PRIMARY KEY,
    ham INTEGER DEFAULT 0,
    spam INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS spam_stats (
    k TEXT PRIMARY KEY, v INTEGER
  );
  INSERT OR IGNORE INTO spam_stats VALUES ('ham_msgs', 0), ('spam_msgs', 0);

  CREATE TABLE IF NOT EXISTS spam_sender_rules (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('email','domain')),
    value TEXT NOT NULL COLLATE NOCASE,
    action TEXT NOT NULL CHECK(action IN ('block','allow')),
    label TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    hits INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(kind, value)
  );
  CREATE INDEX IF NOT EXISTS idx_spam_sender_rules_action ON spam_sender_rules(action, kind, value);

  CREATE TABLE IF NOT EXISTS spam_sender_seen (
    value TEXT PRIMARY KEY COLLATE NOCASE,
    kind TEXT NOT NULL DEFAULT 'email',
    display_name TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '',
    total INTEGER NOT NULL DEFAULT 0,
    spam INTEGER NOT NULL DEFAULT 0,
    ham INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER NOT NULL DEFAULT 0,
    last_subject TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_spam_sender_seen_domain ON spam_sender_seen(domain, last_seen DESC);
  CREATE INDEX IF NOT EXISTS idx_spam_sender_seen_spam ON spam_sender_seen(spam DESC, last_seen DESC);

  CREATE TABLE IF NOT EXISTS sender_icon_cache (
    value TEXT PRIMARY KEY COLLATE NOCASE,
    icon_data TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    checked_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    account_id TEXT, folder TEXT,
    uidvalidity INTEGER, last_uid INTEGER DEFAULT 0,
    PRIMARY KEY (account_id, folder)
  );

  CREATE TABLE IF NOT EXISTS pop3_state (
    account_id TEXT NOT NULL,
    uidl TEXT NOT NULL,
    message_id INTEGER,
    downloaded_at INTEGER NOT NULL DEFAULT 0,
    server_deleted_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, uidl)
  );
  CREATE INDEX IF NOT EXISTS idx_pop3_state_message ON pop3_state(message_id);

  -- Carnet d'adresses local. Les adresses sont normalisées et uniques afin
  -- qu'un expéditeur ne puisse pas se retrouver dans plusieurs fiches.
  CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    company TEXT NOT NULL DEFAULT '',
    job_title TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    mobile TEXT NOT NULL DEFAULT '',
    postal_address TEXT NOT NULL DEFAULT '',
    birthday TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    avatar_data TEXT NOT NULL DEFAULT '',
    trusted INTEGER NOT NULL DEFAULT 1,
    favorite INTEGER NOT NULL DEFAULT 0,
    preferred_account_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS contact_emails (
    id INTEGER PRIMARY KEY,
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    label TEXT NOT NULL DEFAULT '',
    is_primary INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_contact_emails_contact ON contact_emails(contact_id, is_primary DESC);
  CREATE TABLE IF NOT EXISTS contact_groups (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    color TEXT NOT NULL DEFAULT '#4f8bd6'
  );
  CREATE TABLE IF NOT EXISTS contact_group_members (
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    group_id INTEGER NOT NULL REFERENCES contact_groups(id) ON DELETE CASCADE,
    PRIMARY KEY (contact_id, group_id)
  );
  CREATE INDEX IF NOT EXISTS idx_contact_groups_member ON contact_group_members(group_id, contact_id);

  CREATE TABLE IF NOT EXISTS calendar_subscriptions (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL UNIQUE,
    account_id TEXT,
    color TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    refresh_minutes INTEGER NOT NULL DEFAULT 30,
    etag TEXT NOT NULL DEFAULT '',
    last_modified TEXT NOT NULL DEFAULT '',
    last_sync_at INTEGER NOT NULL DEFAULT 0,
    last_status TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_subscriptions_enabled ON calendar_subscriptions(enabled, last_sync_at);

  -- LibraMail 0.6.0 — connexions de calendriers authentifiés. Aucun jeton
  -- OAuth n'est stocké ici : credential_key référence uniquement le coffre
  -- système géré par credential_store.
  CREATE TABLE IF NOT EXISTS calendar_connections (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    credential_key TEXT NOT NULL UNIQUE,
    oauth_client_id TEXT NOT NULL DEFAULT '',
    caldav_server_url TEXT NOT NULL DEFAULT '',
    caldav_refresh_minutes INTEGER NOT NULL DEFAULT 15,
    email TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_sync_at INTEGER NOT NULL DEFAULT 0,
    last_status TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_connections_enabled
    ON calendar_connections(enabled, provider, id);

  CREATE TABLE IF NOT EXISTS calendar_remote_calendars (
    id INTEGER PRIMARY KEY,
    connection_id INTEGER NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
    remote_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    time_zone TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    access_role TEXT NOT NULL DEFAULT '',
    primary_flag INTEGER NOT NULL DEFAULT 0,
    selected INTEGER NOT NULL DEFAULT 1,
    sync_token TEXT NOT NULL DEFAULT '',
    last_sync_at INTEGER NOT NULL DEFAULT 0,
    last_status TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(connection_id, remote_id)
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_remote_calendars_connection
    ON calendar_remote_calendars(connection_id, selected, name COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS calendar_categories (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE,
    color TEXT NOT NULL DEFAULT '#4F8BD6',
    icon TEXT NOT NULL DEFAULT 'fa-tag',
    sort_order INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_categories_order
    ON calendar_categories(active DESC, sort_order ASC, name COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS calendar_events (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    start_at INTEGER NOT NULL,
    end_at INTEGER NOT NULL,
    all_day INTEGER NOT NULL DEFAULT 0,
    location TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    account_id TEXT,
    color TEXT NOT NULL DEFAULT '',
    import_key TEXT,
    subscription_id INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_events_range ON calendar_events(start_at, end_at);
  CREATE INDEX IF NOT EXISTS idx_calendar_events_account ON calendar_events(account_id, start_at);

  CREATE TABLE IF NOT EXISTS calendar_event_attachments (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_event_attachments_event
    ON calendar_event_attachments(event_id, created_at, id);

  CREATE TABLE IF NOT EXISTS calendar_mail_imports (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    attachment_index INTEGER NOT NULL,
    imported_at INTEGER NOT NULL,
    event_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (message_id, attachment_index)
  );
  CREATE INDEX IF NOT EXISTS idx_calendar_mail_imports_message ON calendar_mail_imports(message_id);
  `);

  ensureColumn('contacts', 'avatar_data', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('sync_state', 'highest_modseq', 'TEXT');
  ensureColumn('sync_state', 'message_count', 'INTEGER DEFAULT 0');
  ensureColumn('sync_state', 'server_count', 'INTEGER');
  ensureColumn('sync_state', 'last_reconcile', 'INTEGER DEFAULT 0');
  ensureColumn('calendar_events', 'import_key', 'TEXT');
  ensureColumn('calendar_subscriptions', 'refresh_minutes', 'INTEGER NOT NULL DEFAULT 30');
  ensureColumn('calendar_connections', 'oauth_client_id', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('calendar_connections', 'caldav_server_url', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('calendar_connections', 'caldav_refresh_minutes', 'INTEGER NOT NULL DEFAULT 15');
  ensureColumn('calendar_events', 'subscription_id', 'INTEGER');
  ensureColumn('calendar_events', 'category_id', 'INTEGER REFERENCES calendar_categories(id) ON DELETE SET NULL');
  ensureColumn('calendar_events', 'remote_calendar_id', 'INTEGER REFERENCES calendar_remote_calendars(id) ON DELETE CASCADE');
  ensureColumn('calendar_remote_calendars', 'local_color_override', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('calendar_events', 'remote_event_id', 'TEXT');
  ensureColumn('calendar_events', 'remote_etag', 'TEXT');
  ensureColumn('calendar_events', 'remote_updated_at', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_import_key ON calendar_events(import_key)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_calendar_events_category ON calendar_events(category_id, start_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_calendar_events_subscription ON calendar_events(subscription_id, start_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_calendar_events_remote_calendar ON calendar_events(remote_calendar_id, start_at)');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_remote_unique
    ON calendar_events(remote_calendar_id, remote_event_id)
    WHERE remote_calendar_id IS NOT NULL AND remote_event_id IS NOT NULL AND remote_event_id <> ''`);

  // LibraMail 0.4.4 — hiérarchie des dossiers locaux.
  ensureColumn(
    'local_folders',
    'parent_id',
    'INTEGER REFERENCES local_folders(id) ON DELETE RESTRICT'
  );
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_local_folders_parent
      ON local_folders(parent_id, name COLLATE NOCASE);
  `);

  migrateLocalFolderNameScope();
  migrateMessageData();
  migrateEmlPaths(dataDir);

  // Les anciennes versions n'activaient pas toujours les clés étrangères.
  // Une suppression de message pouvait donc laisser une association
  // d'étiquette orpheline, comptée dans la barre latérale mais impossible à
  // afficher. Le nettoyage est sans effet sur les associations valides.
  db.exec(`
    DELETE FROM message_labels
     WHERE message_id NOT IN (SELECT id FROM messages)
        OR label_id NOT IN (SELECT id FROM labels);
    DELETE FROM calendar_mail_imports
     WHERE message_id NOT IN (SELECT id FROM messages);
  `);
  sqliteSecurity.hardenDatabaseArtifacts(dbFile);
  return db;
}

// ---------- Messages ----------
const upsertMessage = message => {
  const allowedSender = message.folder_role === 'inbox' && (isTrustedEmail(message.from_addr) || spamRuleDecision(message.from_addr)?.action === 'allow');
  return db.prepare(`
  INSERT INTO messages (account_id, folder, folder_role, uid, message_id, subject,
    from_name, from_addr, to_addr, date, snippet, seen, flagged, answered,
    has_attach, size, eml_path, is_spam, thread_key, in_reply_to, references_json)
  VALUES (@account_id,@folder,@folder_role,@uid,@message_id,@subject,@from_name,
    @from_addr,@to_addr,@date,@snippet,@seen,@flagged,@answered,@has_attach,@size,
    @eml_path,@is_spam,@thread_key,@in_reply_to,@references_json)
  ON CONFLICT(account_id, folder, uid) DO UPDATE SET
    folder_role=excluded.folder_role,
    message_id=COALESCE(excluded.message_id, messages.message_id),
    subject=excluded.subject,
    from_name=excluded.from_name,
    from_addr=excluded.from_addr,
    to_addr=excluded.to_addr,
    date=excluded.date,
    snippet=excluded.snippet,
    seen=excluded.seen,
    flagged=excluded.flagged,
    answered=excluded.answered,
    has_attach=excluded.has_attach,
    size=excluded.size,
    eml_path=CASE WHEN COALESCE(excluded.eml_path,'') <> '' THEN excluded.eml_path ELSE messages.eml_path END,
    is_spam=CASE WHEN excluded.folder_role='junk' THEN 1
      WHEN excluded.folder_role='inbox' AND @allowedSender=1 THEN 0
      WHEN excluded.folder_role='inbox' AND messages.folder_role='junk' THEN excluded.is_spam
      ELSE messages.is_spam END,
    thread_key=CASE WHEN excluded.thread_key <> '' THEN excluded.thread_key ELSE messages.thread_key END,
    in_reply_to=COALESCE(excluded.in_reply_to, messages.in_reply_to),
    references_json=CASE WHEN excluded.references_json <> '[]' THEN excluded.references_json ELSE messages.references_json END
  RETURNING id
`).get({ ...message, allowedSender: allowedSender ? 1 : 0 });
};

function deleteFtsRow(rowId) {
  const exists = db.prepare('SELECT rowid FROM messages_fts WHERE rowid=?').get(rowId);
  if (exists) {
    db.prepare("INSERT INTO messages_fts(messages_fts, rowid) VALUES('delete', ?)").run(rowId);
  }
  db.prepare('DELETE FROM secure_body_tokens WHERE message_id=?').run(Number(rowId));
}

function indexBody(rowId, message, body, { secureTokens = null } = {}) {
  deleteFtsRow(rowId);
  const secure = Array.isArray(secureTokens);
  db.prepare(`INSERT INTO messages_fts(rowid, subject, from_addr, to_addr, body)
              VALUES (?,?,?,?,?)`)
    .run(
      rowId,
      message.subject || '',
      message.from_addr || '',
      message.to_addr || '',
      secure ? '' : (body || '').slice(0, 200000)
    );
  if (secure && secureTokens.length) {
    const insert = db.prepare('INSERT OR IGNORE INTO secure_body_tokens(message_id, token) VALUES (?,?)');
    db.transaction(tokens => {
      for (const token of tokens) insert.run(Number(rowId), String(token));
    })(secureTokens);
  }
}

function revealSnippet(row) {
  if (!row || !Object.prototype.hasOwnProperty.call(row, 'snippet')) return row;
  return { ...row, snippet: mailStore.unprotectSnippet(row.account_id, row.snippet) };
}

function revealSnippets(rows) {
  return (rows || []).map(revealSnippet);
}

function getMeta(key, fallback = '') {
  const row = db.prepare('SELECT value FROM app_meta WHERE key=?').get(String(key));
  return row ? String(row.value ?? '') : fallback;
}

function setMeta(key, value) {
  db.prepare(`INSERT INTO app_meta(key,value) VALUES (?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(String(key), String(value ?? ''));
}

function resetSecureSearchIndex() {
  db.exec(`
    DROP TABLE IF EXISTS messages_fts;
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      subject, from_addr, to_addr, body,
      content=''
    );
    DELETE FROM secure_body_tokens;
  `);
}

function listMessagesForSecureReindex() {
  return db.prepare(`SELECT id, account_id, folder, folder_role, uid, message_id,
                            subject, from_name, from_addr, to_addr, date, snippet,
                            eml_path, storage_kind, storage_ref, storage_sha256
                       FROM messages ORDER BY id`).all();
}

function setEncryptedSnippet(id, snippet) {
  db.prepare('UPDATE messages SET snippet=? WHERE id=?').run(String(snippet || ''), Number(id));
}

function vacuum() {
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
  db.exec('VACUUM');
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
  if (dbFile) sqliteSecurity.hardenDatabaseArtifacts(dbFile);
}

function normalizeSort(sortBy = 'date', sortDirection = 'desc') {
  const allowed = new Set(['date', 'sender', 'subject', 'unread']);
  return {
    sortBy: allowed.has(sortBy) ? sortBy : 'date',
    direction: String(sortDirection).toLowerCase() === 'asc' ? 'ASC' : 'DESC',
  };
}

function messageOrder(sortBy, sortDirection, alias = 'm') {
  const sort = normalizeSort(sortBy, sortDirection);
  if (sort.sortBy === 'sender') {
    return `lower(COALESCE(NULLIF(${alias}.from_name, ''), ${alias}.from_addr, '')) ${sort.direction}, ${alias}.date DESC, ${alias}.id DESC`;
  }
  if (sort.sortBy === 'subject') {
    return `lower(COALESCE(${alias}.subject, '')) ${sort.direction}, ${alias}.date DESC, ${alias}.id DESC`;
  }
  if (sort.sortBy === 'unread') {
    const unreadOrder = sort.direction === 'DESC' ? 'ASC' : 'DESC';
    return `${alias}.seen ${unreadOrder}, ${alias}.date DESC, ${alias}.id DESC`;
  }
  return `${alias}.date ${sort.direction}, ${alias}.id ${sort.direction}`;
}

function conversationOrder(sortBy, sortDirection, alias = 'r') {
  const sort = normalizeSort(sortBy, sortDirection);
  if (sort.sortBy === 'sender') {
    return `lower(COALESCE(NULLIF(${alias}.from_name, ''), ${alias}.from_addr, '')) ${sort.direction}, ${alias}.date DESC, ${alias}.id DESC`;
  }
  if (sort.sortBy === 'subject') {
    return `lower(COALESCE(${alias}.subject, '')) ${sort.direction}, ${alias}.date DESC, ${alias}.id DESC`;
  }
  if (sort.sortBy === 'unread') {
    const unreadOrder = sort.direction === 'DESC' ? 'DESC' : 'ASC';
    return `${alias}.thread_unread ${unreadOrder}, ${alias}.date DESC, ${alias}.id DESC`;
  }
  return `${alias}.date ${sort.direction}, ${alias}.id ${sort.direction}`;
}

function buildFilter({
  accountId = null,
  fromAddress = null,
  folder = null,
  folderRole = null,
  folderRoles = null,
  spam = 0,
  labelId = null,
  localFolderId = null,
  excludeLocalFolders = false,
} = {}) {
  const join = labelId
    ? 'JOIN message_labels mlf ON mlf.message_id = m.id AND mlf.label_id = @labelId'
    : '';
  const where = [];
  const params = {};

  // Exact mailbox match, never a LIKE pattern or display name.
  if (fromAddress !== null) {
    if (typeof fromAddress !== 'string' || !/^[^\s<>@]+@[^\s<>@]+$/.test(fromAddress) || fromAddress.length > 320) {
      throw new Error('Invalid sender address');
    }
    where.push('m.from_addr = @fromAddress COLLATE NOCASE');
    params.fromAddress = fromAddress;
  }
  if (folder) {
    where.push('m.folder = @folder');
    params.folder = folder;
  }
  if (folderRole) {
    where.push('m.folder_role = @folderRole');
    params.folderRole = folderRole;
  }
  if (Array.isArray(folderRoles) && folderRoles.length) {
    const placeholders = folderRoles.map((_, index) => `@folderRole${index}`).join(',');
    where.push(`m.folder_role IN (${placeholders})`);
    folderRoles.forEach((role, index) => { params[`folderRole${index}`] = role; });
  }
  if (spam !== null && spam !== undefined) {
    where.push('m.is_spam = @spam');
    params.spam = Number(spam) ? 1 : 0;
  }
  if (accountId) {
    where.push('m.account_id = @accountId');
    params.accountId = accountId;
  }
  if (labelId) params.labelId = labelId;
  if (localFolderId !== null && localFolderId !== undefined && localFolderId !== '') {
    const normalizedLocalFolderId = Number(localFolderId);
    if (!Number.isInteger(normalizedLocalFolderId) || normalizedLocalFolderId <= 0) {
      throw new Error('Dossier local invalide');
    }
    where.push(`EXISTS(
      SELECT 1 FROM message_local_folder mlocal
       WHERE mlocal.message_id = m.id AND mlocal.folder_id = @localFolderId
    )`);
    params.localFolderId = normalizedLocalFolderId;
  }

  // LibraMail 0.4.4 — masquer des vues standard les messages classés localement.
  if (excludeLocalFolders) {
    where.push(`NOT EXISTS (
      SELECT 1 FROM message_local_folder mhidden
       WHERE mhidden.message_id = m.id
    )`);
  }

  return { join, where: where.length ? where.join(' AND ') : '1=1', params };
}

function listMessages({ limit = 200, offset = 0, sortBy = 'date', sortDirection = 'desc', ...filters } = {}) {
  const filter = buildFilter(filters);
  const order = messageOrder(sortBy, sortDirection);
  return revealSnippets(db.prepare(`SELECT m.id, m.account_id, m.folder, m.folder_role, m.uid, m.thread_key,
      m.subject, m.from_name, m.from_addr, m.to_addr, m.date, m.snippet,
      m.seen, m.flagged, m.answered, m.has_attach, m.is_spam,
      (SELECT c.display_name FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
         WHERE ce.email=m.from_addr COLLATE NOCASE LIMIT 1) AS contact_name,
      EXISTS(SELECT 1 FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
         WHERE ce.email=m.from_addr COLLATE NOCASE AND c.trusted=1) AS contact_trusted,
      (SELECT c.avatar_data FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
         WHERE ce.email=m.from_addr COLLATE NOCASE AND c.avatar_data <> '' LIMIT 1) AS contact_avatar_data,
      (SELECT sic.icon_data FROM sender_icon_cache sic
         WHERE sic.value='domain:' || lower(substr(m.from_addr, instr(m.from_addr, '@') + 1)) COLLATE NOCASE LIMIT 1) AS sender_icon_data,
      (SELECT sic.source FROM sender_icon_cache sic
         WHERE sic.value='domain:' || lower(substr(m.from_addr, instr(m.from_addr, '@') + 1)) COLLATE NOCASE LIMIT 1) AS sender_icon_source,
      (SELECT json_group_array(json_object('name', l.name, 'color', l.color))
         FROM message_labels ml JOIN labels l ON l.id = ml.label_id
        WHERE ml.message_id = m.id) AS labels
    FROM messages m ${filter.join}
    WHERE ${filter.where}
    ORDER BY ${order} LIMIT @limit OFFSET @offset`)
    .all({ ...filter.params, limit, offset }));
}

function countMessages(filters = {}) {
  const filter = buildFilter(filters);
  return db.prepare(`SELECT COUNT(*) AS n,
      COALESCE(SUM(CASE WHEN m.seen=0 THEN 1 ELSE 0 END), 0) AS unread
    FROM messages m ${filter.join}
    WHERE ${filter.where}`).get(filter.params);
}

// LibraMail 0.6.2 — compteurs du panneau latéral en une seule requête SQL.
// Aucune lecture de corps, de snippet chiffré, d'avatar ou de liste complète.
function sidebarCounts() {
  const rows = db.prepare(`
    SELECT m.account_id,
           SUM(CASE WHEN m.folder_role='inbox' AND m.is_spam=0
                     AND NOT EXISTS (SELECT 1 FROM message_local_folder ml
                                      WHERE ml.message_id=m.id)
                    THEN 1 ELSE 0 END) AS inboxTotal,
           SUM(CASE WHEN m.folder_role='inbox' AND m.is_spam=0 AND m.seen=0
                     AND NOT EXISTS (SELECT 1 FROM message_local_folder ml
                                      WHERE ml.message_id=m.id)
                    THEN 1 ELSE 0 END) AS inboxUnread,
           SUM(CASE WHEN m.folder_role IN ('inbox', 'junk') AND m.is_spam=1
                    THEN 1 ELSE 0 END) AS spamTotal,
           SUM(CASE WHEN m.folder_role='sent'
                     AND NOT EXISTS (SELECT 1 FROM message_local_folder ml
                                      WHERE ml.message_id=m.id)
                    THEN 1 ELSE 0 END) AS sentTotal,
           SUM(CASE WHEN m.folder_role='trash' THEN 1 ELSE 0 END) AS trashTotal
      FROM messages m GROUP BY m.account_id
  `).all();
  const summary = {
    unifiedUnread: 0, spamTotal: 0, sentTotal: 0, trashTotal: 0,
    accounts: {},
  };
  for (const row of rows) {
    const total = Number(row.inboxTotal) || 0;
    const unread = Number(row.inboxUnread) || 0;
    summary.unifiedUnread += unread;
    summary.spamTotal += Number(row.spamTotal) || 0;
    summary.sentTotal += Number(row.sentTotal) || 0;
    summary.trashTotal += Number(row.trashTotal) || 0;
    summary.accounts[row.account_id] = { n: total, unread };
  }
  return summary;
}

// LibraMail 0.4.8 — opération globale de lecture.
// Contrairement à listMessages(), cette requête n'a volontairement aucun
// LIMIT : l'action porte sur toute la vue, y compris au-delà des 500 lignes UI.
function listUnreadMessages(filters = {}) {
  const filter = buildFilter(filters);
  return db.prepare(`
    SELECT m.id, m.account_id, m.folder, m.folder_role, m.uid,
           m.thread_key, m.storage_kind, m.storage_ref
      FROM messages m ${filter.join}
     WHERE ${filter.where} AND m.seen=0
     ORDER BY m.account_id, m.folder, m.uid, m.id
  `).all(filter.params);
}

function setMessagesSeen(ids, value = true) {
  const uniqueIds = [...new Set((ids || []).map(Number)
    .filter(id => Number.isInteger(id) && id > 0))];
  if (!uniqueIds.length) return 0;

  const wanted = value ? 1 : 0;
  const update = db.prepare(
    'UPDATE messages SET seen=? WHERE id=? AND seen<>?'
  );

  return db.transaction(messageIds => {
    let changed = 0;
    for (const id of messageIds) {
      changed += update.run(wanted, id, wanted).changes;
    }
    return changed;
  })(uniqueIds);
}

function listConversations({ limit = 200, offset = 0, sortBy = 'date', sortDirection = 'desc', ...filters } = {}) {
  const filter = buildFilter(filters);
  const order = conversationOrder(sortBy, sortDirection);
  return revealSnippets(db.prepare(`
    WITH filtered AS (
      SELECT m.*,
             COALESCE(NULLIF(m.thread_key, ''), 'message:' || m.id) AS conversation_key
        FROM messages m ${filter.join}
       WHERE ${filter.where}
    ), ranked AS (
      SELECT filtered.*,
             /* LibraMail 0.2.24 UI v16 — un dossier choisit les fils à afficher,
                mais le compteur doit inclure toutes les copies du fil, notamment Envoyés. */
             (SELECT COUNT(*)
                FROM messages all_messages
               WHERE COALESCE(NULLIF(all_messages.thread_key, ''), 'message:' || all_messages.id)
                     = filtered.conversation_key) AS thread_count,
             SUM(CASE WHEN seen=0 THEN 1 ELSE 0 END)
               OVER (PARTITION BY conversation_key) AS thread_unread,
             MAX(flagged) OVER (PARTITION BY conversation_key) AS thread_flagged,
             MAX(has_attach) OVER (PARTITION BY conversation_key) AS thread_has_attach,
             ROW_NUMBER() OVER (PARTITION BY conversation_key ORDER BY date DESC, id DESC) AS rn
        FROM filtered
    )
    SELECT r.id, r.account_id, r.folder, r.folder_role, r.uid,
           r.conversation_key AS thread_key,
           r.subject, r.from_name, r.from_addr, r.to_addr, r.date, r.snippet,
           CASE WHEN r.thread_unread > 0 THEN 0 ELSE 1 END AS seen,
           r.thread_flagged AS flagged,
           r.answered, r.thread_has_attach AS has_attach, r.is_spam,
           (SELECT c.display_name FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
             WHERE ce.email=r.from_addr COLLATE NOCASE LIMIT 1) AS contact_name,
           EXISTS(SELECT 1 FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
             WHERE ce.email=r.from_addr COLLATE NOCASE AND c.trusted=1) AS contact_trusted,
      (SELECT c.avatar_data FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
         WHERE ce.email=r.from_addr COLLATE NOCASE AND c.avatar_data <> '' LIMIT 1) AS contact_avatar_data,
      (SELECT sic.icon_data FROM sender_icon_cache sic
         WHERE sic.value='domain:' || lower(substr(r.from_addr, instr(r.from_addr, '@') + 1)) COLLATE NOCASE LIMIT 1) AS sender_icon_data,
      (SELECT sic.source FROM sender_icon_cache sic
         WHERE sic.value='domain:' || lower(substr(r.from_addr, instr(r.from_addr, '@') + 1)) COLLATE NOCASE LIMIT 1) AS sender_icon_source,
           r.thread_count, r.thread_unread, 1 AS is_thread,
           (SELECT group_concat(DISTINCT COALESCE(
              (SELECT c.display_name FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
                WHERE ce.email=m2.from_addr COLLATE NOCASE LIMIT 1),
              NULLIF(m2.from_name, ''), m2.from_addr))
              FROM messages m2
             WHERE COALESCE(NULLIF(m2.thread_key, ''), 'message:' || m2.id) = r.conversation_key
           ) AS participants,
           /* Étiquettes de conversation : uniquement celles qui sont présentes
              sur chacun des messages du fil. Les étiquettes propres à un seul
              message restent visibles sur les lignes enfants une fois le fil déplié. */
           (SELECT json_group_array(json_object('name', l.name, 'color', l.color))
              FROM labels l
             WHERE EXISTS (
               SELECT 1
                 FROM message_labels ml
                 JOIN messages lm ON lm.id = ml.message_id
                WHERE ml.label_id = l.id
                  AND COALESCE(NULLIF(lm.thread_key, ''), 'message:' || lm.id) = r.conversation_key
             )
               AND NOT EXISTS (
                 SELECT 1
                   FROM messages cm
                  WHERE COALESCE(NULLIF(cm.thread_key, ''), 'message:' || cm.id) = r.conversation_key
                    AND NOT EXISTS (
                      SELECT 1 FROM message_labels cml
                       WHERE cml.message_id = cm.id AND cml.label_id = l.id
                    )
               )) AS labels
      FROM ranked r
     WHERE r.rn = 1
     ORDER BY ${order}
     LIMIT @limit OFFSET @offset
  `).all({ ...filter.params, limit, offset }));
}

function countConversations(filters = {}) {
  const filter = buildFilter(filters);
  return db.prepare(`
    SELECT COUNT(DISTINCT COALESCE(NULLIF(m.thread_key, ''), 'message:' || m.id)) AS n,
           COUNT(*) AS messages,
           COALESCE(SUM(CASE WHEN m.seen=0 THEN 1 ELSE 0 END), 0) AS unread
      FROM messages m ${filter.join}
     WHERE ${filter.where}
  `).get(filter.params);
}

function getConversation(threadKey) {
  return revealSnippets(db.prepare(`
    SELECT m.id, m.account_id, m.folder, m.folder_role, m.uid, m.thread_key,
           m.subject, m.from_name, m.from_addr, m.to_addr, m.date, m.snippet,
           m.seen, m.flagged, m.answered, m.has_attach, m.is_spam,
           (SELECT json_group_array(json_object('name', l.name, 'color', l.color))
              FROM message_labels ml JOIN labels l ON l.id = ml.label_id
             WHERE ml.message_id = m.id) AS labels,
           (SELECT c.display_name FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
             WHERE ce.email=m.from_addr COLLATE NOCASE LIMIT 1) AS contact_name,
           EXISTS(SELECT 1 FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
             WHERE ce.email=m.from_addr COLLATE NOCASE AND c.trusted=1) AS contact_trusted
      FROM messages m
     WHERE COALESCE(NULLIF(m.thread_key, ''), 'message:' || m.id) = ?
     ORDER BY m.date ASC, m.id ASC
  `).all(threadKey));
}

function findThreadKeyByMessageIds(messageIds) {
  const ids = [...new Set((messageIds || [])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(Boolean))];
  if (!ids.length) return null;
  const placeholders = ids.map(() => '?').join(',');
  const row = db.prepare(`
    SELECT thread_key FROM messages
     WHERE lower(message_id) IN (${placeholders})
       AND thread_key IS NOT NULL AND thread_key <> ''
     ORDER BY date ASC LIMIT 1
  `).get(...ids);
  return row?.thread_key || null;
}

function search(query, { limit = 200, sortBy = 'date', sortDirection = 'desc', bodyTokens = null } = {}) {
  const order = messageOrder(sortBy, sortDirection);
  if (Array.isArray(bodyTokens)) {
    const raw = String(query || '').trim();
    if (!raw) return [];
    const like = `%${raw.replace(/[\%_]/g, match => `\${match}`)}%`;
    const metadata = `(m.subject LIKE @like ESCAPE '\\' OR m.from_name LIKE @like ESCAPE '\\'
      OR m.from_addr LIKE @like ESCAPE '\\' OR m.to_addr LIKE @like ESCAPE '\\')`;
    let bodyClause = '0';
    const params = { like, limit: Math.max(1, Number(limit) || 200) };
    if (bodyTokens.length) {
      const placeholders = bodyTokens.map((_, index) => `@bodyToken${index}`).join(',');
      bodyTokens.forEach((token, index) => { params[`bodyToken${index}`] = String(token); });
      params.bodyTokenCount = bodyTokens.length;
      bodyClause = `m.id IN (
        SELECT message_id FROM secure_body_tokens
         WHERE token IN (${placeholders})
         GROUP BY message_id
        HAVING COUNT(DISTINCT token)=@bodyTokenCount
      )`;
    }
    return revealSnippets(db.prepare(`
      SELECT m.id, m.account_id, m.folder, m.folder_role, m.uid, m.thread_key,
             m.subject, m.from_name, m.from_addr, m.to_addr, m.date, m.snippet,
             m.seen, m.flagged, m.answered, m.has_attach, m.is_spam,
             (SELECT c.display_name FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
               WHERE ce.email=m.from_addr COLLATE NOCASE LIMIT 1) AS contact_name,
             EXISTS(SELECT 1 FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
               WHERE ce.email=m.from_addr COLLATE NOCASE AND c.trusted=1) AS contact_trusted
        FROM messages m
       WHERE ${metadata} OR ${bodyClause}
       ORDER BY ${order} LIMIT @limit
    `).all(params));
  }
  return revealSnippets(db.prepare(`
    SELECT m.id, m.account_id, m.folder, m.folder_role, m.uid, m.thread_key,
           m.subject, m.from_name, m.from_addr, m.to_addr, m.date, m.snippet,
           m.seen, m.flagged, m.answered, m.has_attach, m.is_spam,
           (SELECT c.display_name FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
             WHERE ce.email=m.from_addr COLLATE NOCASE LIMIT 1) AS contact_name,
           EXISTS(SELECT 1 FROM contact_emails ce JOIN contacts c ON c.id=ce.contact_id
             WHERE ce.email=m.from_addr COLLATE NOCASE AND c.trusted=1) AS contact_trusted
      FROM messages_fts f JOIN messages m ON m.id = f.rowid
     WHERE messages_fts MATCH ? ORDER BY ${order} LIMIT ?
  `).all(query, limit));
}

function setConversationSeen(threadKey, value) {
  const messages = getConversation(threadKey);
  const update = db.prepare('UPDATE messages SET seen=? WHERE id=?');
  db.transaction(rows => {
    for (const message of rows) update.run(value ? 1 : 0, message.id);
  })(messages);
  return messages;
}

const getMessage = id => revealSnippet(db.prepare('SELECT * FROM messages WHERE id=?').get(id));

function getMessageRemotePermissions(messageId) {
  return db.prepare('SELECT url FROM message_remote_permissions WHERE message_id=? ORDER BY allowed_at, url')
    .all(Number(messageId))
    .map(row => row.url);
}

function allowMessageRemoteResources(messageId, urls) {
  const id = Number(messageId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Message invalide');
  const allowed = [...new Set((Array.isArray(urls) ? urls : [])
    .map(value => String(value || '').trim())
    .filter(value => /^https?:\/\//i.test(value) && value.length <= 16384))];
  if (!allowed.length) return getMessageRemotePermissions(id);
  const insert = db.prepare(`
    INSERT INTO message_remote_permissions(message_id, url, allowed_at)
    VALUES (?, ?, ?)
    ON CONFLICT(message_id, url) DO UPDATE SET allowed_at=excluded.allowed_at
  `);
  const now = Date.now();
  db.transaction(values => {
    for (const url of values) insert.run(id, url, now);
  })(allowed);
  return getMessageRemotePermissions(id);
}

function getMessagesByIds(ids) {
  const uniqueIds = [...new Set((ids || []).map(Number).filter(Number.isInteger))];
  const rows = [];
  for (let index = 0; index < uniqueIds.length; index += 400) {
    const chunk = uniqueIds.slice(index, index + 400);
    const placeholders = chunk.map(() => '?').join(',');
    rows.push(...db.prepare(`SELECT * FROM messages WHERE id IN (${placeholders})`).all(...chunk));
  }
  return revealSnippets(rows);
}
const setFlag = (id, column, value) => {
  if (!['seen', 'flagged', 'answered'].includes(column)) throw new Error('Drapeau invalide');
  return db.prepare(`UPDATE messages SET ${column}=? WHERE id=?`).run(value ? 1 : 0, id);
};

function deleteMessage(id) {
  deleteFtsRow(id);
  return db.prepare('DELETE FROM messages WHERE id=? RETURNING *').get(id);
}

function deleteMessages(ids) {
  const uniqueIds = [...new Set((ids || []).map(Number).filter(Number.isInteger))];
  if (!uniqueIds.length) return [];
  const get = db.prepare('SELECT * FROM messages WHERE id=?');
  const remove = db.prepare('DELETE FROM messages WHERE id=?');
  return db.transaction(messageIds => {
    const removed = [];
    for (const id of messageIds) {
      const message = get.get(id);
      if (!message) continue;
      deleteFtsRow(id);
      remove.run(id);
      removed.push(message);
    }
    return removed;
  })(uniqueIds);
}


function moveLocalMessages(ids, folder, folderRole) {
  const uniqueIds = [...new Set((ids || []).map(Number).filter(Number.isInteger))];
  if (!uniqueIds.length) return 0;
  const update = db.prepare('UPDATE messages SET folder=?, folder_role=? WHERE id=?');
  return db.transaction(messageIds => {
    let changed = 0;
    for (const id of messageIds) changed += update.run(String(folder), String(folderRole), id).changes;
    return changed;
  })(uniqueIds);
}

function nextLocalUid(accountId, folder) {
  const row = db.prepare('SELECT COALESCE(MAX(uid),0)+1 AS uid FROM messages WHERE account_id=? AND folder=?')
    .get(String(accountId || ''), String(folder || 'INBOX'));
  return Math.max(1, Number(row?.uid) || 1);
}

function deleteAccountData(accountId) {
  const rows = db.prepare('SELECT * FROM messages WHERE account_id=?').all(accountId);
  const removeMessage = db.prepare('DELETE FROM messages WHERE id=?');
  const removeLabels = db.prepare('DELETE FROM message_labels WHERE message_id=?');
  const tx = db.transaction(messages => {
    for (const message of messages) {
      deleteFtsRow(message.id);
      removeLabels.run(message.id);
      removeMessage.run(message.id);
    }
    db.prepare('DELETE FROM sync_state WHERE account_id=?').run(accountId);
    db.prepare('DELETE FROM pop3_state WHERE account_id=?').run(accountId);
  });
  tx(rows);
  return rows;
}

function listMessagesForRetention(accountId, cutoff) {
  return db.prepare(`
    SELECT * FROM messages
     WHERE account_id=?
       AND is_spam=1
       AND folder_role IN ('inbox', 'junk')
       AND date < ?
     ORDER BY folder, uid
  `).all(accountId, cutoff);
}

function listSpamMessages(accountId = null) {
  const sql = `SELECT * FROM messages
                WHERE is_spam=1 AND folder_role IN ('inbox','junk')
                ${accountId ? 'AND account_id=?' : ''}
                ORDER BY account_id, folder, uid`;
  return accountId ? db.prepare(sql).all(accountId) : db.prepare(sql).all();
}

function listMessagesByRole(folderRole, accountId = null) {
  const sql = `SELECT * FROM messages WHERE folder_role=?
               ${accountId ? 'AND account_id=?' : ''}
               ORDER BY account_id, folder, uid`;
  return accountId
    ? db.prepare(sql).all(folderRole, accountId)
    : db.prepare(sql).all(folderRole);
}

// ---------- Statistiques ----------
function resolveStatisticsPeriod(value) {
  const key = ['7d', '30d', '90d', '365d', 'all'].includes(value) ? value : '30d';
  if (key === 'all') return { key, from: null, to: null, previousFrom: null, previousTo: null, days: null };

  const days = Number.parseInt(key, 10);
  const now = new Date();
  const toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
  const from = fromDate.getTime();
  const to = toDate.getTime();
  return {
    key,
    from,
    to,
    previousFrom: from - (days * 86400000),
    previousTo: from,
    days,
  };
}

function statisticsWhere({ accountId = null, from = null, to = null } = {}, alias = 'm') {
  const clauses = ['@statsOne=@statsOne'];
  const params = { statsOne: 1 };
  if (accountId) {
    clauses.push(`${alias}.account_id=@accountId`);
    params.accountId = accountId;
  }
  if (from != null) {
    clauses.push(`${alias}.date>=@from`);
    params.from = Number(from);
  }
  if (to != null) {
    clauses.push(`${alias}.date<@to`);
    params.to = Number(to);
  }
  return { sql: clauses.join(' AND '), params };
}

function statisticsSummary(filter) {
  const where = statisticsWhere(filter);
  const row = db.prepare(`
    SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS received,
           COALESCE(SUM(CASE WHEN folder_role='sent' THEN 1 ELSE 0 END), 0) AS sent,
           COALESCE(SUM(CASE WHEN folder_role='trash' THEN 1 ELSE 0 END), 0) AS trash,
           COALESCE(SUM(CASE WHEN seen=0 AND folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS unread,
           COALESCE(SUM(CASE WHEN flagged=1 THEN 1 ELSE 0 END), 0) AS flagged,
           COALESCE(SUM(CASE WHEN answered=1 AND folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS answered,
           COALESCE(SUM(CASE WHEN is_spam=1 OR folder_role='junk' THEN 1 ELSE 0 END), 0) AS spam,
           COALESCE(SUM(CASE WHEN has_attach=1 THEN 1 ELSE 0 END), 0) AS attachments,
           COALESCE(SUM(size), 0) AS totalSize,
           COUNT(DISTINCT COALESCE(NULLIF(thread_key, ''), 'message:' || id)) AS conversations,
           COUNT(DISTINCT date(date / 1000, 'unixepoch', 'localtime')) AS activeDays,
           MIN(date) AS oldestDate,
           MAX(date) AS newestDate
      FROM messages m
     WHERE ${where.sql}
  `).get(where.params);

  const received = Number(row.received) || 0;
  const unread = Number(row.unread) || 0;
  const total = Number(row.total) || 0;
  const activeDays = Math.max(1, Number(row.activeDays) || 0);
  return {
    ...row,
    readRate: received ? ((received - unread) / received) * 100 : 0,
    spamRate: received ? (Number(row.spam || 0) / received) * 100 : 0,
    attachmentRate: total ? (Number(row.attachments || 0) / total) * 100 : 0,
    responseRate: received ? (Number(row.answered || 0) / received) * 100 : 0,
    averagePerActiveDay: total / activeDays,
  };
}

function getStatistics(options = {}) {
  const period = resolveStatisticsPeriod(options.period);
  const accountId = options.accountId || null;
  const filter = { accountId, from: period.from, to: period.to };
  const where = statisticsWhere(filter);
  const summary = statisticsSummary(filter);
  const globalSummary = statisticsSummary({ accountId });

  let previous = null;
  if (period.previousFrom != null) {
    previous = statisticsSummary({
      accountId,
      from: period.previousFrom,
      to: period.previousTo,
    });
  }

  const spanDays = period.days || Math.max(1,
    Math.ceil(((Number(summary.newestDate) || Date.now()) - (Number(summary.oldestDate) || Date.now())) / 86400000) + 1
  );
  const grain = spanDays <= 45 ? 'day' : spanDays <= 180 ? 'week' : 'month';
  const bucketExpression = grain === 'day'
    ? "strftime('%Y-%m-%d', m.date / 1000, 'unixepoch', 'localtime')"
    : grain === 'week'
      ? "strftime('%Y-W%W', m.date / 1000, 'unixepoch', 'localtime')"
      : "strftime('%Y-%m', m.date / 1000, 'unixepoch', 'localtime')";

  const timeline = db.prepare(`
    SELECT ${bucketExpression} AS bucket,
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN m.folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS received,
           COALESCE(SUM(CASE WHEN m.folder_role='sent' THEN 1 ELSE 0 END), 0) AS sent,
           COALESCE(SUM(CASE WHEN m.seen=0 AND m.folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS unread
      FROM messages m
     WHERE ${where.sql}
     GROUP BY bucket
     ORDER BY bucket
  `).all(where.params);

  const byAccount = db.prepare(`
    SELECT m.account_id,
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN m.folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS received,
           COALESCE(SUM(CASE WHEN m.folder_role='sent' THEN 1 ELSE 0 END), 0) AS sent,
           COALESCE(SUM(CASE WHEN m.seen=0 AND m.folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS unread,
           COALESCE(SUM(CASE WHEN m.is_spam=1 OR m.folder_role='junk' THEN 1 ELSE 0 END), 0) AS spam,
           COALESCE(SUM(CASE WHEN m.has_attach=1 THEN 1 ELSE 0 END), 0) AS attachments,
           COALESCE(SUM(m.size), 0) AS totalSize
      FROM messages m
     WHERE ${where.sql}
     GROUP BY m.account_id
     ORDER BY total DESC
  `).all(where.params);

  const byFolder = db.prepare(`
    SELECT COALESCE(NULLIF(m.folder_role, ''), 'other') AS role,
           COUNT(*) AS total,
           COALESCE(SUM(m.size), 0) AS totalSize
      FROM messages m
     WHERE ${where.sql}
     GROUP BY role
     ORDER BY total DESC
  `).all(where.params);

  const byWeekday = db.prepare(`
    SELECT CAST(strftime('%w', m.date / 1000, 'unixepoch', 'localtime') AS INTEGER) AS weekday,
           COALESCE(SUM(CASE WHEN m.folder_role NOT IN ('sent','trash') THEN 1 ELSE 0 END), 0) AS received,
           COALESCE(SUM(CASE WHEN m.folder_role='sent' THEN 1 ELSE 0 END), 0) AS sent
      FROM messages m
     WHERE ${where.sql}
     GROUP BY weekday
     ORDER BY weekday
  `).all(where.params);

  const byHour = db.prepare(`
    SELECT CAST(strftime('%H', m.date / 1000, 'unixepoch', 'localtime') AS INTEGER) AS hour,
           COUNT(*) AS total
      FROM messages m
     WHERE ${where.sql}
       AND m.folder_role NOT IN ('sent','trash')
     GROUP BY hour
     ORDER BY hour
  `).all(where.params);

  const topSenders = db.prepare(`
    SELECT COALESCE(NULLIF(m.from_name, ''), m.from_addr, '(inconnu)') AS sender,
           m.from_addr AS address,
           COUNT(*) AS total,
           MAX(m.date) AS lastDate,
           COALESCE(SUM(m.size), 0) AS totalSize
      FROM messages m
     WHERE ${where.sql}
       AND m.folder_role NOT IN ('sent','trash')
     GROUP BY lower(COALESCE(m.from_addr, m.from_name, ''))
     ORDER BY total DESC, lastDate DESC
     LIMIT 12
  `).all(where.params);

  const topRecipients = db.prepare(`
    SELECT COALESCE(NULLIF(m.to_addr, ''), '(inconnu)') AS recipient,
           COUNT(*) AS total,
           MAX(m.date) AS lastDate,
           COALESCE(SUM(m.size), 0) AS totalSize
      FROM messages m
     WHERE ${where.sql}
       AND m.folder_role='sent'
     GROUP BY lower(COALESCE(m.to_addr, ''))
     ORDER BY total DESC, lastDate DESC
     LIMIT 12
  `).all(where.params);

  const topDomains = db.prepare(`
    SELECT lower(substr(m.from_addr, instr(m.from_addr, '@') + 1)) AS domain,
           COUNT(*) AS total
      FROM messages m
     WHERE ${where.sql}
       AND m.folder_role NOT IN ('sent','trash')
       AND instr(COALESCE(m.from_addr, ''), '@') > 0
     GROUP BY domain
     HAVING domain <> ''
     ORDER BY total DESC
     LIMIT 12
  `).all(where.params);

  const labels = db.prepare(`
    SELECT l.id, l.name, l.color, COUNT(DISTINCT m.id) AS total
      FROM labels l
      JOIN message_labels ml ON ml.label_id=l.id
      JOIN messages m ON m.id=ml.message_id
     WHERE ${where.sql}
     GROUP BY l.id, l.name, l.color
     ORDER BY total DESC, l.name COLLATE NOCASE
     LIMIT 16
  `).all(where.params);

  const unreadAge = db.prepare(`
    SELECT CASE
             WHEN m.date >= (strftime('%s','now','-1 day') * 1000) THEN 'day'
             WHEN m.date >= (strftime('%s','now','-7 days') * 1000) THEN 'week'
             WHEN m.date >= (strftime('%s','now','-30 days') * 1000) THEN 'month'
             WHEN m.date >= (strftime('%s','now','-90 days') * 1000) THEN 'quarter'
             ELSE 'older'
           END AS age,
           COUNT(*) AS total
      FROM messages m
     WHERE ${where.sql}
       AND m.seen=0
       AND m.folder_role NOT IN ('sent','trash')
     GROUP BY age
  `).all(where.params);

  const largestMessages = db.prepare(`
    SELECT m.id, m.account_id, m.subject, m.from_name, m.from_addr, m.to_addr,
           m.date, m.size, m.folder_role, m.has_attach
      FROM messages m
     WHERE ${where.sql}
     ORDER BY m.size DESC, m.date DESC
     LIMIT 12
  `).all(where.params);

  return {
    period: {
      key: period.key,
      from: period.from,
      to: period.to,
      days: period.days,
      grain,
    },
    accountId,
    summary,
    globalSummary,
    previous,
    timeline,
    byAccount,
    byFolder,
    byWeekday,
    byHour,
    topSenders,
    topRecipients,
    topDomains,
    labels,
    unreadAge,
    largestMessages,
  };
}


// LibraMail 0.4.4 — dossiers locaux multi-comptes.
// Cette couche est purement locale : elle ne modifie jamais messages.folder,
// messages.folder_role ni les dossiers IMAP/POP.
function normalizeLocalFolderInput(name, color) {
  const cleanName = String(name || '').trim().replace(/\s+/g, ' ');
  if (!cleanName) throw new Error('Le nom du dossier local est obligatoire');
  if (cleanName.length > 100) throw new Error('Le nom du dossier local est trop long');
  const cleanColor = /^#[0-9a-f]{6}$/i.test(String(color || '').trim())
    ? String(color).trim().toLowerCase()
    : '#4f8bd6';
  return { name: cleanName, color: cleanColor };
}

function normalizeLocalFolderParent(parentId, currentId = null) {
  if (parentId === null || parentId === undefined || parentId === '') return null;

  const normalized = Number(parentId);
  if (!Number.isInteger(normalized) || normalized <= 0) {
    throw new Error('Dossier local parent invalide');
  }

  const parent = db.prepare('SELECT id, parent_id FROM local_folders WHERE id=?').get(normalized);
  if (!parent) throw new Error('Dossier local parent introuvable');

  const current = Number(currentId);
  if (Number.isInteger(current) && current > 0) {
    if (normalized === current) {
      throw new Error('Un dossier local ne peut pas être son propre parent');
    }

    const seen = new Set();
    let cursor = parent;
    const selectParent = db.prepare('SELECT id, parent_id FROM local_folders WHERE id=?');

    while (cursor) {
      if (Number(cursor.id) === current) {
        throw new Error('Impossible de déplacer un dossier dans l’un de ses sous-dossiers');
      }
      if (seen.has(Number(cursor.id))) {
        throw new Error('Arborescence de dossiers locaux invalide');
      }
      seen.add(Number(cursor.id));
      const nextId = Number(cursor.parent_id);
      cursor = Number.isInteger(nextId) && nextId > 0 ? selectParent.get(nextId) : null;
    }
  }

  return normalized;
}

// LibraMail 0.4.4 — compteurs hiérarchiques stabilisés.
//
// Les compteurs affichés sur un parent représentent toute sa branche.
// Les compteurs directs restent exposés séparément afin de ne pas perdre
// l'information sur le contenu réellement rangé dans ce dossier.
function listLocalFolders() {
  const folders = db.prepare(`
    SELECT lf.id, lf.name, lf.color, lf.parent_id, lf.created_at, lf.updated_at,
           (SELECT COUNT(*)
              FROM local_folders child
             WHERE child.parent_id=lf.id) AS child_count,
           COALESCE(SUM(CASE
             WHEN m.id IS NOT NULL
              AND m.folder_role IN ('inbox','sent','other')
              AND m.is_spam=0 THEN 1 ELSE 0 END), 0) AS direct_message_count,
           COALESCE(SUM(CASE
             WHEN m.id IS NOT NULL
              AND m.folder_role IN ('inbox','sent','other')
              AND m.is_spam=0
              AND m.seen=0 THEN 1 ELSE 0 END), 0) AS direct_unread_count
      FROM local_folders lf
      LEFT JOIN message_local_folder mlf ON mlf.folder_id=lf.id
      LEFT JOIN messages m ON m.id=mlf.message_id
     GROUP BY lf.id, lf.name, lf.color, lf.parent_id, lf.created_at, lf.updated_at
     ORDER BY CASE WHEN lf.parent_id IS NULL THEN 0 ELSE 1 END,
              lf.parent_id,
              lf.name COLLATE NOCASE,
              lf.id
  `).all();

  const byId = new Map(folders.map(folder => [Number(folder.id), folder]));
  const children = new Map();

  for (const folder of folders) {
    const parentId = Number(folder.parent_id);
    if (!Number.isInteger(parentId) || parentId <= 0 || !byId.has(parentId)) continue;
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(Number(folder.id));
  }

  const totals = new Map();

  const aggregate = (folderId, visiting = new Set()) => {
    if (totals.has(folderId)) return totals.get(folderId);

    const folder = byId.get(folderId);
    if (!folder) return { messages: 0, unread: 0 };

    // La création/déplacement interdit déjà les cycles. Cette garde évite
    // toutefois qu'une ancienne base incohérente puisse bloquer l'interface.
    if (visiting.has(folderId)) {
      return {
        messages: Number(folder.direct_message_count) || 0,
        unread: Number(folder.direct_unread_count) || 0,
      };
    }

    const nextVisiting = new Set(visiting);
    nextVisiting.add(folderId);

    let messages = Number(folder.direct_message_count) || 0;
    let unread = Number(folder.direct_unread_count) || 0;

    for (const childId of children.get(folderId) || []) {
      const childTotal = aggregate(childId, nextVisiting);
      messages += Number(childTotal.messages) || 0;
      unread += Number(childTotal.unread) || 0;
    }

    const total = { messages, unread };
    totals.set(folderId, total);
    return total;
  };

  return folders.map(folder => {
    const total = aggregate(Number(folder.id));
    return {
      ...folder,
      message_count: total.messages,
      unread_count: total.unread,
    };
  });
}

function addLocalFolder(name, color = '', parentId = null) {
  const clean = normalizeLocalFolderInput(name, color);
  const normalizedParentId = normalizeLocalFolderParent(parentId);
  const now = Date.now();
  return db.prepare(`
    INSERT INTO local_folders(name,color,parent_id,created_at,updated_at)
    VALUES(?,?,?,?,?)
  `).run(clean.name, clean.color, normalizedParentId, now, now);
}

function updateLocalFolder(id, name, color = '', parentId = undefined) {
  const folderId = Number(id);
  if (!Number.isInteger(folderId) || folderId <= 0) throw new Error('Dossier local invalide');
  const existing = db.prepare('SELECT * FROM local_folders WHERE id=?').get(folderId);
  if (!existing) throw new Error('Dossier local introuvable');

  const clean = normalizeLocalFolderInput(name, color || existing.color);
  const normalizedParentId = parentId === undefined
    ? (Number(existing.parent_id) > 0 ? Number(existing.parent_id) : null)
    : normalizeLocalFolderParent(parentId, folderId);

  db.prepare(`
    UPDATE local_folders
       SET name=?, color=?, parent_id=?, updated_at=?
     WHERE id=?
  `).run(clean.name, clean.color, normalizedParentId, Date.now(), folderId);

  return db.prepare('SELECT * FROM local_folders WHERE id=?').get(folderId);
}

function removeLocalFolder(id) {
  const folderId = Number(id);
  if (!Number.isInteger(folderId) || folderId <= 0) throw new Error('Dossier local invalide');

  const children = db.prepare(
    'SELECT COUNT(*) AS n FROM local_folders WHERE parent_id=?'
  ).get(folderId)?.n || 0;

  if (Number(children) > 0) {
    throw new Error('Ce dossier contient des sous-dossiers. Supprimez-les d’abord.');
  }

  return db.prepare('DELETE FROM local_folders WHERE id=?').run(folderId).changes > 0;
}

function getMessageLocalFolder(messageId) {
  const id = Number(messageId);
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare(`
    SELECT lf.id, lf.name, lf.color, lf.parent_id, mlf.assigned_at
      FROM message_local_folder mlf
      JOIN local_folders lf ON lf.id=mlf.folder_id
     WHERE mlf.message_id=?
  `).get(id) || null;
}

function setMessagesLocalFolder(messageIds, folderId = null) {
  const ids = [...new Set(
    (Array.isArray(messageIds) ? messageIds : [messageIds])
      .map(Number)
      .filter(id => Number.isInteger(id) && id > 0)
  )];
  if (!ids.length) return { processed: 0, changed: 0, folderId: null };

  const normalizedFolderId = folderId === null || folderId === undefined || folderId === ''
    ? null
    : Number(folderId);

  if (normalizedFolderId !== null) {
    if (!Number.isInteger(normalizedFolderId) || normalizedFolderId <= 0) {
      throw new Error('Dossier local invalide');
    }
    if (!db.prepare('SELECT id FROM local_folders WHERE id=?').get(normalizedFolderId)) {
      throw new Error('Dossier local introuvable');
    }
  }

  const existingMessage = db.prepare('SELECT id FROM messages WHERE id=?');
  const remove = db.prepare('DELETE FROM message_local_folder WHERE message_id=?');
  const assign = db.prepare(`
    INSERT INTO message_local_folder(message_id,folder_id,assigned_at)
    VALUES(?,?,?)
    ON CONFLICT(message_id) DO UPDATE SET
      folder_id=excluded.folder_id,
      assigned_at=excluded.assigned_at
  `);

  return db.transaction(items => {
    let changed = 0;
    let processed = 0;
    const now = Date.now();
    for (const messageId of items) {
      if (!existingMessage.get(messageId)) continue;
      processed++;
      changed += normalizedFolderId === null
        ? remove.run(messageId).changes
        : assign.run(messageId, normalizedFolderId, now).changes;
    }
    return { processed, changed, folderId: normalizedFolderId };
  })(ids);
}

function setMessageLocalFolder(messageId, folderId = null) {
  return setMessagesLocalFolder([messageId], folderId);
}

// ---------- Étiquettes ----------
function normalizeLabelInput(name, color) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Le nom de l’étiquette est obligatoire');
  if (cleanName.length > 80) throw new Error('Le nom de l’étiquette est trop long');
  const cleanColor = /^#[0-9a-f]{6}$/i.test(String(color || '').trim())
    ? String(color).trim().toLowerCase()
    : '#8b7dd8';
  return { name: cleanName, color: cleanColor };
}

const listLabels = () => db.prepare(`
  SELECT l.id, l.name, l.color, COUNT(DISTINCT m.id) AS message_count
    FROM labels l
    LEFT JOIN message_labels ml ON ml.label_id = l.id
    LEFT JOIN messages m ON m.id = ml.message_id
   GROUP BY l.id, l.name, l.color
   ORDER BY l.name COLLATE NOCASE
`).all();
function addLabel(name, color) {
  const clean = normalizeLabelInput(name, color);
  return db.prepare('INSERT INTO labels(name,color) VALUES(?,?)').run(clean.name, clean.color);
}
function updateLabel(id, name, color) {
  const clean = normalizeLabelInput(name, color);
  return db.prepare('UPDATE labels SET name=?, color=? WHERE id=?').run(clean.name, clean.color, id);
}
function removeLabel(id) {
  return db.transaction(labelId => {
    db.prepare('DELETE FROM message_labels WHERE label_id=?').run(labelId);
    return db.prepare('DELETE FROM labels WHERE id=?').run(labelId);
  })(id);
}
const tagMessage = (messageId, labelId) => db.prepare('INSERT OR IGNORE INTO message_labels VALUES(?,?)').run(messageId, labelId);
const untagMessage = (messageId, labelId) => db.prepare('DELETE FROM message_labels WHERE message_id=? AND label_id=?').run(messageId, labelId);

function tagMessages(messageIds, labelId) {
  const uniqueIds = [...new Set((messageIds || []).map(Number).filter(Number.isInteger))];
  const statement = db.prepare('INSERT OR IGNORE INTO message_labels(message_id,label_id) VALUES(?,?)');
  return db.transaction(ids => {
    let changed = 0;
    for (const messageId of ids) changed += statement.run(messageId, labelId).changes;
    return changed;
  })(uniqueIds);
}

function untagMessages(messageIds, labelId) {
  const uniqueIds = [...new Set((messageIds || []).map(Number).filter(Number.isInteger))];
  return db.transaction(ids => {
    let changed = 0;
    for (let index = 0; index < ids.length; index += 400) {
      const chunk = ids.slice(index, index + 400);
      const placeholders = chunk.map(() => '?').join(',');
      changed += db.prepare(`DELETE FROM message_labels
                              WHERE label_id=? AND message_id IN (${placeholders})`)
        .run(labelId, ...chunk).changes;
    }
    return changed;
  })(uniqueIds);
}

function labelStateForMessages(messageIds) {
  const uniqueIds = [...new Set((messageIds || []).map(Number).filter(Number.isInteger))];
  const labels = listLabels();
  if (!uniqueIds.length) {
    return labels.map(label => ({ ...label, applied_count: 0, selected_count: 0 }));
  }
  const counts = new Map();
  for (let index = 0; index < uniqueIds.length; index += 400) {
    const chunk = uniqueIds.slice(index, index + 400);
    const placeholders = chunk.map(() => '?').join(',');
    const applied = db.prepare(`SELECT label_id, COUNT(DISTINCT message_id) AS applied_count
                                  FROM message_labels
                                 WHERE message_id IN (${placeholders})
                                 GROUP BY label_id`).all(...chunk);
    for (const row of applied) {
      const labelId = Number(row.label_id);
      counts.set(labelId, (counts.get(labelId) || 0) + (Number(row.applied_count) || 0));
    }
  }
  return labels.map(label => ({
    ...label,
    applied_count: counts.get(Number(label.id)) || 0,
    selected_count: uniqueIds.length,
  }));
}


// ---------- Contacts ----------
function normalizeContactEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function validContactEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeContactEmail(value));
}

function normalizeAvatarData(value) {
  const avatar = String(value || '').trim();
  if (!avatar) return '';
  if (!/^data:image\/(png|jpe?g|webp);base64,[a-z0-9+/=\r\n]+$/i.test(avatar)) return '';
  return avatar.length <= 950000 ? avatar : '';
}

function normalizeContactInput(input = {}) {
  const sourceEmails = Array.isArray(input.emails) ? input.emails : [];
  const seen = new Set();
  const emails = [];
  for (const item of sourceEmails) {
    const email = normalizeContactEmail(typeof item === 'string' ? item : item?.email);
    if (!validContactEmail(email) || seen.has(email)) continue;
    seen.add(email);
    emails.push({
      email,
      label: String(typeof item === 'string' ? '' : item?.label || '').trim().slice(0, 40),
      isPrimary: Boolean(typeof item === 'string' ? emails.length === 0 : item?.isPrimary),
    });
  }
  if (emails.length && !emails.some(item => item.isPrimary)) emails[0].isPrimary = true;
  if (emails.filter(item => item.isPrimary).length > 1) {
    let primarySeen = false;
    for (const item of emails) {
      if (!item.isPrimary) continue;
      if (primarySeen) item.isPrimary = false;
      primarySeen = true;
    }
  }
  const firstName = String(input.firstName || '').trim().slice(0, 120);
  const lastName = String(input.lastName || '').trim().slice(0, 120);
  const displayName = String(input.displayName || '').trim().slice(0, 240)
    || [firstName, lastName].filter(Boolean).join(' ')
    || emails[0]?.email || '';
  if (!displayName && !emails.length) throw new Error('Le contact doit avoir un nom ou une adresse e-mail');
  return {
    displayName,
    firstName,
    lastName,
    company: String(input.company || '').trim().slice(0, 180),
    jobTitle: String(input.jobTitle || '').trim().slice(0, 180),
    phone: String(input.phone || '').trim().slice(0, 80),
    mobile: String(input.mobile || '').trim().slice(0, 80),
    postalAddress: String(input.postalAddress || '').trim().slice(0, 1000),
    birthday: String(input.birthday || '').trim().slice(0, 20),
    notes: String(input.notes || '').trim().slice(0, 8000),
    avatarData: normalizeAvatarData(input.avatarData),
    trusted: input.trusted !== false,
    favorite: Boolean(input.favorite),
    preferredAccountId: String(input.preferredAccountId || '').trim() || null,
    emails,
    groupNames: [...new Set((Array.isArray(input.groups) ? input.groups : [])
      .map(group => String(typeof group === 'string' ? group : group?.name || '').trim())
      .filter(Boolean))].slice(0, 50),
  };
}

function parseContactJson(value, fallback = []) {
  try { return JSON.parse(value || '[]'); } catch { return fallback; }
}

function contactSelectSql(where = '', order = '') {
  return `
    SELECT c.*,
      COALESCE((SELECT ce.email FROM contact_emails ce
                 WHERE ce.contact_id=c.id ORDER BY ce.is_primary DESC, ce.id LIMIT 1), '') AS primary_email,
      COALESCE((SELECT json_group_array(json_object(
                    'id', ce.id, 'email', ce.email, 'label', ce.label,
                    'isPrimary', ce.is_primary))
                  FROM contact_emails ce WHERE ce.contact_id=c.id), '[]') AS emails_json,
      COALESCE((SELECT json_group_array(json_object(
                    'id', g.id, 'name', g.name, 'color', g.color))
                  FROM contact_group_members cgm
                  JOIN contact_groups g ON g.id=cgm.group_id
                 WHERE cgm.contact_id=c.id), '[]') AS groups_json,
      (SELECT COUNT(*) FROM messages m
        WHERE EXISTS (SELECT 1 FROM contact_emails ce2
                       WHERE ce2.contact_id=c.id
                         AND (m.from_addr=ce2.email COLLATE NOCASE OR instr(lower(COALESCE(m.to_addr,'')), ce2.email)>0))) AS message_count,
      (SELECT MAX(m.date) FROM messages m
        WHERE EXISTS (SELECT 1 FROM contact_emails ce3
                       WHERE ce3.contact_id=c.id
                         AND (m.from_addr=ce3.email COLLATE NOCASE OR instr(lower(COALESCE(m.to_addr,'')), ce3.email)>0))) AS last_message_date
    FROM contacts c ${where} ${order}`;
}

function decorateContact(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    displayName: row.display_name || '',
    firstName: row.first_name || '',
    lastName: row.last_name || '',
    company: row.company || '',
    jobTitle: row.job_title || '',
    phone: row.phone || '',
    mobile: row.mobile || '',
    postalAddress: row.postal_address || '',
    birthday: row.birthday || '',
    notes: row.notes || '',
    avatarData: row.avatar_data || '',
    trusted: Boolean(row.trusted),
    favorite: Boolean(row.favorite),
    preferredAccountId: row.preferred_account_id || '',
    primaryEmail: row.primary_email || '',
    emails: parseContactJson(row.emails_json).map(item => ({
      ...item, id: Number(item.id), isPrimary: Boolean(item.isPrimary),
    })),
    groups: parseContactJson(row.groups_json).map(item => ({ ...item, id: Number(item.id) })),
    messageCount: Number(row.message_count) || 0,
    lastMessageDate: Number(row.last_message_date) || null,
    createdAt: Number(row.created_at) || null,
    updatedAt: Number(row.updated_at) || null,
  };
}

function listContacts({ query = '', groupId = null, limit = 500 } = {}) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  const where = [];
  const params = {};
  if (cleanQuery) {
    where.push(`(lower(c.display_name) LIKE @query OR lower(c.first_name) LIKE @query
      OR lower(c.last_name) LIKE @query OR lower(c.company) LIKE @query
      OR EXISTS(SELECT 1 FROM contact_emails ce WHERE ce.contact_id=c.id AND ce.email LIKE @query))`);
    params.query = `%${cleanQuery}%`;
  }
  if (Number.isInteger(Number(groupId)) && Number(groupId) > 0) {
    where.push('EXISTS(SELECT 1 FROM contact_group_members gm WHERE gm.contact_id=c.id AND gm.group_id=@groupId)');
    params.groupId = Number(groupId);
  }
  params.limit = Math.max(1, Math.min(5000, Number(limit) || 500));
  const sql = contactSelectSql(where.length ? `WHERE ${where.join(' AND ')}` : '',
    'ORDER BY c.favorite DESC, c.display_name COLLATE NOCASE, c.id LIMIT @limit');
  return db.prepare(sql).all(params).map(decorateContact);
}

function getContact(id) {
  return decorateContact(db.prepare(contactSelectSql('WHERE c.id=?')).get(Number(id)));
}

function findContactByEmail(email) {
  const normalized = normalizeContactEmail(email);
  if (!normalized) return null;
  return decorateContact(db.prepare(contactSelectSql(`
    WHERE EXISTS(SELECT 1 FROM contact_emails ce WHERE ce.contact_id=c.id AND ce.email=?)`
  )).get(normalized));
}

function ensureContactGroup(name, color = '#4f8bd6') {
  const clean = String(name || '').trim().slice(0, 80);
  if (!clean) return null;
  db.prepare('INSERT OR IGNORE INTO contact_groups(name,color) VALUES(?,?)').run(clean, color);
  return db.prepare('SELECT * FROM contact_groups WHERE name=? COLLATE NOCASE').get(clean);
}

function saveContact(input, id = null) {
  const contact = normalizeContactInput(input);
  const now = Date.now();
  return db.transaction(() => {
    let contactId = Number(id);
    if (Number.isInteger(contactId) && contactId > 0) {
      const exists = db.prepare('SELECT id FROM contacts WHERE id=?').get(contactId);
      if (!exists) throw new Error('Contact introuvable');
      db.prepare(`UPDATE contacts SET display_name=?, first_name=?, last_name=?, company=?,
        job_title=?, phone=?, mobile=?, postal_address=?, birthday=?, notes=?, avatar_data=?, trusted=?,
        favorite=?, preferred_account_id=?, updated_at=? WHERE id=?`).run(
          contact.displayName, contact.firstName, contact.lastName, contact.company,
          contact.jobTitle, contact.phone, contact.mobile, contact.postalAddress,
          contact.birthday, contact.notes, contact.avatarData, contact.trusted ? 1 : 0,
          contact.favorite ? 1 : 0, contact.preferredAccountId, now, contactId
        );
      db.prepare('DELETE FROM contact_emails WHERE contact_id=?').run(contactId);
      db.prepare('DELETE FROM contact_group_members WHERE contact_id=?').run(contactId);
    } else {
      const result = db.prepare(`INSERT INTO contacts(display_name,first_name,last_name,company,
        job_title,phone,mobile,postal_address,birthday,notes,avatar_data,trusted,favorite,
        preferred_account_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          contact.displayName, contact.firstName, contact.lastName, contact.company,
          contact.jobTitle, contact.phone, contact.mobile, contact.postalAddress,
          contact.birthday, contact.notes, contact.avatarData, contact.trusted ? 1 : 0,
          contact.favorite ? 1 : 0, contact.preferredAccountId, now, now
        );
      contactId = Number(result.lastInsertRowid);
    }

    const emailInsert = db.prepare(`INSERT INTO contact_emails(contact_id,email,label,is_primary)
                                    VALUES(?,?,?,?)`);
    for (const email of contact.emails) {
      try { emailInsert.run(contactId, email.email, email.label, email.isPrimary ? 1 : 0); }
      catch (error) {
        if (String(error.code || '').includes('SQLITE_CONSTRAINT')) {
          const owner = db.prepare('SELECT contact_id FROM contact_emails WHERE email=?').get(email.email);
          throw new Error(owner?.contact_id === contactId
            ? `Adresse déjà présente : ${email.email}`
            : `Cette adresse appartient déjà à un autre contact : ${email.email}`);
        }
        throw error;
      }
    }

    const memberInsert = db.prepare('INSERT OR IGNORE INTO contact_group_members(contact_id,group_id) VALUES(?,?)');
    for (const groupName of contact.groupNames) {
      const group = ensureContactGroup(groupName);
      if (group) memberInsert.run(contactId, group.id);
    }
    return getContact(contactId);
  })();
}

function removeContact(id) {
  return db.prepare('DELETE FROM contacts WHERE id=?').run(Number(id));
}

function listContactGroups() {
  return db.prepare(`SELECT g.*, COUNT(cgm.contact_id) AS contact_count
                       FROM contact_groups g
                       LEFT JOIN contact_group_members cgm ON cgm.group_id=g.id
                      GROUP BY g.id ORDER BY g.name COLLATE NOCASE`).all().map(row => ({
    id: Number(row.id), name: row.name, color: row.color,
    contactCount: Number(row.contact_count) || 0,
  }));
}

function removeContactGroup(id) {
  return db.prepare('DELETE FROM contact_groups WHERE id=?').run(Number(id));
}

function suggestContacts(query, limit = 12) {
  const clean = String(query || '').trim().toLowerCase();
  if (!clean) return [];
  const max = Math.max(1, Math.min(50, Number(limit) || 12));
  const contacts = db.prepare(`SELECT c.id, c.display_name, c.company, c.favorite, c.trusted, c.preferred_account_id, c.avatar_data,
                            ce.email, ce.label, ce.is_primary
                       FROM contacts c JOIN contact_emails ce ON ce.contact_id=c.id
                      WHERE lower(c.display_name) LIKE @query OR ce.email LIKE @query
                         OR lower(c.company) LIKE @query
                      ORDER BY c.favorite DESC, ce.is_primary DESC,
                               c.display_name COLLATE NOCASE, ce.email
                      LIMIT @limit`).all({ query: `%${clean}%`, limit: max })
    .map(row => ({
      type: 'contact', contactId: Number(row.id), displayName: row.display_name || '', company: row.company || '',
      favorite: Boolean(row.favorite), trusted: Boolean(row.trusted), email: row.email,
      preferredAccountId: row.preferred_account_id || '', avatarData: row.avatar_data || '',
      label: row.label || '', isPrimary: Boolean(row.is_primary),
    }));

  const groups = db.prepare(`SELECT g.id, g.name, g.color,
      (SELECT group_concat(primary_email, ', ') FROM (
         SELECT COALESCE(
           (SELECT ce.email FROM contact_emails ce WHERE ce.contact_id=cgm.contact_id
             ORDER BY ce.is_primary DESC, ce.id LIMIT 1), '') AS primary_email
           FROM contact_group_members cgm WHERE cgm.group_id=g.id
      ) WHERE primary_email<>'') AS emails
    FROM contact_groups g
    WHERE lower(g.name) LIKE @query
    ORDER BY g.name COLLATE NOCASE LIMIT @limit`).all({ query: `%${clean}%`, limit: max })
    .map(row => ({
      type: 'group', groupId: Number(row.id), displayName: row.name,
      color: row.color, emails: String(row.emails || '').split(',').map(value => value.trim()).filter(Boolean),
    })).filter(row => row.emails.length);

  return [...groups, ...contacts].slice(0, max);
}

function listContactDirectory() {
  return db.prepare(`SELECT c.id, c.display_name, c.avatar_data, c.trusted,
      ce.email, ce.is_primary
    FROM contacts c
    JOIN contact_emails ce ON ce.contact_id=c.id
    ORDER BY c.id, ce.is_primary DESC, ce.id`).all().map(row => ({
      contactId: Number(row.id),
      displayName: row.display_name || '',
      avatarData: row.avatar_data || '',
      trusted: Boolean(row.trusted),
      email: row.email || '',
      isPrimary: Boolean(row.is_primary),
    }));
}

function isTrustedEmail(email) {
  const normalized = normalizeContactEmail(email);
  if (!normalized) return false;
  return Boolean(db.prepare(`SELECT 1 FROM contact_emails ce
                              JOIN contacts c ON c.id=ce.contact_id
                             WHERE ce.email=? AND c.trusted=1 LIMIT 1`).get(normalized));
}

function clearSpamForContact(contactId) {
  const emails = db.prepare('SELECT email FROM contact_emails WHERE contact_id=?').all(Number(contactId));
  if (!emails.length) return 0;
  const placeholders = emails.map(() => '?').join(',');
  return db.prepare(`UPDATE messages SET is_spam=0
                      WHERE folder_role='inbox' AND lower(from_addr) IN (${placeholders})`)
    .run(...emails.map(row => row.email)).changes;
}

function countContacts() {
  const row = db.prepare('SELECT COUNT(*) AS n, SUM(trusted) AS trusted, SUM(favorite) AS favorites FROM contacts').get();
  return { n: Number(row.n) || 0, trusted: Number(row.trusted) || 0, favorites: Number(row.favorites) || 0 };
}


// ---------- Règles expéditeurs / indésirables ----------
function senderDomain(email) {
  const match = String(email || '').trim().toLowerCase().match(/@([^>\s]+)$/);
  return match ? match[1].replace(/^www\./, '') : '';
}

function normalizeRuleValue(kind, value) {
  const cleanKind = String(kind || 'email').toLowerCase() === 'domain' ? 'domain' : 'email';
  let cleanValue = String(value || '').trim().toLowerCase();
  if (cleanKind === 'domain') {
    cleanValue = cleanValue.replace(/^@/, '').replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
  }
  if (cleanKind === 'email' && !/^.+@.+\..+$/.test(cleanValue)) throw new Error('Adresse e-mail invalide');
  if (cleanKind === 'domain' && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleanValue)) throw new Error('Domaine invalide');
  return { kind: cleanKind, value: cleanValue };
}

function listSpamRules() {
  return db.prepare(`SELECT * FROM spam_sender_rules ORDER BY action DESC, kind, value COLLATE NOCASE`).all();
}

function saveSpamRule(input = {}) {
  const { kind, value } = normalizeRuleValue(input.kind, input.value);
  const action = String(input.action || 'block').toLowerCase() === 'allow' ? 'allow' : 'block';
  const label = String(input.label || '').trim().slice(0, 120);
  const notes = String(input.notes || '').trim().slice(0, 500);
  const now = Date.now();
  db.prepare(`INSERT INTO spam_sender_rules(kind,value,action,label,notes,hits,last_seen,created_at,updated_at)
              VALUES(?,?,?,?,?,0,0,?,?)
              ON CONFLICT(kind,value) DO UPDATE SET action=excluded.action,
                label=excluded.label, notes=excluded.notes, updated_at=excluded.updated_at`).run(
    kind, value, action, label, notes, now, now
  );
  return db.prepare('SELECT * FROM spam_sender_rules WHERE kind=? AND value=?').get(kind, value);
}

function removeSpamRule(id) {
  return db.prepare('DELETE FROM spam_sender_rules WHERE id=?').run(Number(id));
}

function spamRuleDecision(email) {
  const clean = normalizeContactEmail(email);
  const domain = senderDomain(clean);
  if (!clean && !domain) return null;
  const rows = db.prepare(`SELECT * FROM spam_sender_rules
                            WHERE (kind='email' AND value=@email)
                               OR (kind='domain' AND value=@domain)`).all({ email: clean, domain });
  const by = (action, kind) => rows.find(row => row.action === action && row.kind === kind);
  return by('allow', 'email') || by('allow', 'domain') || by('block', 'email') || by('block', 'domain') || null;
}

function applySpamRuleToExistingMessages(rule) {
  if (!rule) return 0;
  const value = String(rule.value || '').toLowerCase();
  const senders = rule.kind === 'email'
    ? db.prepare("SELECT DISTINCT from_addr FROM messages WHERE folder_role='inbox' AND lower(trim(from_addr))=?").all(value)
    : db.prepare("SELECT DISTINCT from_addr FROM messages WHERE folder_role='inbox'").all();
  const update = db.prepare("UPDATE messages SET is_spam=? WHERE folder_role='inbox' AND from_addr=? AND is_spam<>?");
  return db.transaction(() => {
    let changed = 0;
    for (const {from_addr: sender} of senders) {
      if ((rule.kind === 'email' ? normalizeContactEmail(sender) : senderDomain(sender)) !== value) continue;
      const effective = spamRuleDecision(sender);
      if (isTrustedEmail(sender) || effective?.action === 'allow') changed += update.run(0,sender,0).changes;
      else if (effective?.action === 'block') changed += update.run(1,sender,1).changes;
    }
    return changed;
  })();
}

// Repair only provable false positives in the local INBOX index. Never
// move messages on the server or reset the user's learned classifier.
function reconcileAllowedInboxSpam() {
  const senders = db.prepare("SELECT DISTINCT from_addr FROM messages WHERE folder_role='inbox' AND is_spam=1").all();
  const clear = db.prepare("UPDATE messages SET is_spam=0 WHERE folder_role='inbox' AND is_spam=1 AND from_addr=?");
  return db.transaction(() => {
    let changed=0;
    for (const {from_addr:sender} of senders) if (isTrustedEmail(sender) || spamRuleDecision(sender)?.action==='allow') changed+=clear.run(sender).changes;
    return changed;
  })();
}

function recordSenderSeen({ email, name = '', subject = '', date = Date.now(), isSpam = 0 } = {}) {
  const value = normalizeContactEmail(email);
  if (!value) return null;
  const domain = senderDomain(value);
  const spamValue = Number(isSpam) ? 1 : 0;
  const hamValue = spamValue ? 0 : 1;
  const timestamp = Number(date) || Date.now();
  db.prepare(`INSERT INTO spam_sender_seen(value,kind,display_name,domain,total,spam,ham,last_seen,last_subject)
              VALUES(@value,'email',@name,@domain,1,@spam,@ham,@lastSeen,@subject)
              ON CONFLICT(value) DO UPDATE SET
                display_name=CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE spam_sender_seen.display_name END,
                domain=excluded.domain,
                total=spam_sender_seen.total + 1,
                spam=spam_sender_seen.spam + excluded.spam,
                ham=spam_sender_seen.ham + excluded.ham,
                last_seen=MAX(spam_sender_seen.last_seen, excluded.last_seen),
                last_subject=CASE WHEN excluded.last_subject <> '' THEN excluded.last_subject ELSE spam_sender_seen.last_subject END`).run({
    value, name: String(name || '').trim(), domain, spam: spamValue, ham: hamValue,
    lastSeen: timestamp, subject: String(subject || '').trim().slice(0, 180),
  });
  const rule = spamRuleDecision(value);
  if (rule) {
    db.prepare('UPDATE spam_sender_rules SET hits=hits+1,last_seen=?,updated_at=? WHERE id=?')
      .run(timestamp, Date.now(), rule.id);
  }
  return value;
}

function listCollectedSenders({ limit = 300 } = {}) {
  return db.prepare(`SELECT s.*,
      (SELECT action FROM spam_sender_rules r WHERE r.kind='email' AND r.value=s.value) AS email_action,
      (SELECT id FROM spam_sender_rules r WHERE r.kind='email' AND r.value=s.value) AS email_rule_id,
      (SELECT action FROM spam_sender_rules r WHERE r.kind='domain' AND r.value=s.domain) AS domain_action,
      (SELECT id FROM spam_sender_rules r WHERE r.kind='domain' AND r.value=s.domain) AS domain_rule_id
    FROM spam_sender_seen s
    ORDER BY s.spam DESC, s.last_seen DESC
    LIMIT @limit`).all({ limit: Math.max(1, Math.min(2000, Number(limit) || 300)) });
}

function getSenderIconCache(value) {
  return db.prepare('SELECT * FROM sender_icon_cache WHERE value=?').get(String(value || '').toLowerCase());
}
function setSenderIconCache(value, { iconData = '', source = '', status = '' } = {}) {
  const key = String(value || '').toLowerCase();
  if (!key) return null;
  const data = String(iconData || '');
  db.prepare(`INSERT INTO sender_icon_cache(value,icon_data,source,status,checked_at)
              VALUES(?,?,?,?,?)
              ON CONFLICT(value) DO UPDATE SET icon_data=excluded.icon_data,
                source=excluded.source,status=excluded.status,checked_at=excluded.checked_at`).run(
    key, data.length > 400000 ? '' : data, String(source || ''), String(status || ''), Date.now()
  );
  return getSenderIconCache(key);
}

// ---------- Synchronisation ----------
const getSyncState = (accountId, folder) => db.prepare(
  'SELECT * FROM sync_state WHERE account_id=? AND folder=?'
).get(accountId, folder);

function setSyncState(accountId, folder, uidValidity, lastUid, options = {}) {
  const highestModseq = options.highestModseq == null ? null : String(options.highestModseq);
  const messageCount = Math.max(0, Number(options.messageCount) || 0);
  const serverCount = options.serverCount == null ? null : Math.max(0, Number(options.serverCount) || 0);
  const lastReconcile = Math.max(0, Number(options.lastReconcile) || 0);
  return db.prepare(`
    INSERT INTO sync_state(account_id, folder, uidvalidity, last_uid,
                           highest_modseq, message_count, server_count, last_reconcile)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(account_id, folder) DO UPDATE SET
      uidvalidity=excluded.uidvalidity,
      last_uid=excluded.last_uid,
      highest_modseq=COALESCE(excluded.highest_modseq, sync_state.highest_modseq),
      message_count=excluded.message_count,
      server_count=COALESCE(excluded.server_count, sync_state.server_count),
      last_reconcile=CASE WHEN excluded.last_reconcile > 0
                          THEN excluded.last_reconcile ELSE sync_state.last_reconcile END
  `).run(accountId, folder, uidValidity, lastUid,
         highestModseq, messageCount, serverCount, lastReconcile);
}

function countFolderMessages(accountId, folder) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM messages
                             WHERE account_id=? AND folder=?`).get(accountId, folder)?.n) || 0;
}

function listFolderUids(accountId, folder) {
  return db.prepare(`SELECT uid FROM messages WHERE account_id=? AND folder=? ORDER BY uid`)
    .all(accountId, folder).map(row => Number(row.uid)).filter(Number.isFinite);
}

function updateRemoteFlags(accountId, folder, uid, flags) {
  const values = flags instanceof Set ? flags : new Set(flags || []);
  return db.prepare(`UPDATE messages
                        SET seen=?, flagged=?, answered=?
                      WHERE account_id=? AND folder=? AND uid=?`)
    .run(values.has('\Seen') ? 1 : 0,
         values.has('\Flagged') ? 1 : 0,
         values.has('\Answered') ? 1 : 0,
         accountId, folder, Number(uid));
}

function removeMissingFolderUids(accountId, folder, serverUids) {
  const present = new Set((serverUids || []).map(Number).filter(Number.isFinite));
  const local = db.prepare(`SELECT id, account_id, folder, uid, eml_path, storage_kind, storage_ref, storage_sha256 FROM messages
                              WHERE account_id=? AND folder=?`).all(accountId, folder);
  const missing = local.filter(row => !present.has(Number(row.uid)));
  if (!missing.length) return [];
  const removeLabels = db.prepare('DELETE FROM message_labels WHERE message_id=?');
  const removeMessage = db.prepare('DELETE FROM messages WHERE id=?');
  return db.transaction(rows => {
    for (const row of rows) {
      deleteFtsRow(row.id);
      removeLabels.run(row.id);
      removeMessage.run(row.id);
    }
    return rows;
  })(missing);
}

const clearSyncState = (accountId, folder) => db.prepare(
  'DELETE FROM sync_state WHERE account_id=? AND folder=?'
).run(accountId, folder);


// ---------- POP3 ----------
function getPop3State(accountId) {
  return db.prepare('SELECT * FROM pop3_state WHERE account_id=? ORDER BY downloaded_at').all(String(accountId || ''));
}

function getPop3StateByUidl(accountId, uidl) {
  return db.prepare('SELECT * FROM pop3_state WHERE account_id=? AND uidl=?').get(String(accountId || ''), String(uidl || '')) || null;
}

function setPop3State(accountId, uidl, { messageId = null, downloadedAt = Date.now(), serverDeletedAt = 0 } = {}) {
  db.prepare(`INSERT INTO pop3_state(account_id, uidl, message_id, downloaded_at, server_deleted_at)
              VALUES(?,?,?,?,?)
              ON CONFLICT(account_id, uidl) DO UPDATE SET
                message_id=COALESCE(excluded.message_id,pop3_state.message_id),
                downloaded_at=CASE WHEN pop3_state.downloaded_at>0 THEN pop3_state.downloaded_at ELSE excluded.downloaded_at END,
                server_deleted_at=CASE WHEN excluded.server_deleted_at>0 THEN excluded.server_deleted_at ELSE pop3_state.server_deleted_at END`)
    .run(String(accountId || ''), String(uidl || ''), messageId == null ? null : Number(messageId), Number(downloadedAt) || Date.now(), Number(serverDeletedAt) || 0);
  return getPop3StateByUidl(accountId, uidl);
}

function markPop3ServerDeleted(accountId, uidl, when = Date.now()) {
  return db.prepare('UPDATE pop3_state SET server_deleted_at=? WHERE account_id=? AND uidl=?')
    .run(Number(when) || Date.now(), String(accountId || ''), String(uidl || ''));
}

function setMessageStorage(id, { kind = 'eml', ref = '', sha256 = '', emlPath = '' } = {}) {
  return db.prepare(`UPDATE messages SET storage_kind=?, storage_ref=?, storage_sha256=?, eml_path=? WHERE id=?`)
    .run(String(kind || 'eml'), String(ref || ''), String(sha256 || ''), String(emlPath || ''), Number(id));
}

// ---------- Planning / calendrier ----------
function calendarRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    title: row.title || '',
    startAt: Number(row.start_at) || 0,
    endAt: Number(row.end_at) || 0,
    allDay: Boolean(row.all_day),
    location: row.location || '',
    notes: row.notes || '',
    accountId: row.account_id || '',
    color: row.color || '',
    importKey: row.import_key || '',
    subscriptionId: Number(row.subscription_id) || null,
    subscriptionName: row.subscription_name || '',
    remoteCalendarId: Number(row.remote_calendar_id) || null,
    remoteCalendarName: row.remote_calendar_name || '',
    remoteCalendarAccessRole: row.remote_calendar_access_role || '',
    remoteCalendarRemoteId: row.remote_calendar_remote_id || '',
    remoteCalendarConnectionId: Number(row.remote_calendar_connection_id) || null,
    remoteEventId: row.remote_event_id || '',
    remoteEtag: row.remote_etag || '',
    remoteUpdatedAt: Number(row.remote_updated_at) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function normalizeCalendarEvent(input = {}, { allowHistorical = false } = {}) {
  const title = String(input.title || '').trim().slice(0, 240);
  if (!title) throw new Error('Le titre du rendez-vous est obligatoire');
  const startAt = Number(input.startAt);
  let endAt = Number(input.endAt);
  if (!Number.isFinite(startAt) || (allowHistorical ? typeof input.startAt !== 'number' : startAt <= 0)) throw new Error('Date de début invalide');
  if (!Number.isFinite(endAt) || endAt <= startAt) endAt = startAt + 60 * 60 * 1000;
  const rawColor = String(input.color || '').trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toUpperCase() : '';
  return {
    title,
    startAt: Math.round(startAt),
    endAt: Math.round(endAt),
    allDay: input.allDay ? 1 : 0,
    location: String(input.location || '').trim().slice(0, 500),
    notes: String(input.notes || '').trim().slice(0, 20000),
    accountId: String(input.accountId || '').trim() || null,
    color,
    importKey: String(input.importKey || '').trim().slice(0, 512) || null,
    subscriptionId: Number(input.subscriptionId) > 0 ? Number(input.subscriptionId) : null,
    categoryId: Number(input.categoryId) > 0 ? Number(input.categoryId) : null,
  };
}

const CALENDAR_CATEGORY_ICONS = new Set([
  'fa-briefcase', 'fa-laptop', 'fa-building', 'fa-user', 'fa-users',
  'fa-people-roof', 'fa-house', 'fa-baby', 'fa-heart-pulse', 'fa-stethoscope',
  'fa-dumbbell', 'fa-person-running', 'fa-gamepad', 'fa-music', 'fa-film',
  'fa-book', 'fa-graduation-cap', 'fa-utensils', 'fa-cart-shopping', 'fa-gift',
  'fa-plane', 'fa-train', 'fa-car', 'fa-map-location-dot', 'fa-file-lines',
  'fa-scale-balanced', 'fa-wallet', 'fa-paw', 'fa-phone', 'fa-video',
  'fa-calendar-check', 'fa-tag',
]);

function calendarCategoryRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: String(row.name || ''),
    color: String(row.color || '#4F8BD6'),
    icon: String(row.icon || 'fa-tag'),
    sortOrder: Number(row.sort_order) || 0,
    active: Boolean(row.active),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function normalizeCalendarCategory(input = {}) {
  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) throw new Error('Le nom de la catégorie est obligatoire');
  const rawColor = String(input.color || '').trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toUpperCase() : '#4F8BD6';
  const requestedIcon = String(input.icon || '').trim();
  const icon = CALENDAR_CATEGORY_ICONS.has(requestedIcon) ? requestedIcon : 'fa-tag';
  return {
    name,
    color,
    icon,
    active: input.active === false || Number(input.active) === 0 ? 0 : 1,
  };
}

function listCalendarCategories({ activeOnly = false } = {}) {
  const where = activeOnly ? 'WHERE active=1' : '';
  return db.prepare(`
    SELECT * FROM calendar_categories
    ${where}
    ORDER BY sort_order ASC, name COLLATE NOCASE ASC, id ASC
  `).all().map(calendarCategoryRow);
}

function getCalendarCategory(id) {
  return calendarCategoryRow(
    db.prepare('SELECT * FROM calendar_categories WHERE id=?').get(Number(id))
  );
}

function saveCalendarCategory(input = {}, id = null) {
  const category = normalizeCalendarCategory(input);
  const now = Date.now();
  const numericId = Number(id || input.id || 0);
  const duplicate = db.prepare(`
    SELECT id FROM calendar_categories
    WHERE name = ? COLLATE NOCASE AND id <> ?
  `).get(category.name, numericId || 0);
  if (duplicate) throw new Error('Une catégorie portant ce nom existe déjà');

  if (numericId > 0) {
    const result = db.prepare(`
      UPDATE calendar_categories
         SET name=?, color=?, icon=?, active=?, updated_at=?
       WHERE id=?
    `).run(category.name, category.color, category.icon, category.active, now, numericId);
    if (!result.changes) throw new Error('Catégorie introuvable');
    return getCalendarCategory(numericId);
  }

  const nextOrder = Number(
    db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS value FROM calendar_categories').get()?.value
  ) || 0;
  const result = db.prepare(`
    INSERT INTO calendar_categories
      (name, color, icon, sort_order, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(category.name, category.color, category.icon, nextOrder, category.active, now, now);
  return getCalendarCategory(result.lastInsertRowid);
}

function reorderCalendarCategories(ids = []) {
  const normalized = [...new Set((ids || []).map(Number).filter(id => Number.isInteger(id) && id > 0))];
  if (!normalized.length) return listCalendarCategories();
  const update = db.prepare('UPDATE calendar_categories SET sort_order=?, updated_at=? WHERE id=?');
  const now = Date.now();
  db.transaction(categoryIds => {
    categoryIds.forEach((id, index) => update.run(index, now, id));
  })(normalized);
  return listCalendarCategories();
}

function removeCalendarCategory(id) {
  const numericId = Number(id);
  if (!(numericId > 0)) return false;
  return db.transaction(categoryId => {
    db.prepare('UPDATE calendar_events SET category_id=NULL, updated_at=? WHERE category_id=?')
      .run(Date.now(), categoryId);
    return db.prepare('DELETE FROM calendar_categories WHERE id=?').run(categoryId).changes > 0;
  })(numericId);
}

function ensureDefaultCalendarCategories(locale = 'fr') {
  const count = Number(db.prepare('SELECT COUNT(*) AS count FROM calendar_categories').get()?.count) || 0;
  if (count > 0) return listCalendarCategories();

  const english = String(locale || '').toLowerCase().startsWith('en');
  const defaults = english ? [
    ['Work', '#4F8BD6', 'fa-briefcase'],
    ['Personal', '#8B7DD8', 'fa-user'],
    ['Leisure', '#49A86B', 'fa-gamepad'],
    ['Family', '#CF5B78', 'fa-people-roof'],
    ['Health', '#D66F4F', 'fa-heart-pulse'],
    ['Administrative', '#667085', 'fa-file-lines'],
    ['Other', '#A879DA', 'fa-tag'],
  ] : [
    ['Travail', '#4F8BD6', 'fa-briefcase'],
    ['Personnel', '#8B7DD8', 'fa-user'],
    ['Loisirs', '#49A86B', 'fa-gamepad'],
    ['Famille', '#CF5B78', 'fa-people-roof'],
    ['Santé', '#D66F4F', 'fa-heart-pulse'],
    ['Administratif', '#667085', 'fa-file-lines'],
    ['Autre', '#A879DA', 'fa-tag'],
  ];

  const now = Date.now();
  const insert = db.prepare(`
    INSERT INTO calendar_categories
      (name, color, icon, sort_order, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `);
  db.transaction(items => {
    items.forEach((item, index) => insert.run(item[0], item[1], item[2], index, now, now));
  })(defaults);
  return listCalendarCategories();
}

function calendarEventWithCategoryRow(row) {
  if (!row) return null;
  return {
    ...calendarRow(row),
    categoryId: Number(row.category_id) > 0 ? Number(row.category_id) : null,
    categoryName: String(row.category_name || ''),
    categoryColor: String(row.category_color || ''),
    categoryIcon: String(row.category_icon || ''),
    categoryActive: row.category_active === null || row.category_active === undefined
      ? null
      : Boolean(row.category_active),
    attachmentCount: Math.max(0, Number(row.attachment_count) || 0),
  };
}

function listCalendarEvents({ from = null, to = null, accountId = null, limit = 2000 } = {}) {
  const clauses = [];
  const params = [];
  const start = from === null || from === undefined || from === '' ? NaN : Number(from);
  const end = to === null || to === undefined || to === '' ? NaN : Number(to);
  if (Number.isFinite(start)) { clauses.push('ce.end_at > ?'); params.push(Math.round(start)); }
  if (Number.isFinite(end)) { clauses.push('ce.start_at < ?'); params.push(Math.round(end)); }
  if (accountId) { clauses.push('ce.account_id = ?'); params.push(String(accountId)); }
  const safeLimit = Math.max(1, Math.min(10000, Math.round(Number(limit) || 2000)));
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`
    SELECT ce.*, COALESCE(cs.name, '') AS subscription_name,
           COALESCE(rc.name, '') AS remote_calendar_name,
           COALESCE(rc.access_role, '') AS remote_calendar_access_role,
           COALESCE(rc.remote_id, '') AS remote_calendar_remote_id,
           rc.connection_id AS remote_calendar_connection_id,
           COALESCE(cc.name, '') AS category_name,
           COALESCE(cc.color, '') AS category_color,
           COALESCE(cc.icon, '') AS category_icon,
           cc.active AS category_active,
           (SELECT COUNT(*)
              FROM calendar_event_attachments cea
             WHERE cea.event_id = ce.id) AS attachment_count
      FROM calendar_events ce
      LEFT JOIN calendar_subscriptions cs ON cs.id = ce.subscription_id
      LEFT JOIN calendar_remote_calendars rc ON rc.id = ce.remote_calendar_id
      LEFT JOIN calendar_categories cc ON cc.id = ce.category_id
    ${where}
    ORDER BY ce.start_at ASC, ce.all_day DESC, ce.title COLLATE NOCASE ASC
    LIMIT ${safeLimit}
  `).all(...params).map(calendarEventWithCategoryRow);
}

function getCalendarEvent(id) {
  return calendarEventWithCategoryRow(db.prepare(`
    SELECT ce.*, COALESCE(cs.name, '') AS subscription_name,
           COALESCE(rc.name, '') AS remote_calendar_name,
           COALESCE(rc.access_role, '') AS remote_calendar_access_role,
           COALESCE(rc.remote_id, '') AS remote_calendar_remote_id,
           rc.connection_id AS remote_calendar_connection_id,
           COALESCE(cc.name, '') AS category_name,
           COALESCE(cc.color, '') AS category_color,
           COALESCE(cc.icon, '') AS category_icon,
           cc.active AS category_active,
           (SELECT COUNT(*)
              FROM calendar_event_attachments cea
             WHERE cea.event_id = ce.id) AS attachment_count
      FROM calendar_events ce
      LEFT JOIN calendar_subscriptions cs ON cs.id = ce.subscription_id
      LEFT JOIN calendar_remote_calendars rc ON rc.id = ce.remote_calendar_id
      LEFT JOIN calendar_categories cc ON cc.id = ce.category_id
     WHERE ce.id=?
  `).get(Number(id)));
}

function saveCalendarEvent(input = {}, id = null) {
  const event = normalizeCalendarEvent(input);
  const now = Date.now();
  const numericId = Number(id || input.id || 0);
  if (numericId > 0) {
    const result = db.prepare(`
      UPDATE calendar_events
         SET title=?, start_at=?, end_at=?, all_day=?, location=?, notes=?,
             account_id=?, color=?, category_id=?, updated_at=?
       WHERE id=?
    `).run(
      event.title, event.startAt, event.endAt, event.allDay, event.location, event.notes,
      event.accountId, event.color, event.categoryId, now, numericId,
    );
    if (!result.changes) throw new Error('Rendez-vous introuvable');
    return getCalendarEvent(numericId);
  }
  const result = db.prepare(`
    INSERT INTO calendar_events
      (title, start_at, end_at, all_day, location, notes, account_id, color, import_key, subscription_id, category_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.title, event.startAt, event.endAt, event.allDay, event.location, event.notes,
    event.accountId, event.color, event.importKey, event.subscriptionId, event.categoryId, now, now,
  );
  return getCalendarEvent(result.lastInsertRowid);
}

function importCalendarEvents(items = []) {
  const select = db.prepare('SELECT id FROM calendar_events WHERE import_key=?');
  const insert = db.prepare(`
    INSERT INTO calendar_events
      (title, start_at, end_at, all_day, location, notes, account_id, color, import_key, subscription_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const update = db.prepare(`
    UPDATE calendar_events
       SET title=?, start_at=?, end_at=?, all_day=?, location=?, notes=?,
           account_id=?, color=?, subscription_id=?, updated_at=?
     WHERE import_key=?
  `);
  const now = Date.now();
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const transaction = db.transaction(events => {
    for (const input of events) {
      let event;
      try { event = normalizeCalendarEvent(input || {}); }
      catch { skipped += 1; continue; }
      if (!event.importKey) { skipped += 1; continue; }
      const existing = select.get(event.importKey);
      if (existing) {
        update.run(
          event.title, event.startAt, event.endAt, event.allDay, event.location, event.notes,
          event.accountId, event.color, event.subscriptionId, now, event.importKey,
        );
        updated += 1;
      } else {
        insert.run(
          event.title, event.startAt, event.endAt, event.allDay, event.location, event.notes,
          event.accountId, event.color, event.importKey, event.subscriptionId, now, now,
        );
        created += 1;
      }
    }
  });
  transaction(Array.isArray(items) ? items : []);
  return { created, updated, skipped, total: created + updated };
}

function getCalendarMailImport(messageId, attachmentIndex) {
  const row = db.prepare(`
    SELECT message_id, attachment_index, imported_at, event_count
      FROM calendar_mail_imports
     WHERE message_id=? AND attachment_index=?
  `).get(Number(messageId), Number(attachmentIndex));
  if (!row) return null;
  return {
    messageId: Number(row.message_id),
    attachmentIndex: Number(row.attachment_index),
    importedAt: Number(row.imported_at) || 0,
    eventCount: Number(row.event_count) || 0,
  };
}

function markCalendarMailImport(messageId, attachmentIndex, eventCount = 0) {
  const importedAt = Date.now();
  db.prepare(`
    INSERT INTO calendar_mail_imports (message_id, attachment_index, imported_at, event_count)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(message_id, attachment_index) DO UPDATE SET
      imported_at=excluded.imported_at, event_count=excluded.event_count
  `).run(Number(messageId), Number(attachmentIndex), importedAt, Math.max(0, Number(eventCount) || 0));
  return getCalendarMailImport(messageId, attachmentIndex);
}

function calendarConnectionRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    provider: String(row.provider || ''),
    credentialKey: String(row.credential_key || ''),
    oauthClientId: String(row.oauth_client_id || ''),
    ...( ['caldav', 'icloud'].includes(row.provider) ? {
      caldavServerURL: String(row.caldav_server_url || ''),
      caldavRefreshMinutes: Number(row.caldav_refresh_minutes) || 15,
    } : {}),
    email: String(row.email || ''),
    displayName: String(row.display_name || ''),
    enabled: Boolean(row.enabled),
    lastSyncAt: Number(row.last_sync_at) || 0,
    lastStatus: String(row.last_status || ''),
    lastError: String(row.last_error || ''),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function normalizeCalendarConnection(input = {}) {
  const provider = String(input.provider || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{2,40}$/.test(provider)) throw new Error('Fournisseur de calendrier invalide');
  const credentialKey = String(input.credentialKey || '').trim();
  if (!/^[A-Za-z0-9._:-]{3,160}$/.test(credentialKey)) throw new Error('Clé de coffre calendrier invalide');
  const oauthClientId = String(input.oauthClientId || '').trim();
  if (oauthClientId.length > 1000 || /[\r\n]/.test(oauthClientId)) {
    throw new Error('Client ID OAuth2 calendrier invalide');
  }
  return {
    provider,
    credentialKey,
    oauthClientId,
    caldavServerURL: ['caldav', 'icloud'].includes(provider) ? String(input.caldavServerURL || '') : '',
    caldavRefreshMinutes: ['caldav', 'icloud'].includes(provider) ? (Number(input.caldavRefreshMinutes) || 15) : 15,
    email: String(input.email || '').trim().slice(0, 320),
    displayName: String(input.displayName || '').trim().slice(0, 240),
    enabled: input.enabled === false ? 0 : 1,
  };
}

function listCalendarConnections({ enabledOnly = false } = {}) {
  const where = enabledOnly ? 'WHERE enabled=1' : '';
  return db.prepare(`SELECT * FROM calendar_connections ${where} ORDER BY display_name COLLATE NOCASE, email COLLATE NOCASE, id`)
    .all().map(calendarConnectionRow);
}

function getCalendarConnection(id) {
  return calendarConnectionRow(db.prepare('SELECT * FROM calendar_connections WHERE id=?').get(Number(id)));
}

function saveCalendarConnection(input = {}, id = null) {
  const item = normalizeCalendarConnection(input);
  const now = Date.now();
  const numericId = Number(id || input.id || 0);
  if (numericId > 0) {
    const result = db.prepare(`UPDATE calendar_connections
      SET provider=?,credential_key=?,oauth_client_id=?,caldav_server_url=?,caldav_refresh_minutes=?,email=?,display_name=?,enabled=?,updated_at=? WHERE id=?`).run(
      item.provider, item.credentialKey, item.oauthClientId, item.caldavServerURL, item.caldavRefreshMinutes, item.email, item.displayName, item.enabled, now, numericId,
    );
    if (!result.changes) throw new Error('Connexion calendrier introuvable');
    return getCalendarConnection(numericId);
  }
  const result = db.prepare(`INSERT INTO calendar_connections
    (provider,credential_key,oauth_client_id,caldav_server_url,caldav_refresh_minutes,email,display_name,enabled,last_sync_at,last_status,last_error,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,0,'','',?,?)`).run(
    item.provider, item.credentialKey, item.oauthClientId, item.caldavServerURL, item.caldavRefreshMinutes, item.email, item.displayName, item.enabled, now, now,
  );
  return getCalendarConnection(result.lastInsertRowid);
}

// Reconnect only an identity established by Google CalendarList, never by
// login_hint, display name or a shared secondary calendar. The oldest local
// connection is canonical; a new credential key is already staged in the vault.
function reconcileGoogleCalendarOAuth(input, listing, { assertIdle = () => {} } = {}) {
  const rows = listing?.items;
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.remoteId !== 'string'
      || !row.remoteId || row.remoteId !== row.remoteId.trim() || row.remoteId.length > 2000
      || /[\x00-\x1f\x7f]/.test(row.remoteId)) || new Set(rows.map(row => row.remoteId)).size !== rows.length) {
    throw new Error('Liste Google Calendar incomplète ou invalide');
  }
  const readable = rows.filter(row => !row.deleted && row.readable !== false
    && ['reader', 'writerWithoutPrivateAccess', 'writer', 'owner'].includes(row.accessRole));
  const primaries = rows.filter(row => !row.deleted && row.primary);
  const primary = primaries[0];
  if (primaries.length !== 1 || primary.accessRole !== 'owner' || !readable.includes(primary)
      || !/^[^\s@]+@[^\s@]+$/.test(primary.remoteId)) {
    throw new Error('Identité du compte Google non vérifiable : calendrier principal absent ou ambigu');
  }
  if (input?.provider !== 'google' || !input.credentialKey || input.id
      || !input.oauthClientId || input.credentialKey.startsWith('mock-google:')) {
    throw new Error('Nouvelle autorisation Google invalide');
  }
  const remoteIds = new Set(readable.map(row => row.remoteId));
  const identity = { ...input, email: primary.remoteId, displayName: primary.name || primary.remoteId, enabled: true };
  // FULL is intentional: don't retire the old keyring entries after a WAL
  // commit that has not been made durable against power loss.
  const previousSynchronous = db.pragma('synchronous', { simple: true });
  db.pragma('synchronous = FULL');
  try {
    return db.transaction(() => {
      const matches = listCalendarConnections().filter(connection => {
        if (connection.provider !== 'google' || connection.credentialKey.startsWith('mock-google:')
            || connection.oauthClientId === 'mock://libraMail-google-calendar') return false;
        const existingPrimary = listCalendarRemoteCalendars({ connectionId: connection.id }).filter(row => row.primary);
        return existingPrimary.length === 1 && existingPrimary[0].remoteId === primary.remoteId
          && existingPrimary[0].accessRole === 'owner';
      }).sort((a, b) => a.id - b.id);
      for (const match of matches) assertIdle(match.id);
      // A missing/unreadable old calendar may contain local data. Do not
      // silently cascade-delete it on reconnect with narrower access.
      for (const match of matches) {
        const calendars = listCalendarRemoteCalendars({ connectionId: match.id });
        if (calendars.some(calendar => !remoteIds.has(calendar.remoteId))) {
          throw new Error('Reconnexion Google : un agenda existant est absent ou inaccessible ; aucune fusion effectuée');
        }
      }
      const canonical = matches[0];
      const connection = saveCalendarConnection(identity, canonical?.id || null);
      const obsoleteCredentials = matches.map(row => ({ id: row.id, credentialKey: row.credentialKey }));
      for (const duplicate of matches.slice(1)) {
        for (const source of listCalendarRemoteCalendars({ connectionId: duplicate.id })) {
          const target = getCalendarRemoteCalendarByRemoteId(connection.id, source.remoteId);
          if (!target) {
            // Preserve row and event IDs (including attachment paths).
            db.prepare('UPDATE calendar_remote_calendars SET connection_id=? WHERE id=?').run(connection.id, source.id);
            continue;
          }
          // Local attachment files are stored under the event ID. Refuse an
          // ambiguous merge rather than deleting/moving files in a SQL tx.
          const events = db.prepare('SELECT * FROM calendar_events WHERE remote_calendar_id=? ORDER BY id').all(source.id);
          for (const event of events) {
            if (!event.remote_event_id) throw new Error('Fusion Google : rendez-vous sans identifiant distant ; aucune fusion effectuée');
            const existing = db.prepare('SELECT * FROM calendar_events WHERE remote_calendar_id=? AND remote_event_id=?')
              .get(target.id, event.remote_event_id);
            if (!existing) {
              db.prepare('UPDATE calendar_events SET remote_calendar_id=? WHERE id=?').run(target.id, event.id);
              continue;
            }
            // Both are cached copies of the same provider event. Preserve any
            // local category/account/import metadata; conflicting data is not
            // arbitrarily discarded. Google does not accept local attachments.
            const localFields = ['account_id', 'category_id', 'import_key', 'subscription_id'];
            const merged = localFields.map(key => {
              const a = existing[key], b = event[key];
              if (a != null && a !== '' && b != null && b !== '' && a !== b) {
                throw new Error('Fusion Google : métadonnées locales en conflit ; aucune fusion effectuée');
              }
              return a != null && a !== '' ? a : b;
            });
            if (db.prepare('SELECT 1 FROM calendar_event_attachments WHERE event_id=? LIMIT 1').get(event.id)) {
              throw new Error('Fusion Google : pièce jointe locale à préserver ; aucune fusion effectuée');
            }
            const newest = Number(event.remote_updated_at) > Number(existing.remote_updated_at) ? event : existing;
            db.prepare('DELETE FROM calendar_events WHERE id=?').run(event.id);
            db.prepare(`UPDATE calendar_events SET title=?,start_at=?,end_at=?,all_day=?,location=?,notes=?,
              remote_etag=?,remote_updated_at=?,account_id=?,category_id=?,import_key=?,subscription_id=?,updated_at=? WHERE id=?`)
              .run(newest.title, newest.start_at, newest.end_at, newest.all_day, newest.location, newest.notes,
                newest.remote_etag, newest.remote_updated_at, ...merged, Date.now(), existing.id);
          }
          if (!target.localColorOverride && source.localColorOverride) {
            setCalendarRemoteCalendarColor(target.id, source.color, 'google');
          }
          // Keep the effective selection if a duplicate was selected. Do not
          // call setCalendarRemoteCalendarSelected (it can delete the cache).
          if (source.selected && !target.selected) {
            db.prepare('UPDATE calendar_remote_calendars SET selected=1 WHERE id=?').run(target.id);
          }
          removeCalendarRemoteCalendar(source.id);
        }
        removeCalendarConnection(duplicate.id);
      }
      // Discover with the newly verified list before starting network sync.
      // Preserve local overrides and existing IDs; don't delete missing rows.
      syncCalendarRemoteCalendars(connection.id, readable, { preserveMissing: true });
      for (const calendar of listCalendarRemoteCalendars({ connectionId: connection.id })) {
        // Tokens from a different OAuth client / cache can't be reused.
        updateCalendarRemoteCalendarSync(calendar.id, { syncToken: '', lastStatus: 'resync', lastError: '' });
        // Force authoritative refresh of every cached event. Until a new ETag
        // is obtained, existing conditional-write guards refuse remote writes.
        db.prepare('UPDATE calendar_events SET remote_etag=NULL,remote_updated_at=0 WHERE remote_calendar_id=?').run(calendar.id);
      }
      const saved = updateCalendarConnectionSync(connection.id, { lastStatus: 'syncing', lastError: '' });
      return { connection: saved, obsoleteCredentials, mergedConnections: Math.max(0, matches.length - 1) };
    })();
  } finally {
    // Never report a post-commit pragma failure as a failed transaction; the
    // caller must not delete the new credential after a successful commit.
    try { db.pragma(`synchronous = ${previousSynchronous}`); } catch {}
  }
}

function updateCalendarConnectionSync(id, patch = {}) {
  const current = getCalendarConnection(id);
  if (!current) throw new Error('Connexion calendrier introuvable');
  const values = {
    lastSyncAt: patch.lastSyncAt === undefined ? current.lastSyncAt : Math.max(0, Number(patch.lastSyncAt) || 0),
    lastStatus: patch.lastStatus === undefined ? current.lastStatus : String(patch.lastStatus || '').slice(0, 80),
    lastError: patch.lastError === undefined ? current.lastError : String(patch.lastError || '').slice(0, 2000),
  };
  db.prepare(`UPDATE calendar_connections
    SET last_sync_at=?,last_status=?,last_error=?,updated_at=? WHERE id=?`).run(
    values.lastSyncAt, values.lastStatus, values.lastError, Date.now(), Number(id),
  );
  return getCalendarConnection(id);
}

function removeCalendarConnection(id) {
  const numericId = Number(id);
  if (!(numericId > 0)) return { removed: false };
  const result = db.prepare('DELETE FROM calendar_connections WHERE id=?').run(numericId);
  return { removed: result.changes > 0 };
}

function calendarRemoteCalendarRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    connectionId: Number(row.connection_id),
    remoteId: String(row.remote_id || ''),
    name: String(row.name || ''),
    description: String(row.description || ''),
    timeZone: String(row.time_zone || ''),
    color: String(row.color || ''),
    localColorOverride: Boolean(row.local_color_override),
    accessRole: String(row.access_role || ''),
    primary: Boolean(row.primary_flag),
    selected: Boolean(row.selected),
    ...(row.cached_event_count === undefined ? {} : { cachedEventCount: Number(row.cached_event_count) || 0 }),
    syncToken: String(row.sync_token || ''),
    lastSyncAt: Number(row.last_sync_at) || 0,
    lastStatus: String(row.last_status || ''),
    lastError: String(row.last_error || ''),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function normalizeCalendarRemoteCalendar(input = {}) {
  const connectionId = Number(input.connectionId);
  if (!(connectionId > 0) || !getCalendarConnection(connectionId)) {
    throw new Error('Connexion calendrier introuvable');
  }
  const remoteId = String(input.remoteId || '').trim();
  if (!remoteId || remoteId.length > 2000 || /[\r\n]/.test(remoteId)) {
    throw new Error('Identifiant d’agenda distant invalide');
  }
  const rawColor = String(input.color || '').trim();
  return {
    connectionId,
    remoteId,
    name: String(input.name || '').trim().slice(0, 240),
    description: String(input.description || '').trim().slice(0, 2000),
    timeZone: String(input.timeZone || '').trim().slice(0, 120),
    color: /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toUpperCase() : '',
    accessRole: String(input.accessRole || '').trim().slice(0, 80),
    primary: input.primary ? 1 : 0,
    selected: input.selected === false ? 0 : 1,
  };
}

function listCalendarRemoteCalendars({ connectionId = null, selectedOnly = false, includeCachedCount = false } = {}) {
  const clauses = [];
  const params = [];
  if (Number(connectionId) > 0) {
    clauses.push('connection_id=?');
    params.push(Number(connectionId));
  }
  if (selectedOnly) clauses.push('selected=1');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const count = includeCachedCount ? ', (SELECT COUNT(*) FROM calendar_events e WHERE e.remote_calendar_id=calendar_remote_calendars.id) AS cached_event_count' : '';
  return db.prepare(`SELECT *${count} FROM calendar_remote_calendars ${where}
    ORDER BY primary_flag DESC, name COLLATE NOCASE, id`).all(...params).map(calendarRemoteCalendarRow);
}

function getCalendarRemoteCalendar(id) {
  return calendarRemoteCalendarRow(
    db.prepare('SELECT * FROM calendar_remote_calendars WHERE id=?').get(Number(id)),
  );
}

function saveCalendarRemoteCalendar(input = {}, id = null) {
  const item = normalizeCalendarRemoteCalendar(input);
  const now = Date.now();
  const numericId = Number(id || input.id || 0);
  if (numericId > 0) {
    const result = db.prepare(`UPDATE calendar_remote_calendars
      SET connection_id=?,remote_id=?,name=?,description=?,time_zone=?,color=?,
          access_role=?,primary_flag=?,selected=?,updated_at=? WHERE id=?`).run(
      item.connectionId, item.remoteId, item.name, item.description, item.timeZone, item.color,
      item.accessRole, item.primary, item.selected, now, numericId,
    );
    if (!result.changes) throw new Error('Agenda distant introuvable');
    return getCalendarRemoteCalendar(numericId);
  }
  const result = db.prepare(`INSERT INTO calendar_remote_calendars
    (connection_id,remote_id,name,description,time_zone,color,access_role,primary_flag,selected,
     sync_token,last_sync_at,last_status,last_error,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'',0,'','',?,?)`).run(
    item.connectionId, item.remoteId, item.name, item.description, item.timeZone, item.color,
    item.accessRole, item.primary, item.selected, now, now,
  );
  return getCalendarRemoteCalendar(result.lastInsertRowid);
}

function setCalendarRemoteCalendarColor(id, color, provider = 'caldav') {
  const current = getCalendarRemoteCalendar(id);
  const allowed = provider === 'google' ? ['google'] : ['icloud','caldav'];
  if (!current || !allowed.includes(getCalendarConnection(current.connectionId)?.provider) ||
      typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) throw new Error('Couleur de calendrier invalide');
  const normalized = color.toUpperCase(), now = Date.now();
  return db.transaction(() => {
    db.prepare('UPDATE calendar_remote_calendars SET color=?,local_color_override=1,updated_at=? WHERE id=?').run(normalized,now,current.id);
    db.prepare('UPDATE calendar_events SET color=?,updated_at=? WHERE remote_calendar_id=? AND color<>?').run(normalized,now,current.id,normalized);
    return getCalendarRemoteCalendar(current.id);
  })();
}

function updateCalendarRemoteCalendarSync(id, patch = {}) {
  const current = getCalendarRemoteCalendar(id);
  if (!current) throw new Error('Agenda distant introuvable');
  const values = {
    syncToken: patch.syncToken === undefined ? current.syncToken : String(patch.syncToken || '').slice(0, 20000),
    lastSyncAt: patch.lastSyncAt === undefined ? current.lastSyncAt : Math.max(0, Number(patch.lastSyncAt) || 0),
    lastStatus: patch.lastStatus === undefined ? current.lastStatus : String(patch.lastStatus || '').slice(0, 80),
    lastError: patch.lastError === undefined ? current.lastError : String(patch.lastError || '').slice(0, 2000),
  };
  db.prepare(`UPDATE calendar_remote_calendars
    SET sync_token=?,last_sync_at=?,last_status=?,last_error=?,updated_at=? WHERE id=?`).run(
    values.syncToken, values.lastSyncAt, values.lastStatus, values.lastError, Date.now(), Number(id),
  );
  return getCalendarRemoteCalendar(id);
}

function removeCalendarRemoteCalendar(id) {
  return db.prepare('DELETE FROM calendar_remote_calendars WHERE id=?').run(Number(id)).changes > 0;
}

function setCalendarRemoteCalendarSelected(id, selected) {
  const numericId = Number(id);
  const current = getCalendarRemoteCalendar(numericId);
  if (!current) throw new Error('Agenda distant introuvable');
  const enabled = Boolean(selected);
  let removedEvents = 0;
  db.transaction(() => {
    db.prepare(`UPDATE calendar_remote_calendars
      SET selected=?,sync_token='',last_status='',last_error='',updated_at=? WHERE id=?`).run(
      enabled ? 1 : 0, Date.now(), numericId,
    );
    if (!enabled) {
      removedEvents = db.prepare('DELETE FROM calendar_events WHERE remote_calendar_id=?').run(numericId).changes;
    }
  })();
  return { calendar: getCalendarRemoteCalendar(numericId), removedEvents };
}

function setCalendarEventRemoteState(id, patch = {}) {
  const numericId = Number(id);
  if (!(numericId > 0) || !getCalendarEvent(numericId)) throw new Error('Rendez-vous introuvable');
  const remoteCalendarId = Number(patch.remoteCalendarId) > 0 ? Number(patch.remoteCalendarId) : null;
  if (remoteCalendarId && !getCalendarRemoteCalendar(remoteCalendarId)) {
    throw new Error('Agenda distant introuvable');
  }
  const remoteEventId = String(patch.remoteEventId || '').trim().slice(0, 2000) || null;
  const remoteEtag = String(patch.remoteEtag || '').trim().slice(0, 2000) || null;
  const remoteUpdatedAt = Math.max(0, Number(patch.remoteUpdatedAt) || 0);
  db.prepare(`UPDATE calendar_events
    SET remote_calendar_id=?,remote_event_id=?,remote_etag=?,remote_updated_at=?,updated_at=?
    WHERE id=?`).run(
    remoteCalendarId, remoteEventId, remoteEtag, remoteUpdatedAt, Date.now(), numericId,
  );
  return getCalendarEvent(numericId);
}

function getCalendarRemoteCalendarByRemoteId(connectionId, remoteId) {
  const connection = Number(connectionId);
  const remote = String(remoteId || '').trim();
  if (!(connection > 0) || !remote) return null;
  return calendarRemoteCalendarRow(
    db.prepare('SELECT * FROM calendar_remote_calendars WHERE connection_id=? AND remote_id=?').get(connection, remote),
  );
}

function syncCalendarRemoteCalendars(connectionId, items = [], { preserveMissing = false, newDisabled = false } = {}) {
  const connection = Number(connectionId);
  if (!(connection > 0) || !getCalendarConnection(connection)) {
    throw new Error('Connexion calendrier introuvable');
  }
  const rows = Array.isArray(items) ? items : [];
  const existing = listCalendarRemoteCalendars({ connectionId: connection });
  const existingByRemoteId = new Map(existing.map(item => [item.remoteId, item]));
  const seen = new Set();
  let created = 0;
  let updated = 0;
  let removed = 0;
  let missing = 0;

  const tx = db.transaction(() => {
    for (const input of rows) {
      const remoteId = String(input?.remoteId || '').trim();
      if (!remoteId || seen.has(remoteId)) continue;
      seen.add(remoteId);
      const current = existingByRemoteId.get(remoteId) || null;
      const saved = saveCalendarRemoteCalendar({
        ...input,
        connectionId: connection,
        // Une sélection explicite dans LibraMail doit survivre aux changements
        // de visibilité dans l'interface Google.
        selected: current ? current.selected : !newDisabled && input?.selected !== false,
        color: current?.localColorOverride ? current.color : input.color,
      }, current?.id || null);
      if (current) updated += 1;
      else created += 1;

      // Les événements distants utilisent pour l'instant la couleur de leur
      // agenda. Une modification de couleur doit donc être visible sans attendre
      // une modification distante de chaque événement.
      if (saved.color) {
        db.prepare(`UPDATE calendar_events SET color=?, updated_at=?
          WHERE remote_calendar_id=? AND color<>?`).run(saved.color, Date.now(), saved.id, saved.color);
      }
    }

    for (const current of existing) {
      if (seen.has(current.remoteId)) continue;
      missing++;
      if (preserveMissing) {
        // Keep the cache but prevent writes to a calendar whose rights are unknown.
        saveCalendarRemoteCalendar({ ...current, accessRole: 'missing' }, current.id);
        continue;
      }
      removed += db.prepare('DELETE FROM calendar_remote_calendars WHERE id=?').run(current.id).changes;
    }
  });
  tx();

  return {
    created,
    updated,
    removed,
    missing,
    calendars: listCalendarRemoteCalendars({ connectionId: connection }),
  };
}

function getCalendarEventByRemote(remoteCalendarId, remoteEventId) {
  const calendarId = Number(remoteCalendarId);
  const eventId = String(remoteEventId || '').trim();
  if (!(calendarId > 0) || !eventId) return null;
  const row = db.prepare(`
    SELECT ce.*, COALESCE(rc.name, '') AS remote_calendar_name,
           COALESCE(rc.access_role, '') AS remote_calendar_access_role,
           COALESCE(rc.remote_id, '') AS remote_calendar_remote_id,
           rc.connection_id AS remote_calendar_connection_id,
           COALESCE(cc.name, '') AS category_name,
           COALESCE(cc.color, '') AS category_color,
           COALESCE(cc.icon, '') AS category_icon,
           cc.active AS category_active,
           (SELECT COUNT(*) FROM calendar_event_attachments cea WHERE cea.event_id=ce.id) AS attachment_count
      FROM calendar_events ce
      LEFT JOIN calendar_remote_calendars rc ON rc.id=ce.remote_calendar_id
      LEFT JOIN calendar_categories cc ON cc.id=ce.category_id
     WHERE ce.remote_calendar_id=? AND ce.remote_event_id=?
  `).get(calendarId, eventId);
  return calendarEventWithCategoryRow(row);
}

function syncCalendarRemoteEvents(remoteCalendarId, items = [], { fullSync = false } = {}) {
  const calendarId = Number(remoteCalendarId);
  const remoteCalendar = getCalendarRemoteCalendar(calendarId);
  if (!(calendarId > 0) || !remoteCalendar) throw new Error('Agenda distant introuvable');

  // Google can return legitimate historical events with non-positive Unix timestamps.
  const allowHistorical = getCalendarConnection(remoteCalendar.connectionId)?.provider === 'google';
  const rows = Array.isArray(items) ? items : [];
  const existingRows = db.prepare(`SELECT id, remote_event_id, remote_etag, remote_updated_at
    FROM calendar_events WHERE remote_calendar_id=?`).all(calendarId);
  const existing = new Map(existingRows.map(row => [String(row.remote_event_id || ''), row]));
  const seen = new Set();
  const removedEventIds = [];
  let created = 0;
  let updated = 0;
  let removed = 0;
  let unchanged = 0;
  let skipped = 0;
  const now = Date.now();

  const insert = db.prepare(`INSERT INTO calendar_events
    (title,start_at,end_at,all_day,location,notes,account_id,color,import_key,subscription_id,category_id,
     remote_calendar_id,remote_event_id,remote_etag,remote_updated_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,NULL,?,NULL,NULL,NULL,?,?,?,?,?,?)`);
  const update = db.prepare(`UPDATE calendar_events
    SET title=?,start_at=?,end_at=?,all_day=?,location=?,notes=?,color=?,
        remote_etag=?,remote_updated_at=?,updated_at=?
    WHERE id=?`);
  const removeAttachments = db.prepare('DELETE FROM calendar_event_attachments WHERE event_id=?');
  const removeEvent = db.prepare('DELETE FROM calendar_events WHERE id=?');

  db.transaction(() => {
    for (const input of rows) {
      const remoteEventId = String(input?.remoteEventId || '').trim();
      if (!remoteEventId || remoteEventId.length > 2000 || /[\r\n]/.test(remoteEventId)) {
        skipped += 1;
        continue;
      }
      seen.add(remoteEventId);
      const current = existing.get(remoteEventId) || null;

      if (input?.deleted) {
        if (current) {
          removeAttachments.run(current.id);
          removed += removeEvent.run(current.id).changes;
          removedEventIds.push(Number(current.id));
          existing.delete(remoteEventId);
        }
        continue;
      }

      let event;
      try {
        event = normalizeCalendarEvent({
          title: input?.title,
          startAt: input?.startAt,
          endAt: input?.endAt,
          allDay: input?.allDay,
          location: input?.location,
          notes: input?.notes,
          color: remoteCalendar.color,
        }, { allowHistorical });
      } catch {
        skipped += 1;
        continue;
      }

      const remoteEtag = String(input?.remoteEtag || '').trim().slice(0, 2000) || null;
      const remoteUpdatedAt = Math.max(0, Number(input?.remoteUpdatedAt) || 0);
      if (current) {
        if (String(current.remote_etag || '') === String(remoteEtag || '')
            && Number(current.remote_updated_at || 0) === remoteUpdatedAt) {
          unchanged += 1;
          continue;
        }
        update.run(
          event.title, event.startAt, event.endAt, event.allDay, event.location, event.notes,
          event.color, remoteEtag, remoteUpdatedAt, now, current.id,
        );
        updated += 1;
      } else {
        insert.run(
          event.title, event.startAt, event.endAt, event.allDay, event.location, event.notes,
          event.color, calendarId, remoteEventId, remoteEtag, remoteUpdatedAt, now, now,
        );
        created += 1;
      }
    }

    if (fullSync) {
      for (const current of existing.values()) {
        const remoteEventId = String(current.remote_event_id || '');
        if (!remoteEventId || seen.has(remoteEventId)) continue;
        removeAttachments.run(current.id);
        removed += removeEvent.run(current.id).changes;
        removedEventIds.push(Number(current.id));
      }
    }
  })();

  return { created, updated, removed, unchanged, skipped, removedEventIds };
}

function calendarSubscriptionRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name || '',
    url: row.url || '',
    accountId: row.account_id || '',
    color: row.color || '',
    enabled: Boolean(row.enabled),
    refreshMinutes: Math.max(0, Number(row.refresh_minutes) || 0),
    etag: row.etag || '',
    lastModified: row.last_modified || '',
    lastSyncAt: Number(row.last_sync_at) || 0,
    lastStatus: row.last_status || '',
    lastError: row.last_error || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function listCalendarSubscriptions({ enabledOnly = false } = {}) {
  const where = enabledOnly ? 'WHERE enabled=1' : '';
  return db.prepare(`SELECT * FROM calendar_subscriptions ${where} ORDER BY name COLLATE NOCASE, id`).all().map(calendarSubscriptionRow);
}

function getCalendarSubscription(id) {
  return calendarSubscriptionRow(db.prepare('SELECT * FROM calendar_subscriptions WHERE id=?').get(Number(id)));
}

function normalizeCalendarRefreshMinutes(value, fallback = 30) {
  const numeric = Math.round(Number(value));
  if (!Number.isFinite(numeric)) return fallback;
  if (numeric <= 0) return 0;
  return Math.max(5, Math.min(1440, numeric));
}

function saveCalendarSubscription(input = {}, id = null) {
  const name = String(input.name || '').trim().slice(0, 240);
  const url = String(input.url || '').trim().slice(0, 4096);
  if (!url) throw new Error('URL du calendrier obligatoire');
  const accountId = String(input.accountId || '').trim() || null;
  const rawColor = String(input.color || '').trim();
  const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toUpperCase() : '';
  const enabled = input.enabled === false ? 0 : 1;
  const refreshMinutes = normalizeCalendarRefreshMinutes(input.refreshMinutes, 30);
  const now = Date.now();
  const numericId = Number(id || input.id || 0);
  if (numericId > 0) {
    const result = db.prepare(`UPDATE calendar_subscriptions
      SET name=?, url=?, account_id=?, color=?, enabled=?, refresh_minutes=?, updated_at=? WHERE id=?`).run(
      name, url, accountId, color, enabled, refreshMinutes, now, numericId,
    );
    if (!result.changes) throw new Error('Abonnement introuvable');
    return getCalendarSubscription(numericId);
  }
  const result = db.prepare(`INSERT INTO calendar_subscriptions
    (name,url,account_id,color,enabled,refresh_minutes,etag,last_modified,last_sync_at,last_status,last_error,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'','',0,'','',?,?)`).run(name, url, accountId, color, enabled, refreshMinutes, now, now);
  return getCalendarSubscription(result.lastInsertRowid);
}

function updateCalendarSubscriptionSync(id, patch = {}) {
  const current = getCalendarSubscription(id);
  if (!current) throw new Error('Abonnement introuvable');
  const values = {
    etag: patch.etag === undefined ? current.etag : String(patch.etag || '').slice(0, 1000),
    lastModified: patch.lastModified === undefined ? current.lastModified : String(patch.lastModified || '').slice(0, 1000),
    lastSyncAt: patch.lastSyncAt === undefined ? current.lastSyncAt : Math.max(0, Number(patch.lastSyncAt) || 0),
    lastStatus: patch.lastStatus === undefined ? current.lastStatus : String(patch.lastStatus || '').slice(0, 80),
    lastError: patch.lastError === undefined ? current.lastError : String(patch.lastError || '').slice(0, 2000),
  };
  db.prepare(`UPDATE calendar_subscriptions SET etag=?,last_modified=?,last_sync_at=?,last_status=?,last_error=?,updated_at=? WHERE id=?`).run(
    values.etag, values.lastModified, values.lastSyncAt, values.lastStatus, values.lastError, Date.now(), Number(id),
  );
  return getCalendarSubscription(id);
}

function updateCalendarSubscriptionEventsPresentation(subscriptionId, { accountId = '', color = '' } = {}) {
  const subId = Number(subscriptionId);
  if (!(subId > 0)) throw new Error('Abonnement invalide');
  const normalizedAccountId = String(accountId || '').trim() || null;
  const rawColor = String(color || '').trim();
  const normalizedColor = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor.toUpperCase() : '';
  return db.prepare(`UPDATE calendar_events
    SET account_id=?, color=?, updated_at=?
    WHERE subscription_id=?`).run(normalizedAccountId, normalizedColor, Date.now(), subId).changes;
}

function syncCalendarSubscriptionEvents(subscriptionId, items = []) {
  const subId = Number(subscriptionId);
  if (!(subId > 0)) throw new Error('Abonnement invalide');
  const existingRows = db.prepare(`SELECT
    id,title,start_at,end_at,all_day,location,notes,account_id,color,import_key,subscription_id
    FROM calendar_events WHERE subscription_id=?`).all(subId);
  const existingByKey = new Map(existingRows.filter(row => row.import_key).map(row => [row.import_key, row]));
  const insert = db.prepare(`INSERT INTO calendar_events
    (title,start_at,end_at,all_day,location,notes,account_id,color,import_key,subscription_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const update = db.prepare(`UPDATE calendar_events SET
    title=?,start_at=?,end_at=?,all_day=?,location=?,notes=?,account_id=?,color=?,subscription_id=?,updated_at=?
    WHERE import_key=?`);
  const remove = db.prepare('DELETE FROM calendar_events WHERE id=?');
  const now = Date.now();
  let created = 0, updated = 0, unchanged = 0, skipped = 0, removed = 0;
  const incomingKeys = new Set();
  const sameEvent = (row, event) => (
    String(row.title || '') === event.title
    && Number(row.start_at) === event.startAt
    && Number(row.end_at) === event.endAt
    && Number(row.all_day) === event.allDay
    && String(row.location || '') === event.location
    && String(row.notes || '') === event.notes
    && (row.account_id || null) === event.accountId
    && String(row.color || '').toUpperCase() === event.color
    && Number(row.subscription_id) === subId
  );
  const transaction = db.transaction(events => {
    for (const input of events) {
      let event;
      try { event = normalizeCalendarEvent({ ...(input || {}), subscriptionId: subId }); }
      catch { skipped += 1; continue; }
      if (!event.importKey) { skipped += 1; continue; }
      incomingKeys.add(event.importKey);
      const existing = existingByKey.get(event.importKey);
      if (existing) {
        if (sameEvent(existing, event)) {
          unchanged += 1;
        } else {
          update.run(event.title,event.startAt,event.endAt,event.allDay,event.location,event.notes,event.accountId,event.color,subId,now,event.importKey);
          updated += 1;
        }
      } else {
        insert.run(event.title,event.startAt,event.endAt,event.allDay,event.location,event.notes,event.accountId,event.color,event.importKey,subId,now,now);
        created += 1;
      }
    }
    for (const row of existingRows) {
      if (!row.import_key || incomingKeys.has(row.import_key)) continue;
      removed += remove.run(row.id).changes;
    }
  });
  transaction(Array.isArray(items) ? items : []);
  return { created, updated, unchanged, skipped, removed, total: created + updated + unchanged };
}


function calendarAttachmentRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    eventId: Number(row.event_id),
    filename: String(row.filename || ''),
    storedName: String(row.stored_name || ''),
    size: Math.max(0, Number(row.size) || 0),
    createdAt: Number(row.created_at) || 0,
  };
}

function listCalendarAttachments(eventId) {
  const numericEventId = Number(eventId);
  if (!(numericEventId > 0)) return [];
  return db.prepare(`
    SELECT * FROM calendar_event_attachments
     WHERE event_id=?
     ORDER BY created_at ASC, id ASC
  `).all(numericEventId).map(calendarAttachmentRow);
}

function listAllCalendarAttachments() {
  return db.prepare(`
    SELECT * FROM calendar_event_attachments
    ORDER BY event_id ASC, id ASC
  `).all().map(calendarAttachmentRow);
}

function getCalendarAttachment(id) {
  return calendarAttachmentRow(
    db.prepare('SELECT * FROM calendar_event_attachments WHERE id=?').get(Number(id))
  );
}

function addCalendarAttachments(eventId, items = []) {
  const numericEventId = Number(eventId);
  if (!(numericEventId > 0) || !getCalendarEvent(numericEventId)) {
    throw new Error('Rendez-vous introuvable');
  }

  const rows = (Array.isArray(items) ? items : []).map(item => ({
    filename: String(item?.filename || '').trim().slice(0, 240),
    storedName: String(item?.storedName || '').trim().slice(0, 260),
    size: Math.max(0, Math.round(Number(item?.size) || 0)),
  })).filter(item => item.filename && item.storedName);

  if (!rows.length) return listCalendarAttachments(numericEventId);

  const insert = db.prepare(`
    INSERT INTO calendar_event_attachments
      (event_id, filename, stored_name, size, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const now = Date.now();
  db.transaction(values => {
    for (const item of values) {
      insert.run(numericEventId, item.filename, item.storedName, item.size, now);
    }
  })(rows);

  return listCalendarAttachments(numericEventId);
}

function removeCalendarAttachment(id) {
  return db.prepare('DELETE FROM calendar_event_attachments WHERE id=?')
    .run(Number(id)).changes > 0;
}

function removeCalendarSubscription(id) {
  const subId = Number(id);
  const transaction = db.transaction(() => {
    const events = db.prepare('DELETE FROM calendar_events WHERE subscription_id=?').run(subId).changes;
    const subscription = db.prepare('DELETE FROM calendar_subscriptions WHERE id=?').run(subId).changes;
    return { removed: subscription > 0, removedEvents: events };
  });
  return transaction();
}

function removeCalendarEvent(id) {
  const numericId = Number(id);
  return db.transaction(eventId => {
    db.prepare('DELETE FROM calendar_event_attachments WHERE event_id=?').run(eventId);
    return db.prepare('DELETE FROM calendar_events WHERE id=?').run(eventId).changes > 0;
  })(numericId);
}

module.exports = {
  init,
  close,
  get db() { return db; },
  normalizeSubject,
  fallbackThreadKey,
  resolveEmlPath,
  upsertMessage,
  indexBody,
  getMeta,
  setMeta,
  resetSecureSearchIndex,
  listMessagesForSecureReindex,
  setEncryptedSnippet,
  vacuum,
  listMessages,
  countMessages,
  sidebarCounts,
  listUnreadMessages,
  setMessagesSeen,
  listConversations,
  countConversations,
  getConversation,
  findThreadKeyByMessageIds,
  setConversationSeen,
  search,
  getMessage,
  getMessageRemotePermissions,
  allowMessageRemoteResources,
  getMessagesByIds,
  setFlag,
  deleteMessage,
  deleteMessages,
  moveLocalMessages,
  nextLocalUid,
  deleteAccountData,
  listMessagesForRetention,
  listSpamMessages,
  listMessagesByRole,
  getStatistics,
  listLocalFolders,
  addLocalFolder,
  updateLocalFolder,
  removeLocalFolder,
  getMessageLocalFolder,
  setMessageLocalFolder,
  setMessagesLocalFolder,
  listLabels,
  addLabel,
  updateLabel,
  removeLabel,
  tagMessage,
  untagMessage,
  tagMessages,
  untagMessages,
  labelStateForMessages,
  normalizeContactEmail,
  listContacts,
  getContact,
  findContactByEmail,
  saveContact,
  removeContact,
  listContactGroups,
  removeContactGroup,
  suggestContacts,
  listContactDirectory,
  isTrustedEmail,
  clearSpamForContact,
  countContacts,
  setSenderIconCache,
  getSenderIconCache,
  listCollectedSenders,
  recordSenderSeen,
  applySpamRuleToExistingMessages,
  reconcileAllowedInboxSpam,
  spamRuleDecision,
  removeSpamRule,
  saveSpamRule,
  listSpamRules,
  senderDomain,
  getSyncState,
  setSyncState,
  countFolderMessages,
  listFolderUids,
  updateRemoteFlags,
  removeMissingFolderUids,
  clearSyncState,
  getPop3State,
  getPop3StateByUidl,
  setPop3State,
  markPop3ServerDeleted,
  setMessageStorage,
  listCalendarCategories,
  getCalendarCategory,
  saveCalendarCategory,
  reorderCalendarCategories,
  removeCalendarCategory,
  ensureDefaultCalendarCategories,
  listCalendarEvents,
  getCalendarEvent,
  saveCalendarEvent,
  importCalendarEvents,
  getCalendarMailImport,
  markCalendarMailImport,
  removeCalendarEvent,
  listCalendarAttachments,
  listAllCalendarAttachments,
  getCalendarAttachment,
  addCalendarAttachments,
  removeCalendarAttachment,
  listCalendarConnections,
  getCalendarConnection,
  saveCalendarConnection,
  reconcileGoogleCalendarOAuth,
  updateCalendarConnectionSync,
  removeCalendarConnection,
  listCalendarRemoteCalendars,
  getCalendarRemoteCalendar,
  getCalendarRemoteCalendarByRemoteId,
  saveCalendarRemoteCalendar,
  setCalendarRemoteCalendarColor,
  syncCalendarRemoteCalendars,
  updateCalendarRemoteCalendarSync,
  removeCalendarRemoteCalendar,
  setCalendarRemoteCalendarSelected,
  getCalendarEventByRemote,
  syncCalendarRemoteEvents,
  setCalendarEventRemoteState,
  listCalendarSubscriptions,
  getCalendarSubscription,
  saveCalendarSubscription,
  updateCalendarSubscriptionSync,
  updateCalendarSubscriptionEventsPresentation,
  syncCalendarSubscriptionEvents,
  removeCalendarSubscription,
};
