'use strict';

// A9b1: explicit profile scope and non-destructive migration primitives.
// The runtime binds this module before credential access. The caller
// must establish ownership/compatibility of legacy secrets before migration.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const atomicFile = require('./atomic_file');

const LEGACY_SERVICE = 'LibraMail';
const MARKER = '.libramail-keyring-v1.json';
const FORMAT = 'LibraMail-profile-keyring';
const ACCOUNT_KINDS = new Set(['imap', 'pop3', 'smtp', 'oauth2-refresh']);
const SERVICE_NAMES = new Set([
  'mailstore-master-key-v1', 'calendar-oauth-refresh-tokens',
  'calendar-oauth-client-secrets', 'calendar-caldav-passwords',
]);

function profileScope(stateRoot) {
  // Resolve aliases (including symlinks) to the same actual directory. Do
  // not use a copied profile ID, version number, or application path.
  const root = fs.realpathSync.native(path.resolve(stateRoot));
  if (!fs.statSync(root).isDirectory()) throw new Error('Profil LibraMail invalide');
  const digest = crypto.createHash('sha256').update('LibraMail-profile-keyring-v1\0').update(root).digest('hex');
  return Object.freeze({ root, service: `${LEGACY_SERVICE}.profile.v1.${digest}`, marker: path.join(root, MARKER) });
}

function readMarker(scope) {
  let raw;
  try { raw = fs.readFileSync(scope.marker, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error('Marqueur du coffre de profil illisible'); }
  if (value?.format !== FORMAT || value.version !== 1 || value.service !== scope.service) {
    throw new Error('Marqueur du coffre de profil incompatible : intervention nécessaire');
  }
  return true;
}

function accountKey(id, kind) {
  if (typeof id !== 'string' || !id || /[\x00-\x1f\x7f]/.test(id) || !ACCOUNT_KINDS.has(kind)) {
    throw new Error('Identifiant de secret de compte invalide');
  }
  return `account:${id}:${kind}`;
}
function serviceKey(name) {
  if (!SERVICE_NAMES.has(name)) throw new Error('Secret de service non migrable');
  return `service:${name}`;
}
function validateKey(key) {
  if (typeof key !== 'string') throw new Error('Identifiant de secret invalide');
  if (key.startsWith('account:')) {
    const split = key.lastIndexOf(':');
    if (split <= 8) throw new Error('Identifiant de secret invalide');
    return accountKey(key.slice(8, split), key.slice(split + 1));
  }
  if (key.startsWith('service:')) return serviceKey(key.slice(8));
  throw new Error('Identifiant de secret invalide');
}

function createProfileKeyring(stateRoot, { Entry = null } = {}) {
  const scope = profileScope(stateRoot);
  function entry(service, key) {
    const EntryClass = Entry || require('@napi-rs/keyring').Entry;
    return new EntryClass(service, key);
  }
  function read(service, key) {
    const value = entry(service, key).getPassword();
    if (value == null) return null;
    if (typeof value !== 'string' || !value) throw new Error('Valeur du trousseau invalide');
    return value;
  }
  function write(service, key, value) {
    entry(service, key).setPassword(value);
    if (read(service, key) !== value) throw new Error('Vérification du secret de profil impossible');
  }
  function remove(service, key) {
    if (read(service, key) !== null) entry(service, key).deletePassword();
    if (read(service, key) !== null) throw new Error('Suppression du secret de profil impossible');
  }
  function assertReady() {
    if (!readMarker(scope)) throw new Error('Coffre de profil non initialisé');
  }
  // The runtime API never reads the shared keyring. Temporary rollback keys
  // are scoped too, but are never eligible for legacy migration.
  function runtimeKey(key) {
    if (typeof key === 'string' && /^service:mailstore-rollback-\d+-\d+$/.test(key)) return key;
    return validateKey(key);
  }
  function readRaw(key) { assertReady(); return read(scope.service, runtimeKey(key)); }
  function writeRaw(key, value) {
    assertReady(); key = runtimeKey(key);
    if (typeof value !== 'string' || !value) throw new Error('Secret de profil vide');
    write(scope.service, key, value);
  }
  function removeRaw(key) { assertReady(); remove(scope.service, runtimeKey(key)); }

  // Transaction snapshots live in a distinct, profile-scoped namespace.
  // They contain raw values (including vault1 ciphertext) so recovery does
  // not depend on either the previous or the restored master password.
  function restoreSlot(id, key) {
    assertReady();
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('Transaction de restauration invalide');
    const digest = crypto.createHash('sha256').update(validateKey(key)).digest('hex');
    return `restore:${id}:${digest}`;
  }
  function readRestoreSnapshot(id, key) {
    const raw = read(scope.service, restoreSlot(id, key));
    if (raw === null) return { present: false };
    if (raw === '0') return { present: true, value: null };
    if (!raw.startsWith('1:') || raw.length <= 2) throw new Error('Instantané de secret invalide');
    return { present: true, value: raw.slice(2) };
  }
  function saveRestoreSnapshot(id, key, value) {
    if (value !== null && (typeof value !== 'string' || !value)) throw new Error('Instantané de secret invalide');
    const slot = restoreSlot(id, key);
    if (read(scope.service, slot) !== null) throw new Error('Instantané de restauration déjà présent');
    write(scope.service, slot, value === null ? '0' : `1:${value}`);
  }
  function removeRestoreSnapshot(id, key) { remove(scope.service, restoreSlot(id, key)); }

  // Only for the future startup migrator: snapshots are ephemeral, never
  // logged or persisted to disk. A migrated profile cannot consult legacy.
  function inspectPending(key) {
    if (readMarker(scope)) throw new Error('Migration du coffre déjà effectuée');
    return read(scope.service, validateKey(key));
  }
  function inspectLegacy(keys) {
    if (readMarker(scope)) throw new Error('Migration du coffre déjà effectuée');
    return [...new Set(keys.map(validateKey))].map(key => ({ key, value: read(LEGACY_SERVICE, key) }));
  }

  // Explicit plan, validated by the caller before any write. Values can be
  // filtered/re-encoded for this profile (e.g. calendar bundles). Legacy
  // source is compared again to reject a stale plan. Caller must hold the
  // exclusive profile/migration lock (including across processes); the
  // keyring API does not provide compare-and-swap. No source entry is
  // written or deleted, even during rollback. Partial copies after a crash
  // may only be reused if byte-identical to the validated plan.
  function migrate(plan, validate) {
    if (readMarker(scope)) throw new Error('Migration du coffre déjà effectuée');
    if (!Array.isArray(plan) || typeof validate !== 'function') throw new Error('Plan de migration invalide');
    const seen = new Set();
    const items = plan.map(item => {
      const key = validateKey(item.key);
      if (seen.has(key)) throw new Error('Secret de migration dupliqué');
      seen.add(key);
      const { source, value } = item;
      if (![source, value].every(v => v === null || (typeof v === 'string' && v.length > 0))) {
        throw new Error('Valeur de migration invalide');
      }
      if (read(LEGACY_SERVICE, key) !== source) throw new Error('Le coffre historique a changé : recalculer la migration');
      const previous = read(scope.service, key);
      if (previous !== null && previous !== value) throw new Error('Conflit dans le coffre de profil : aucun secret remplacé');
      return Object.freeze({ key, source, value, previous });
    });
    if (validate(Object.freeze(items.slice())) !== true) throw new Error('Compatibilité des secrets non confirmée');
    // Recheck after validation (which may involve reading the entire mailstore).
    for (const item of items) {
      if (read(LEGACY_SERVICE, item.key) !== item.source || read(scope.service, item.key) !== item.previous) {
        throw new Error('Le trousseau a changé pendant la validation');
      }
    }
    const touched = [];
    try {
      for (const item of items) {
        if (item.value === null || item.previous === item.value) continue;
        touched.push(item); // setPassword may write and THEN throw
        write(scope.service, item.key, item.value);
      }
      for (const item of items) {
        if (read(scope.service, item.key) !== item.value) throw new Error('Vérification finale du coffre impossible');
        if (read(LEGACY_SERVICE, item.key) !== item.source) throw new Error('Le coffre historique a changé pendant la migration');
      }
      atomicFile.writeJsonAtomicSync(scope.marker, { format: FORMAT, version: 1, service: scope.service });
    } catch (error) {
      // Atomic rename may have succeeded before a directory fsync error.
      // If the marker exists, preserve the destination: never roll back a
      // published vault to an empty one. Stop startup and diagnose instead.
      let committed;
      try { committed = readMarker(scope); }
      catch { throw new Error('État du marqueur incertain : coffre préservé, intervention nécessaire'); }
      if (committed) throw new Error('Coffre de profil publié, confirmation de persistance impossible');
      let failed = false;
      for (const item of touched.reverse()) {
        try {
          const actual = read(scope.service, item.key);
          if (actual === item.previous) continue;
          if (actual !== item.value) { failed = true; continue; }
          remove(scope.service, item.key);
        } catch { failed = true; }
      }
      if (failed) throw new Error('Migration interrompue : retour arrière incomplet du coffre de profil');
      throw new Error('Migration interrompue : coffre historique préservé, retour arrière effectué');
    }
    return { migrated: true, copied: items.filter(item => item.value !== null).length };
  }
  return Object.freeze({ scope, isReady: () => readMarker(scope), inspectLegacy, inspectPending, migrate, readRaw, writeRaw, removeRaw, readRestoreSnapshot, saveRestoreSnapshot, removeRestoreSnapshot });
}
module.exports = { profileScope, createProfileKeyring, accountKey, serviceKey, validateKey, LEGACY_SERVICE };
