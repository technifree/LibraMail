'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const oldLoad = Module._load;
// The production test uses better-sqlite3. The explicit local adapter uses
// actual SQLite in Node 22; the keyring is forbidden in both cases.
const Database = process.env.LIBRAMAIL_TEST_NODE_SQLITE === '1'
  ? class { constructor(file, opts = {}) { return new (require('node:sqlite').DatabaseSync)(file, { readOnly: Boolean(opts.readonly) }); } }
  : require('../engine/node_modules/better-sqlite3');
Module._load = function(request, ...args) {
  if (request === '@napi-rs/keyring') throw new Error('Unexpected keyring access');
  if (request === 'better-sqlite3') return Database;
  return oldLoad.call(this, request, ...args);
};
const backup = require('../engine/lib/backup');
const master = require('../engine/lib/master_password');
const { prepareRestore } = require('../engine/lib/restore_preflight');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm071-restore-preflight-'));
const profile = path.join(root,'profile');
const active = path.join(profile,'data');
const fixture = path.join(root,'fixture');
const data = path.join(fixture,'data');
const secret = crypto.randomBytes(32);
const password = 'backup-test-password';
const uid = 'test-account';
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
function sql(file, fn) { const db = new Database(file); try { return fn(db); } finally { db.close(); } }
function envelope(key) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const wrap = crypto.scryptSync(password,salt,32,{N:1<<15,r:8,p:1,maxmem:64*1024*1024});
  try {
    const c = crypto.createCipheriv('aes-256-gcm',wrap,iv);
    const ciphertext = Buffer.concat([c.update(key),c.final()]);
    return {format:'LibraMail-mailstore-key',version:1,kdf:'scrypt',salt:salt.toString('base64'),iv:iv.toString('base64'),authTag:c.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')};
  } finally { wrap.fill(0); }
}
function seal(text) {
  const key = Buffer.from(crypto.hkdfSync('sha256',secret,Buffer.from('LibraMail-mailstore-v1'),Buffer.from(uid),32));
  const iv=crypto.randomBytes(12), c=crypto.createCipheriv('aes-256-gcm',key,iv);
  try { const cipher=Buffer.concat([c.update(text),c.final()]); return [iv,c.getAuthTag(),cipher,crypto.createHash('sha256').update(text).digest('hex'),Buffer.byteLength(text)]; }
  finally { key.fill(0); }
}
const manifest = { format:'libramail-backup',formatVersion:2,includesCredentials:false,mailStoreEncryption:{enabled:true,keyEnvelope:envelope(secret)} };
function makeStore(file, rows) {
  sql(file, db=>{
    db.exec('CREATE TABLE raw_messages(message_id INTEGER PRIMARY KEY,iv BLOB,auth_tag BLOB,ciphertext BLOB,sha256 TEXT,size INTEGER,store_version INTEGER)');
    for (const row of rows) db.prepare('INSERT INTO raw_messages VALUES(?,?,?,?,?,?,?)').run(...row);
  });
}
function fixtureSetup() {
  fs.rmSync(fixture,{recursive:true,force:true});
  fs.mkdirSync(path.join(data,'mailstore'),{recursive:true});
  json(path.join(data,'accounts.json'),[{id:uid,credentials:{store:'system'}}]);
  json(path.join(data,'config.json'),{});
  const row=seal('From: a@example.invalid\r\n\r\nBody'); const snippet=seal('snippet');
  sql(path.join(data,'index.db'),db=>{
    db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY,account_id TEXT,folder TEXT,uid INTEGER,storage_kind TEXT,storage_ref TEXT,storage_sha256 TEXT,snippet TEXT,eml_path TEXT)');
    db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)').run(1,uid,'INBOX',1,'encrypted','1',row[3],'enc1:'+snippet.slice(0,3).map(b=>b.toString('base64')).join(':'),'');
  });
  makeStore(path.join(data,'mailstore',uid+'.db'),[[1,...row,1],[2,...seal('unindexed'),1]]);
  makeStore(path.join(data,'mailstore','empty-orphan.db'),[]);
}
function entries(dir, prefix='') {
  return fs.readdirSync(dir,{withFileTypes:true}).flatMap(item=>{
    const full=path.join(dir,item.name), name=prefix+item.name;
    return item.isDirectory()?entries(full,name+'/'):[{name,path:full}];
  });
}
let n=0;
async function zip(m=manifest, extra=[]) {
  json(path.join(fixture,'manifest.json'),m);
  const target=path.join(root,`archive-${++n}.zip`);
  await backup.createZip(target,[...entries(fixture),...extra]);
  return target;
}
function checkActive() {
  assert.equal(fs.readFileSync(path.join(active,'sentinel'),'utf8'),'original');
  assert.deepEqual(master.status(),{enabled:true,locked:false,format:master.FORMAT,version:master.VERSION});
  assert.equal(master.unprotectSecret(protectedValue,'test'),'original-secret');
  assert.deepEqual(fs.readdirSync(profile),['data']);
}
let protectedValue;
async function rejected(archive, pattern, pass=password) {
  await assert.rejects(prepareRestore(archive,profile,{password:pass,Database}),pattern);
  checkActive();
}
(async()=>{
  try {
    fs.mkdirSync(active,{recursive:true}); fs.writeFileSync(path.join(active,'sentinel'),'original');
    master.init(active); master.enable('active-master-password'); protectedValue=master.protectSecret('original-secret','test');
    fixtureSetup(); fs.copyFileSync(path.join(active,'security.json'),path.join(data,'security.json'));
    let archive=await zip();
    // A caller may use an alias (including a Windows junction); staging
    // must use the exact same native path as the isolated keyring.
    const alias=path.join(root,'profile-alias');
    fs.symlinkSync(profile,alias,process.platform==='win32'?'junction':'dir');
    const result=await prepareRestore(archive,alias,{password,Database});
    assert.equal(path.dirname(result.stagingRoot),fs.realpathSync.native(profile));
    assert.equal(result.stagingRoot,fs.realpathSync.native(result.stagingRoot));
    assert.equal(result.dataDir,path.join(result.stagingRoot,'data'));
    assert.equal(result.dataDir,fs.realpathSync.native(result.dataDir));
    fs.unlinkSync(alias);
    assert.deepEqual(result.summary,{messages:2,snippets:1,stores:2,unindexed:1,keyRequired:true,accounts:1,calendars:0,masterPassword:true});
    assert(!Object.hasOwn(result,'key')); assert(!fs.existsSync(path.join(result.stagingRoot,'source.zip')));
    fs.rmSync(result.stagingRoot,{recursive:true}); checkActive();
    await rejected(archive,/incorrect|endommag/i,'wrong-password');
    await rejected(await zip({...manifest,mailStoreEncryption:{enabled:true,keyEnvelope:envelope(crypto.randomBytes(32))}}),/authenticat|unsupported state/i);
    await rejected(await zip({...manifest,mailStoreEncryption:{enabled:false}}),/Clé de récupération absente/);
    fixtureSetup(); sql(path.join(data,'mailstore',uid+'.db'),db=>db.exec("UPDATE raw_messages SET sha256='wrong' WHERE message_id=2"));
    await rejected(await zip(),/Intégrité du message/);
    fixtureSetup(); makeStore(path.join(data,'mailstore','unknown.db'),[[1,...seal('unknown'),1]]);
    await rejected(await zip(),/Magasin non vide/);
    fixtureSetup(); fs.writeFileSync(path.join(data,'security.json'),'{bad');
    await rejected(await zip(),/Configuration du mot de passe principal illisible/);
    fixtureSetup(); await rejected(await zip(manifest,[{name:'data/ACCOUNTS.json',path:path.join(data,'accounts.json')}]),/dupliqué/);
    fs.writeFileSync(path.join(data,'mailstore','unused.db-wal'),'sidecar');
    await rejected(await zip(),/fichiers SQLite annexes/);
    // Legacy format 1: a path into the live profile is not archive coverage.
    fixtureSetup(); fs.rmSync(path.join(data,'mailstore'),{recursive:true});
    sql(path.join(data,'index.db'),db=>{db.exec('DELETE FROM messages'); db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?)').run(1,uid,'INBOX',1,'eml','','','',path.join(active,'sentinel'));});
    const old={format:'libramail-backup',formatVersion:1};
    await rejected(await zip(old),/EML absent/);
    const eml=path.join(data,'mail',uid,'INBOX','1.eml'); fs.mkdirSync(path.dirname(eml),{recursive:true}); fs.writeFileSync(eml,'From: test@example.invalid\r\n\r\nLegacy');
    const legacy=await prepareRestore(await zip(old),profile,{Database});
    assert.equal(legacy.summary.keyRequired,false); fs.rmSync(legacy.stagingRoot,{recursive:true}); checkActive();
    const internal=path.join(active,'backup.zip'); fs.copyFileSync(archive,internal);
    await assert.rejects(prepareRestore(internal,profile,{password,Database}),/en dehors/); fs.unlinkSync(internal); checkActive();
    console.log('[OK] LibraMail 0.7.1 A9c1 : prévalidation ZIP, GCM/SHA, EML historique, sécurité et profil actif intact');
  } finally { master.lock(); secret.fill(0); Module._load=oldLoad; fs.rmSync(root,{recursive:true,force:true}); }
})().catch(error=>{console.error(error);process.exitCode=1;});
