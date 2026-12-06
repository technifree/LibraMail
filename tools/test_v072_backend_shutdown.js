#!/usr/bin/env node
'use strict';

// Qualification 0.7.2 : backend réel, profil vierge, RPC authentifié.
// Aucun compte personnel ; seul le trousseau OS est remplacé dans les enfants.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..');
const PORT = 47800;
const LOCK = '.libramail-profile.lock';
const GATE = '.libramail-profile.recovery.lock';
const AUTH = path.join('.runtime', 'rpc-auth.json');
const locksOnly = process.argv.includes('--locks-only');
const children = new Set();
const sockets = new Set();
let base;
let passed = 0;
let skipped = 0;
let interrupted = false;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function ok(label) { passed++; console.log(`[PASS] ${label}`); }
function skip(label) { skipped++; console.log(`[SKIP] ${label}`); }
function absent(root, name) {
  assert.equal(fs.existsSync(path.join(root, name)), false, `${name} encore présent`);
}
function read(root, name) { return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')); }
function makeRoot(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  return fs.realpathSync.native(dir);
}

// This function is serialized into a private, disposable Node preload. The
// real @napi-rs/keyring is NEVER loaded by a backend started by this test.
// Reads of the historical namespace see an empty vault. Writes are allowed
// exclusively in the namespace calculated from the fresh test profile.
function isolatedKeyringPreload() {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const Module = require('node:module');
  const assert = require('node:assert/strict');
  const root = fs.realpathSync.native(process.env.LIBRAMAIL_STATE_ROOT);
  const base = fs.realpathSync.native(process.env.LM072_TEST_BASE);
  assert.equal(path.dirname(root), base);
  assert.match(path.basename(base), /^\.libramail-072-test-/);
  const scope = 'LibraMail.profile.v1.' + crypto.createHash('sha256')
    .update('LibraMail-profile-keyring-v1\0').update(root).digest('hex');
  const file = path.join(root, '.test-keyring.json');
  function load() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  }
  function save(values) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(values), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  class Entry {
    constructor(service, key) { this.service = service; this.key = String(key); }
    getPassword() {
      if (this.service !== scope) return null;
      const values = load();
      return Object.hasOwn(values, this.key) ? values[this.key] : null;
    }
    setPassword(value) {
      assert.equal(this.service, scope, 'Écriture hors du coffre de test interdite');
      const values = load();
      Object.defineProperty(values, this.key, { value, enumerable: true, configurable: true, writable: true });
      save(values);
    }
    deletePassword() {
      assert.equal(this.service, scope, 'Suppression hors du coffre de test interdite');
      const values = load(); delete values[this.key]; save(values);
      return true;
    }
  }
  const original = Module._load;
  Module._load = function (request, ...args) {
    if (request === '@napi-rs/keyring') return { Entry };
    return original.call(this, request, ...args);
  };
}

function checkPortAvailable() {
  return new Promise((resolve, reject) => {
    const probe = net.connect({ host: '127.0.0.1', port: PORT });
    probe.setTimeout(1500);
    probe.once('connect', () => { probe.destroy(); reject(new Error('Port 47800 occupé : fermer LibraMail avant le test. Aucune instance existante ne sera arrêtée.')); });
    probe.once('error', e => { probe.destroy(); if (e.code === 'ECONNREFUSED') resolve(); else reject(e); });
    probe.once('timeout', () => { probe.destroy(); reject(new Error('Contrôle du port RPC expiré')); });
  });
}

async function waitFor(record, predicate, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (interrupted) throw new Error('Test interrompu');
    if (record.error) throw record.error;
    if (predicate()) return;
    if (record.done) throw new Error(`Backend arrêté avant ${label} (${record.code ?? record.signal})`);
    await sleep(50);
  }
  throw new Error(`Délai dépassé : ${label}`);
}
async function waitExit(record, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!record.done && Date.now() < deadline) await sleep(50);
  assert(record.done, `Le backend PID ${record.child.pid} ne s'est pas terminé`);
  if (record.error) throw record.error;
}

async function startBackend(root, preload) {
  await checkPortAvailable();
  absent(root, AUTH); // After a crash, handled separately by the caller below.
  return launchBackend(root, preload);
}
async function launchBackend(root, preload) {
  assert(!interrupted, 'Test interrompu');
  assert.equal(path.dirname(root), base);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(LIBRAMAIL_|NODE_OPTIONS$|NODE_PATH$|LM072_TEST_BASE$)/i.test(key)) delete env[key];
  }
  const home = path.join(root, '.test-home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  Object.assign(env, {
    LIBRAMAIL_STATE_ROOT: root, LM072_TEST_BASE: base,
    LIBRAMAIL_GOOGLE_CALENDAR_MOCK: '0', NODE_ENV: 'test',
    HOME: home, USERPROFILE: home,
    XDG_DATA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'), APPDATA: path.join(home, 'appdata'),
    LOCALAPPDATA: path.join(home, 'localappdata'),
  });
  const previousAuth = fs.existsSync(path.join(root, AUTH)) ? read(root, AUTH) : null;
  const child = spawn(process.execPath, ['--require', preload, path.join(ROOT, 'engine/backend.js')], {
    cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const record = { child, done: false, code: null, signal: null, error: null, logs: '' };
  children.add(record);
  const log = chunk => { record.logs = (record.logs + String(chunk)).slice(-16000); };
  child.stdout.on('data', log);
  child.stderr.on('data', log);
  child.once('error', e => { record.error = e; });
  child.once('close', (code, signal) => { Object.assign(record, { done: true, code, signal }); });
  await waitFor(record, () => {
    if (!fs.existsSync(path.join(root, AUTH))) return false;
    const auth = read(root, AUTH);
    // A previous crashed instance may have left its auth file behind.
    return auth.pid === child.pid && auth.token !== previousAuth?.token;
  }, 'publication de la session RPC', 60000);
  const auth = read(root, AUTH);
  assert.equal(auth.pid, child.pid);
  assert.equal(auth.port, PORT);
  assert.match(auth.token, /^[a-f0-9]{64}$/);
  const owner = read(root, LOCK);
  assert.equal(owner.version, 2);
  assert.equal(owner.pid, child.pid);
  assert.equal(owner.role, 'engine');
  assert.match(owner.nonce, /^[a-f0-9-]{36}$/i);
  const socket = await connectRpc(auth.token);
  record.socket = socket;
  record.owner = owner;
  record.root = root;
  const status = await rpc(socket, 'security.status');
  assert.equal(status.runtimeReady, true, 'Moteur non initialisé : SQLite/coffre à vérifier');
  assert.equal(status.recoveryOnly, false, 'Le moteur est en mode récupération seule');
  return record;
}

function connectRpc(token) {
  const WebSocket = require(path.join(ROOT, 'engine/node_modules/ws'));
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}`, `libramail-rpc-v1.${token}`, {
      handshakeTimeout: 8000, origin: 'null',
    });
    sockets.add(socket);
    socket.on('error', () => {}); // avoid uncaught errors during forced child exit
    const timer = setTimeout(() => { socket.terminate(); reject(new Error('Connexion RPC expirée')); }, 9000);
    socket.once('open', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', e => { clearTimeout(timer); reject(e); });
    socket.once('close', () => { sockets.delete(socket); });
  });
}
function rpc(socket, method) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const finish = (error, value) => {
      clearTimeout(timer); socket.off('message', message); socket.off('close', closed); socket.off('error', failed);
      if (error) reject(error); else resolve(value);
    };
    const closed = () => finish(new Error(`RPC ${method} : connexion fermée avant réponse`));
    const failed = e => finish(e);
    function message(data) {
      let reply; try { reply = JSON.parse(String(data)); } catch { return; }
      if (reply.id !== id) return;
      finish(reply.ok === true ? null : new Error(`RPC ${method} refusé : ${reply.error || 'erreur inconnue'}`), reply.result);
    }
    const timer = setTimeout(() => finish(new Error(`RPC ${method} : délai dépassé`)), 10000);
    socket.on('message', message); socket.once('close', closed); socket.once('error', failed);
    socket.send(JSON.stringify({ id, method, params: {} }), e => { if (e) finish(e); });
  });
}

async function verifyCleanExit(record) {
  await waitExit(record);
  assert.equal(record.code, 0, `Code de sortie inattendu (${record.code}, signal ${record.signal})`);
  assert.equal(record.signal, null);
  absent(record.root, LOCK); absent(record.root, GATE); absent(record.root, AUTH);
  await checkPortAvailable();
}
async function rpcStop(record) {
  assert.equal(await rpc(record.socket, 'app.shutdown'), true);
  // Leave the connection open: the backend must initiate WebSocket closure.
  await verifyCleanExit(record);
}

async function main() {
  const { acquireProfileLock, isKnownLocalFilesystem } = require('../engine/lib/profile_lock');
  // Use the real home filesystem, including eCryptfs on the affected laptop.
  // No statfs mock; no production profile is opened or modified.
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), '.libramail-072-test-')));
  fs.chmodSync(base, 0o700);
  console.log(`[TEST] ${process.platform} / Node ${process.version} / profil jetable ${base}`);
  {
    const root = makeRoot('idempotence');
    const lock = acquireProfileLock(root);
    assert.equal(lock.release(), true);
    assert.equal(lock.release(), true);
    absent(root, LOCK);
    const next = acquireProfileLock(root);
    assert.equal(lock.release(), true); // an old handle must not remove the new lock
    next.assertHeld();
    assert.equal(next.release(), true);
    absent(root, LOCK);
    ok('release() idempotent, y compris après acquisition par un nouveau propriétaire');
  }
  {
    const root = makeRoot('owner-check');
    const lock = acquireProfileLock(root);
    const replacement = { ...read(root, LOCK), nonce: crypto.randomUUID() };
    const raw = JSON.stringify(replacement) + '\n';
    fs.writeFileSync(path.join(root, LOCK), raw, { mode: 0o600 });
    assert.equal(lock.release(), false);
    assert.equal(fs.readFileSync(path.join(root, LOCK), 'utf8'), raw);
    ok('release() refuse et préserve le verrou d’un autre propriétaire');
  }
  if (locksOnly) { skip('Intégration backend non demandée (--locks-only)'); return; }
  const preload = path.join(base, 'keyring-test.cjs');
  fs.writeFileSync(preload, `(${isolatedKeyringPreload.toString()})();\n`, { mode: 0o600 });
  const root = makeRoot('backend');
  assert.equal(isKnownLocalFilesystem(root), true, 'Stockage de test non qualifié comme local : impossible de valider la récupération réelle');
  let first = await startBackend(root, preload);
  ok('Démarrage réel, verrou v2, RPC authentifié et runtime initialisé');
  const original = fs.readFileSync(path.join(root, LOCK), 'utf8');
  assert.throws(() => acquireProfileLock(root), /déjà utilisé/);
  assert.equal(fs.readFileSync(path.join(root, LOCK), 'utf8'), original);
  ok('Refus d’un accès concurrent pendant que le backend est actif');
  if (process.platform !== 'win32') {
    assert(first.child.kill('SIGTERM'), 'SIGTERM non envoyé');
    await verifyCleanExit(first);
    ok('SIGTERM réel : sortie 0, verrou/session supprimés, port libéré');
    const old = first.owner.nonce;
    first = await startBackend(root, preload);
    assert.notEqual(first.owner.nonce, old);
    ok('Redémarrage du même profil après SIGTERM');
  } else {
    skip('SIGTERM gracieux non disponible via ChildProcess.kill sous Windows ; arrêt RPC testé');
  }
  await rpcStop(first);
  ok('app.shutdown réel : réponse true, sortie 0 et libération du profil');
  const second = await startBackend(root, preload);
  assert.notEqual(second.owner.nonce, first.owner.nonce);
  ok('Redémarrage du même profil après app.shutdown');
  const beforeCrash = fs.readFileSync(path.join(root, LOCK), 'utf8');
  assert(second.child.kill('SIGKILL'), 'Arrêt forcé non envoyé');
  await waitExit(second);
  assert(second.signal === 'SIGKILL' || (process.platform === 'win32' && second.code !== 0), 'Arrêt forcé non démontré');
  assert.equal(fs.readFileSync(path.join(root, LOCK), 'utf8'), beforeCrash, 'Le scénario doit laisser le verrou orphelin réel');
  ok('Arrêt forcé réel : verrou orphelin conservé');
  await checkPortAvailable();
  // Keep the stale RPC file and stale lock untouched; backend must replace them.
  const recovered = await launchBackend(root, preload);
  assert.notEqual(recovered.owner.nonce, second.owner.nonce);
  absent(root, GATE);
  await waitFor(recovered, () => /Verrou de profil orphelin récupéré/.test(recovered.logs), 'journal de récupération', 5000);
  ok('Récupération automatique réelle et ouverture du même profil après crash');
  await rpcStop(recovered);
  ok('Dernier arrêt propre après récupération');
}

async function cleanup() {
  for (const socket of sockets) { try { socket.terminate(); } catch {} }
  for (const record of children) {
    if (!record.done) {
      try { record.child.kill('SIGTERM'); } catch {}
      try { await waitExit(record, 4000); } catch {}
      if (!record.done) {
        try { record.child.kill('SIGKILL'); } catch {}
        try { await waitExit(record, 5000); } catch {}
      }
    }
  }
  if (Array.from(children).some(record => !record.done)) {
    throw new Error(`Un processus de test n’est pas terminé ; profil temporaire conservé : ${base}`);
  }
  if (base) fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
function safeLog(s) { return s.replace(/[a-f0-9]{64}/gi, '[masqué]'); }
function stop() { interrupted = true; }
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
(async () => {
  let failed = false;
  try { await main(); }
  catch (error) {
    failed = true;
    console.error('[FAIL]', safeLog(error.stack || String(error)));
    for (const record of children) if (record.logs) console.error(`[Backend PID ${record.child.pid}]\n${safeLog(record.logs)}`);
  } finally {
    try { await cleanup(); }
    catch (error) { failed = true; console.error('[FAIL nettoyage]', error.message); }
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
  if (interrupted) failed = true;
  console.log(`[BILAN] ${passed} contrôle(s) réussi(s), ${skipped} non applicable(s)/non demandé(s), ${failed ? 'ÉCHEC' : 'OK'}`);
  process.exitCode = failed ? 1 : 0;
})();
