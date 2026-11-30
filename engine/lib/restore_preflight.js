'use strict';

// A9c1: stage and authenticate a backup without consulting or modifying the
// active keyring, security state, index or mailstore. Only the next phase
// may consume the staged directory, under the exclusive profile lock.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const backup = require('./backup');
const mailStore = require('./mail_store');
const master = require('./master_password');
const { inspectProfile, readAccounts } = require('./profile_keyring_migration');

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}
function validateEntries(entries) {
  const seen = new Map();
  for (const entry of entries) {
    const name = entry.name.replace(/\/$/, '');
    const key = name.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new Error('Chemin ZIP dupliqué ou ambigu');
    seen.set(key, entry.isDirectory);
    if (process.platform === 'win32' && name.split('/').some(part => /[:<>"|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
      throw new Error('Chemin ZIP incompatible avec Windows');
    }
    if (name.startsWith('data/') && /(?:\.db-(?:wal|shm|journal))$/i.test(name)) {
      throw new Error('Archive contenant des fichiers SQLite annexes : instantané incohérent');
    }
  }
  for (const name of seen.keys()) {
    let parent = path.posix.dirname(name);
    while (parent !== '.') {
      if (seen.get(parent) === false) throw new Error('Conflit de chemins ZIP');
      parent = path.posix.dirname(parent);
    }
  }
}

function checkLegacyPaths(data, Database) {
  const db = new Database(path.join(data, 'index.db'), { readonly: true, fileMustExist: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw new Error('Index SQLite endommagé');
    const cols = new Set(db.prepare('PRAGMA table_info(messages)').all().map(row => row.name));
    if (!cols.has('id') || !cols.has('account_id') || !cols.has('folder') || !cols.has('uid')) throw new Error('Index de sauvegarde invalide');
    const kind = cols.has('storage_kind') ? 'storage_kind' : "'eml' AS storage_kind";
    const eml = cols.has('eml_path') ? 'eml_path' : "'' AS eml_path";
    for (const row of db.prepare(`SELECT id, account_id, folder, uid, ${kind}, ${eml} FROM messages`).iterate()) {
      if (row.storage_kind === 'encrypted') continue;
      const expected = mailStore.expectedEmlPath(data, row);
      // An absolute path from an old installation is never proof of coverage.
      // Only a copy actually present inside the archive counts.
      const candidates = [expected];
      if (row.eml_path && !path.isAbsolute(row.eml_path)) candidates.push(path.resolve(data, row.eml_path));
      const found = candidates.some(file => {
        if (!inside(data, path.resolve(file))) return false;
        try { return fs.lstatSync(file).isFile() && inside(data, fs.realpathSync.native(file)); }
        catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false; throw error; }
      });
      if (!found) throw new Error('Message EML absent du contenu de la sauvegarde');
    }
  } finally { db.close(); }
}

async function prepareRestore(sourcePath, stateRoot, { password = '', onProgress, Database = null } = {}) {
  const root = fs.realpathSync.native(path.resolve(stateRoot));
  const source = fs.realpathSync.native(path.resolve(sourcePath));
  const activeData = path.join(root, 'data');
  const actualData = fs.existsSync(activeData) ? fs.realpathSync.native(activeData) : activeData;
  if (source === actualData || inside(actualData, source)) throw new Error('Déplacez la sauvegarde en dehors du dossier data');
  if (!fs.statSync(source).isFile()) throw new Error('Fichier de sauvegarde invalide');
  const stagingRoot = await fsp.mkdtemp(path.join(root, '.libramail-restore-'));
  let key = null;
  try {
    // Use the same private snapshot for inspection and extraction, not a
    // potentially replaced source archive between the two operations.
    const archive = path.join(stagingRoot, 'source.zip');
    await fsp.copyFile(source, archive, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(archive, 0o600);
    const inspection = await backup.inspectArchive(archive);
    validateEntries(inspection.entries);
    const encryption = inspection.manifest.mailStoreEncryption || {};
    if (encryption.enabled || encryption.keyEnvelope) {
      if (!encryption.keyEnvelope) throw new Error('Clé de récupération absente de la sauvegarde');
      key = mailStore.unwrapKeyEnvelope(encryption.keyEnvelope, password);
    }
    const extracted = await backup.extractArchive(archive, stagingRoot, { onProgress });
    const dataDir = fs.realpathSync.native(extracted.dataDir);
    const DB = Database || require('better-sqlite3');
    const accounts = readAccounts(dataDir);
    const config = JSON.parse(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Configuration sauvegardée invalide');
    const security = master.inspectMetadata(dataDir);
    // Authenticate every ciphertext, not just its presence in SQLite.
    const stats = inspectProfile(dataDir, accounts, DB, () => {
      if (!key) throw new Error('Clé de récupération absente de la sauvegarde');
      return key.toString('base64');
    });
    checkLegacyPaths(dataDir, DB);
    await fsp.unlink(archive);
    const { calendars, ...summary } = stats;
    // No password, plaintext key or account credentials are returned.
    return { stagingRoot, dataDir, manifest: inspection.manifest,
      summary: { ...summary, accounts: accounts.length, calendars: calendars.length, masterPassword: Boolean(security) } };
  } catch (error) {
    await fsp.rm(stagingRoot, { recursive: true, force: true });
    throw error;
  } finally { if (key) key.fill(0); }
}

module.exports = { prepareRestore };
