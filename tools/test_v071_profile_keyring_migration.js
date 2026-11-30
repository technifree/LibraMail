'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProfileKeyring, accountKey, serviceKey, LEGACY_SERVICE } = require('../engine/lib/profile_keyring');
const { buildMigrationPlan } = require('../engine/lib/profile_keyring_migration');
const master = require('../engine/lib/master_password');
const credentials = require('../engine/lib/credential_store');
const caldav = require('../engine/lib/calendar_caldav_credentials');
// Production uses better-sqlite3. For explicit development-only standalone
// runs the test can use Node 22's real SQLite implementation instead.
const Database = process.env.LIBRAMAIL_TEST_NODE_SQLITE === '1'
  ? class { constructor(file, opts = {}) { return new (require('node:sqlite').DatabaseSync)(file, { readOnly: Boolean(opts.readonly) }); } }
  : require('../engine/node_modules/better-sqlite3');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm071-migration-'));
const values = new Map(); let reads = []; let writes = 0;
class Entry {
  constructor(service, key) { this.name = `${service}|${key}`; }
  getPassword() { reads.push(this.name); return values.get(this.name) ?? null; }
  setPassword(v) { writes++; values.set(this.name,v); }
  deletePassword() { writes++; return values.delete(this.name); }
}
const masterName = 'mailstore-master-key-v1';
const mk = serviceKey(masterName);
const google = serviceKey(credentials.CALENDAR_OAUTH_SERVICE_SECRET);
const client = serviceKey(credentials.CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET);
const dav = serviceKey(credentials.CALENDAR_CALDAV_SERVICE_SECRET);
const legacy = key => `${LEGACY_SERVICE}|${key}`;
const secret = crypto.randomBytes(32);
const uid = 'account-a';
const calId = 'c0d0a000-1234-4123-a123-123456789012';
const foreignId = 'c0d0a000-1234-4123-a123-123456789013';
const identity = { provider:'icloud', serverURL:'https://caldav.icloud.com/', username:'test@example.invalid' };
const binding = caldav.binding(identity);
function profile(name) {
  const dir = path.join(root,name); const data = path.join(dir,'data');
  fs.mkdirSync(path.join(data,'mailstore'),{recursive:true}); master.init(data);
  return { dir,data,ring:createProfileKeyring(dir,{Entry}), index:path.join(data,'index.db') };
}
function sql(file, fn) { const db = new Database(file); try { return fn(db); } finally { db.close(); } }
function makeStore(file, rows) {
  sql(file, db => {
    db.exec('CREATE TABLE raw_messages(message_id INTEGER PRIMARY KEY,iv BLOB,auth_tag BLOB,ciphertext BLOB,sha256 TEXT,size INTEGER,store_version INTEGER)');
    for (const row of rows) db.prepare('INSERT INTO raw_messages VALUES(?,?,?,?,?,?,?)').run(...row);
  });
}
function seal(text, account=uid) {
  const key = Buffer.from(crypto.hkdfSync('sha256',secret,Buffer.from('LibraMail-mailstore-v1'),Buffer.from(account),32));
  const iv=crypto.randomBytes(12); const c=crypto.createCipheriv('aes-256-gcm',key,iv);
  const cipher=Buffer.concat([c.update(text),c.final()]);
  return [iv,c.getAuthTag(),cipher,crypto.createHash('sha256').update(text).digest('hex'),Buffer.byteLength(text)];
}
function fixture(name) {
  const p=profile(name);
  fs.writeFileSync(path.join(p.data,'accounts.json'),JSON.stringify([{id:uid,credentials:{store:'system'}},{id:'account-empty',credentials:{store:'system'}}]));
  const row=seal('From: a@example.invalid\r\n\r\nmessage'); const snip=seal('snippet');
  sql(p.index, db=>{
    db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY,account_id TEXT,storage_kind TEXT,storage_ref TEXT,storage_sha256 TEXT,snippet TEXT); CREATE TABLE calendar_connections(provider TEXT,credential_key TEXT,email TEXT,caldav_server_url TEXT)');
    db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(1,uid,'encrypted','1',row[3],'enc1:'+snip.slice(0,3).map(b=>b.toString('base64')).join(':'));
    for (const entry of [['google','google:owned','test@example.invalid',''],['google','mock-google:local','',''],['icloud',calId,identity.username,identity.serverURL]]) db.prepare('INSERT INTO calendar_connections VALUES(?,?,?,?)').run(...entry);
  });
  makeStore(path.join(p.data,'mailstore',`${uid}.db`),[[1,...row,1],[2,...seal('unindexed'),1]]);
  makeStore(path.join(p.data,'mailstore','empty-orphan.db'),[]);
  return p;
}
const build=p=>buildMigrationPlan(p.dir,p.ring,{Database});
function sources() {
  values.clear();
  values.set(legacy(mk),secret.toString('base64'));
  values.set(legacy(accountKey(uid,'imap')),'fake-imap');
  values.set(legacy(accountKey('foreign','imap')),'foreign-pass');
  values.set(legacy(google),JSON.stringify({'google:owned':'token','google:foreign':'foreign-token','mock-google:local':'mock-token'}));
  values.set(legacy(client),JSON.stringify({'google:owned':'client-secret','google:foreign':'foreign-secret'}));
  values.set(legacy(dav),JSON.stringify({[calId]:{binding,password:'fake-dav'},[foreignId]:{binding,password:'foreign-dav'}}));
}
function rejected(p, regex) { const n=writes; assert.throws(()=>build(p),regex); assert.equal(writes,n); assert.equal(p.ring.isReady(),false); }
try {
  sources();
  const fresh=profile('fresh'); reads=[]; assert.deepEqual(build(fresh).plan,[]); assert(reads.every(name => name.startsWith(fresh.ring.scope.service+'|')));
  const p=fixture('existing'); const before=writes; const {plan,summary}=build(p);
  assert.deepEqual(summary,{messages:2,snippets:1,stores:2,unindexed:1,keyRequired:true,accounts:2,calendars:3});
  const item=k=>plan.find(i=>i.key===k);
  assert.equal(item(mk).value,secret.toString('base64'));
  assert.equal(item(accountKey(uid,'imap')).value,'fake-imap');
  assert(!item(accountKey('foreign','imap')));
  assert.deepEqual(JSON.parse(item(google).value),{'google:owned':'token'});
  assert.deepEqual(JSON.parse(item(client).value),{'google:owned':'client-secret'});
  assert.deepEqual(JSON.parse(item(dav).value),{[calId]:{binding,password:'fake-dav'}});
  assert.equal(writes,before); assert.equal(p.ring.isReady(),false);
  const wrong=fixture('wrong'); values.set(legacy(mk),crypto.randomBytes(32).toString('base64')); rejected(wrong,/authenticate|Unsupported state/i);
  values.delete(legacy(mk)); rejected(wrong,/Format de clé|Clé historique/); sources();
  const missing=fixture('missing'); sql(path.join(missing.data,'mailstore',`${uid}.db`),db=>db.exec('DELETE FROM raw_messages WHERE message_id=1')); rejected(missing,/absents/);
  const damaged=fixture('damaged'); sql(path.join(damaged.data,'mailstore',`${uid}.db`),db=>db.exec("UPDATE raw_messages SET sha256='wrong' WHERE message_id=1")); rejected(damaged,/Intégrité/);
  const badSnippet=fixture('snippet'); sql(badSnippet.index,db=>db.exec("UPDATE messages SET snippet='enc1:invalid:invalid:invalid'")); rejected(badSnippet,/Extrait chiffré invalide/);
  const badRef=fixture('bad-reference'); sql(badRef.index,db=>db.exec("UPDATE messages SET storage_ref='99'")); rejected(badRef,/Référence chiffrée invalide/);
  const orphan=fixture('orphan'); makeStore(path.join(orphan.data,'mailstore','unknown.db'),[[4,...seal('unknown'),1]]); rejected(orphan,/sans compte identifié/);
  const sidecar=fixture('sidecar'); fs.writeFileSync(path.join(sidecar.data,'mailstore','missing.db-wal'),'orphan'); rejected(sidecar,/incomplet/);
  const corrupt=fixture('corrupt'); fs.writeFileSync(path.join(corrupt.data,'mailstore','broken.db'),'invalid'); rejected(corrupt,/not a database|SQLite/i);
  const badCalendar=fixture('bad-calendar'); values.set(legacy(dav),JSON.stringify({[calId]:{binding:'0'.repeat(64),password:'fake'}})); rejected(badCalendar,/incompatible/); sources();
  const protectedProfile=fixture('protected'); master.enable('Test-master-071!');
  for(const name of [mk,google,client,dav]) values.set(legacy(name),master.protectSecret(values.get(legacy(name)),credentials.serviceSecretContext(name.slice(8))));
  master.lock(); rejected(protectedProfile,/verrouillé/); master.unlock('Test-master-071!');
  const protectedPlan=build(protectedProfile).plan;
  assert.equal(protectedPlan.find(i=>i.key===mk).value,values.get(legacy(mk)));
  assert.deepEqual(JSON.parse(master.unprotectSecret(protectedPlan.find(i=>i.key===google).value,credentials.serviceSecretContext(google.slice(8)))),{'google:owned':'token'});
  const pendingName=protectedProfile.ring.scope.service+'|'+google;
  const pendingValue=protectedPlan.find(i=>i.key===google).value;
  values.set(pendingName,pendingValue);
  assert.equal(build(protectedProfile).plan.find(i=>i.key===google).value,pendingValue);
  values.set(pendingName,master.protectSecret('{"google:owned":"different"}',credentials.serviceSecretContext(google.slice(8))));
  rejected(protectedProfile,/Conflit de reprise/);
  values.delete(pendingName);
  const foreign=fixture('foreign-vault'); rejected(foreign,/pas activé/); sources();
  const restore=fixture('restore'); fs.writeFileSync(path.join(restore.dir,'.libramail-restore-state.json'),'{}'); rejected(restore,/Restauration interrompue/);
  assert.equal(writes,0);
  // Exercise the A9b1 copy primitive only on the synthetic keyring.
  const completed=fixture('completed');
  const verified=build(completed);
  completed.ring.migrate(verified.plan,()=>true);
  assert.equal(completed.ring.readRaw(mk),secret.toString('base64'));
  assert.deepEqual(JSON.parse(completed.ring.readRaw(google)),{'google:owned':'token'});
  assert.equal(JSON.parse(values.get(legacy(google)))['google:foreign'],'foreign-token');
  assert.throws(()=>build(completed),/déjà initialisé/);
  console.log('[OK] LibraMail 0.7.1 A9b2a : vérification GCM/SHA, magasins hors index, filtrage des calendriers, coffre protégé, refus sûr sans écriture');
} finally { master.lock(); secret.fill(0); fs.rmSync(root,{recursive:true,force:true}); }
