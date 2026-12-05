'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const LOCK = '.libramail-profile.lock';
const RECOVERY = '.libramail-profile.recovery.lock';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lm072-profile-lock-'));
const realStatfsSync = fs.statfsSync.bind(fs);

// Lock-protocol tests need a deterministic local-filesystem classification.
// Only the isolated temporary test tree is reported as ext4; the real home
// directory check below continues to use the host's actual filesystem type.
const localTestRoot = path.resolve(process.argv[3] || base);
fs.statfsSync = (target, options) => {
  const resolved = path.resolve(String(target));
  if (resolved === localTestRoot || resolved.startsWith(`${localTestRoot}${path.sep}`)) {
    return { type: options?.bigint ? 0xEF53n : 0xEF53 };
  }
  return realStatfsSync(target, options);
};

const {
  acquireProfileLock,
  getBootIdentity,
  getMachineIdentity,
  getPidNamespace,
  parseDarwinProcessStartIdentity,
  isKnownLocalFilesystem,
} = require('../engine/lib/profile_lock');

function makeRoot(parent, name) {
  const root = path.join(parent, name);
  fs.mkdirSync(root, { recursive: true });
  return fs.realpathSync.native(root);
}

function readOwner(root) {
  return JSON.parse(fs.readFileSync(path.join(root, LOCK), 'utf8'));
}

function writeOwner(root, owner) {
  fs.writeFileSync(path.join(root, LOCK), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
}

function makeStaleMainLock(root) {
  const lock = acquireProfileLock(root);
  const owner = readOwner(root);
  lock.release();
  owner.processStart = `${owner.processStart}:interrupted-main`;
  writeOwner(root, owner);
  return owner;
}

function addRecoveryOwner(root, sourceOwner, suffix = 'interrupted') {
  const directory = path.join(root, RECOVERY);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner = {
    ...sourceOwner,
    version: 2,
    role: 'recovery',
    nonce: crypto.randomUUID(),
    processStart: `${sourceOwner.processStart}:${suffix}`,
  };
  const file = path.join(directory, `owner-${owner.nonce}.json`);
  fs.writeFileSync(file, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  return owner;
}

function waitFor(predicate, message, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error(message));
      setTimeout(poll, 10);
    };
    poll();
  });
}

function launchRaceChild(root, readyPath, startPath, markerPath) {
  const child = spawn(process.execPath, [
    __filename, 'recover-race', root, readyPath, startPath, markerPath,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const result = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  return { child, result };
}

async function runConcurrentRecoveryTest(parent) {
  const root = makeRoot(parent, 'recovery-race');
  const staleMain = makeStaleMainLock(root);
  addRecoveryOwner(root, staleMain, 'abandoned-gate');

  const readyA = path.join(parent, 'race-a.ready');
  const readyB = path.join(parent, 'race-b.ready');
  const start = path.join(parent, 'race.start');
  const marker = path.join(parent, 'race.winner');
  const a = launchRaceChild(root, readyA, start, marker);
  const b = launchRaceChild(root, readyB, start, marker);

  try {
    await waitFor(
      () => fs.existsSync(readyA) && fs.existsSync(readyB),
      'Les deux processus de concurrence ne sont pas prêts.'
    );
  } catch (error) {
    a.child.kill();
    b.child.kill();
    throw error;
  }
  fs.writeFileSync(start, 'go');
  const results = await Promise.all([a.result, b.result]);

  assert.equal(results.filter(result => result.code === 0).length, 1,
    `Un seul processus doit récupérer le profil : ${JSON.stringify(results)}`);
  assert.equal(results.filter(result => result.code === 2).length, 1,
    `Le second processus doit être refusé : ${JSON.stringify(results)}`);
  const successFiles = fs.readdirSync(parent).filter(name => /^race\.winner\.\d+\.success$/.test(name));
  assert.equal(successFiles.length, 1, 'Un seul processus doit avoir acquis le profil.');
  assert(!fs.existsSync(marker), 'Le marqueur d’occupation doit être libéré.');
  assert(!fs.existsSync(path.join(root, RECOVERY)), 'Le verrou de récupération doit être libéré.');
  assert(!fs.existsSync(path.join(root, LOCK)), 'Le verrou principal doit être libéré après le test.');
}

if (process.argv[2] === 'crash') {
  const root = process.argv[3];
  acquireProfileLock(root);
  process.kill(process.pid, 'SIGKILL');
  throw new Error('SIGKILL non appliqué');
} else if (process.argv[2] === 'recover-race') {
  const root = process.argv[3];
  const readyPath = process.argv[4];
  const startPath = process.argv[5];
  const markerPath = process.argv[6];
  fs.writeFileSync(readyPath, 'ready');
  const poll = () => {
    if (!fs.existsSync(startPath)) return setTimeout(poll, 5);
    let lock;
    try {
      lock = acquireProfileLock(root);
      fs.writeFileSync(markerPath, String(process.pid), { flag: 'wx' });
      fs.writeFileSync(`${markerPath}.${process.pid}.success`, 'acquired');
      setTimeout(() => {
        lock.release();
        try { fs.unlinkSync(markerPath); } catch {}
        process.exit(0);
      }, 1800);
    } catch (error) {
      try { lock?.release(); } catch {}
      process.stderr.write(`${error.message}\n`);
      process.exit(2);
    }
  };
  poll();
} else {
  (async () => {
    try {
      // A second live engine must never recover or replace the active owner.
      {
        const root = makeRoot(base, 'active');
        const lock = acquireProfileLock(root);
        const original = fs.readFileSync(path.join(root, LOCK), 'utf8');
        assert.throws(() => acquireProfileLock(root), /déjà utilisé/);
        assert.equal(fs.readFileSync(path.join(root, LOCK), 'utf8'), original);
        lock.release();
        assert(!fs.existsSync(path.join(root, LOCK)));
      }

      // macOS process start identities are normalized independently of the
      // caller's locale/timezone and represented as a numeric UTC epoch.
      {
        const first = parseDarwinProcessStartIdentity('Sat Dec  5 19:00:00 2026');
        const normalized = parseDarwinProcessStartIdentity('Sat Dec 5 19:00:00 2026');
        assert.equal(first, 'darwin:1796497200000');
        assert.equal(normalized, first);
        const previousTimezone = process.env.TZ;
        try {
          process.env.TZ = 'Pacific/Auckland';
          assert.equal(parseDarwinProcessStartIdentity('Sat Dec 5 19:00:00 2026'), first);
        } finally {
          if (previousTimezone === undefined) delete process.env.TZ;
          else process.env.TZ = previousTimezone;
        }
        assert.equal(parseDarwinProcessStartIdentity(''), null);
        assert.equal(parseDarwinProcessStartIdentity('Sat Foo 5 19:00:00 2026'), null);
        assert.equal(parseDarwinProcessStartIdentity('Sat Dec 5 19:00:00 not-a-year'), null);
      }

      // The new record includes a boot and process-start identity.
      {
        const root = makeRoot(base, 'metadata');
        const lock = acquireProfileLock(root);
        const owner = readOwner(root);
        assert.equal(owner.version, 2);
        assert.equal(owner.pid, process.pid);
        assert.equal(owner.host, os.hostname());
        assert.equal(owner.platform, process.platform);
        assert.equal(owner.bootId, getBootIdentity());
        assert.equal(owner.machineId, getMachineIdentity());
        assert.equal(owner.pidNamespace, getPidNamespace());
        const scopeDigest = crypto.createHash('sha256')
          .update('LibraMail-profile-keyring-v1\0')
          .update(root)
          .digest('hex');
        assert.equal(lock.scope.service, `LibraMail.profile.v1.${scopeDigest}`);
        assert.equal(lock.scope.marker, path.join(root, '.libramail-keyring-v1.json'));
        assert.equal(typeof owner.processStart, 'string');
        assert(owner.processStart.length > 0);
        lock.release();
      }

      // A PID reused by another process is stale when its start identity differs.
      {
        const root = makeRoot(base, 'pid-reuse');
        const first = acquireProfileLock(root);
        const stale = readOwner(root);
        first.release();
        stale.processStart = `${stale.processStart}:previous-process`;
        writeOwner(root, stale);

        const recovered = acquireProfileLock(root);
        const current = readOwner(root);
        assert.equal(current.pid, process.pid);
        assert.notEqual(current.processStart, stale.processStart);
        assert(!fs.existsSync(path.join(root, RECOVERY)));
        assert(!fs.readdirSync(root).some(name => name.endsWith('.tmp')));
        recovered.assertHeld();
        recovered.release();
      }

      // A reboot of the same machine invalidates every process from the previous
      // boot, so a lock from that boot can be recovered without guessing from PID.
      {
        const root = makeRoot(base, 'previous-boot');
        const first = acquireProfileLock(root);
        const previousBoot = readOwner(root);
        first.release();
        previousBoot.bootId = `${previousBoot.bootId}:previous-boot`;
        writeOwner(root, previousBoot);
        const recovered = acquireProfileLock(root);
        assert.equal(readOwner(root).pid, process.pid);
        recovered.release();
      }

      // A real SIGKILL leaves the v2 lock behind; the next engine recovers it.
      {
        const root = makeRoot(base, 'sigkill');
        const child = spawnSync(process.execPath, [__filename, 'crash', root], {
          encoding: 'utf8',
          timeout: 10000,
        });
        assert(
          child.signal === 'SIGKILL' || (process.platform === 'win32' && child.status !== 0),
          `Le processus de test n'a pas été interrompu : ${child.stderr || child.stdout}`
        );
        const stale = readOwner(root);
        assert.notEqual(stale.pid, process.pid);
        const recovered = acquireProfileLock(root);
        assert.equal(readOwner(root).pid, process.pid);
        assert(!fs.existsSync(path.join(root, RECOVERY)));
        recovered.release();
      }

      // The legacy 0.7.1 format is recovered only on a known local filesystem and
      // only when its PID is conclusively absent.
      {
        const root = makeRoot(base, 'legacy');
        const missingPid = 2147483647;
        let absent = false;
        try { process.kill(missingPid, 0); }
        catch (error) { absent = error.code === 'ESRCH'; }
        if (absent && isKnownLocalFilesystem(root)) {
          writeOwner(root, { pid: missingPid, nonce: crypto.randomUUID() });
          const recovered = acquireProfileLock(root);
          assert.equal(readOwner(root).pid, process.pid);
          recovered.release();
        }
      }

      // The Linux allow-list explicitly accepts eCryptfs and excludes volatile
      // or layered filesystems whose recovery semantics are not qualified.
      if (process.platform === 'linux') {
        const originalStatfsSync = fs.statfsSync;
        try {
          for (const unsupportedType of [0x01021994, 0x794C7630, 0x858458F6]) {
            fs.statfsSync = () => ({ type: BigInt(unsupportedType) });
            assert.equal(isKnownLocalFilesystem(base), false);
          }
          fs.statfsSync = () => ({ type: 0xF15Fn });
          assert.equal(isKnownLocalFilesystem(base), true);
        } finally {
          fs.statfsSync = originalStatfsSync;
        }
      }

      // Exercise the real user-home filesystem. eCryptfs is accepted; unknown,
      // network and overlay filesystems must fail closed for legacy recovery.
      {
        const homeRoot = fs.mkdtempSync(path.join(os.homedir(), '.libramail-072-lock-home-'));
        try {
          const missingPid = 2147483647;
          let absent = false;
          try { process.kill(missingPid, 0); }
          catch (error) { absent = error.code === 'ESRCH'; }
          if (absent) {
            writeOwner(homeRoot, { pid: missingPid, nonce: crypto.randomUUID() });
            if (isKnownLocalFilesystem(homeRoot)) {
              const recovered = acquireProfileLock(homeRoot);
              assert.equal(readOwner(homeRoot).pid, process.pid);
              recovered.release();
            } else {
              assert.throws(() => acquireProfileLock(homeRoot), /stockage ne peut pas être confirmé comme local/);
              assert.equal(readOwner(homeRoot).pid, missingPid);
            }
          }
        } finally {
          fs.rmSync(homeRoot, { recursive: true, force: true });
        }
      }

      // A legacy lock with a live PID is ambiguous and is never reclaimed.
      {
        const root = makeRoot(base, 'legacy-live');
        writeOwner(root, { pid: process.pid, nonce: crypto.randomUUID() });
        assert.throws(() => acquireProfileLock(root), /ancien verrou|PID existant|stockage ne peut être confirmé/);
        assert(fs.existsSync(path.join(root, LOCK)));
      }

      // A lock from another host or boot is never reclaimed from a shared profile.
      {
        const root = makeRoot(base, 'foreign');
        const first = acquireProfileLock(root);
        const foreign = readOwner(root);
        first.release();
        foreign.host = `${foreign.host}-different`;
        foreign.machineId = `${foreign.machineId}-different`;
        writeOwner(root, foreign);
        assert.throws(() => acquireProfileLock(root), /autre ordinateur/);
        assert.equal(readOwner(root).machineId, foreign.machineId);
      }

      // Corrupt main locks fail closed and remain untouched.
      {
        const root = makeRoot(base, 'corrupt');
        fs.writeFileSync(path.join(root, LOCK), '{broken');
        assert.throws(() => acquireProfileLock(root), /illisible/);
        assert.equal(fs.readFileSync(path.join(root, LOCK), 'utf8'), '{broken');
      }

      // A recovery gate left after a crash is reclaimed, including the empty
      // directory window between mkdir and publication of its owner record.
      {
        const root = makeRoot(base, 'recovery-gate-stale');
        const staleMain = makeStaleMainLock(root);
        addRecoveryOwner(root, staleMain, 'abandoned-recovery');
        const recovered = acquireProfileLock(root);
        assert.equal(readOwner(root).pid, process.pid);
        assert(!fs.existsSync(path.join(root, RECOVERY)));
        recovered.release();
      }
      {
        const root = makeRoot(base, 'recovery-gate-empty');
        makeStaleMainLock(root);
        fs.mkdirSync(path.join(root, RECOVERY), { mode: 0o700 });
        const recovered = acquireProfileLock(root);
        assert.equal(readOwner(root).pid, process.pid);
        assert(!fs.existsSync(path.join(root, RECOVERY)));
        recovered.release();
      }

      // Multiple stale owner records can only be removed when every owner is
      // conclusively dead; this covers an interrupted competing reclaim attempt.
      {
        const root = makeRoot(base, 'recovery-gate-multiple-stale');
        const staleMain = makeStaleMainLock(root);
        addRecoveryOwner(root, staleMain, 'abandoned-a');
        addRecoveryOwner(root, staleMain, 'abandoned-b');
        const recovered = acquireProfileLock(root);
        assert.equal(readOwner(root).pid, process.pid);
        assert(!fs.existsSync(path.join(root, RECOVERY)));
        recovered.release();
      }

      // A live recovery owner blocks startup and its files are not modified.
      {
        const root = makeRoot(base, 'recovery-gate-active');
        const staleMain = makeStaleMainLock(root);
        const activeRoot = makeRoot(base, 'recovery-gate-active-owner');
        const activeLock = acquireProfileLock(activeRoot);
        const activeOwner = readOwner(activeRoot);
        activeLock.release();
        activeOwner.role = 'recovery';
        activeOwner.nonce = crypto.randomUUID();
        const directory = path.join(root, RECOVERY);
        fs.mkdirSync(directory, { mode: 0o700 });
        const ownerPath = path.join(directory, `owner-${activeOwner.nonce}.json`);
        const raw = `${JSON.stringify(activeOwner)}\n`;
        fs.writeFileSync(ownerPath, raw, { mode: 0o600 });
        assert.throws(() => acquireProfileLock(root), /récupération.*cours|déjà en cours|déjà utilisé/i);
        assert.equal(readOwner(root).processStart, staleMain.processStart);
        assert.equal(fs.readFileSync(ownerPath, 'utf8'), raw);
      }

      // Unknown entries and the previous development-only file format fail closed.
      {
        const root = makeRoot(base, 'recovery-gate-corrupt');
        makeStaleMainLock(root);
        const directory = path.join(root, RECOVERY);
        fs.mkdirSync(directory, { mode: 0o700 });
        fs.writeFileSync(path.join(directory, 'unexpected.txt'), 'do not remove');
        assert.throws(() => acquireProfileLock(root), /Contenu du verrou de récupération.*invalide/);
        assert.equal(fs.readFileSync(path.join(directory, 'unexpected.txt'), 'utf8'), 'do not remove');
      }
      {
        const root = makeRoot(base, 'recovery-gate-legacy-file');
        makeStaleMainLock(root);
        fs.writeFileSync(path.join(root, RECOVERY), '{"interrupted":true}\n');
        assert.throws(() => acquireProfileLock(root), /Ancien verrou de récupération au format fichier/);
        assert.equal(fs.readFileSync(path.join(root, RECOVERY), 'utf8'), '{"interrupted":true}\n');
      }

      // A recovery gate is not considered released when rmdir fails for any
      // reason other than ENOENT. The next startup can retry after the error
      // condition is removed, without leaving a false successful handover.
      for (const code of ['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES']) {
        const root = makeRoot(base, `recovery-release-${code.toLowerCase()}`);
        makeStaleMainLock(root);
        const directory = path.join(root, RECOVERY);
        const originalRmdirSync = fs.rmdirSync;
        fs.rmdirSync = (target, ...args) => {
          if (path.resolve(String(target)) === directory) {
            const error = new Error(`Simulated rmdir failure: ${code}`);
            error.code = code;
            throw error;
          }
          return originalRmdirSync(target, ...args);
        };
        try {
          assert.throws(
            () => acquireProfileLock(root),
            /Impossible de finaliser le verrou de récupération/,
            `Une erreur ${code} ne doit pas être considérée comme une libération réussie.`
          );
        } finally {
          fs.rmdirSync = originalRmdirSync;
        }
        assert(fs.existsSync(directory), `Le gate doit rester visible après ${code}.`);
        assert(!fs.existsSync(path.join(root, LOCK)), `Aucun verrou moteur ne doit être publié après ${code}.`);
        const retried = acquireProfileLock(root);
        retried.assertHeld();
        assert(!fs.existsSync(directory), `Le gate abandonné doit être récupérable après ${code}.`);
        retried.release();
      }

      // Only one of two simultaneous processes can reclaim the same stale
      // recovery gate and acquire the profile lock.
      await runConcurrentRecoveryTest(base);

      // release() must not remove a lock record that no longer belongs to it.
      {
        const root = makeRoot(base, 'release-owner-check');
        const lock = acquireProfileLock(root);
        const replacement = readOwner(root);
        replacement.nonce = crypto.randomUUID();
        writeOwner(root, replacement);
        assert.throws(() => lock.assertHeld(), /Verrou du profil LibraMail perdu/);
        lock.release();
        assert(fs.existsSync(path.join(root, LOCK)));
      }

      // Backend shutdown explicitly releases the lock on normal and fallback
      // paths; the bounded timer is armed before potentially fragile cleanup.
      {
        const backend = fs.readFileSync(path.join(__dirname, '../engine/backend.js'), 'utf8');
        const shutdownStart = backend.indexOf('function shutdown(exitCode = 0)');
        const shutdownEnd = backend.indexOf('async function initializeAccount', shutdownStart);
        const shutdown = backend.slice(shutdownStart, shutdownEnd);
        assert(shutdown.includes('profileRuntime.release()'));
        assert(shutdown.indexOf('forceTimer = setTimeout') < shutdown.indexOf('runCleanup'));
        assert(backend.includes("process.on('SIGTERM', () => shutdown(0))"));
        assert(backend.includes("process.on('SIGINT', () => shutdown(0))"));
        assert(backend.includes('shutdown(1);'));
      }

      console.log('[OK] LibraMail 0.7.2 : verrou v2, PID réutilisé, reboot, SIGKILL, reprise du verrou de récupération, libération fail-secure, identité macOS, concurrence, eCryptfs et arrêt explicite');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  })().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
