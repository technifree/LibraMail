'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { acquireProfileLock } = require('../engine/lib/profile_runtime');
const { createProfileKeyring, accountKey, serviceKey, LEGACY_SERVICE } = require('../engine/lib/profile_keyring');
const { applyRestoreTransaction, recoverRestoreTransaction } = require('../engine/lib/restore_transaction');
const oldKey = serviceKey('mailstore-master-key-v1');
const account = accountKey('test-account','imap');
const absent = accountKey('new-account','smtp');
const changes = [{key:oldKey,value:'new-key'}, {key:account,value:null}, {key:absent,value:'new-password'}];
const marker = '.libramail-restore-state.json';
let failWrite = false;
function fixture(root) {
  const keyring = path.join(root,'fake-keyring');
  fs.mkdirSync(keyring,{recursive:true});
  // Disk-backed test double ONLY, to survive deliberate child-process death.
  // Production secrets are never written to files by the transaction module.
  class Entry {
    constructor(service,key) {
      assert.notEqual(service,LEGACY_SERVICE);
      this.key = key;
      this.file = path.join(keyring,crypto.createHash('sha256').update(service+'|'+key).digest('hex'));
    }
    getPassword() { try { return fs.readFileSync(this.file,'utf8'); } catch(e) { if(e.code==='ENOENT') return null; throw e; } }
    setPassword(value) {
      fs.writeFileSync(this.file,value);
      if(failWrite && this.key===oldKey && value==='new-key') { failWrite=false; throw new Error('write then throw'); }
    }
    deletePassword() { fs.rmSync(this.file,{force:true}); return true; }
  }
  const lock=acquireProfileLock(root), ring=createProfileKeyring(root,{Entry});
  return {lock,ring,keyring};
}
function setup(root) {
  fs.mkdirSync(root); const {lock,ring}=fixture(root);
  // Initial empty migration needs no legacy reads.
  ring.migrate([],()=>true);
  ring.writeRaw(oldKey,'vault1:old-key'); ring.writeRaw(account,'vault1:old-password');
  fs.mkdirSync(path.join(root,'data')); fs.writeFileSync(path.join(root,'data','original'),'old data');
  const stagingRoot=fs.mkdtempSync(path.join(root,'.libramail-restore-'));
  const dataDir=path.join(stagingRoot,'data'); fs.mkdirSync(dataDir); fs.writeFileSync(path.join(dataDir,'restored'),'new data');
  lock.release(); return {stagingRoot,dataDir};
}
function stage(root) { const stagingRoot=path.join(root,fs.readdirSync(root).find(n=>n.startsWith('.libramail-restore-')&&n!==marker)); return {stagingRoot,dataDir:path.join(stagingRoot,'data')}; }
function check(root,ring,committed) {
  const data=path.join(root,'data');
  assert.equal(fs.readFileSync(path.join(data,committed?'restored':'original'),'utf8'),committed?'new data':'old data');
  assert.equal(ring.readRaw(oldKey),committed?'new-key':'vault1:old-key');
  assert.equal(ring.readRaw(account),committed?null:'vault1:old-password');
  assert.equal(ring.readRaw(absent),committed?'new-password':null);
  assert(!fs.existsSync(path.join(root,marker)));
  assert(!fs.readdirSync(root).some(n=>n.startsWith('.libramail-rollback-')||n.startsWith('.libramail-restore-')));
  assert.equal(fs.readdirSync(path.join(root,'fake-keyring')).length,2);
}
function verify(dir,ring) {
  return fs.readFileSync(path.join(dir,'restored'),'utf8')==='new data' && ring.readRaw(oldKey)==='new-key' && ring.readRaw(account)===null;
}
if(process.argv[2]==='crash') {
  const root=process.argv[3], point=process.argv[4], {lock,ring}=fixture(root);
  applyRestoreTransaction(lock,ring,stage(root),changes,{verify:dir=>verify(dir,ring),checkpoint(name){
    if(name===point) { const raw=fs.readFileSync(path.join(root,marker),'utf8'); assert(!raw.includes('old-key')&&!raw.includes('new-password')); fs.writeFileSync(path.join(root,'crash-confirmation'),name); process.kill(process.pid,'SIGKILL'); }
  }});
  assert.fail('crash not reached');
} else {
  const base=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'lm071-restore-transaction-')));
  try {
    for(const point of ['preparing','snapshot','applying','old-moved','new-moved','secret','committed']) {
      const root=path.join(base,point); setup(root);
      const child=spawnSync(process.execPath,[__filename,'crash',root,point],{encoding:'utf8'});
      assert(child.signal==='SIGKILL'||(process.platform==='win32'&&child.status!==0),child.stderr);
      assert(fs.existsSync(path.join(root,'crash-confirmation')));
      // This test covers restore-transaction recovery. Profile-lock crash
      // recovery is covered separately by test_v072_profile_lock_recovery.js.
      // Remove only the confirmed-dead child lock to isolate this test.
      fs.rmSync(path.join(root,'.libramail-profile.lock'),{force:true});
      const {lock,ring}=fixture(root);
      assert.equal(recoverRestoreTransaction(lock,ring).committed,point==='committed');
      check(root,ring,point==='committed');
      assert.deepEqual(recoverRestoreTransaction(lock,ring),{recovered:false}); lock.release();
    }
    for(const mode of ['success','verify','write','outside','invalid-journal']) {
      const root=path.join(base,mode), staged=setup(root), {lock,ring}=fixture(root);
      if(mode==='success') { assert.deepEqual(applyRestoreTransaction(lock,ring,staged,changes,{verify:dir=>verify(dir,ring)}),{restored:true}); check(root,ring,true); }
      else if(mode==='outside') { assert.throws(()=>applyRestoreTransaction(lock,ring,{...staged,dataDir:base},changes,{verify:()=>true}),/hors profil/); assert.equal(ring.readRaw(oldKey),'vault1:old-key'); assert(fs.existsSync(staged.dataDir)); }
      else if(mode==='invalid-journal') { fs.writeFileSync(path.join(root,marker),JSON.stringify({stage:'../outside'})); assert.throws(()=>recoverRestoreTransaction(lock,ring),/incompatible/); assert.equal(ring.readRaw(oldKey),'vault1:old-key'); assert(fs.existsSync(staged.dataDir)); }
      else { failWrite=mode==='write'; assert.throws(()=>applyRestoreTransaction(lock,ring,staged,changes,{verify:()=>false}),/profil précédent préservé/); check(root,ring,false); }
      lock.release();
    }
    // Simulate interruption midway through rollback: the new directory has
    // already been quarantined; old files and secrets still need restoring.
    for (const oldAlreadyRestored of [false,true]) {
      const root=path.join(base,`rollback-${oldAlreadyRestored}`); setup(root);
      const child=spawnSync(process.execPath,[__filename,'crash',root,'secret'],{encoding:'utf8'});
      assert(child.signal==='SIGKILL'||(process.platform==='win32'&&child.status!==0),child.stderr);
      assert(fs.existsSync(path.join(root,'crash-confirmation')));
      fs.rmSync(path.join(root,'.libramail-profile.lock'),{force:true});
      const {lock,ring}=fixture(root), j=JSON.parse(fs.readFileSync(path.join(root,marker),'utf8'));
      const tx=path.join(root,`.libramail-rollback-${j.id}`);
      fs.renameSync(path.join(root,'data'),path.join(tx,'discarded'));
      if(oldAlreadyRestored) { fs.renameSync(path.join(tx,'old'),path.join(root,'data')); ring.writeRaw(oldKey,'vault1:old-key'); }
      assert.equal(recoverRestoreTransaction(lock,ring).committed,false); check(root,ring,false); lock.release();
    }
    // Missing rollback snapshot: keep journal, data and remaining secrets.
    const root=path.join(base,'missing'); setup(root);
    const child=spawnSync(process.execPath,[__filename,'crash',root,'secret'],{encoding:'utf8'}); assert(child.signal==='SIGKILL'||(process.platform==='win32'&&child.status!==0),child.stderr);
      assert(fs.existsSync(path.join(root,'crash-confirmation')));
    fs.rmSync(path.join(root,'.libramail-profile.lock'),{force:true});
    const {lock,ring}=fixture(root); const j=JSON.parse(fs.readFileSync(path.join(root,marker),'utf8'));
    ring.removeRestoreSnapshot(j.id,oldKey);
    assert.throws(()=>recoverRestoreTransaction(lock,ring),/Instantané de secret manquant/);
    assert(fs.existsSync(path.join(root,marker))); assert(fs.existsSync(path.join(root,`.libramail-rollback-${j.id}`,'old','original')));
    assert.equal(ring.readRaw(oldKey),'new-key'); lock.release();
    console.log('[OK] LibraMail 0.7.2 A9c2 : journal, remplacement de répertoire, secrets bruts, interruptions réelles et reprise');
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
}
