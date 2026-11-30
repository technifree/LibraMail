'use strict';

// Read-only preflight for A9b2. The caller must hold the profile lock and
// keep all legacy runtimes stopped until the plan is committed. Never log
// or serialize the returned plan: it contains raw keyring values.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const credentials = require('./credential_store');
const master = require('./master_password');
const caldavCredentials = require('./calendar_caldav_credentials');
const { accountKey, serviceKey } = require('./profile_keyring');
const MASTER = 'mailstore-master-key-v1';
const REFRESH = credentials.CALENDAR_OAUTH_SERVICE_SECRET;
const CLIENT = credentials.CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET;
const CALDAV = credentials.CALENDAR_CALDAV_SERVICE_SECRET;
const fail = message => { throw new Error(message); };

function exists(file) {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function regular(file) {
  if (!fs.lstatSync(file).isFile()) fail('Fichier de profil non régulier');
}
function openReadOnly(Database, file, fn) {
  regular(file);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const checks = db.prepare('PRAGMA quick_check').all();
    if (checks.length !== 1 || checks[0].quick_check !== 'ok') fail('Intégrité SQLite invalide');
    return fn(db);
  } finally { db.close(); }
}
function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
function checkSidecars(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (exists(file + suffix)) {
      regular(file + suffix);
      if (!exists(file)) fail('Base locale incomplète');
    }
  }
}
function readAccounts(data) {
  const file = path.join(data, 'accounts.json');
  if (!exists(file)) return [];
  regular(file);
  let accounts;
  try { accounts = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { fail('Configuration des comptes illisible'); }
  if (!Array.isArray(accounts)) fail('Configuration des comptes invalide');
  const ids = new Set();
  for (const account of accounts) {
    if (!account || typeof account.id !== 'string' || !account.id || ids.has(account.id)) fail('Identifiant de compte invalide ou dupliqué');
    accountKey(account.id, 'imap');
    ids.add(account.id);
  }
  return accounts;
}
function storeName(id) { return `${id.replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown'}.db`; }
function strictKey(encoded) {
  if (typeof encoded !== 'string') fail('Clé historique absente');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    key.fill(0); fail('Format de clé historique invalide');
  }
  return key;
}
function decrypt(key, iv, tag, body) {
  if (!(iv instanceof Uint8Array) || iv.length !== 12 || !(tag instanceof Uint8Array) || tag.length !== 16 || !(body instanceof Uint8Array)) fail('Enregistrement chiffré invalide');
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(body), cipher.final()]);
}
function decode64(s) {
  const b = Buffer.from(s, 'base64');
  if (b.toString('base64') !== s) fail('Extrait chiffré invalide');
  return b;
}

// Index and every store are examined, including empty and unindexed stores.
// A nonempty orphan whose original account ID is unknown cannot be verified.
function inspectProfile(data, accounts, Database, getKey) {
  const known = new Map();
  const expected = new Map();
  const calendars = [];
  const result = { messages: 0, snippets: 0, stores: 0, unindexed: 0 };
  let secureTokens = false;
  let key = null;
  function register(id) {
    if (typeof id !== 'string' || !id) fail('Compte du magasin non identifié');
    const file = storeName(id);
    if (known.has(file) && known.get(file) !== id) fail('Collision de noms de magasins');
    known.set(file, id);
  }
  function useKey(id, fn) {
    if (!key) key = strictKey(getKey());
    const derived = Buffer.from(crypto.hkdfSync('sha256', key, Buffer.from('LibraMail-mailstore-v1'), Buffer.from(id), 32));
    try { return fn(derived); } finally { derived.fill(0); }
  }
  try {
    accounts.forEach(account => register(account.id));
    const index = path.join(data, 'index.db');
    checkSidecars(index);
    if (exists(index)) openReadOnly(Database, index, db => {
      if (hasTable(db, 'messages')) {
        const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map(row => row.name));
        if (!cols.has('id') || !cols.has('account_id')) fail('Index des messages invalide');
        const fields = ['storage_kind', 'storage_ref', 'storage_sha256', 'snippet'].map(name => cols.has(name) ? name : `NULL AS ${name}`);
        for (const row of db.prepare(`SELECT id, account_id, ${fields.join(',')} FROM messages`).iterate()) {
          register(row.account_id);
          if (row.storage_kind === 'encrypted') {
            if (!Number.isSafeInteger(row.id) || row.id <= 0 || String(row.storage_ref) !== String(row.id) || !/^[0-9a-f]{64}$/.test(row.storage_sha256 || '')) fail('Référence chiffrée invalide dans l’index');
            const file = storeName(row.account_id);
            if (!expected.has(file)) expected.set(file, new Map());
            expected.get(file).set(row.id, row.storage_sha256);
          }
          if (typeof row.snippet === 'string' && row.snippet.startsWith('enc1:')) {
            const parts = row.snippet.split(':');
            if (parts.length !== 4) fail('Extrait chiffré invalide');
            useKey(row.account_id, derived => {
              const plain = decrypt(derived, decode64(parts[1]), decode64(parts[2]), decode64(parts[3]));
              plain.fill(0);
            });
            result.snippets++;
          }
        }
      } else fail('Table des messages absente de l’index');
      if (hasTable(db, 'secure_body_tokens')) secureTokens = Boolean(db.prepare('SELECT 1 FROM secure_body_tokens LIMIT 1').get());
      if (hasTable(db, 'calendar_connections')) {
        const cols = new Set(db.prepare('PRAGMA table_info(calendar_connections)').all().map(row => row.name));
        const url = cols.has('caldav_server_url') ? 'caldav_server_url' : "'' AS caldav_server_url";
        for (const row of db.prepare(`SELECT provider, credential_key, email, ${url} FROM calendar_connections`).iterate()) {
          calendars.push(row);
        }
      }
    });
    const dir = path.join(data, 'mailstore');
    if (exists(dir)) {
      if (!fs.lstatSync(dir).isDirectory()) fail('Répertoire des magasins invalide');
      const files = fs.readdirSync(dir);
      for (const file of files) {
        const sidecar = file.match(/^(.*\.db)-(?:wal|shm|journal)$/i);
        if (sidecar && !files.includes(sidecar[1])) fail('Magasin local incomplet');
        if (!/\.db$/i.test(file)) continue;
        const full = path.join(dir, file);
        checkSidecars(full);
        openReadOnly(Database, full, db => {
          const pending = expected.get(file) || new Map();
          for (const row of db.prepare('SELECT * FROM raw_messages').iterate()) {
            if (!known.has(file)) fail('Magasin non vide sans compte identifié');
            if (row.store_version !== 1 || !Number.isSafeInteger(row.message_id) || row.message_id <= 0) fail('Format de magasin non pris en charge');
            useKey(known.get(file), derived => {
              const plain = decrypt(derived, row.iv, row.auth_tag, row.ciphertext);
              try {
                const hash = crypto.createHash('sha256').update(plain).digest('hex');
                if (hash !== row.sha256 || plain.length !== row.size || (pending.has(row.message_id) && pending.get(row.message_id) !== hash)) fail('Intégrité du message chiffré invalide');
              } finally { plain.fill(0); }
            });
            if (!pending.delete(row.message_id)) result.unindexed++;
            result.messages++;
          }
          if (pending.size) fail('Messages indexés absents du magasin');
          expected.delete(file);
          result.stores++;
        });
      }
    }
    if (expected.size) fail('Magasin de messages indexés absent');
    if (secureTokens && !key) fail('Index de recherche chiffré sans preuve de compatibilité de clé');
    return { ...result, calendars, keyRequired: Boolean(key) };
  } finally { if (key) key.fill(0); }
}

function calendarIds(rows) {
  const google = new Set(); const caldav = new Map();
  for (const row of rows) {
    const id = row.credential_key;
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{3,160}$/.test(id)) fail('Référence de calendrier invalide');
    if (row.provider === 'google' && !id.startsWith('mock-google:')) google.add(id);
    if (['caldav', 'icloud'].includes(row.provider)) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) fail('Référence CalDAV invalide');
      caldav.set(id, caldavCredentials.binding({ provider: row.provider, serverURL: row.caldav_server_url, username: row.email }));
    }
  }
  return { google, caldav };
}
function filterCalendar(name, plain, ids) {
  let bundle;
  if (name === REFRESH) bundle = credentials.parseCalendarOAuthRefreshBundle(plain);
  else if (name === CLIENT) bundle = credentials.parseCalendarOAuthClientSecretBundle(plain);
  else bundle = caldavCredentials.parse(plain);
  const keep = Object.create(null);
  for (const [id, value] of Object.entries(bundle)) {
    if (name === CALDAV) {
      if (!ids.caldav.has(id)) continue;
      if (value.binding !== ids.caldav.get(id)) fail('Identité ou secret CalDAV incompatible');
      keep[id] = value;
    } else if (ids.google.has(id)) keep[id] = value;
  }
  if (!Object.keys(keep).length) return null;
  return Object.keys(keep).length === Object.keys(bundle).length ? plain : JSON.stringify(keep);
}

function buildMigrationPlan(stateRoot, ring, { Database = null } = {}) {
  if (fs.realpathSync.native(path.resolve(stateRoot)) !== ring.scope.root) fail('Coffre et profil incompatibles');
  stateRoot = ring.scope.root;
  if (ring.isReady()) fail('Coffre de profil déjà initialisé');
  if (master.isLocked()) fail('LibraMail est verrouillé');
  if (exists(path.join(stateRoot, '.libramail-restore-state.json'))) fail('Restauration interrompue : migration du coffre suspendue');
  const data = path.join(stateRoot, 'data');
  if (!fs.lstatSync(data).isDirectory()) fail('Répertoire de données invalide');
  const accounts = readAccounts(data);
  const plan = [];
  const read = key => ring.inspectLegacy([key])[0].value;
  let keySource = null;
  const stats = inspectProfile(data, accounts, Database || require('better-sqlite3'), () => {
    keySource = read(serviceKey(MASTER));
    return credentials.decodeForStorage(keySource, credentials.serviceSecretContext(MASTER));
  });
  if (stats.keyRequired) plan.push({ key: serviceKey(MASTER), source: keySource, value: keySource });
  // No data proving key ownership: do not copy the shared mailstore key.
  for (const account of accounts) {
    if (account.credentials?.store !== 'system') continue;
    for (const kind of [String(account.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap', 'smtp', credentials.OAUTH_REFRESH_KIND]) {
      const key = accountKey(account.id, kind);
      const source = read(key);
      if (source !== null) credentials.decodeForStorage(source, credentials.accountSecretContext(account.id, kind));
      plan.push({ key, source, value: source });
    }
  }
  const ids = calendarIds(stats.calendars);
  for (const name of [REFRESH, CLIENT, CALDAV]) {
    if (name === CALDAV ? !ids.caldav.size : !ids.google.size) continue;
    const key = serviceKey(name);
    const source = read(key);
    let value = null;
    if (source !== null) {
      const context = credentials.serviceSecretContext(name);
      const plain = credentials.decodeForStorage(source, context);
      const filtered = filterCalendar(name, plain, ids);
      if (filtered === null) value = null;
      else if (filtered === plain) value = source;
      else {
        // AES-GCM uses a random nonce. A crash may leave an already copied
        // filtered bundle; reuse only a byte-for-byte identical plaintext
        // authenticated by this profile's vault, never overwrite a conflict.
        const pending = ring.inspectPending(key);
        if (pending !== null) {
          if (credentials.isProtectedValue(pending) !== master.isEnabled()
              || credentials.decodeForStorage(pending, context) !== filtered) {
            fail('Conflit de reprise du coffre de calendrier');
          }
          value = pending;
        } else value = credentials.encodeForStorage(filtered, context);
      }
    }
    plan.push({ key, source, value });
  }
  // Detect stale target entries not covered by this plan, e.g. a deleted
  // marker or a previous attempt with different account/calendar ownership.
  const planned = new Set(plan.map(item => item.key));
  const candidates = [MASTER, REFRESH, CLIENT, CALDAV].map(serviceKey);
  for (const account of accounts) {
    for (const kind of ['imap', 'pop3', 'smtp', credentials.OAUTH_REFRESH_KIND]) candidates.push(accountKey(account.id, kind));
  }
  for (const key of candidates) {
    if (!planned.has(key) && ring.inspectPending(key) !== null) fail('Secret de profil sans preuve de migration : intervention nécessaire');
  }
  const { calendars, ...summary } = stats;
  return { plan, summary: { ...summary, accounts: accounts.length, calendars: calendars.length } };
}
module.exports = { buildMigrationPlan, inspectProfile, readAccounts };
