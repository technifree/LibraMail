'use strict';

// A9c2: synchronous, journaled replacement of a quiescent profile. A9c3
// owns preflight, secret policy, runtime shutdown/reload and UI integration.
// No legacy keyring access and no secrets in the on-disk journal.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const atomic = require('./atomic_file');
const { validateKey } = require('./profile_keyring');
const FORMAT = 'LibraMail-restore-transaction';
const MARKER = '.libramail-restore-state.json';
const PHASES = new Set(['preparing', 'applying', 'committed', 'rolledback']);
const ID = /^[a-f0-9]{32}$/;
const STAGE = /^\.libramail-restore-[A-Za-z0-9_-]+$/;

function stat(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function directory(file, optional = false) {
  const info = stat(file);
  if (!info && optional) return false;
  if (!info?.isDirectory() || fs.realpathSync.native(file) !== file) throw new Error('Répertoire de restauration non sûr');
  return true;
}
function identity(dir) {
  directory(dir);
  const { dev, ino } = fs.statSync(dir, { bigint: true });
  if (ino === 0n) throw new Error('Identité du répertoire indisponible');
  return `${dev}:${ino}`;
}
function assertIdentity(dir, expected) {
  if (identity(dir) !== expected) throw new Error('Identité du répertoire de restauration inattendue');
}
function syncDir(dir) {
  if (process.platform === 'win32') return; // Windows has no Node directory fsync.
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function syncTree(dir) {
  directory(dir);
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name), info = fs.lstatSync(file);
    if (info.isDirectory()) syncTree(file);
    else if (info.isFile() && info.nlink === 1) {
      const fd = fs.openSync(file, process.platform === 'win32' ? 'r+' : 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } else throw new Error('Fichier de restauration non régulier ou lié');
  }
  syncDir(dir);
}
function move(from, to) {
  if (stat(to)) throw new Error('Destination de restauration déjà présente');
  directory(from);
  fs.renameSync(from, to);
  syncDir(path.dirname(from));
  if (path.dirname(from) !== path.dirname(to)) syncDir(path.dirname(to));
}
function context(lock, ring) {
  lock.assertHeld();
  if (lock.scope.root !== ring.scope.root || lock.scope.service !== ring.scope.service || !ring.isReady()) {
    throw new Error('Coffre de restauration non initialisé ou incompatible');
  }
  const root = lock.scope.root;
  directory(root);
  return { root, data: path.join(root, 'data'), marker: path.join(root, MARKER), lock, ring };
}
function paths(c, journal) {
  const tx = path.join(c.root, `.libramail-rollback-${journal.id}`);
  const stage = path.join(c.root, journal.stage);
  return { tx, stage, incoming: path.join(stage, 'data'), old: path.join(tx, 'old'), discarded: path.join(tx, 'discarded') };
}
function readJournal(c) {
  const info = stat(c.marker);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024) throw new Error('Journal de restauration invalide');
  let j;
  try { j = JSON.parse(fs.readFileSync(c.marker, 'utf8')); } catch { throw new Error('Journal de restauration illisible'); }
  if (!j || j.format !== FORMAT || j.version !== 1 || j.service !== c.ring.scope.service ||
      typeof j.id !== 'string' || !ID.test(j.id) || typeof j.stage !== 'string' || !STAGE.test(j.stage) ||
      !PHASES.has(j.phase) || typeof j.oldIdentity !== 'string' || typeof j.newIdentity !== 'string' || typeof j.stageIdentity !== 'string' ||
      !/^\d+:\d+$/.test(j.stageIdentity) || !/^\d+:\d+$/.test(j.oldIdentity) || !/^\d+:\d+$/.test(j.newIdentity) || j.oldIdentity === j.newIdentity || !Array.isArray(j.keys) || j.keys.length > 10000 ||
      new Set(j.keys).size !== j.keys.length || !j.keys.every(k => validateKey(k) === k)) {
    throw new Error('Journal de restauration incompatible');
  }
  return j;
}
function publish(c, j, phase) {
  c.lock.assertHeld();
  const next = { ...j, phase };
  atomic.writeJsonAtomicSync(c.marker, next);
  return next;
}
function setRaw(ring, key, value) {
  if (value === null) ring.removeRaw(key); else ring.writeRaw(key, value);
  if (ring.readRaw(key) !== value) throw new Error('Vérification du secret de restauration impossible');
}
function cleanup(c, j) {
  c.lock.assertHeld();
  const p = paths(c, j);
  // Only a terminal journal may discard rollback material. Cleanup is
  // idempotent and can resume after any interrupted removal.
  if (!['committed', 'rolledback'].includes(j.phase)) throw new Error('Transaction non terminée');
  assertIdentity(c.data, j.phase === 'committed' ? j.newIdentity : j.oldIdentity);
  if (directory(p.stage, true)) assertIdentity(p.stage, j.stageIdentity);
  if (directory(p.tx, true)) fs.rmSync(p.tx, { recursive: true });
  if (directory(p.stage, true)) fs.rmSync(p.stage, { recursive: true });
  syncDir(c.root);
  for (const key of j.keys) c.ring.removeRestoreSnapshot(j.id, key);
  fs.unlinkSync(c.marker);
  syncDir(c.root);
}
function recover(c) {
  c.lock.assertHeld();
  let j = readJournal(c);
  if (!j) return { recovered: false };
  const p = paths(c, j);
  if (directory(p.stage, true)) assertIdentity(p.stage, j.stageIdentity);
  if (j.phase === 'applying') {
    directory(p.tx);
    // Read every snapshot before modifying anything. An incomplete keyring
    // is an operator-recovery case, never a reason to clear existing keys.
    const snapshots = j.keys.map(key => {
      const saved = c.ring.readRestoreSnapshot(j.id, key);
      if (!saved.present) throw new Error('Instantané de secret manquant : retour arrière suspendu');
      return { key, value: saved.value };
    });
    const old = directory(p.old, true), active = directory(c.data, true);
    const discarded = directory(p.discarded, true);
    if (discarded) assertIdentity(p.discarded, j.newIdentity);
    if (old) {
      assertIdentity(p.old, j.oldIdentity);
      if (active) assertIdentity(c.data, j.newIdentity);
      if (active && discarded) throw new Error('État des répertoires de retour arrière ambigu');
      if (active) move(c.data, p.discarded);
      move(p.old, c.data);
    } else {
      if (!active) throw new Error('Profil précédent introuvable : retour arrière suspendu');
      assertIdentity(c.data, j.oldIdentity);
    }
    for (const item of snapshots) setRaw(c.ring, item.key, item.value);
    j = publish(c, j, 'rolledback');
  } else if (j.phase === 'preparing') {
    // No active mutation is permitted before the applying journal.
    assertIdentity(c.data, j.oldIdentity);
    if (stat(p.old) || stat(p.discarded)) throw new Error('Journal de préparation incohérent');
    j = publish(c, j, 'rolledback');
  }
  cleanup(c, j);
  return { recovered: true, committed: j.phase === 'committed' };
}
function recoverRestoreTransaction(lock, ring) { return recover(context(lock, ring)); }

// Caller must supply a successful private preflight result, a complete
// explicit raw-secret change set, and a synchronous read-only verifier.
// All DB handles and writers must be stopped throughout. No callbacks may
// start the runtime or leave open handles. The checkpoint hook is for tests.
function applyRestoreTransaction(lock, ring, staged, changes, { verify, checkpoint = () => {} } = {}) {
  const c = context(lock, ring);
  if (readJournal(c)) throw new Error('Restauration précédente à récupérer');
  if (!staged || typeof staged.stagingRoot !== 'string' || typeof staged.dataDir !== 'string' ||
      !Array.isArray(changes) || changes.length > 10000 || typeof verify !== 'function') throw new Error('Plan de restauration invalide');
  const stage = path.basename(staged.stagingRoot);
  if (!STAGE.test(stage) || staged.stagingRoot !== path.join(c.root, stage) ||
      staged.dataDir !== path.join(staged.stagingRoot, 'data')) throw new Error('Préparation de restauration hors profil');
  const keys = new Set();
  const items = changes.map(change => {
    const {key,value}=change;
    if (validateKey(key) !== key || keys.has(key) || (value !== null && (typeof value !== 'string' || !value))) throw new Error('Modification de secret invalide');
    keys.add(key);
    const previous = ring.readRaw(key);
    if (Object.hasOwn(change, 'expected') && previous !== change.expected) throw new Error('Le coffre a changé depuis la préparation de la restauration');
    return { key, value, previous };
  });
  let j = { format: FORMAT, version: 1, service: ring.scope.service, id: crypto.randomBytes(16).toString('hex'), stage, keys: [...keys], phase: 'preparing' };
  const p = paths(c, j);
  directory(p.stage); directory(p.incoming); directory(c.data);
  j.oldIdentity = identity(c.data); j.newIdentity = identity(p.incoming); j.stageIdentity = identity(p.stage);
  if (j.oldIdentity === j.newIdentity || Buffer.byteLength(JSON.stringify(j)) > 900000) throw new Error('Plan de restauration invalide');
  syncTree(p.incoming); syncTree(c.data);
  if (stat(p.tx)) throw new Error('Collision de transaction');
  // Journal is durable before even the first snapshot is created.
  try {
    j = publish(c, j, 'preparing');
    fs.mkdirSync(p.tx, { mode: 0o700 }); syncDir(c.root);
    checkpoint('preparing');
    for (const item of items) {
      ring.saveRestoreSnapshot(j.id, item.key, item.previous);
      checkpoint('snapshot');
    }
    for (const item of items) {
      const saved = ring.readRestoreSnapshot(j.id, item.key);
      if (!saved.present || saved.value !== item.previous || ring.readRaw(item.key) !== item.previous) throw new Error('Secret modifié pendant la préparation');
    }
    j = publish(c, j, 'applying'); checkpoint('applying');
    assertIdentity(c.data, j.oldIdentity); assertIdentity(p.incoming, j.newIdentity);
    move(c.data, p.old); checkpoint('old-moved');
    move(p.incoming, c.data); checkpoint('new-moved');
    for (const item of items) { setRaw(ring, item.key, item.value); checkpoint('secret'); }
    if (verify(c.data) !== true) throw new Error('Profil restauré non validé');
    assertIdentity(c.data, j.newIdentity);
    for (const item of items) if (ring.readRaw(item.key) !== item.value) throw new Error('Secret modifié pendant la validation');
    // A verified, durable commit must precede deletion of the old profile.
    syncTree(c.data);
    j = publish(c, j, 'committed'); checkpoint('committed');
    cleanup(c, j);
    return { restored: true };
  } catch (error) {
    // A marker rename can have succeeded before fsync reports an error.
    // Never use the in-memory phase to decide whether rollback is safe.
    let recovered;
    try { recovered = recover(c); }
    catch { throw new Error('Restauration interrompue : journal et éléments de récupération conservés'); }
    if (recovered.committed || (!recovered.recovered && j.phase === 'committed')) return { restored: true };
    throw new Error('Restauration refusée : profil précédent préservé');
  }
}
module.exports = { applyRestoreTransaction, recoverRestoreTransaction };
