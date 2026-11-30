'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const entries = new Map();
let failWrite = '', failRead = '', writes = 0;
class Entry {
  constructor(service, name) { this.key = `${service}:${name}`; }
  getPassword() { if (this.key === failRead) throw Error('Read failed'); return entries.get(this.key) ?? null; }
  setPassword(value) { writes++; if (this.key === failWrite) { failWrite = ''; throw Error('Write failed'); } entries.set(this.key, value); }
  deletePassword() { writes++; return entries.delete(this.key); }
}
const originalLoad = Module._load;
Module._load = function(request, ...args) {
  if (request === '@napi-rs/keyring') return { Entry };
  return originalLoad.call(this, request, ...args);
};
const master = require('../engine/lib/master_password');
const credentials = require('../engine/lib/credential_store');
const mail = require('../engine/lib/mail_store');
const Database = require('../engine/node_modules/better-sqlite3');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm071-guards-'));
const keyName = `LibraMail:service:${mail.MASTER_SECRET}`;
const incoming = 'LibraMail:account:test:imap';
const smtp = 'LibraMail:account:test:smtp';
const pop = 'LibraMail:account:test:pop3';
const profile = name => { const dir = path.join(root, name); fs.mkdirSync(dir); return dir; };
function makeDb(file, sql) { const db = new Database(file); try { db.exec(sql); } finally { db.close(); } }
function rejectMissingKey(dir) {
  entries.delete(keyName);
  const before = writes;
  assert.equal(mail.init(dir).available, false);
  assert.equal(entries.has(keyName), false);
  assert.throws(() => mail.protectSnippet('test', 'body'), /indisponible/i);
  assert.equal(writes, before);
  mail.close();
}
try {
  master.init(root);
  // Fresh profile can generate a key; an existing key is preserved.
  const fresh = profile('fresh');
  assert.equal(mail.init(fresh).available, true);
  const key = entries.get(keyName);
  assert.equal(Buffer.from(key, 'base64').length, 32);
  mail.close();
  assert.equal(mail.init(fresh).available, true);
  assert.equal(entries.get(keyName), key);
  mail.close();
  // Missing key + encrypted index, including snippets only.
  for (const [name, values] of [['indexed', "'encrypted',''"], ['snippet', "'eml','enc1:test'"]]) {
    const dir = profile(name);
    makeDb(path.join(dir, 'index.db'), `CREATE TABLE messages(storage_kind TEXT,snippet TEXT); INSERT INTO messages VALUES(${values})`);
    rejectMissingKey(dir);
  }
  // A nonempty orphaned store still prevents generation.
  const orphan = profile('orphan'); fs.mkdirSync(path.join(orphan, 'mailstore'));
  makeDb(path.join(orphan, 'mailstore', 'orphan.db'), 'CREATE TABLE raw_messages(message_id INTEGER); INSERT INTO raw_messages VALUES(1)');
  rejectMissingKey(orphan);
  const broken = profile('broken'); fs.mkdirSync(path.join(broken, 'mailstore'));
  fs.writeFileSync(path.join(broken, 'mailstore', 'orphan.db'), 'not sqlite');
  rejectMissingKey(broken);
  const sidecar = profile('sidecar'); fs.mkdirSync(path.join(sidecar, 'mailstore'));
  fs.writeFileSync(path.join(sidecar, 'mailstore', 'missing.db-wal'), 'orphan');
  rejectMissingKey(sidecar);
  const empty = profile('empty'); fs.mkdirSync(path.join(empty, 'mailstore'));
  makeDb(path.join(empty, 'mailstore', 'empty.db'), 'CREATE TABLE raw_messages(message_id INTEGER)');
  assert.equal(mail.init(empty).available, true);
  mail.close();
  // Preserve inaccessible old ciphertext on a failed second write.
  entries.set(incoming, 'vault1:old-imap'); entries.set(smtp, 'vault1:old-smtp'); entries.set(pop, 'old-pop');
  failWrite = smtp;
  assert.throws(() => credentials.storeIncoming('test', 'imap', 'new-imap', 'new-smtp'), /Write failed/);
  assert.equal(entries.get(incoming), 'vault1:old-imap');
  assert.equal(entries.get(smtp), 'vault1:old-smtp');
  assert.equal(entries.get(pop), 'old-pop');
  // A keyring read failure is not an absent password; no mutation is allowed.
  failRead = smtp; const before = writes;
  assert.throws(() => credentials.storeIncoming('test', 'imap', 'new-imap', 'new-smtp'), /Read failed/);
  assert.equal(writes, before); failRead = '';
  credentials.storeIncoming('test', 'imap', 'new-imap', 'new-smtp');
  assert.equal(entries.get(incoming), 'new-imap'); assert.equal(entries.get(smtp), 'new-smtp'); assert.equal(entries.has(pop), false);
  // A foreign vault1 secret must be rejected before protecting plain secrets.
  master.enable('Test-master-071!');
  entries.set(smtp, 'vault1:foreign'); const beforeProtect = writes;
  assert.throws(() => credentials.ensureProtectedSecrets(['test']));
  assert.equal(writes, beforeProtect); assert.equal(entries.get(incoming), 'new-imap');
  console.log('[OK] LibraMail 0.7.1 A9a : garde-fous de clé, magasins orphelins et rollback brut des identifiants');
} finally {
  mail.close(); master.lock(); Module._load = originalLoad;
  fs.rmSync(root, { recursive: true, force: true });
}
