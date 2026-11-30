'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const Database=process.env.LIBRAMAIL_TEST_NODE_SQLITE==='1'
  ? class {constructor(file,opts={}){return new (require('node:sqlite').DatabaseSync)(file,{readOnly:Boolean(opts.readonly)});}}
  : require('../engine/node_modules/better-sqlite3');
const Module=require('node:module');
const originalLoad=Module._load;
Module._load=function(request,...args){
  if(request==='better-sqlite3')return Database;
  if(request==='@napi-rs/keyring')throw new Error('Unexpected real keyring access');
  return originalLoad.call(this,request,...args);
};
const master=require('../engine/lib/master_password');
const credentials=require('../engine/lib/credential_store');
const {createProfileKeyring,accountKey,serviceKey,LEGACY_SERVICE}=require('../engine/lib/profile_keyring');
const {acquireProfileLock}=require('../engine/lib/profile_runtime');
const {applyRestoreTransaction}=require('../engine/lib/restore_transaction');
const {prepareSecretPlan}=require('../engine/lib/restore_secret_plan');
const caldav=require('../engine/lib/calendar_caldav_credentials');
// Use the same canonical root as the profile lock and keyring (Windows
// may return a short or differently cased path from os.tmpdir()).
const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lm071-restore-secrets-')));
const active=path.join(root,'data');
const values=new Map();let writes=0;
class Entry {
  constructor(service,key){assert.notEqual(service,LEGACY_SERVICE);this.key=service+'|'+key;}
  getPassword(){return values.get(this.key)??null;}
  setPassword(v){writes++;values.set(this.key,v);}
  deletePassword(){writes++;return values.delete(this.key);}
}
const oldPassword='active-master-password', archivedPassword='archive-master-password', recoveryPassword='recovery-password';
const mailKey=crypto.randomBytes(32);
const MASTER=serviceKey('mailstore-master-key-v1');
const REFRESH=credentials.CALENDAR_OAUTH_SERVICE_SECRET, CLIENT=credentials.CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET, CALDAV=credentials.CALENDAR_CALDAV_SERVICE_SECRET;
const google='google-123', changed='google-456', calID='11111111-1111-4111-8111-111111111111';
const cal={provider:'caldav',serverURL:'https://example.invalid/calendar/',username:'calendar@example.invalid'};
const baseAccount=id=>({id,email:id+'@example.invalid',receiveProtocol:'imap',credentials:{store:'system'},imap:{host:'imap.example.invalid',port:993,secure:true,user:id+'@example.invalid'},smtp:{host:'smtp.example.invalid',port:465,secure:true,user:id+'@example.invalid'}});
const json=(f,v)=>fs.writeFileSync(f,JSON.stringify(v));
function fixture(dir,accounts,changedClient='client2'){
  fs.mkdirSync(dir,{recursive:true});json(path.join(dir,'accounts.json'),accounts);json(path.join(dir,'config.json'),{});
  const db=new Database(path.join(dir,'index.db'));
  try {
    db.exec('CREATE TABLE messages(id INTEGER PRIMARY KEY,account_id TEXT,folder TEXT,uid INTEGER); CREATE TABLE calendar_connections(provider TEXT,credential_key TEXT,email TEXT,oauth_client_id TEXT,caldav_server_url TEXT)');
    const insert=db.prepare('INSERT INTO calendar_connections VALUES(?,?,?,?,?)');
    insert.run('google',google,'g@example.invalid','client1','');insert.run('google',changed,'g@example.invalid',changedClient,'');
    insert.run(cal.provider,calID,cal.username,'',cal.serverURL);
  }finally{db.close();}
}
function envelope(){
  const salt=crypto.randomBytes(16),iv=crypto.randomBytes(12),wrap=crypto.scryptSync(recoveryPassword,salt,32,{N:1<<15,r:8,p:1,maxmem:64*1024*1024});
  try{const c=crypto.createCipheriv('aes-256-gcm',wrap,iv);const body=Buffer.concat([c.update(mailKey),c.final()]);return {format:'LibraMail-mailstore-key',version:1,salt:salt.toString('base64'),iv:iv.toString('base64'),authTag:c.getAuthTag().toString('base64'),ciphertext:body.toString('base64')};}finally{wrap.fill(0);}
}
function addEncryptedMessage(dir){
  const id='same', text=Buffer.from('From: sender@example.invalid\r\n\r\nMessage de test');
  const derived=Buffer.from(crypto.hkdfSync('sha256',mailKey,Buffer.from('LibraMail-mailstore-v1'),Buffer.from(id),32));
  const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',derived,iv);
  const body=Buffer.concat([cipher.update(text),cipher.final()]);derived.fill(0);
  const hash=crypto.createHash('sha256').update(text).digest('hex');
  const index=new Database(path.join(dir,'index.db'));
  try{
    index.exec('ALTER TABLE messages ADD COLUMN storage_kind TEXT; ALTER TABLE messages ADD COLUMN storage_ref TEXT; ALTER TABLE messages ADD COLUMN storage_sha256 TEXT');
    index.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(1,id,'INBOX',1,'encrypted','1',hash);
  }finally{index.close();}
  fs.mkdirSync(path.join(dir,'mailstore'));
  const store=new Database(path.join(dir,'mailstore',id+'.db'));
  try{
    store.exec('CREATE TABLE raw_messages(message_id INTEGER PRIMARY KEY,iv BLOB,auth_tag BLOB,ciphertext BLOB,sha256 TEXT,size INTEGER,store_version INTEGER)');
    store.prepare('INSERT INTO raw_messages VALUES(?,?,?,?,?,?,?)').run(1,iv,cipher.getAuthTag(),body,hash,text.length,1);
  }finally{store.close();}
}
function stage(protectedArchive){
  const stagingRoot=fs.mkdtempSync(path.join(root,'.libramail-restore-')),dataDir=path.join(stagingRoot,'data');
  const a=baseAccount('same');a.imap.pass='archive-password-must-not-be-used';
  const b=baseAccount('changed');b.smtp.host='other.example.invalid';
  fixture(dataDir,[a,b,baseAccount('new')],'different-client');
  addEncryptedMessage(dataDir);
  if(protectedArchive)fs.copyFileSync(path.join(root,'archive-security','security.json'),path.join(dataDir,'security.json'));
  return {stagingRoot,dataDir,manifest:{mailStoreEncryption:{enabled:true,keyEnvelope:envelope()}}};
}
let lock;
try{
  const archiveSecurity=path.join(root,'archive-security');fs.mkdirSync(archiveSecurity);master.init(archiveSecurity);master.enable(archivedPassword);const archiveMeta=master.inspectMetadata(archiveSecurity);
  fixture(active,[baseAccount('same'),baseAccount('changed'),baseAccount('removed')]);master.init(active);master.enable(oldPassword);const oldMeta=master.inspectMetadata(active);
  lock=acquireProfileLock(root);const ring=createProfileKeyring(root,{Entry});ring.migrate([],()=>true);
  const put=(key,value,context)=>ring.writeRaw(key,master.protectSecret(value,context));
  for(const id of ['same','changed','removed','new'])for(const kind of ['imap','smtp'])put(accountKey(id,kind),id+'-'+kind,credentials.accountSecretContext(id,kind));
  put(MASTER,'incompatible-current-key',credentials.serviceSecretContext('mailstore-master-key-v1'));
  for(const name of [REFRESH,CLIENT])put(serviceKey(name),JSON.stringify({[google]:'valid',[changed]:'not-compatible'}),credentials.serviceSecretContext(name));
  put(serviceKey(CALDAV),JSON.stringify({[calID]:{binding:caldav.binding(cal),password:'caldav-pass'}}),credentials.serviceSecretContext(CALDAV));
  const snapshot=new Map(values), beforeWrites=writes;
  const opts={recoveryPassword,archivedMasterPassword:archivedPassword,currentMasterPassword:oldPassword,Database};
  const a=stage(true);
  assert.equal(root,ring.scope.root);
  assert.throws(()=>prepareSecretPlan(lock,ring,{...a,dataDir:active},opts),/hors profil/);
  assert.throws(()=>prepareSecretPlan(lock,ring,a,{...opts,archivedMasterPassword:'incorrect-password'}),/incorrect/);
  assert.throws(()=>prepareSecretPlan(lock,ring,a,{...opts,recoveryPassword:'incorrect-password'}),/incorrect/);
  assert.throws(()=>prepareSecretPlan(lock,ring,a,{...opts,currentMasterPassword:'incorrect-password'}),/confirmation/);
  assert.deepEqual(values,snapshot);assert.equal(writes,beforeWrites);
  const wrong=stage(true);const wrongKey=crypto.randomBytes(32);const saved=Buffer.from(mailKey);wrongKey.copy(mailKey);wrong.manifest.mailStoreEncryption.keyEnvelope=envelope();saved.copy(mailKey);wrongKey.fill(0);saved.fill(0);
  assert.throws(()=>prepareSecretPlan(lock,ring,wrong,opts));assert.deepEqual(values,snapshot);
  const plan=prepareSecretPlan(lock,ring,a,opts);
  assert.deepEqual(values,snapshot);assert.equal(writes,beforeWrites);
  assert.deepEqual(master.inspectMetadata(active),oldMeta);assert.equal(master.status().locked,false);
  assert.equal(master.unprotectSecret(ring.readRaw(accountKey('same','imap')),credentials.accountSecretContext('same','imap')),'same-imap');
  assert.equal(plan.summary.retainedAccountSecrets,2);assert.equal(plan.summary.resetAccountSecrets,6);assert.equal(plan.summary.retainedCalendarSecrets,3);assert.equal(plan.summary.resetCalendarSecrets,2);
  assert(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(a.dataDir,'accounts.json')))).includes('archive-password'));
  const codec=master.openMetadataCodec(archiveMeta,archivedPassword);
  const change=k=>plan.changes.find(x=>x.key===k).value;
  assert.equal(codec.decode(change(MASTER),credentials.serviceSecretContext('mailstore-master-key-v1')),mailKey.toString('base64'));
  assert.equal(codec.decode(change(accountKey('same','imap')),credentials.accountSecretContext('same','imap')),'same-imap');
  assert.equal(change(accountKey('changed','imap')),null);assert.equal(change(accountKey('new','smtp')),null);
  assert.deepEqual(JSON.parse(codec.decode(change(serviceKey(REFRESH)),credentials.serviceSecretContext(REFRESH))),{[google]:'valid'});codec.close();
  assert.throws(()=>codec.encode('x','y'),/fermé/);
  const b=stage(false);const preserved=prepareSecretPlan(lock,ring,b,opts);assert(preserved.summary.preservedCurrentProtection);assert.deepEqual(master.inspectMetadata(b.dataDir),oldMeta);assert.deepEqual(values,snapshot);
  // Refused final check restores both the directory and all original raw secrets.
  assert.throws(()=>applyRestoreTransaction(lock,ring,b,preserved.changes,{verify:()=>false}),/profil précédent préservé/);
  assert.deepEqual(values,snapshot);assert.deepEqual(master.inspectMetadata(active),oldMeta);
  assert(!fs.existsSync(path.join(root,'.libramail-restore-state.json')));
  // An inaccessible account credential requires explicit permission; no
  // changes to the active ring or cached vault occur during planning.
  const bad=accountKey('same','smtp');ring.writeRaw(bad,'vault1:broken');const c=stage(true);
  assert.throws(()=>prepareSecretPlan(lock,ring,c,opts),/confirmation/);
  const reset=prepareSecretPlan(lock,ring,c,{...opts,allowCredentialReset:true});assert.equal(reset.summary.inaccessibleSecrets,1);assert.equal(reset.changes.find(x=>x.key===accountKey('same','imap')).value,null);
  ring.writeRaw(bad,snapshot.get(ring.scope.service+'|'+bad));
  // A stale plan cannot overwrite secrets changed after preparation.
  ring.writeRaw(bad,'new-raw-value');
  assert.throws(()=>applyRestoreTransaction(lock,ring,a,plan.changes,{verify:plan.verify}),/a changé depuis/);
  assert.equal(ring.readRaw(bad),'new-raw-value');assert.deepEqual(master.inspectMetadata(active),oldMeta);
  assert(!fs.existsSync(path.join(root,'.libramail-restore-state.json')));
  ring.writeRaw(bad,snapshot.get(ring.scope.service+'|'+bad));
  // Full transaction with restored key encoded for a different vault.
  assert.deepEqual(applyRestoreTransaction(lock,ring,a,plan.changes,{verify:plan.verify}),{restored:true});
  assert.deepEqual(master.inspectMetadata(active),archiveMeta);assert.equal(master.status().locked,false); // cached old state not touched by planner
  master.init(active);assert(master.isLocked());master.unlock(archivedPassword);
  assert.equal(master.unprotectSecret(ring.readRaw(MASTER),credentials.serviceSecretContext('mailstore-master-key-v1')),mailKey.toString('base64'));
  assert.equal(master.unprotectSecret(ring.readRaw(accountKey('same','imap')),credentials.accountSecretContext('same','imap')),'same-imap');
  assert.equal(ring.readRaw(accountKey('changed','smtp')),null);
  console.log('[OK] LibraMail 0.7.1 A9c3a : coffre cible indépendant, clé récupérée, identités exactes, protection conservée et transaction');
}finally{master.lock();mailKey.fill(0);if(lock)lock.release();fs.rmSync(root,{recursive:true,force:true});}
