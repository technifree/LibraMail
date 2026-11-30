'use strict';

// A9c3a: prepare the raw changes consumed by restore_transaction. This module
// never writes to the active profile/keyring and never changes master.init().
// The plan contains secrets; keep it private in memory, not in RPC/logs.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const master = require('./master_password');
const credentials = require('./credential_store');
const caldav = require('./calendar_caldav_credentials');
const mailStore = require('./mail_store');
const atomic = require('./atomic_file');
const { accountKey, serviceKey } = require('./profile_keyring');
const { inspectProfile, readAccounts } = require('./profile_keyring_migration');
const KINDS = ['imap', 'pop3', 'smtp', credentials.OAUTH_REFRESH_KIND];
const SERVICES = [credentials.CALENDAR_OAUTH_SERVICE_SECRET, credentials.CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET, credentials.CALENDAR_CALDAV_SERVICE_SECRET];
const MASTER = serviceKey(mailStore.MASTER_SECRET);

function protocol(a) { return String(a.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap'; }
function cleanAccount(a) {
  const result = credentials.serialize({ ...a, credentials: { store: 'system', version: 2, incoming: protocol(a), smtp: true } });
  // No password from an archive is ever accepted, even for an old format.
  for (const kind of ['imap','pop3','smtp']) if (result[kind]) delete result[kind].pass;
  return result;
}
function identity(a) {
  const kind = protocol(a);
  const incoming = a[kind], smtp = a.smtp;
  if (!incoming || !smtp || typeof a.email !== 'string' || !a.email || !incoming.host || !smtp.host) return null;
  // Compare the entire transport config apart from passwords. Strict
  // comparison deliberately prefers reauthentication to using a password
  // against a changed server, account, port, user, TLS or OAuth config.
  const copy = cleanAccount(a);
  return { email: a.email, kind, imap: copy.imap || null, pop3: copy.pop3 || null, smtp: copy.smtp, authentication: copy.authentication || null, oauth2: copy.oauth2 || null };
}
function sameAccount(a,b) {
  if (!a || !b || a.credentials?.store !== 'system') return false;
  const x = identity(a), y = identity(b);
  return x !== null && y !== null && isDeepStrictEqual(x,y);
}
function calendarIdentities(data, Database) {
  const file = path.join(data,'index.db');
  if (!fs.existsSync(file)) return new Map();
  if (!fs.lstatSync(file).isFile()) throw new Error('Index de calendrier non régulier');
  const db = new Database(file,{readonly:true,fileMustExist:true});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calendar_connections'").get()) return new Map();
    const cols = new Set(db.prepare('PRAGMA table_info(calendar_connections)').all().map(row=>row.name));
    const client = cols.has('oauth_client_id') ? 'oauth_client_id' : "'' AS oauth_client_id";
    const url = cols.has('caldav_server_url') ? 'caldav_server_url' : "'' AS caldav_server_url";
    const result = new Map();
    for (const row of db.prepare(`SELECT credential_key,provider,email,${client},${url} FROM calendar_connections`).iterate()) {
      const id = row.credential_key;
      if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{3,160}$/.test(id) || result.has(id)) throw new Error('Identité de calendrier invalide ou dupliquée');
      if (row.provider === 'google' && !id.startsWith('mock-google:') && row.email && row.oauth_client_id) {
        result.set(id,{provider:'google',email:row.email,client:row.oauth_client_id});
      } else if (['caldav','icloud'].includes(row.provider)) {
        result.set(id,{provider:row.provider,binding:caldav.binding({provider:row.provider,serverURL:row.caldav_server_url,username:row.email})});
      } else result.set(id,null);
    }
    return result;
  } finally { db.close(); }
}
function filterBundle(name, plain, current, restored) {
  const isCal = name === SERVICES[2];
  const bundle = isCal ? caldav.parse(plain) : name === SERVICES[0] ? credentials.parseCalendarOAuthRefreshBundle(plain) : credentials.parseCalendarOAuthClientSecretBundle(plain);
  const kept = Object.create(null);
  for (const [id,value] of Object.entries(bundle)) {
    const a=current.get(id), b=restored.get(id);
    if (!a || !b || !isDeepStrictEqual(a,b)) continue;
    if (isCal ? a.provider === 'google' || value.binding !== a.binding : a.provider !== 'google') continue;
    kept[id]=value;
  }
  return { plain:Object.keys(kept).length ? JSON.stringify(kept) : null, kept:Object.keys(kept).length, removed:Object.keys(bundle).length-Object.keys(kept).length };
}
function prepareSecretPlan(lock, ring, staged, { recoveryPassword='', archivedMasterPassword='', currentMasterPassword='', allowCredentialReset=false, Database=null } = {}) {
  lock.assertHeld();
  if (!ring.isReady() || lock.scope.root !== ring.scope.root || lock.scope.service !== ring.scope.service) throw new Error('Coffre de restauration non initialisé ou incompatible');
  const root=ring.scope.root, active=path.join(root,'data');
  if (!staged || !/^\.libramail-restore-[A-Za-z0-9_-]+$/.test(path.basename(staged.stagingRoot||'')) ||
      staged.stagingRoot !== path.join(root,path.basename(staged.stagingRoot)) || staged.dataDir !== path.join(staged.stagingRoot,'data') ||
      fs.realpathSync.native(staged.dataDir) !== staged.dataDir || fs.realpathSync.native(active) !== active) throw new Error('Préparation de restauration hors profil');
  const DB=Database||require('better-sqlite3');
  const currentAccounts=readAccounts(active), restoredAccounts=readAccounts(staged.dataDir);
  const currentMeta=master.inspectMetadata(active), archivedMeta=master.inspectMetadata(staged.dataDir);
  // An old unprotected archive must not silently disable the current vault.
  const targetMeta=archivedMeta||currentMeta;
  const targetPassword=archivedMeta ? archivedMasterPassword : currentMasterPassword;
  const codec=master.openMetadataCodec(targetMeta,targetPassword);
  let key=null, currentCodec=null, currentCodecFailed=false;
  const changes=[], summary={ retainedAccountSecrets:0, resetAccountSecrets:0, retainedCalendarSecrets:0, resetCalendarSecrets:0, inaccessibleSecrets:0, masterPassword:Boolean(targetMeta), preservedCurrentProtection:Boolean(currentMeta&&!archivedMeta) };
  function decode(raw,context) {
    try {
      if(currentCodecFailed) throw new Error('Contexte actuel inaccessible');
      if (!currentCodec) {
        try { currentCodec=master.openMetadataCodec(currentMeta,currentMasterPassword); }
        catch(error) { currentCodecFailed=true; throw error; }
      }
      return currentCodec.decode(raw,context);
    }
    catch (error) {
      if (!allowCredentialReset) throw new Error('Secret actuel inaccessible : confirmation de réinitialisation nécessaire');
      summary.inaccessibleSecrets++; return null;
    }
  }
  try {
    const encryption=staged.manifest?.mailStoreEncryption||{};
    if (encryption.enabled||encryption.keyEnvelope) {
      if (!encryption.keyEnvelope) throw new Error('Clé de récupération absente');
      key=mailStore.unwrapKeyEnvelope(encryption.keyEnvelope,recoveryPassword);
    }
    const check=inspectProfile(staged.dataDir,restoredAccounts,DB,()=>{ if(!key) throw new Error('Clé de récupération absente'); return key.toString('base64'); });
    const previousMaster=ring.readRaw(MASTER); // raw only, never decrypt the old mail key
    changes.push({key:MASTER,expected:previousMaster,value:key?codec.encode(key.toString('base64'),credentials.serviceSecretContext(mailStore.MASTER_SECRET)):null});
    const old=new Map(currentAccounts.map(a=>[a.id,a])), next=new Map(restoredAccounts.map(a=>[a.id,a]));
    for (const id of new Set([...old.keys(),...next.keys()])) {
      const compatible=sameAccount(old.get(id),next.get(id));
      const values=[];
      for (const kind of KINDS) {
        const k=accountKey(id,kind), raw=ring.readRaw(k), context=credentials.accountSecretContext(id,kind);
        const allowed=compatible && (kind==='smtp'||kind===protocol(next.get(id))||kind===credentials.OAUTH_REFRESH_KIND);
        const plain=raw!==null&&allowed ? decode(raw,context) : null;
        values.push({key:k,raw,plain,context,kind});
      }
      // SMTP authentication falls back to the incoming password in the
      // current runtime. Never retain just the incoming credential if the
      // SMTP value existed but is now unreadable.
      if (values.some(v=>v.raw!==null&&v.plain===null&&v.kind==='smtp')) for(const v of values) v.plain=null;
      for (const item of values) {
        if (item.plain) summary.retainedAccountSecrets++;
        else if(item.raw!==null) summary.resetAccountSecrets++;
        changes.push({key:item.key,expected:item.raw,value:item.plain?codec.encode(item.plain,item.context):null});
      }
    }
    const before=calendarIdentities(active,DB), after=calendarIdentities(staged.dataDir,DB);
    for(const name of SERVICES) {
      const k=serviceKey(name), raw=ring.readRaw(k), context=credentials.serviceSecretContext(name);
      let value=null;
      if(raw!==null) {
        const plain=decode(raw,context);
        if(plain!==null) {
          const filtered=filterBundle(name,plain,before,after);
          summary.retainedCalendarSecrets+=filtered.kept; summary.resetCalendarSecrets+=filtered.removed;
          if(filtered.plain) value=codec.encode(filtered.plain,context);
        }
      }
      changes.push({key:k,expected:raw,value});
    }
    // Only the private staging directory is changed, after all checks.
    const clean=restoredAccounts.map(cleanAccount);
    atomic.writeJsonAtomicSync(path.join(staged.dataDir,'accounts.json'),clean);
    if(currentMeta&&!archivedMeta) atomic.writeJsonAtomicSync(path.join(staged.dataDir,'security.json'),currentMeta);
    lock.assertHeld();
    // Verification uses the intended vault independently of active cached
    // metadata. The transaction verifies every raw write separately.
    const verify = data => {
      if (!isDeepStrictEqual(master.inspectMetadata(data),targetMeta)||!isDeepStrictEqual(readAccounts(data),clean)) return false;
      const target=master.openMetadataCodec(targetMeta,targetPassword);
      try {
        const raw=ring.readRaw(MASTER);
        const observed=inspectProfile(data,clean,DB,()=>target.decode(raw,credentials.serviceSecretContext(mailStore.MASTER_SECRET)));
        if(raw!==null) target.decode(raw,credentials.serviceSecretContext(mailStore.MASTER_SECRET));
        return isDeepStrictEqual(observed,check);
      } finally { target.close(); }
    };
    return {changes,summary,verify};
  } finally { if(key) key.fill(0); if(currentCodec) currentCodec.close(); codec.close(); }
}
module.exports={prepareSecretPlan};
