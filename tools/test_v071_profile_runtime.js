'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createProfileRuntime, acquireProfileLock } = require('../engine/lib/profile_runtime');
const { profileScope, accountKey, serviceKey, LEGACY_SERVICE } = require('../engine/lib/profile_keyring');
const credentials = require('../engine/lib/credential_store');
const master = require('../engine/lib/master_password');
const Database = process.env.LIBRAMAIL_TEST_NODE_SQLITE === '1'
  ? class { constructor(file, opts = {}) { return new (require('node:sqlite').DatabaseSync)(file, { readOnly: Boolean(opts.readonly) }); } }
  : require('../engine/node_modules/better-sqlite3');
const values = new Map(); const access = [];
class Entry {
  constructor(service, key) { this.name = `${service}|${key}`; }
  getPassword() { access.push(['read', this.name]); return values.get(this.name) ?? null; }
  setPassword(value) { access.push(['write', this.name]); values.set(this.name, value); }
  deletePassword() { access.push(['delete', this.name]); return values.delete(this.name); }
}
const mode = process.argv[2];
if (mode === 'lock') {
  assert.throws(() => acquireProfileLock(process.argv[3]), /déjà utilisé/);
} else if (mode === 'fixture') {
  const root = process.argv[3], protect = process.argv[4] === 'protected';
  const data = path.join(root, 'data');
  fs.mkdirSync(data, {recursive:true});
  const id = 'test-account'; const key = accountKey(id, 'imap');
  const old = `${LEGACY_SERVICE}|${key}`;
  const newKey = `${profileScope(root).service}|${key}`;
  fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify([{id,credentials:{store:'system'}}]));
  master.init(data);
  if (protect) master.enable('Test-master-071-runtime!');
  values.set(old, credentials.encodeForStorage('test-password',credentials.accountSecretContext(id,'imap')));
  values.set(`${LEGACY_SERVICE}|${serviceKey('mailstore-master-key-v1')}`, 'not-owned-by-this-profile');
  const before = values.get(old);
  if (protect) master.lock();
  const runtime = createProfileRuntime(root,{Entry,Database});
  assert.throws(()=>credentials.read(id,'imap'),/non initialisé/);
  assert.equal(access.length,0);
  assert.throws(()=>acquireProfileLock(root),/déjà utilisé/);
  const other = spawnSync(process.execPath,[__filename,'lock',root],{encoding:'utf8'});
  assert.equal(other.status,0,other.stderr);
  if (protect) {
    assert.throws(()=>runtime.ensureReady(),/verrouillé/);
    assert.equal(access.length,0);
    master.unlock('Test-master-071-runtime!');
  }
  assert.equal(runtime.ensureReady().migrated,true);
  assert.equal(values.get(newKey),before);
  assert(!values.has(`${profileScope(root).service}|${serviceKey('mailstore-master-key-v1')}`));
  const legacyOperations = access.filter(([,name])=>name.startsWith(LEGACY_SERVICE+'|'));
  assert(legacyOperations.every(([action])=>action==='read'));
  access.length=0;
  assert.equal(credentials.read(id,'imap'),'test-password');
  credentials.storeIncoming(id,'imap','changed-password','smtp-test');
  assert.equal(credentials.read(id,'imap'),'changed-password');
  assert.equal(credentials.read(id,'smtp'),'smtp-test');
  assert.equal(values.get(old),before);
  assert.equal(runtime.ensureReady().migrated,false);
  assert(access.every(([,name])=>name.startsWith(profileScope(root).service+'|')));
  // An interrupted restore must preserve all evidence and secrets, even if
  // the marker is malformed. A9c will replace this temporary refusal policy.
  const marker = path.join(root,'.libramail-restore-state.json');
  const rollbackRoot = path.join(root,'.libramail-rollback-fixture');
  const stagingRoot = path.join(root,'.libramail-restore-fixture');
  fs.mkdirSync(rollbackRoot); fs.mkdirSync(stagingRoot);
  const rollbackFile = path.join(rollbackRoot,'sentinel');
  const stagingFile = path.join(stagingRoot,'sentinel');
  fs.writeFileSync(rollbackFile,'rollback');
  fs.writeFileSync(stagingFile,'staging');
  const beforeRestore = new Map(values);
  const accountFile = path.join(data,'accounts.json');
  const beforeAccounts = fs.readFileSync(accountFile,'utf8');
  for (const payload of [JSON.stringify({rollbackRoot,stagingRoot}), '{invalid']) {
    fs.writeFileSync(marker,payload);
    access.length=0;
    assert.throws(()=>runtime.assertNoInterruptedRestore(),/Restauration interrompue/);
    assert.throws(()=>runtime.ensureReady(),/Restauration interrompue/);
    assert.equal(fs.readFileSync(marker,'utf8'),payload);
    assert.equal(fs.readFileSync(rollbackFile,'utf8'),'rollback');
    assert.equal(fs.readFileSync(stagingFile,'utf8'),'staging');
    assert.equal(fs.readFileSync(accountFile,'utf8'),beforeAccounts);
    assert.deepEqual(values,beforeRestore);
    assert.equal(access.length,0);
  }
  fs.unlinkSync(marker);
  fs.unlinkSync(profileScope(root).marker);
  assert.throws(()=>credentials.read(id,'imap'),/non initialisé/);
  assert.equal(typeof runtime.release, 'function');
  assert.equal(runtime.release(), true);
  assert(!fs.existsSync(path.join(root,'.libramail-profile.lock')));
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lm071-runtime-'));
  try {
    for (const kind of ['plain','protected']) {
      const p=path.join(root,kind); fs.mkdirSync(p);
      const child=spawnSync(process.execPath,[__filename,'fixture',p,kind],{encoding:'utf8'});
      assert.equal(child.status,0,child.stderr);
      assert(!fs.existsSync(path.join(p,'.libramail-profile.lock')));
      const held=acquireProfileLock(p); held.assertHeld(); held.release();
      assert.throws(()=>held.assertHeld(),/perdu/);
    }
    const backend=fs.readFileSync(path.join(__dirname,'../engine/backend.js'),'utf8');
    const init=backend.slice(backend.indexOf('function initializeRuntimeState()'),backend.indexOf('function closeRuntimeStateForLock()'));
    assert(init.indexOf('profileRuntime.ensureReady();')>=0);
    assert(init.indexOf('profileRuntime.ensureReady();')<init.indexOf('db.init(DATA);'));
    const unlock=backend.slice(backend.indexOf("'security.unlock':"),backend.indexOf("'security.lock':"));
    assert(unlock.indexOf('profileRuntime.ensureReady();')<unlock.indexOf('credentialStore.ensureProtectedSecrets('));
    assert(backend.indexOf('createProfileRuntime(STATE_ROOT)')<backend.indexOf('masterPassword.init(DATA)'));
    console.log('[OK] LibraMail 0.7.1 A9b2b : verrou interprocessus, migration avant accès, déverrouillage, aucun fallback ni écriture historique');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
}
