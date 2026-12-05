'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const LOCK_FILE = '.libramail-profile.lock';
const RECOVERY_DIR = '.libramail-profile.recovery.lock';
const RECOVERY_OWNER_PREFIX = 'owner-';
const MAX_LOCK_BYTES = 4096;
const commandDiagnostics = [];

// Linux filesystem magic values known to be local. eCryptfs is included because
// it is commonly layered over a local filesystem and is used by Linux Mint.
const LOCAL_LINUX_FILESYSTEMS = new Set([
  0xEF53,       // ext2/3/4
  0x58465342,   // XFS
  0x9123683E,   // Btrfs
  0xF2F52010,   // F2FS
  0x2FC12FC1,   // ZFS
  0xF15F,       // eCryptfs
]);

function runCommand(command, args, timeout = 2500, env = process.env, diagnosticLabel = command) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 64 * 1024,
    env,
  });

  const stdout = String(result.stdout || '').trim();

  if (result.error || result.status !== 0 || !stdout) {
    const stderr = String(result.stderr || '')
      .trim().replace(/\s+/g, ' ').slice(0, 180);

    const reason = result.error
      ? `${result.error.code || result.error.name}: ${result.error.message}`
      : `exit=${result.status}, signal=${result.signal || 'none'}${stdout ? '' : ', stdout vide'}`;

    commandDiagnostics.push(
      `${diagnosticLabel}: ${reason}${stderr ? `; stderr=${stderr}` : ''}`
    );
  }

  if (result.error || result.status !== 0) return null;
  return stdout;
}

function readMachineIdentity() {
  if (process.platform === 'linux') {
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const value = fs.readFileSync(file, 'utf8').trim().toLowerCase();
        if (/^[a-f0-9]{32}$/.test(value)) return `linux:${value}`;
      } catch {}
    }
    return null;
  }

  if (process.platform === 'darwin') {
    const output = runCommand('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
      || runCommand('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
    const match = output?.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
    return match ? `darwin:${match[1].toLowerCase()}` : null;
  }

  if (process.platform === 'win32') {
    const value = runCommand('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $v=(Get-ItemPropertyValue -Path 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid -ErrorAction Stop); [Console]::Write($v)",
    ], 2500, process.env, 'windows-machine-id');
    return value ? `windows:${value.toLowerCase()}` : null;
  }

  return null;
}

let machineIdentityLoaded = false;
let machineIdentityCache = null;
function getMachineIdentity() {
  if (!machineIdentityLoaded) {
    machineIdentityCache = readMachineIdentity();
    machineIdentityLoaded = true;
  }
  return machineIdentityCache;
}

function readBootIdentity() {
  if (process.platform === 'linux') {
    try {
      const value = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return value || null;
    } catch {
      return null;
    }
  }

  if (process.platform === 'darwin') {
    const value = runCommand('sysctl', ['-n', 'kern.boottime']);
    const match = value?.match(/\bsec\s*=\s*(\d+)(?:\s+usec\s*=\s*(\d+))?/);
    if (match) return `darwin:${match[1]}:${match[2] || '0'}`;
    return null;
  }

  if (process.platform === 'win32') {
    const value = runCommand('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $v=(Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime().Ticks; [Console]::Write($v)",
    ], 2500, process.env, 'windows-boot-id');
    return value && /^\d+$/.test(value) ? `windows:${value}` : null;
  }

  return null;
}

let bootIdentityLoaded = false;
let bootIdentityCache = null;
function getBootIdentity() {
  if (!bootIdentityLoaded) {
    bootIdentityCache = readBootIdentity();
    bootIdentityLoaded = true;
  }
  return bootIdentityCache;
}

function parseDarwinProcessStartIdentity(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(normalized)) {
    return null;
  }
  // `ps lstart` has only second precision. Force its locale and timezone at
  // the call site, then convert the normalized UTC value to a numeric epoch.
  // If a PID is reused within the same second this can conservatively classify
  // the new process as active (a safe refusal), never as stale.
  const timestamp = Date.parse(`${normalized} UTC`);
  return Number.isSafeInteger(timestamp) && timestamp > 0
    ? `darwin:${timestamp}`
    : null;
}

function readProcessStartIdentity(pid) {
  if (process.platform === 'linux') {
    let raw;
    try {
      raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
    const end = raw.lastIndexOf(')');
    if (end < 0) throw new Error('Identité du processus Linux illisible');
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    const state = fields[0];
    const startTicks = fields[19]; // /proc/<pid>/stat field 22
    if (state === 'Z' || state === 'X') return null;
    if (!/^\d+$/.test(startTicks || '')) throw new Error('Identité du processus Linux incomplète');
    return `linux:${startTicks}`;
  }

  if (process.platform === 'darwin') {
    const value = runCommand('/bin/ps', ['-p', String(pid), '-o', 'lstart='], 2500, {
      ...process.env,
      LC_ALL: 'C',
      LANG: 'C',
      TZ: 'UTC',
    });
    return parseDarwinProcessStartIdentity(value);
  }

  if (process.platform === 'win32') {
    const value = runCommand('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference='Stop'; $p=Get-Process -Id ${Number(pid)} -ErrorAction Stop; [Console]::Write($p.StartTime.ToUniversalTime().Ticks)`,
    ], 10000, process.env, 'windows-process-start');
    return value && /^\d+$/.test(value) ? `windows:${value}` : null;
  }

  return null;
}

function inspectProcess(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return { state: 'dead' };
    return { state: 'unknown', reason: error.code || error.message };
  }

  try {
    const identity = readProcessStartIdentity(pid);
    if (identity === null) {
      // On Linux, a zombie cannot execute or access the profile anymore.
      if (process.platform === 'linux') return { state: 'dead' };
      return { state: 'unknown', reason: 'Identité du processus indisponible' };
    }
    return { state: 'alive', identity };
  } catch (error) {
    return { state: 'unknown', reason: error.message };
  }
}

function getPidNamespace() {
  if (process.platform !== 'linux') return null;
  try { return fs.readlinkSync('/proc/self/ns/pid'); }
  catch { return null; }
}

function createOwnerRecord(role = 'engine') {
  commandDiagnostics.length = 0;

  const processStart = readProcessStartIdentity(process.pid);
  const bootId = getBootIdentity();
  const machineId = getMachineIdentity();
  const pidNamespace = getPidNamespace();
  const host = os.hostname();

  const missing = [];
  if (!processStart) missing.push('processStart');
  if (!bootId) missing.push('bootId');
  if (!machineId) missing.push('machineId');
  if (!host) missing.push('host');
  if (process.platform === 'linux' && !pidNamespace) {
    missing.push('pidNamespace');
  }

  if (missing.length) {
    const details = commandDiagnostics.length
      ? `; commandes: ${commandDiagnostics.join(' | ')}`
      : '; aucune erreur de commande enregistrée (sortie vide ou format inattendu possible)';

    throw new Error(
      `Impossible d’établir une identité fiable : verrouillage du profil refusé. Identité absente : ${missing.join(', ')}${details}`
    );
  }

  commandDiagnostics.length = 0;

  return {
    version: 2,
    role,
    pid: process.pid,
    nonce: crypto.randomUUID(),
    host,
    platform: process.platform,
    machineId,
    bootId,
    pidNamespace,
    processStart,
  };
}

function parseOwner(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_LOCK_BYTES) {
    throw new Error('Fichier de verrouillage LibraMail invalide : intervention nécessaire');
  }
  let owner;
  try { owner = JSON.parse(raw); }
  catch { throw new Error('Fichier de verrouillage LibraMail illisible : intervention nécessaire'); }

  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
    || typeof owner.nonce !== 'string' || owner.nonce.length < 16) {
    throw new Error('Fichier de verrouillage LibraMail invalide : intervention nécessaire');
  }

  // 0.7.1 and earlier used only { pid, nonce }. Keep this format readable so
  // an abandoned local lock can be recovered after a confirmed dead PID.
  if (owner.version === undefined) return { ...owner, legacy: true };
  if (owner.version !== 2
    || !['engine', 'recovery'].includes(owner.role)
    || typeof owner.host !== 'string' || !owner.host
    || typeof owner.platform !== 'string' || !owner.platform
    || typeof owner.machineId !== 'string' || !owner.machineId
    || typeof owner.bootId !== 'string' || !owner.bootId
    || (owner.platform === 'linux' && (typeof owner.pidNamespace !== 'string' || !owner.pidNamespace))
    || typeof owner.processStart !== 'string' || !owner.processStart) {
    throw new Error('Format du verrou LibraMail inconnu ou incomplet : intervention nécessaire');
  }
  return { ...owner, legacy: false };
}

function isKnownLocalFilesystem(root) {
  if (process.platform === 'linux') {
    try {
      const type = Number(fs.statfsSync(root, { bigint: true }).type);
      return LOCAL_LINUX_FILESYSTEMS.has(type);
    } catch {
      return false;
    }
  }

  if (process.platform === 'darwin') {
    const output = runCommand('/sbin/mount', []) || runCommand('mount', []);
    if (!output) return false;
    let best = null;
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^(.+?) on (.+?) \((.*)\)$/);
      if (!match) continue;
      const mountPoint = match[2].replace(/\\040/g, ' ');
      if (root !== mountPoint && !root.startsWith(`${mountPoint.replace(/\/$/, '')}/`)) continue;
      if (!best || mountPoint.length > best.mountPoint.length) {
        best = { mountPoint, options: match[3].split(',').map(value => value.trim()) };
      }
    }
    if (!best?.options.includes('local')) return false;
    const diskInfo = runCommand('/usr/sbin/diskutil', ['info', '-plist', root])
      || runCommand('diskutil', ['info', '-plist', root]);
    const internal = diskInfo?.match(/<key>Internal<\/key>\s*<(true|false)\s*\/>/);
    return internal?.[1] === 'true';
  }

  if (process.platform === 'win32') {
    const rootPath = path.win32.parse(root).root;
    if (!rootPath || rootPath.startsWith('\\\\')) return false;
    const drive = rootPath.slice(0, 2).toUpperCase();
    const value = runCommand('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference='Stop'; $v=Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}'" -ErrorAction Stop; if ($v) { [Console]::Write([int]$v.DriveType) }`,
    ]);
    return value === '3'; // fixed local disk only; removable/network volumes fail closed
  }

  return false;
}

function classifyOwner(owner, root) {
  if (owner.legacy) {
    if (!isKnownLocalFilesystem(root)) {
      return {
        state: 'unknown',
        message: 'Ancien verrou 0.7.1 : le stockage ne peut pas être confirmé comme local. Récupération automatique refusée.',
      };
    }
    const processState = inspectProcess(owner.pid);
    if (processState.state === 'dead') return { state: 'stale' };
    if (processState.state === 'alive') {
      return {
        state: 'active',
        message: `Profil LibraMail déjà utilisé ou verrou ancien associé à un PID existant (${owner.pid}).`,
      };
    }
    return {
      state: 'unknown',
      message: 'Impossible de vérifier le propriétaire de cet ancien verrou : récupération automatique refusée.',
    };
  }

  const currentMachine = getMachineIdentity();
  if (owner.platform !== process.platform
    || owner.host !== os.hostname()
    || !currentMachine
    || owner.machineId !== currentMachine) {
    return {
      state: 'foreign',
      message: 'Verrou LibraMail provenant d’un autre ordinateur : récupération automatique refusée.',
    };
  }

  if (process.platform === 'linux' && owner.pidNamespace !== getPidNamespace()) {
    return {
      state: 'foreign',
      message: 'Verrou LibraMail provenant d’un autre espace de processus : récupération automatique refusée.',
    };
  }

  const currentBoot = getBootIdentity();
  if (!currentBoot) {
    return {
      state: 'unknown',
      message: 'Impossible d’identifier le démarrage du système : récupération automatique refusée.',
    };
  }
  // A different boot on the same machine proves that the previous process
  // cannot still be alive. This is the normal post-reboot recovery case.
  if (owner.bootId !== currentBoot) return { state: 'stale' };

  const processState = inspectProcess(owner.pid);
  if (processState.state === 'dead') return { state: 'stale' };
  if (processState.state === 'unknown') {
    return {
      state: 'unknown',
      message: 'Impossible de vérifier l’identité du processus propriétaire : récupération automatique refusée.',
    };
  }
  if (processState.identity === owner.processStart) {
    return {
      state: 'active',
      message: `Profil LibraMail déjà utilisé par une autre instance (PID ${owner.pid}).`,
    };
  }
  // The PID exists, but its process start identity differs: the PID was reused.
  return { state: 'stale' };
}

function readLockFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_LOCK_BYTES) {
    throw new Error('Fichier de verrouillage LibraMail invalide : intervention nécessaire');
  }
  return fs.readFileSync(file, 'utf8');
}

function writeExclusiveFile(file, raw) {
  let fd;
  let created = false;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, raw, 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
      fd = undefined;
    }
    if (created) {
      try { fs.unlinkSync(file); } catch {}
    }
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function removeOwnedFile(file, raw) {
  try {
    if (fs.readFileSync(file, 'utf8') !== raw) return false;
    fs.unlinkSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    return false;
  }
}

function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Directory fsync is unavailable on some supported platforms/filesystems.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function createLockHandle(scope, file, ownerRaw) {
  let released = false;
  function release() {
    if (released) return true;
    const removed = removeOwnedFile(file, ownerRaw);
    if (!removed) return false;
    syncDirectory(path.dirname(file));
    released = true;
    process.removeListener('exit', release);
    return true;
  }
  function assertHeld() {
    if (released || readLockFile(file) !== ownerRaw) {
      throw new Error('Verrou du profil LibraMail perdu');
    }
  }
  process.once('exit', release);
  return Object.freeze({ scope, assertHeld, release });
}

// Lifetime lock for cooperating engines. A v2 owner records the machine, boot
// and process-start identity so PID reuse cannot make a live profile look stale.
// A directory gate serializes recovery and remains reclaimable after a crash;
// the profile-lock path is atomically replaced during the handover.
function recoveryOwnerFileName(owner) {
  return `${RECOVERY_OWNER_PREFIX}${owner.nonce}.json`;
}

function inspectRecoveryGate(directory) {
  let stat;
  try { stat = fs.lstatSync(directory); }
  catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
  if (stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error('Ancien verrou de récupération au format fichier détecté : vérification manuelle nécessaire avant toute reprise.');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Verrou de récupération LibraMail invalide : intervention nécessaire');
  }

  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return { state: 'absent' };
    throw error;
  }
  if (entries.length === 0) return { state: 'empty' };
  if (entries.length > 8) {
    throw new Error('Verrou de récupération LibraMail incohérent : trop de propriétaires, intervention nécessaire');
  }

  const owners = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()
      || !/^owner-[0-9a-f-]{36}\.json$/.test(entry.name)) {
      throw new Error('Contenu du verrou de récupération LibraMail invalide : intervention nécessaire');
    }
    const ownerPath = path.join(directory, entry.name);
    const raw = readLockFile(ownerPath);
    const owner = parseOwner(raw);
    if (owner.legacy || owner.version !== 2 || owner.role !== 'recovery'
      || entry.name !== recoveryOwnerFileName(owner)) {
      throw new Error('Identité du verrou de récupération LibraMail invalide : intervention nécessaire');
    }
    owners.push({ owner, ownerPath, raw });
  }
  return { state: 'owned', owners };
}

// The recovery gate is a directory created with mkdir (an atomic operation).
// Each owner record has a nonce-specific filename. If two processes race while
// reclaiming an abandoned empty directory, one may remove the other's still-
// empty directory; that process then fails its atomic rename and cannot proceed.
// Once an owner file exists, rmdir cannot remove the directory. This avoids a
// stale-gate unlink race without relying on platform-specific native locks.
function reclaimInterruptedRecoveryGate(directory, root) {
  const snapshot = inspectRecoveryGate(directory);
  if (snapshot.state === 'absent') return true;

  if (snapshot.state === 'owned') {
    const classifications = snapshot.owners.map(item => ({
      ...item,
      classification: classifyOwner(item.owner, root),
    }));
    const active = classifications.find(item => item.classification.state === 'active');
    if (active) {
      throw new Error(active.classification.message || 'Une récupération du profil est déjà en cours.');
    }
    const uncertain = classifications.find(item => item.classification.state !== 'stale');
    if (uncertain) {
      throw new Error(uncertain.classification.message || 'Propriétaire du verrou de récupération indéterminé : récupération automatique refusée.');
    }
  }

  if (!isKnownLocalFilesystem(root)) {
    throw new Error('Le stockage du profil ne peut pas être confirmé comme local : récupération du verrou refusée.');
  }

  if (snapshot.state === 'owned') {
    // Remove only the exact nonce-specific owner files observed above. If a
    // competing process has replaced the gate, its differently named owner
    // file is never removed by this cleanup.
    for (const item of snapshot.owners) {
      if (!removeOwnedFile(item.ownerPath, item.raw)) {
        return false;
      }
    }
  }

  try {
    fs.rmdirSync(directory); // succeeds only while the directory is empty
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST' || error.code === 'EPERM') return false;
    throw error;
  }
  syncDirectory(root);
  return true;
}

function createRecoveryGate(directory, root, owner) {
  const ownerRaw = `${JSON.stringify(owner)}\n`;
  const ownerPath = path.join(directory, recoveryOwnerFileName(owner));
  const temporary = path.join(root, `.libramail-profile-recovery-${owner.nonce}.tmp`);
  writeExclusiveFile(temporary, ownerRaw);

  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    if (error.code === 'EEXIST') {
      const conflict = new Error('Récupération du profil déjà en cours ou interrompue : vérification nécessaire.');
      conflict.code = 'EEXIST';
      throw conflict;
    }
    throw error;
  }

  let released = false;
  function assertHeld() {
    if (released) throw new Error('Verrou de récupération LibraMail perdu');
    const snapshot = inspectRecoveryGate(directory);
    if (snapshot.state !== 'owned' || snapshot.owners.length !== 1
      || snapshot.owners[0].ownerPath !== ownerPath
      || snapshot.owners[0].raw !== ownerRaw) {
      throw new Error('Verrou de récupération LibraMail perdu ou concurrencé');
    }
  }
  function release() {
    if (released) return true;
    if (!removeOwnedFile(ownerPath, ownerRaw)) return false;
    try { fs.rmdirSync(directory); }
    catch (error) {
      // ENOENT proves that the gate directory is already absent. Every other
      // error means the gate may still exist and must not be reported released.
      if (error.code !== 'ENOENT') return false;
    }
    syncDirectory(root);
    released = true;
    return true;
  }

  try {
    // Publish the fully written owner record only after the exclusive mkdir.
    // If a concurrent stale-gate cleanup removed our empty directory, rename
    // fails (or the final single-owner check fails) and this process aborts.
    fs.renameSync(temporary, ownerPath);
    syncDirectory(directory);
    syncDirectory(root);
    assertHeld();
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    removeOwnedFile(ownerPath, ownerRaw);
    try { fs.rmdirSync(directory); } catch {}
    syncDirectory(root);
    throw error;
  }

  return Object.freeze({ assertHeld, release });
}

// Lifetime lock for cooperating engines. A v2 owner records the machine, boot
// and process-start identity so PID reuse cannot make a live profile look stale.
// A directory-based recovery gate can itself be reclaimed after a crash.
function acquireProfileLock(stateRoot, retryCount = 0) {
  const root = fs.realpathSync.native(path.resolve(stateRoot));
  if (!fs.statSync(root).isDirectory()) throw new Error('Profil LibraMail invalide');
  const digest = crypto.createHash('sha256')
    .update('LibraMail-profile-keyring-v1\0')
    .update(root)
    .digest('hex');
  const scope = Object.freeze({
    root,
    service: `LibraMail.profile.v1.${digest}`,
    marker: path.join(root, '.libramail-keyring-v1.json'),
  });
  const file = path.join(scope.root, LOCK_FILE);
  const recoveryDirectory = path.join(scope.root, RECOVERY_DIR);
  const owner = createOwnerRecord();
  const ownerRaw = `${JSON.stringify(owner)}\n`;

  // Clear a recovery gate left by a dead process before trying the main lock.
  // Retry a bounded number of times if another contender wins the directory
  // race; an active or unverifiable owner always causes a fail-closed refusal.
  let gateCleared = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (reclaimInterruptedRecoveryGate(recoveryDirectory, scope.root)) {
      gateCleared = true;
      break;
    }
  }
  if (!gateCleared) {
    throw new Error('Une récupération concurrente du profil est en cours : réessayez dans quelques instants.');
  }

  try {
    writeExclusiveFile(file, ownerRaw);
    if (fs.existsSync(recoveryDirectory)) {
      removeOwnedFile(file, ownerRaw);
      throw new Error('Récupération du profil en cours : démarrage refusé, réessayez dans quelques instants.');
    }
    syncDirectory(scope.root);
    return createLockHandle(scope, file, ownerRaw);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }

  let existingRaw;
  try {
    existingRaw = readLockFile(file);
  } catch (error) {
    if (error.code === 'ENOENT' && retryCount < 2) return acquireProfileLock(stateRoot, retryCount + 1);
    throw error;
  }
  const existingOwner = parseOwner(existingRaw);
  if (!existingOwner.legacy && existingOwner.role !== 'engine') {
    throw new Error('Le fichier de verrou principal ne contient pas une identité de moteur valide : intervention nécessaire');
  }
  const classification = classifyOwner(existingOwner, scope.root);
  if (classification.state === 'active') throw new Error(classification.message || 'Profil LibraMail déjà utilisé');
  if (classification.state !== 'stale') {
    throw new Error(classification.message || 'Propriétaire du verrou indéterminé : récupération automatique refusée');
  }
  if (!isKnownLocalFilesystem(scope.root)) {
    throw new Error('Le stockage du profil ne peut pas être confirmé comme local : récupération automatique du verrou refusée.');
  }

  let recoveryGate = null;
  const recoveryOwner = createOwnerRecord('recovery');
  for (let attempt = 0; attempt < 3 && !recoveryGate; attempt++) {
    try {
      recoveryGate = createRecoveryGate(recoveryDirectory, scope.root, recoveryOwner);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!reclaimInterruptedRecoveryGate(recoveryDirectory, scope.root)) continue;
    }
  }
  if (!recoveryGate) {
    throw new Error('Impossible de prendre le verrou de récupération du profil : une autre instance intervient ou le verrou doit être vérifié.');
  }

  const temporary = path.join(scope.root, `.libramail-profile-lock-${owner.nonce}.tmp`);
  let replaced = false;
  try {
    recoveryGate.assertHeld();
    if (readLockFile(file) !== existingRaw) {
      throw new Error('Le verrou du profil a changé pendant la vérification : récupération annulée');
    }
    const latest = classifyOwner(parseOwner(existingRaw), scope.root);
    if (latest.state !== 'stale') {
      throw new Error(latest.message || 'Le propriétaire du verrou n’est plus considéré comme absent : récupération annulée');
    }
    if (!isKnownLocalFilesystem(scope.root)) {
      throw new Error('Le stockage du profil ne peut plus être confirmé comme local : récupération annulée.');
    }

    writeExclusiveFile(temporary, ownerRaw);
    recoveryGate.assertHeld();
    if (readLockFile(file) !== existingRaw) {
      throw new Error('Le verrou du profil a changé avant son remplacement : récupération annulée');
    }

    // Same-directory rename atomically publishes the new owner record without
    // intentionally removing the profile-lock path during the handover.
    fs.renameSync(temporary, file);
    replaced = true;
    syncDirectory(scope.root);
    if (!recoveryGate.release()) {
      removeOwnedFile(file, ownerRaw);
      throw new Error('Impossible de finaliser le verrou de récupération : intervention nécessaire');
    }
    syncDirectory(scope.root);
    console.warn(`[LibraMail] Verrou de profil orphelin récupéré (ancien PID ${existingOwner.pid}).`);
    return createLockHandle(scope, file, ownerRaw);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    if (replaced) removeOwnedFile(file, ownerRaw);
    recoveryGate.release();
    if (error.code === 'ENOENT' && retryCount < 2) {
      return acquireProfileLock(stateRoot, retryCount + 1);
    }
    throw error;
  }
}

module.exports = { acquireProfileLock, getBootIdentity, getMachineIdentity, getPidNamespace, readProcessStartIdentity, parseDarwinProcessStartIdentity, isKnownLocalFilesystem };
