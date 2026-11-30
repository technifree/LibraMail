'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createProfileKeyring, profileScope } = require('./profile_keyring');
const { buildMigrationPlan } = require('./profile_keyring_migration');
const credentials = require('./credential_store');
const master = require('./master_password');
const { recoverRestoreTransaction, applyRestoreTransaction } = require('./restore_transaction');

// Lifetime lock for cooperating engines. Never break a stale lock automatically:
// PID reuse, another OS session or a network filesystem can be ambiguous.
// A crash requires explicit operator recovery after checking all instances.
function acquireProfileLock(stateRoot) {
  const scope = profileScope(stateRoot);
  const file = path.join(scope.root, '.libramail-profile.lock');
  const owner = JSON.stringify({ pid: process.pid, nonce: crypto.randomUUID() }) + '\n';
  let fd;
  try { fd = fs.openSync(file, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Profil LibraMail déjà utilisé ou verrou résiduel : fermer les instances et vérifier le verrou');
    throw error;
  }
  try { fs.writeFileSync(fd, owner); fs.fsyncSync(fd); }
  catch (error) { try { fs.unlinkSync(file); } catch {} throw error; }
  finally { fs.closeSync(fd); }
  let released = false;
  function release() {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try { if (fs.readFileSync(file, 'utf8') === owner) fs.unlinkSync(file); } catch {}
  }
  function assertHeld() {
    if (released || fs.readFileSync(file, 'utf8') !== owner) throw new Error('Verrou du profil LibraMail perdu');
  }
  process.once('exit', release);
  return Object.freeze({ scope, assertHeld, release });
}

function createProfileRuntime(stateRoot, { Entry = null, Database = null } = {}) {
  const lock = acquireProfileLock(stateRoot);
  try {
    const ring = createProfileKeyring(stateRoot, { Entry });
    // Bind even for a locked or not yet migrated profile. All operational
    // access will fail closed until the marker has been published.
    credentials.bindProfileKeyring(ring);
    function assertNoInterruptedRestore() {
      lock.assertHeld();
      try { fs.lstatSync(path.join(ring.scope.root, '.libramail-restore-state.json')); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      throw new Error('Restauration interrompue : intervention nécessaire avant migration du coffre');
    }
    function recoverInterruptedRestore() {
      lock.assertHeld();
      try { fs.lstatSync(path.join(ring.scope.root, '.libramail-restore-state.json')); }
      catch (error) { if (error.code === 'ENOENT') return { recovered: false }; throw error; }
      // Old or corrupt journals are rejected by the transaction reader.
      // This must run before creating/opening DATA or loading security.json.
      return recoverRestoreTransaction(lock, ring);
    }
    function prepareRestoreSecrets(staged, options) {
      assertNoInterruptedRestore();
      return require('./restore_secret_plan').prepareSecretPlan(lock, ring, staged, { ...options, Database });
    }
    function applyRestore(staged, plan) {
      assertNoInterruptedRestore();
      return applyRestoreTransaction(lock, ring, staged, plan.changes, { verify: plan.verify });
    }
    function ensureReady() {
      assertNoInterruptedRestore();
      if (master.isLocked()) throw new Error('LibraMail est verrouillé');
      if (ring.isReady()) return { migrated: false };
      const { plan, summary } = buildMigrationPlan(ring.scope.root, ring, { Database });
      lock.assertHeld();
      // buildMigrationPlan has authenticated the profile data before this
      // point. migrate rechecks source/destination values around the copy.
      const result = ring.migrate(plan, () => { lock.assertHeld(); return true; });
      return { ...result, summary };
    }
    return Object.freeze({ ensureReady, assertNoInterruptedRestore, recoverInterruptedRestore, prepareRestoreSecrets, applyRestore, isReady: () => ring.isReady() });
  } catch (error) { lock.release(); throw error; }
}
module.exports = { acquireProfileLock, createProfileRuntime };
