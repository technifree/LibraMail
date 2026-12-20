/**
 * LibraMail — Moteur Node.js portable
 * API RPC JSON locale sur WebSocket (127.0.0.1:47800).
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const { simpleParser } = require('mailparser');

const db = require('./lib/db');
const imap = require('./lib/imap');
const gmailPolicy = require('./lib/mail_gmail_policy');
const imapMigration = require('./lib/imap_migration');
const imapMigrationHistory = require('./lib/imap_migration_history');
const pop3 = require('./lib/pop3');
const smtp = require('./lib/smtp');
const spam = require('./lib/spam');
const outbox = require('./lib/outbox');
const backup = require('./lib/backup');
const iconCache = require('./lib/icon_cache');
const nativeDialog = require('./lib/native_dialog');
const calendarImport = require('./lib/calendar_import');
const calendarSubscriptions = require('./lib/calendar_subscriptions');
const calendarAuth = require('./lib/calendar_auth');
const calendarGoogle = require('./lib/calendar_google');
const calendarGoogleSync = require('./lib/calendar_google_sync');
const calendarGoogleOAuth = require('./lib/calendar_google_oauth');
const calendarGoogleMock = require('./lib/calendar_google_mock');
const calendarGoogleWrite = require('./lib/calendar_google_write');
const { createCalDavRuntime, isCalDav } = require('./lib/calendar_caldav_runtime');
const caldavCredentials = require('./lib/calendar_caldav_credentials');
const credentialStore = require('./lib/credential_store');
const mailStore = require('./lib/mail_store');
const masterPassword = require('./lib/master_password');
const emlImport = require('./lib/eml_import');
const appPaths = require('./lib/app_paths');
const rpcSecurity = require('./lib/rpc_security');
const atomicFile = require('./lib/atomic_file');
const composeAttachments = require('./lib/compose_attachments');
const { createProfileRuntime } = require('./lib/profile_runtime');
const { prepareRestore } = require('./lib/restore_preflight');

const PORT = 47800;
const APP_VERSION = '0.7.3';
const ROOT = path.resolve(__dirname, '..');

// LibraMail 0.4.8 — séparation programme / données utilisateur.
// Sans variable d'environnement, le mode portable conserve EXACTEMENT les
// chemins historiques sous ROOT. Un paquet installé peut définir
// LIBRAMAIL_STATE_ROOT vers un emplacement utilisateur inscriptible.
const {
  stateRoot: STATE_ROOT,
  dataDir: DATA,
  backupsDir: BACKUPS_DIR,
  restoreStateFile: RESTORE_STATE_FILE,
} = appPaths.createAppPaths(ROOT);
const ACCOUNTS_FILE = path.join(DATA, 'accounts.json');
const CONFIG_FILE = path.join(DATA, 'config.json');
const imapMigrationHistoryStore = new imapMigrationHistory.ImapMigrationHistoryStore({ dataDir: DATA });
const imapMigrationManager = new imapMigration.ImapMigrationManager({
  root: ROOT,
  onEvent: (event, data) => broadcast(event, data),
  onRecord: record => {
    try {
      imapMigrationHistoryStore.add(record);
      broadcast('migration.imap.history.changed', {});
    } catch (error) {
      console.warn('[LibraMail] Historique Migration IMAP :', error.message);
    }
  },
});

// LibraMail 0.5.0 - protection RPC WebSocket local.
const RPC_SESSION_TOKEN = rpcSecurity.createSessionToken();
const CALENDAR_ATTACHMENTS_DIR = path.join(DATA, 'planner-attachments');
const RETENTION_CHECK_MS = 6 * 60 * 60 * 1000;
const OUTBOX_CHECK_MS = 30 * 1000;
const CALENDAR_SUBSCRIPTION_CHECK_MS = 60 * 1000;
// LibraMail 0.6.0 — simulateur Google Calendar strictement opt-in.
// Aucune interface ni donnée simulée n'est exposée sans cette variable.
const GOOGLE_CALENDAR_MOCK_ENABLED = process.env.LIBRAMAIL_GOOGLE_CALENDAR_MOCK === '1';
const googleCalendarMockService = GOOGLE_CALENDAR_MOCK_ENABLED
  ? calendarGoogleMock.createGoogleCalendarMockService()
  : null;

fs.mkdirSync(STATE_ROOT, { recursive: true });
const profileRuntime = createProfileRuntime(STATE_ROOT);
profileRuntime.recoverInterruptedRestore();
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CALENDAR_ATTACHMENTS_DIR, { recursive: true });

// LibraMail 0.4.8 — démarrage verrouillable par mot de passe principal.
// masterPassword.init() ne lit aucun secret du trousseau système. Il inspecte
// uniquement data/security.json pour savoir si le moteur doit rester verrouillé.
masterPassword.init(DATA);

function recoverInterruptedRestore() {
  // Recovery is completed before opening DATA. Never run old rollback code.
  profileRuntime.assertNoInterruptedRestore();
}

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
const saveJson = (file, object) => atomicFile.writeJsonAtomicSync(file, object);
const saveAccounts = () => saveJson(ACCOUNTS_FILE, accounts.map(credentialStore.serialize));

function writeEmlImportLog({ account, result, localFolderId = null, selectedCount = 0 } = {}) {
  const relativePath = 'data/eml-import.log';
  const target = path.join(DATA, 'eml-import.log');
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const lines = [
    `LibraMail ${APP_VERSION} — rapport import EML`,
    `Date: ${new Date().toISOString()}`,
    `Plateforme: ${process.platform} ${process.arch}`,
    `Compte: ${account?.displayName || account?.email || account?.id || '(inconnu)'}`,
    `Sélectionnés: ${Number(selectedCount) || Number(result?.total) || 0}`,
    `Importés: ${Number(result?.imported) || 0}`,
    `Doublons: ${Number(result?.duplicates) || 0}`,
    `Erreurs: ${Number(result?.failed) || 0}`,
    `Dossier local: ${localFolderId == null ? '(aucun)' : localFolderId}`,
    '',
  ];
  if (errors.length) {
    lines.push('Premières erreurs :');
    for (const item of errors) {
      lines.push(`- ${item?.name || '(fichier)'} [${item?.stage || 'unknown'}] : ${item?.error || 'Erreur inconnue'}`);
    }
  } else {
    lines.push('Aucune erreur détaillée.');
  }
  try {
    fs.writeFileSync(target, `\uFEFF${lines.join('\n')}\n`, 'utf8');
    return relativePath;
  } catch (error) {
    console.warn(`[LibraMail][EML] Impossible d’écrire ${relativePath} : ${error.message}`);
    return '';
  }
}

function serializeAddressList(addressObject) {
  return (addressObject?.value || [])
    .map(item => ({
      name: String(item?.name || '').trim(),
      address: String(item?.address || '').trim(),
    }))
    .filter(item => item.address);
}

const defaultConfig = {
  defaultAccountId: null,
  locale: 'fr',
  theme: 'dark',
  layout: 'vertical',
  blockRemoteImages: true,
  conversationView: true,
  sortBy: 'date',
  sortDirection: 'desc',
  groupByDate: true,
  autoMarkRead: true,
  markReadDelaySeconds: 2,
  sidebarWidth: 240,
  listWidth: 380,
  listPaneHeight: 330,
  sidebarLocalFoldersCollapsed: false,
  trustedSenders: [],
};

function normalizeLogoData(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.length > 400000) return '';
  return /^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,/i.test(raw) ? raw : '';
}


function domainFromEmail(value) {
  const match = String(value || '').trim().toLowerCase().match(/@([^>\s]+)$/);
  return match ? match[1].replace(/^www\./, '') : '';
}

function providerKeyForAccount(account = {}) {
  const email = String(account.email || '').toLowerCase();
  const domain = domainFromEmail(email);
  const host = `${account.imap?.host || ''} ${account.pop3?.host || ''} ${account.smtp?.host || ''}`.toLowerCase();
  const source = `${email} ${domain} ${host}`;
  if (/gmail|googlemail/.test(source)) return 'gmail';
  if (/outlook|hotmail|live\.com|office365|microsoft/.test(source)) return 'outlook';
  if (/yahoo/.test(source)) return 'yahoo';
  if (/icloud|me\.com|mac\.com/.test(source)) return 'icloud';
  if (/proton/.test(source)) return 'proton';
  if (/laposte\.net/.test(source)) return 'laposte';
  if (/free\.fr/.test(source)) return 'free';
  if (/orange|wanadoo/.test(source)) return 'orange';
  if (/sfr\.fr/.test(source)) return 'sfr';
  if (/ovh|ovhcloud/.test(source)) return 'ovh';
  return '';
}

function normalizeAccount(account) {
  const receiveProtocol = String(account.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
  const localFolderMap = { inbox: 'INBOX', sent: 'Local/Sent', trash: 'Local/Trash', junk: 'Local/Junk' };
  return {
    ...account,
    receiveProtocol,
    logoData: normalizeLogoData(account.logoData),
    providerKey: providerKeyForAccount(account),
    syncIntervalMinutes: Number.isFinite(Number(account.syncIntervalMinutes))
      ? Math.max(0, Math.min(1440, Math.round(Number(account.syncIntervalMinutes))))
      : 5,
    spamRetentionDays: Number.isFinite(Number(account.spamRetentionDays))
      ? Math.max(0, Math.min(3650, Math.round(Number(account.spamRetentionDays))))
      : 30,
    pop3: receiveProtocol === 'pop3'
      ? {
          host: String(account.pop3?.host || '').trim(),
          port: Number(account.pop3?.port) || 995,
          secure: account.pop3?.secure !== false,
          user: String(account.pop3?.user || account.email || '').trim(),
          pass: String(account.pop3?.pass || ''),
          deletePolicy: ['keep', 'immediate', 'after_days'].includes(account.pop3?.deletePolicy) ? account.pop3.deletePolicy : 'keep',
          deleteAfterDays: Math.max(1, Math.min(3650, Number(account.pop3?.deleteAfterDays) || 7)),
        }
      : account.pop3,
    folderMap: receiveProtocol === 'pop3'
      ? localFolderMap
      : (account.folderMap && typeof account.folderMap === 'object'
          ? {
              inbox: account.folderMap.inbox || 'INBOX',
              sent: account.folderMap.sent || null,
              trash: account.folderMap.trash || null,
              junk: account.folderMap.junk || null,
            }
          : { inbox: 'INBOX', sent: null, trash: null, junk: null }),
  };
}

let accounts = [];
let config = { ...defaultConfig };
const getAccount = id => accounts.find(account => account.id === id);

function migrateTrustedSenders() {
  // Conversion silencieuse de l'ancienne liste trustedSenders vers le carnet
  // d'adresses. Les adresses invalides sont simplement ignorées.
  if (!Array.isArray(config.trustedSenders) || !config.trustedSenders.length) return;
  for (const email of config.trustedSenders) {
    try {
      if (!db.findContactByEmail(email)) {
        const contact = db.saveContact({
          displayName: String(email), emails: [{ email, isPrimary: true }], trusted: true,
        });
        db.clearSpamForContact(contact.id);
      }
    } catch {}
  }
  config.trustedSenders = [];
  saveJson(CONFIG_FILE, config);
}

async function runSecureSearchMigration() {
  const storage = mailStore.status();
  if (!storage.available) {
    console.warn(`[LibraMail] Index de recherche chiffré indisponible : ${storage.error || 'coffre-fort système indisponible'}`);
    return { migrated: false, unavailable: true, indexed: 0, failed: 0 };
  }
  if (db.getMeta('secure_search_v1', '') === '1') {
    return { migrated: false, unavailable: false, indexed: 0, failed: 0 };
  }

  const rows = db.listMessagesForSecureReindex();
  console.log(`[LibraMail] Sécurisation de l’index local : ${rows.length} message(s) à traiter...`);
  db.setMeta('secure_search_v1', 'in-progress');
  // Le précédent index FTS contenait le corps en clair. On le détruit avant
  // toute reconstruction pour qu'une interruption ne conserve pas deux index.
  db.resetSecureSearchIndex();

  let indexed = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const raw = mailStore.readMessage(row);
      const parsed = await simpleParser(raw, { skipImageLinks: true });
      const text = String(parsed.text || '').replace(/\s+/g, ' ').trim();
      db.setEncryptedSnippet(row.id, mailStore.protectSnippet(row.account_id, text.slice(0, 160)));
      db.indexBody(row.id, row, '', { secureTokens: mailStore.searchTokens(text) });
      indexed++;
    } catch (error) {
      failed++;
      // Même en cas de message historique endommagé, on ne remet jamais son
      // ancien snippet ou son ancien corps en clair dans l'index.
      try {
        db.setEncryptedSnippet(row.id, mailStore.protectSnippet(row.account_id, ''));
        db.indexBody(row.id, row, '', { secureTokens: [] });
      } catch {}
      console.warn(`[LibraMail] Index sécurisé : message ${row.id} ignoré : ${error.message}`);
    }
    if (indexed && indexed % 250 === 0) {
      console.log(`[LibraMail] Index sécurisé : ${indexed}/${rows.length} message(s)`);
    }
  }

  // VACUUM est volontaire : supprimer une table SQLite ne garantit pas que les
  // anciennes pages contenant le texte soient immédiatement réécrites sur disque.
  db.vacuum();
  db.setMeta('secure_search_v1', '1');
  console.log(`[LibraMail] Index local sécurisé : ${indexed} message(s), ${failed} erreur(s).`);
  return { migrated: true, unavailable: false, indexed, failed };
}

function loadRuntimeState() {
  const rawAccounts = loadJson(ACCOUNTS_FILE, []).map(normalizeAccount);
  let migrated = false;
  accounts = rawAccounts.map(account => {
    try {
      if (account.credentials?.store === 'system') return credentialStore.hydrate(account);
      const result = credentialStore.migrateLegacy(account);
      migrated = migrated || result.migrated;
      return result.account;
    } catch (error) {
      account._credentialWarning = error.message;
      console.warn(`[LibraMail] Compte ${account.email || account.id} : ${error.message}. Le mot de passe existant n'a pas été supprimé.`);
      return account;
    }
  });
  if (migrated) {
    saveAccounts();
    console.log('[LibraMail] Les mots de passe existants ont été migrés vers le coffre-fort système.');
  }
  config = { ...defaultConfig, ...loadJson(CONFIG_FILE, {}) };
  migrateTrustedSenders();
  db.reconcileAllowedInboxSpam();
}

let runtimeInitialized = false;

function initializeRuntimeState() {
  if (runtimeInitialized) return true;
  if (masterPassword.isLocked()) throw new Error('LibraMail est verrouillé');

  recoverInterruptedRestore();
  profileRuntime.ensureReady();
  db.init(DATA);
  if (!GOOGLE_CALENDAR_MOCK_ENABLED) {
    const purgedMock = calendarGoogleMock.purgePersistedMockConnections(db);
    if (purgedMock.removedConnections) {
      console.log(`[LibraMail] Données Google Calendar simulées nettoyées : ${purgedMock.removedConnections} connexion(s).`);
    }
  }
  mailStore.init(DATA);
  outbox.init(db.db, DATA);
  cleanupOrphanCalendarAttachmentFiles();
  loadRuntimeState();
  runtimeInitialized = true;
  return true;
}

function closeRuntimeStateForLock() {
  imapMigrationManager.cancel();
  imapMigrationManager.invalidatePreview();
  stopAccountRuntime();
  try { mailStore.close(); } catch {}
  try { db.close(); } catch {}
  accounts = [];
  config = { ...defaultConfig };
  runtimeInitialized = false;
  startupSyncTriggered = false;
}

const SECURITY_SERVICE_SECRETS = [
  mailStore.MASTER_SECRET,
  credentialStore.CALENDAR_OAUTH_SERVICE_SECRET,
  credentialStore.CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET,
  credentialStore.CALENDAR_CALDAV_SERVICE_SECRET,
];

function securityAccountIds({ fromDisk = false } = {}) {
  const source = fromDisk
    ? loadJson(ACCOUNTS_FILE, [])
    : accounts;
  return [...new Set((Array.isArray(source) ? source : [])
    .map(account => String(account?.id || '').trim())
    .filter(Boolean))];
}

function assertSecurityMigrationReady() {
  if (!runtimeInitialized) throw new Error('Données LibraMail non initialisées');
  if (activeSyncs.size || activeCleanups.size || folderMaintenanceOperation
      || scheduledSendBusy || calendarSubscriptionSyncBusy || caldavRuntime.busy() || googleCalendarOperations.size) {
    throw new Error('Une opération est en cours. Réessayez dans quelques instants.');
  }
  const legacy = accounts.filter(account => account?.id && account.credentials?.store !== 'system');
  if (legacy.length) {
    throw new Error('Tous les mots de passe de comptes doivent être migrés vers le coffre-fort système avant d’activer le mot de passe principal.');
  }
}

function restartRuntimeAfterSecurityChange() {
  if (!runtimeInitialized || shuttingDown || masterPassword.isLocked()) return;
  startAccountRuntime({ resolveFolders: false });
}

let runtimeInitError = false;
if (!masterPassword.isLocked()) {
  try { initializeRuntimeState(); }
  catch (error) {
    runtimeInitError = true;
    try { mailStore.close(); } catch {}
    try { db.close(); } catch {}
    console.error('[LibraMail] Initialisation sécurisée impossible :', error.message);
  }
}

// LibraMail 0.5.0 - protection RPC WebSocket local :
// - écoute loopback uniquement ;
// - authentification par sous-protocole WebSocket éphémère ;
// - contrôle d'Origin ;
// - taille maximale des requêtes.
const wss = new WebSocketServer({
  host: '127.0.0.1',
  port: PORT,
  maxPayload: rpcSecurity.MAX_PAYLOAD_BYTES,
  verifyClient: info => rpcSecurity.isClientAllowed(info, RPC_SESSION_TOKEN),
});
const sockets = new Set();
const syncTimers = new Map();
const activeSyncs = new Map();
const syncControllers = new Map();
const activeSyncMeta = new Map();
const syncCooldownUntil = new Map();
const SYNC_CANCEL_COOLDOWN_MS = 60 * 1000;
const SYNC_CANCEL_WATCHDOG_MS = 3500;
let activeSyncBatch = null;
const activeCleanups = new Map();
let retentionTimer = null;
let scheduledSendTimer = null;
let scheduledSendBusy = false;
let calendarSubscriptionTimer = null;
let calendarSubscriptionSyncBusy = false;
let shuttingDown = false;
let maintenanceOperation = null;
let restoreRestartRequired = false;
let activeRpcRequests = 0;
let activeAccountInitializations = 0;
let activeRoleSyncs = 0;
const activeServerActions = new Set();
let folderMaintenanceOperation = null;
let caldavTimer = null;
let caldavInitialTimer = null;
const caldavRuntime = createCalDavRuntime({
  db, credentials: caldavCredentials,
  available: () => runtimeInitialized && !masterPassword.isLocked() && !maintenanceOperation && !shuttingDown,
  onChange: data => {
    if (data.removed || data.action === 'caldav-removed' || data.action === 'caldav-selection') cleanupOrphanCalendarAttachmentFiles();
    broadcast('calendar.changed', data);
    broadcast('calendar.caldav.changed', data);
  },
});
function isCalDavCalendar(id) {
  const calendar = db.getCalendarRemoteCalendar(id);
  return Boolean(calendar && isCalDav(db.getCalendarConnection(calendar.connectionId)));
}
function assertCalDavReadOnly(id) {
  if (id && isCalDavCalendar(id)) throw new Error('CalDAV: READ_ONLY_UNTIL_WRITE_PHASE');
}
let startupSyncTriggered = false;
let serverReady = false;
let resolveStartupMigration;
const startupMigrationPromise = new Promise(resolve => { resolveStartupMigration = resolve; });
let startupMigrationStarted = false;
let startupMigrationCompleted = false;

async function migrateLocalStorage({ notify = false } = {}) {
  const mailMigration = await mailStore.migrateLegacyMessages(db.db, {
    onProgress: progress => {
      if (progress.encrypted === 1 || progress.encrypted % 250 === 0) {
        console.log(`[LibraMail] Migration du stockage local : ${progress.encrypted}/${progress.total} message(s) chiffré(s)`);
        if (notify) broadcast('storage.migration.progress', { phase: 'messages', ...progress });
      }
    },
  });
  if (mailMigration.encrypted) {
    console.log(`[LibraMail] Stockage local : ${mailMigration.encrypted} ancien(s) .eml migré(s) vers le magasin chiffré.`);
  }
  const searchMigration = await runSecureSearchMigration();
  if (notify) broadcast('storage.migration.done', { mail: mailMigration, search: searchMigration });
  return { mail: mailMigration, search: searchMigration };
}

async function runStartupStorageMigration() {
  return migrateLocalStorage({ notify: true });
}

async function ensureStartupStorageMigration() {
  if (startupMigrationCompleted) return startupMigrationPromise;
  if (startupMigrationStarted) return startupMigrationPromise;
  if (masterPassword.isLocked() || !runtimeInitialized || maintenanceOperation || shuttingDown) return false;

  startupMigrationStarted = true;
  let result;
  try {
    result = await runStartupStorageMigration();
  } catch (error) {
    console.error('[LibraMail] Migration du stockage 0.4.0 impossible :', error);
    result = { migrated: false, error: error.message };
  }
  startupMigrationCompleted = true;
  resolveStartupMigration(result);
  return result;
}

wss.on('listening', () => {
  try {
    rpcSecurity.publishSessionFile(STATE_ROOT, { token: RPC_SESSION_TOKEN, port: PORT });
  } catch (error) {
    console.error('[LibraMail] Impossible de publier la session RPC locale :', error.message);
    shutdown();
    return;
  }
  serverReady = true;
  const locked = masterPassword.isLocked();
  console.log(
    `[LibraMail ${APP_VERSION}] Moteur prêt sur ws://127.0.0.1:${PORT}`
    + (locked ? ' — verrouillé' : ` — ${accounts.length} compte(s)`)
  );

  if (locked || !runtimeInitialized) {
    console.log('[LibraMail] Mot de passe principal requis avant chargement des données.');
    return;
  }

  // Le port est ouvert avant de migrer les milliers d'anciens .eml : les
  // lanceurs Linux/Windows ne prennent donc pas une migration légitime pour un
  // échec de démarrage. La migration cède régulièrement la main à l'interface.
  new Promise(resolve => setImmediate(resolve))
    .then(ensureStartupStorageMigration)
    .catch(error => console.error('[LibraMail] Initialisation du stockage impossible :', error));
});

wss.on('error', error => {
  console.error('[LibraMail] Impossible de démarrer le serveur local :', error);
  if (!serverReady || error?.code === 'EADDRINUSE') {
    try { mailStore.close(); } catch {}
    try { db.close(); } catch {}
    process.exit(error?.code === 'EADDRINUSE' ? 98 : 1);
  }
});

function broadcast(event, data) {
  const message = JSON.stringify({ event, data });
  for (const socket of sockets) {
    if (socket.readyState === 1) socket.send(message);
  }
}


// LibraMail 0.6.0 — runtime Google Calendar authentifié.
// Les access tokens ne quittent jamais la mémoire du processus. Le refresh
// token est relu depuis le coffre-fort système à chaque renouvellement.
const googleCalendarTokenCache = new Map();

function clearGoogleCalendarTokenCache(connectionId = null) {
  if (connectionId == null) {
    googleCalendarTokenCache.clear();
    return;
  }
  googleCalendarTokenCache.delete(Number(connectionId));
}

function cacheGoogleCalendarAccessToken(connectionId, accessToken, expiresIn = 0) {
  const token = String(accessToken || '').trim();
  if (!token || /[\r\n]/.test(token)) throw new Error('Access token Google Calendar invalide');
  const lifetime = Math.max(0, Number(expiresIn) || 0) * 1000;
  googleCalendarTokenCache.set(Number(connectionId), {
    accessToken: token,
    expiresAt: lifetime ? Date.now() + lifetime : Date.now() + 5 * 60 * 1000,
    refreshPromise: null,
  });
}

async function googleCalendarAccessToken(connection, { forceRefresh = false } = {}) {
  const generation = googleCalendarGeneration;
  assertGoogleCalendarRuntime(generation);
  if (!connection || connection.provider !== 'google') {
    throw new Error('Connexion Google Calendar invalide');
  }
  const clientId = String(connection.oauthClientId || '').trim();
  if (!clientId) throw new Error('Client ID Google OAuth2 absent. Reconnectez ce calendrier.');
  const credentialKey = String(connection.credentialKey || '').trim();
  if (!credentialKey) throw new Error('Clé de coffre Google Calendar absente');

  let state = googleCalendarTokenCache.get(Number(connection.id)) || {
    accessToken: '',
    expiresAt: 0,
    refreshPromise: null,
  };
  googleCalendarTokenCache.set(Number(connection.id), state);

  if (!forceRefresh && state.accessToken && state.expiresAt > Date.now() + 60 * 1000) {
    return state.accessToken;
  }
  if (state.refreshPromise) return state.refreshPromise;

  state.refreshPromise = (async () => {
    if (masterPassword.isLocked()) throw new Error('LibraMail est verrouillé');
    const refreshToken = credentialStore.readCalendarOAuthRefreshToken(credentialKey);
    if (!refreshToken) throw new Error('Refresh token Google Calendar introuvable');
    const clientSecret = credentialStore.readCalendarOAuthClientSecret(credentialKey) || '';
    const refreshed = await calendarAuth.refreshAccessToken({
      provider: 'google',
      clientId,
      clientSecret,
      refreshToken,
    });
    // A refresh may finish after lock, credential migration or restore. Never
    // write its rotated token or repopulate the cache in a different runtime.
    assertGoogleCalendarRuntime(generation);
    if (googleCalendarTokenCache.get(Number(connection.id)) !== state) throw new Error('Google Calendar : opération interrompue');
    if (refreshed.refreshToken && refreshed.refreshToken !== refreshToken) {
      credentialStore.writeCalendarOAuthRefreshToken(credentialKey, refreshed.refreshToken);
    }
    cacheGoogleCalendarAccessToken(connection.id, refreshed.accessToken, refreshed.expiresIn);
    return refreshed.accessToken;
  })();

  try {
    return await state.refreshPromise;
  } finally {
    const current = googleCalendarTokenCache.get(Number(connection.id));
    if (current === state) current.refreshPromise = null;
  }
}

function googleCalendarClientForConnection(connection) {
  if (calendarGoogleMock.isGoogleCalendarMockConnection(connection)) {
    if (!GOOGLE_CALENDAR_MOCK_ENABLED || !googleCalendarMockService) {
      throw new Error('Le simulateur Google Calendar n’est pas activé');
    }
    return googleCalendarMockService.client();
  }
  return calendarGoogle.createGoogleCalendarClient({
    getAccessToken: options => googleCalendarAccessToken(connection, options || {}),
  });
}

function googleCalendarWriteEngine() {
  return calendarGoogleWrite.createGoogleCalendarWriteEngine({
    db,
    clientForConnection: googleCalendarClientForConnection,
  });
}

function googleCalendarMockConnection() {
  return db.listCalendarConnections().find(connection =>
    connection.provider === 'google' && calendarGoogleMock.isGoogleCalendarMockConnection(connection)
  ) || null;
}

async function connectGoogleCalendarMock() {
  if (!GOOGLE_CALENDAR_MOCK_ENABLED || !googleCalendarMockService) {
    throw new Error('Le simulateur Google Calendar n’est pas activé');
  }
  let connection = googleCalendarMockConnection();
  if (!connection) {
    connection = db.saveCalendarConnection({
      provider: 'google',
      credentialKey: `${calendarGoogleMock.MOCK_CREDENTIAL_PREFIX}local`,
      oauthClientId: calendarGoogleMock.MOCK_CLIENT_ID,
      email: calendarGoogleMock.MOCK_EMAIL,
      displayName: 'Google Calendar simulé',
      enabled: true,
    });
  }
  const sync = await syncGoogleCalendarConnection(connection.id);
  return {
    connection: db.getCalendarConnection(connection.id),
    calendars: db.listCalendarRemoteCalendars({ connectionId: connection.id }),
    sync,
    mock: googleCalendarMockService.status(),
  };
}

const googleCalendarOperations = new Set();
let googleCalendarGeneration = 0;
function assertGoogleCalendarRuntime(generation = googleCalendarGeneration) {
  if (generation !== googleCalendarGeneration || !runtimeInitialized || masterPassword.isLocked() || maintenanceOperation || shuttingDown) throw new Error('Google Calendar : opération interrompue');
}
function assertGoogleCalendarIdle(id) {
  if (googleCalendarOperations.has(Number(id))) throw new Error('Google Calendar : synchronisation ou opération en cours');
}
async function runGoogleCalendarOperation(id, task) {
  id = Number(id);
  assertGoogleCalendarIdle(id);
  const generation = googleCalendarGeneration;
  const assertActive = () => assertGoogleCalendarRuntime(generation);
  assertActive();
  googleCalendarOperations.add(id);
  try { return await task(assertActive); } finally { googleCalendarOperations.delete(id); }
}
function runGoogleCalendarWrite(remoteCalendarId, task) {
  const calendar = db.getCalendarRemoteCalendar(remoteCalendarId);
  if (!calendar || db.getCalendarConnection(calendar.connectionId)?.provider !== 'google') throw new Error('Calendrier Google introuvable');
  return runGoogleCalendarOperation(calendar.connectionId, task);
}
async function syncGoogleCalendarConnection(connectionId, options = {}) {
  return runGoogleCalendarOperation(connectionId, assertActive => syncGoogleCalendarConnectionUnlocked(connectionId, assertActive, options));
}
async function syncGoogleCalendarConnectionUnlocked(connectionId, assertActive, options = {}) {
  const connection = db.getCalendarConnection(connectionId);
  if (!connection) throw new Error('Connexion calendrier introuvable');
  if (connection.provider !== 'google') throw new Error('Cette connexion calendrier n’est pas Google');
  const client = googleCalendarClientForConnection(connection);
  const startedAt = Date.now();
  const label = String(connection.displayName || connection.email || 'Google Calendar').slice(0, 320);
  broadcast('calendar.google.sync.started', {
    connectionId: connection.id,
    label,
    phase: 'discovery',
    elapsedMs: 0,
  });
  const engine = calendarGoogleSync.createGoogleCalendarSyncEngine({
    db,
    client,
    assertActive,
    onProgress: progress => broadcast('calendar.google.sync.progress', {
      connectionId: connection.id,
      label,
      elapsedMs: Date.now() - startedAt,
      ...progress,
    }),
  });
  try {
    const result = await engine.syncConnection(connection.id, options);
    if (result.removed) cleanupOrphanCalendarAttachmentFiles();
    const durationMs = Date.now() - startedAt;
    broadcast('calendar.changed', {
      action: 'google-synced',
      connectionId: connection.id,
      created: result.created,
      updated: result.updated,
      removed: result.removed,
    });
    broadcast('calendar.google.changed', {
      action: 'synced',
      connectionId: connection.id,
      status: result.connection?.lastStatus || '',
      created: result.created,
      updated: result.updated,
      removed: result.removed,
      failedCalendars: result.failedCalendars,
    });
    broadcast('calendar.google.sync.done', {
      connectionId: connection.id,
      label,
      durationMs,
      calendars: Number(result.calendars) || 0,
      syncedCalendars: Number(result.syncedCalendars) || 0,
      failedCalendars: Number(result.failedCalendars) || 0,
      created: Number(result.created) || 0,
      updated: Number(result.updated) || 0,
      removed: Number(result.removed) || 0,
      fullSyncs: Number(result.fullSyncs) || 0,
      fullSyncResets: Number(result.fullSyncResets) || 0,
      diagnostics: result.diagnostics || null,
    });
    return result;
  } catch (error) {
    broadcast('calendar.google.sync.error', {
      connectionId: connection.id,
      label,
      durationMs: Date.now() - startedAt,
      phase: String(error?.syncPhase || 'sync'),
      category: syncDiagnosticCategory(error),
      error: sanitizeSyncDiagnosticError(error),
    });
    throw error;
  }
}

function startInitialGoogleCalendarSync(connectionId, { credentialKey = '', preserveMissing = false } = {}) {
  const generation = googleCalendarGeneration;
  setImmediate(async () => {
    try {
      assertGoogleCalendarRuntime(generation);
      if (credentialKey && db.getCalendarConnection(connectionId)?.credentialKey !== credentialKey) return;
      await syncGoogleCalendarConnection(connectionId, { preserveMissing });
      assertGoogleCalendarRuntime(generation);
      const connection = db.getCalendarConnection(connectionId);
      if (credentialKey && connection?.credentialKey !== credentialKey) return;
      broadcast('calendar.google.changed', {
        action: 'initial-sync-complete',
        connectionId,
        status: connection?.lastStatus || 'ok',
        error: connection?.lastError || '',
      });
    } catch (error) {
      try { assertGoogleCalendarRuntime(generation); } catch { return; }
      const current = db.getCalendarConnection(connectionId);
      if (credentialKey && current?.credentialKey !== credentialKey) return;
      broadcast('calendar.google.changed', {
        action: 'initial-sync-error',
        connectionId,
        status: current?.lastStatus || 'error',
        error: String(error?.message || error || 'Synchronisation Google Calendar impossible')
          .replace(/[\r\n\t]+/g, ' ').trim().slice(0, 2000),
      });
    }
  });
}

async function completeGoogleCalendarOAuth({
  clientId,
  clientSecret = '',
  loginHint = '',
  code,
  codeVerifier,
  redirectUri,
  isActive = null,
} = {}) {
  const generation = googleCalendarGeneration;
  assertGoogleCalendarRuntime(generation);
  if (typeof isActive === 'function' && !isActive()) {
    throw new Error('Connexion Google interrompue');
  }
  const tokens = await calendarAuth.exchangeAuthorizationCode({
    provider: 'google',
    clientId,
    clientSecret,
    code,
    codeVerifier,
    redirectUri,
  });
  if (typeof isActive === 'function' && !isActive()) {
    throw new Error('Connexion Google interrompue');
  }
  assertGoogleCalendarRuntime(generation);
  if (!tokens.refreshToken) {
    throw new Error('Google n’a pas fourni de refresh token. Relancez la connexion et accordez l’accès demandé.');
  }

  // Establish identity from a successful authenticated CalendarList request,
  // not from the untrusted optional account hint or from an old token.
  const client = calendarGoogle.createGoogleCalendarClient({
    getAccessToken: async () => tokens.accessToken,
  });
  const listing = await client.listCalendars();
  if (typeof isActive === 'function' && !isActive()) throw new Error('Connexion Google interrompue');
  assertGoogleCalendarRuntime(generation);

  const credentialKey = `google:${crypto.randomUUID()}`;
  const removeSecrets = key => {
    try { credentialStore.removeCalendarOAuthRefreshToken(key); }
    catch { console.warn('[LibraMail] Nettoyage du jeton Google incomplet.'); }
    try { credentialStore.removeCalendarOAuthClientSecret(key); }
    catch { console.warn('[LibraMail] Nettoyage du secret Google incomplet.'); }
  };
  let reconciled;
  try {
    credentialStore.writeCalendarOAuthRefreshToken(credentialKey, tokens.refreshToken);
    if (credentialStore.readCalendarOAuthRefreshToken(credentialKey) !== String(tokens.refreshToken).trim()) {
      throw new Error('Vérification du nouveau jeton Google impossible');
    }
    if (String(clientSecret || '').trim()) {
      credentialStore.writeCalendarOAuthClientSecret(credentialKey, clientSecret);
      if (credentialStore.readCalendarOAuthClientSecret(credentialKey) !== String(clientSecret).trim()) {
        throw new Error('Vérification du nouveau secret Google impossible');
      }
    }
    // No await from here until the commit and cache invalidation. An active
    // sync/write on any matching connection aborts the whole replacement.
    reconciled = db.reconcileGoogleCalendarOAuth({
      provider: 'google',
      credentialKey,
      oauthClientId: String(clientId || '').trim(),
    }, listing, { assertIdle: assertGoogleCalendarIdle });
  } catch (error) {
    removeSecrets(credentialKey);
    throw error;
  }

  const { connection, obsoleteCredentials, mergedConnections } = reconciled;
  // The new vault entry and database commit are durable. Only now retire
  // stale in-memory tokens and old local secrets. Never revoke remotely.
  for (const old of obsoleteCredentials) {
    clearGoogleCalendarTokenCache(old.id);
    removeSecrets(old.credentialKey);
  }
  cacheGoogleCalendarAccessToken(connection.id, tokens.accessToken, tokens.expiresIn);
  const result = {
    connection,
    calendars: [],
    sync: null,
    syncPending: true,
    syncError: '',
    mergedConnections,
    reconnected: obsoleteCredentials.length > 0,
  };
  broadcast('calendar.google.changed', {
    action: 'connected',
    connectionId: connection.id,
    status: 'syncing',
    error: '',
  });
  startInitialGoogleCalendarSync(connection.id, { credentialKey, preserveMissing: true });
  return result;
}

const googleCalendarOAuthManager = calendarGoogleOAuth.createGoogleOAuthFlowManager({
  onCode: completeGoogleCalendarOAuth,
  onChange: flow => broadcast('calendar.google.oauth.changed', flow),
});

function stopGoogleCalendarSensitiveRuntime(reason = 'Opération de sécurité en cours') {
  googleCalendarGeneration++;
  googleCalendarOAuthManager.cancelAll(reason);
  clearGoogleCalendarTokenCache();
}

function accountFoldersChanged(account, map) {
  return JSON.stringify(account.folderMap || {}) !== JSON.stringify(map || {});
}

async function ensureFolderMap(account, { force = false, signal = null } = {}) {
  if (!account) throw new Error('Compte introuvable');
  if (account.receiveProtocol === 'pop3') return account.folderMap || { inbox: 'INBOX', sent: 'Local/Sent', trash: 'Local/Trash', junk: 'Local/Junk' };
  const hasUsefulMap = account.folderMap?.inbox
    && (account.folderMap.sent || account.folderMap.trash || account.folderMap.junk);
  if (!force && hasUsefulMap) return account.folderMap;

  const map = await imap.resolveFolderMap(account, { signal });
  if (accountFoldersChanged(account, map)) {
    account.folderMap = map;
    saveAccounts();
  }
  return account.folderMap;
}

function publicAccount(account) {
  return {
    id: account.id,
    displayName: account.displayName,
    email: account.email,
    color: account.color,
    logoData: normalizeLogoData(account.logoData),
    providerKey: providerKeyForAccount(account),
    receiveProtocol: account.receiveProtocol || 'imap',
    syncIntervalMinutes: account.syncIntervalMinutes,
    spamRetentionDays: account.spamRetentionDays,
    folders: {
      sent: Boolean(account.folderMap?.sent),
      trash: Boolean(account.folderMap?.trash),
      junk: Boolean(account.folderMap?.junk),
    },
  };
}

function accountDetails(account) {
  if (!account) throw new Error('Compte introuvable');
  const protocol = account.receiveProtocol || 'imap';
  const incomingPassword = protocol === 'pop3' ? account.pop3?.pass : account.imap?.pass;
  return {
    ...publicAccount(account),
    receiveProtocol: protocol,
    imap: {
      host: account.imap?.host || '',
      port: Number(account.imap?.port) || 993,
      secure: account.imap?.secure !== false,
      user: account.imap?.user || '',
      hasPassword: Boolean(account.imap?.pass),
    },
    pop3: {
      host: account.pop3?.host || '',
      port: Number(account.pop3?.port) || 995,
      secure: account.pop3?.secure !== false,
      user: account.pop3?.user || account.email || '',
      hasPassword: Boolean(account.pop3?.pass),
      deletePolicy: account.pop3?.deletePolicy || 'keep',
      deleteAfterDays: Number(account.pop3?.deleteAfterDays) || 7,
    },
    smtp: {
      host: account.smtp?.host || '',
      port: Number(account.smtp?.port) || 465,
      secure: account.smtp?.secure !== false,
      user: account.smtp?.user || account.imap?.user || account.pop3?.user || '',
      hasPassword: Boolean(account.smtp?.pass || incomingPassword),
    },
    localStorage: mailStore.status(),
  };
}

function getImapMigrationAccount(id, label) {
  const account = getAccount(String(id || ''));
  if (!account) throw new Error(`${label} : compte introuvable.`);
  if (String(account.receiveProtocol || 'imap').toLowerCase() !== 'imap') {
    throw new Error(`${label} : seuls les comptes IMAP peuvent être utilisés pour une migration.`);
  }
  if (!account.imap?.pass) throw new Error(`${label} : mot de passe IMAP indisponible dans le coffre-fort.`);
  return account;
}

function publicImapMigrationAccount(account) {
  return {
    id: account.id,
    displayName: account.displayName,
    email: account.email,
    color: account.color,
    providerKey: providerKeyForAccount(account),
    host: account.imap?.host || '',
    user: account.imap?.user || '',
    port: Number(account.imap?.port) || 993,
    secure: account.imap?.secure !== false,
  };
}

function validateAccountInput(input, existingId = null) {
  const email = String(input.email || '').trim();
  if (!email) throw new Error('Adresse e-mail obligatoire');
  if (accounts.some(account => account.id !== existingId
      && String(account.email || '').toLowerCase() === email.toLowerCase())) {
    throw new Error('Un compte utilise déjà cette adresse e-mail');
  }
  const protocol = String(input.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
  if (protocol === 'pop3') {
    if (!String(input.pop3?.host || '').trim()) throw new Error('Serveur POP3 obligatoire');
    if (!String(input.pop3?.user || '').trim()) throw new Error('Identifiant POP3 obligatoire');
  } else {
    if (!String(input.imap?.host || '').trim()) throw new Error('Serveur IMAP obligatoire');
    if (!String(input.imap?.user || '').trim()) throw new Error('Identifiant IMAP obligatoire');
  }
  if (!String(input.smtp?.host || '').trim()) throw new Error('Serveur SMTP obligatoire');
}

function isCalendarAttachment(attachment = {}) {
  const contentType = String(attachment.contentType || '').toLowerCase();
  const filename = String(attachment.filename || '').toLowerCase();
  return contentType === 'text/calendar'
    || contentType === 'text/x-vcalendar'
    || contentType === 'application/ics'
    || /\.(ics|ical|vcs)$/.test(filename);
}

function calendarAttachmentFilename(attachment = {}, index = 0) {
  const filename = String(attachment.filename || '').trim();
  if (filename) return filename;
  return `invitation-${Number(index) + 1}.ics`;
}

function localMessagePath(message, { mustExist = true } = {}) {
  if (!message) throw new Error('Message introuvable');
  if (String(message.storage_kind || '') === 'encrypted') return '';
  const resolved = db.resolveEmlPath(DATA, message);
  if (mustExist && (!resolved || !fs.existsSync(resolved))) {
    throw new Error(`Fichier local du message introuvable : ${resolved || '(chemin vide)'}`);
  }
  return resolved;
}

function readLocalMessage(message) {
  return mailStore.readMessage(message);
}

function removeLocalFiles(messages) {
  for (const message of messages || []) mailStore.removeMessage(message);
}

function groupMessages(messages) {
  const groups = new Map();
  for (const message of messages || []) {
    const key = `${message.account_id}\u0000${message.folder}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(message);
  }
  return [...groups.values()];
}

function isLocalImportedMessage(message) {
  return /^Local\/Imported(?:\/|$)/i.test(String(message?.folder || ''));
}

function sanitizeSyncDiagnosticError(error, account = null) {
  let message = String(error?.message || error || 'Erreur de synchronisation');
  const secrets = [
    account?.imap?.pass,
    account?.pop3?.pass,
    account?.smtp?.pass,
    account?.accessToken,
    account?.oauth2?.accessToken,
    account?.oauth2?.refreshToken,
  ].map(value => String(value || '')).filter(Boolean);
  for (const secret of secrets) message = message.split(secret).join('********');
  return message
    .replace(/PASS\s+\S+/gi, 'PASS ********')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer ********')
    .replace(/(access_token|refresh_token|client_secret)=([^&\s]+)/gi, '$1=********')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 1200);
}

function syncDiagnosticCategory(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || error || '').toLowerCase();
  if (code === 'SYNC_TIMEOUT' || /timed?\s*out|délai|timeout/.test(message)) return 'timeout';
  if (/auth|login|credential|mot de passe|password|invalid credentials|authentication/.test(message)) return 'authentication';
  if (/certificate|certificat|tls|ssl|self[- ]signed/.test(message)) return 'tls';
  if (/enotfound|eai_again|dns|name or service not known/.test(`${code} ${message}`)) return 'dns';
  if (/econnrefused|connection refused|connexion refusée/.test(`${code} ${message}`)) return 'connection';
  if (/econnreset|epipe|network|socket|réseau|connection closed|disconnected/.test(`${code} ${message}`)) return 'network';
  if (/sqlite|database|disk|storage|chiffr|encrypt|decrypt|index/.test(message)) return 'storage';
  return 'server';
}

// Ne jamais transmettre le texte brut d'une erreur d'authentification Gmail
// au client RPC : les bibliothèques peuvent y inclure une réponse serveur.
function accountConnectionError(protocol, account, error) {
  const kind = String(protocol).toLowerCase();
  const host = String(account?.[kind]?.host || '').trim().toLowerCase();
  if (!['imap', 'pop3', 'smtp'].includes(kind) || host !== `${kind}.gmail.com`) {
    return new Error(`${protocol} : ${error.message}`);
  }
  const detail = [error?.code, error?.responseCode, error?.responseStatus,
    error?.serverResponseCode, error?.responseText, error?.response, error?.message]
    .filter(value => typeof value === 'string' || typeof value === 'number').join(' ').toLowerCase();
  let reason = 'SERVER';
  if (/5\.7\.9|application[- ]specific password|app password required/.test(detail)) reason = 'APP_PASSWORD';
  else if (/certificate|certificat|self[- ]signed|\btls\b|\bssl\b|err_tls|unable_to_verify|cert_/.test(detail)) reason = 'TLS';
  else if (/etimedout|esockettimedout|timed?\s*out|timeout/.test(detail)) reason = 'TIMEOUT';
  else if (/enotfound|eai_again|edns|\bdns\b/.test(detail)) reason = 'DNS';
  else if (/econnrefused|econnreset|ehostunreach|enetunreach|epipe|connection refused|connection closed|socket hang up/.test(detail)) reason = 'NETWORK';
  else if (error?.authenticationFailed === true || /eauth|authenticationfailed|authentication failed|invalid credentials|invalid login|badcredentials|5\.7\.8|\b535\b|\b534\b/.test(detail)) reason = 'AUTH';
  else if (/4\.7\.|\b421\b|rate.limit|too many|temporar/.test(detail)) reason = 'TEMPORARY';
  return new Error(`GMAIL_SETUP_${kind.toUpperCase()}_${reason}`);
}

async function syncRole(account, folder, role, source, signal = null) {
  if (!folder) return { folder: '', role, added: 0, skipped: true };
  if (account?.receiveProtocol === 'pop3') return { folder, role, added: 0, skipped: true, local: true };

  // Synchronisation interne après déplacement/restauration d'un message.
  // Elle appartient à l'opération de maintenance en cours et ne doit pas
  // émettre sync.progress seule : sans sync.started/sync.done associés,
  // l'interface créerait une fausse relève qui resterait animée.
  activeRoleSyncs++;
  try { return await imap.syncFolder(account, folder, DATA, null, { role, signal }); }
  finally { activeRoleSyncs--; }
}

function clearSyncRun(accountId, runId) {
  const meta = activeSyncMeta.get(accountId);
  if (!meta || (runId && meta.runId !== runId)) return false;
  if (meta.cancelTimer) clearTimeout(meta.cancelTimer);
  activeSyncMeta.delete(accountId);
  activeSyncs.delete(accountId);
  syncControllers.delete(accountId);
  return true;
}

function forceCancelSync(accountId, runId) {
  const meta = activeSyncMeta.get(accountId);
  if (!meta || meta.runId !== runId) return false;

  const result = {
    cancelled: true,
    forced: true,
    added: 0,
    indexed: 0,
    changed: 0,
    removed: 0,
  };
  broadcast('sync.cancelled', {
    accountId,
    runId,
    source: meta.source,
    protocol: meta.protocol || 'imap',
    elapsedMs: Math.max(0, Date.now() - (Number(meta.startedAt) || Date.now())),
    phase: meta.lastPhase || 'operation',
    folder: meta.lastFolder || '',
    role: meta.lastRole || '',
    ...result,
  });
  clearSyncRun(accountId, runId);
  try { meta.forceResolve?.(result); } catch {}
  console.warn(`[LibraMail] Relève ${accountId} libérée par le watchdog après ${SYNC_CANCEL_WATCHDOG_MS} ms.`);
  return true;
}

function cancelActiveSyncs(accountId = null) {
  if (!accountId && activeSyncBatch) {
    activeSyncBatch.cancelled = true;
    // La file "toutes les boîtes" ne doit pas rester signalée active si la
    // relève courante refuse de rendre la main. Son attente locale se poursuit
    // éventuellement, mais elle est mise en quarantaine.
    activeSyncBatch = null;
  }

  const ids = accountId ? [accountId] : [...new Set([
    ...syncControllers.keys(),
    ...activeSyncs.keys(),
    ...activeSyncMeta.keys(),
  ])];

  const cooldownUntil = Date.now() + SYNC_CANCEL_COOLDOWN_MS;
  if (accountId) syncCooldownUntil.set(accountId, cooldownUntil);
  else for (const account of accounts) syncCooldownUntil.set(account.id, cooldownUntil);

  let cancelled = 0;
  for (const id of ids) {
    const meta = activeSyncMeta.get(id);
    const controller = syncControllers.get(id) || meta?.controller;
    if (controller && !controller.signal.aborted) {
      controller.abort();
      cancelled++;
    } else if (meta) {
      cancelled++;
    }

    if (meta && !meta.cancelTimer) {
      meta.cancelRequestedAt = Date.now();
      meta.cancelTimer = setTimeout(() => {
        forceCancelSync(id, meta.runId);
      }, SYNC_CANCEL_WATCHDOG_MS);
      meta.cancelTimer.unref?.();
    }
  }

  // Fermer immédiatement la socket débloque FETCH/SEARCH/LOCK. Le watchdog
  // ci-dessus garantit en plus que l'état LibraMail est libéré même si une
  // promesse tierce ne se résout jamais.
  cancelled = Math.max(cancelled, imap.cancelSync(accountId), pop3.cancelSync(accountId));
  return cancelled;
}

function automaticSyncCoolingDown(accountId) {
  const until = Number(syncCooldownUntil.get(accountId)) || 0;
  if (!until) return false;
  if (Date.now() >= until) {
    syncCooldownUntil.delete(accountId);
    return false;
  }
  return true;
}
function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

async function waitForStoppingSyncs() {
  if (!activeSyncMeta.size) return;

  const running = [...activeSyncMeta.entries()]
    .filter(([, meta]) => !meta.cancelRequestedAt)
    .map(([accountId]) => accountId);
  if (running.length) {
    throw new Error('Une relève est en cours. Arrêtez-la avant cette opération.');
  }

  // Si l'utilisateur vient de cliquer sur Arrêter, laisser le watchdog 0.4.2
  // terminer la fermeture avant de lancer une seconde opération IMAP.
  const deadline = Date.now() + SYNC_CANCEL_WATCHDOG_MS + 1200;
  while (activeSyncMeta.size && Date.now() < deadline) await waitMs(100);
  if (activeSyncMeta.size) {
    throw new Error('La relève est encore en cours d’arrêt. Réessayez dans quelques secondes.');
  }
}

async function withFolderMaintenance(kind, task) {
  if (folderMaintenanceOperation) {
    throw new Error('Une opération de maintenance des dossiers est déjà en cours.');
  }
  if (maintenanceOperation) {
    throw new Error('Une sauvegarde ou une restauration est en cours.');
  }

  folderMaintenanceOperation = kind;
  try {
    await waitForStoppingSyncs();
    return await task();
  } finally {
    folderMaintenanceOperation = null;
  }
}


async function syncAccount(account, source = 'manual') {
  if (!account) throw new Error('Compte introuvable');
  if (maintenanceOperation || shuttingDown || !runtimeInitialized) return { skipped: true, added: 0, indexed: 0, changed: 0, removed: 0 };
  if (folderMaintenanceOperation) {
    if (source === 'manual') {
      throw new Error('Une opération sur les dossiers est en cours. Réessayez lorsqu’elle est terminée.');
    }
    return {
      skipped: true,
      maintenance: true,
      added: 0,
      indexed: 0,
      changed: 0,
      removed: 0,
    };
  }
  if (source === 'manual') syncCooldownUntil.delete(account.id);
  else if (automaticSyncCoolingDown(account.id)) {
    return { skipped: true, cooldown: true, added: 0, indexed: 0, changed: 0, removed: 0 };
  }

  const existingMeta = activeSyncMeta.get(account.id);
  if (existingMeta) {
    return existingMeta.task || activeSyncs.get(account.id) || {
      skipped: true,
      alreadyRunning: true,
      runId: existingMeta.runId,
      added: 0,
      indexed: 0,
      changed: 0,
      removed: 0,
    };
  }
  if (activeSyncs.has(account.id)) return activeSyncs.get(account.id);

  // Si un nettoyage automatique est déjà engagé pour ce compte, une relève
  // manuelle/de démarrage attend sa fin. Les relèves automatiques ne créent
  // pas de concurrence et attendront leur prochain passage.
  const cleanup = activeCleanups.get(account.id);
  if (cleanup) {
    if (source === 'manual' || source === 'startup') await cleanup.catch(() => {});
    else return { skipped: true, cleanup: true, added: 0, indexed: 0, changed: 0, removed: 0 };
  }

  const runId = crypto.randomUUID();
  const controller = new AbortController();
  let forceResolve = null;
  const forcedResultPromise = new Promise(resolve => { forceResolve = resolve; });

  const meta = {
    runId,
    source,
    protocol: account.receiveProtocol === 'pop3' ? 'pop3' : 'imap',
    controller,
    startedAt: Date.now(),
    lastPhase: 'starting',
    lastFolder: '',
    lastRole: '',
    cancelRequestedAt: 0,
    cancelTimer: null,
    forceResolve,
    task: null,
  };
  activeSyncMeta.set(account.id, meta);
  syncControllers.set(account.id, controller);

  const isCurrentRun = () => activeSyncMeta.get(account.id)?.runId === runId;
  const emit = (event, data = {}) => {
    if (!isCurrentRun()) return false;
    if (event === 'sync.progress') {
      meta.lastPhase = String(data.phase || meta.lastPhase || 'operation');
      meta.lastFolder = String(data.folder || meta.lastFolder || '');
      meta.lastRole = String(data.role || meta.lastRole || '');
    }
    const elapsedMs = Math.max(0, Date.now() - meta.startedAt);
    broadcast(event, {
      accountId: account.id,
      runId,
      source,
      protocol: meta.protocol,
      elapsedMs,
      ...data,
    });
    return true;
  };

  const operationTask = (async () => {
    emit('sync.started', { folder: source === 'idle' ? 'inbox' : 'all', phase: 'starting' });
    try {
      if (account.receiveProtocol === 'pop3') {
        const result = await pop3.syncAccount(
          account,
          DATA,
          progress => emit('sync.progress', progress),
          { signal: controller.signal }
        );
        emit('sync.done', result);
        if (result.added > 0) emit('mail.new', { added: result.added });
        return result;
      }

      const folders = await ensureFolderMap(account, { force: false, signal: controller.signal });
      if (controller.signal.aborted) {
        throw Object.assign(new Error('Relève interrompue'), { code: 'SYNC_CANCELLED' });
      }

      const allJobs = [
        ['inbox', folders.inbox || 'INBOX'],
        ['sent', folders.sent],
        ['trash', folders.trash],
        ['junk', folders.junk],
      ].filter(([, folder]) => Boolean(folder));

      // Une notification IDLE concerne uniquement INBOX. Les relèves manuelles,
      // planifiées et de démarrage restent complètes.
      const jobs = source === 'idle'
        ? allJobs.filter(([role]) => role === 'inbox')
        : allJobs;

      const results = await imap.syncFolders(
        account,
        jobs,
        DATA,
        progress => emit('sync.progress', progress),
        { signal: controller.signal, continueOnError: true, source }
      );

      const safeFolders = results.map(result => ({
        ...result,
        ...(result.error ? { error: sanitizeSyncDiagnosticError(result.error, account) } : {}),
      }));
      const errors = safeFolders.filter(result => result.error)
        .map(({ role, folder, error }) => ({ role, folder, error }));
      const inboxError = errors.find(error => error.role === 'inbox');
      if (inboxError) throw new Error(inboxError.error);

      const indexed = results.reduce((total, result) => total + (Number(result.added) || 0), 0);
      const changed = results.reduce((total, result) => total + (Number(result.changed) || 0), 0);
      const removed = results.reduce((total, result) => total + (Number(result.removed) || 0), 0);
      const added = Number(results.find(result => result.role === 'inbox')?.added) || 0;
      const result = {
        added, indexed, changed, removed, folders: safeFolders, errors,
        diagnostics: results.diagnostics || null,
      };
      emit('sync.done', result);
      if (added > 0) emit('mail.new', { added });
      return result;
    } catch (error) {
      if (controller.signal.aborted || imap.isSyncCancelled?.(error) || error?.code === 'SYNC_CANCELLED') {
        const result = {
          cancelled: true,
          added: 0,
          indexed: 0,
          changed: 0,
          removed: 0,
          phase: meta.lastPhase,
          folder: meta.lastFolder,
          role: meta.lastRole,
        };
        emit('sync.cancelled', result);
        return result;
      }
      emit('sync.error', {
        error: sanitizeSyncDiagnosticError(error, account),
        category: syncDiagnosticCategory(error),
        phase: String(error?.phase || meta.lastPhase || 'operation'),
        folder: meta.lastFolder,
        role: String(error?.role || meta.lastRole || ''),
        timeoutMs: Number(error?.timeoutMs) || 0,
      });
      throw error;
    } finally {
      if (isCurrentRun()) clearSyncRun(account.id, runId);
    }
  })();

  // La promesse exposée au batch est libérée par le watchdog même si une
  // bibliothèque réseau garde une ancienne promesse suspendue. L'opération
  // réelle reste abortée et ses événements tardifs sont filtrés par runId.
  const task = Promise.race([operationTask, forcedResultPromise]);
  meta.task = task;
  activeSyncs.set(account.id, task);
  return task;
}

async function syncAllAccounts(source = 'manual') {
  const batch = { id: crypto.randomUUID(), source, cancelled: false };
  activeSyncBatch = batch;
  const output = [];
  try {
    for (const account of accounts) {
      if (batch.cancelled) break;
      try {
        output.push({ accountId: account.id, ...(await syncAccount(account, source)) });
      } catch (error) {
        output.push({ accountId: account.id, error: error.message });
      }
    }
    return output;
  } finally {
    if (activeSyncBatch === batch) activeSyncBatch = null;
  }
}

function scheduleAccount(account) {
  const existing = syncTimers.get(account.id);
  if (existing) clearInterval(existing);
  syncTimers.delete(account.id);

  const minutes = Math.max(0, Number(account.syncIntervalMinutes) || 0);
  if (!minutes) return;
  const timer = setInterval(() => {
    syncAccount(account, 'timer').catch(() => {});
  }, minutes * 60 * 1000);
  timer.unref?.();
  syncTimers.set(account.id, timer);
}

function startWatch(account) {
  if (!account || account.receiveProtocol === 'pop3') return;
  imap.watchInbox(account, () => {
    syncAccount(account, 'idle').catch(() => {});
  }).catch(error =>
    broadcast('sync.error', {
      accountId: account.id,
      source: 'idle',
      protocol: 'imap',
      phase: 'idle-watch',
      category: syncDiagnosticCategory(error),
      error: sanitizeSyncDiagnosticError(error, account),
    })
  );
}

function serverActionSafe(message, action) {
  if (!message) return;
  const account = getAccount(message.account_id);
  if (account?.receiveProtocol === 'pop3' || isLocalImportedMessage(message)) return;
  if (account) {
    const task = imap.serverAction(account, message.folder, message.uid, action);
    activeServerActions.add(task);
    task.catch(() => {}).finally(() => activeServerActions.delete(task));
  }
}

// 0.6.2 : envoyer un seul STORE par groupe de messages, plutôt qu'une
// nouvelle connexion IMAP par message. La file par dossier préserve l'ordre
// des changements rapides lu/non-lu, sans bloquer le retour RPC à l'UI.
const pendingSeenByFolder = new Map();
function queueServerSeen(messages, seen) {
  for (const group of groupMessages(messages)) {
    const first = group[0];
    const account = getAccount(first.account_id);
    if (!account || account.receiveProtocol === 'pop3' || isLocalImportedMessage(first)) continue;
    const uids = group.map(message => Number(message.uid));
    if (uids.some(uid => !Number.isInteger(uid) || uid <= 0)) continue;
    const key = `${account.id}\u0000${first.folder}`;
    const previous = pendingSeenByFolder.get(key) || Promise.resolve();
    const job = previous.catch(() => {}).then(() =>
      imap.setSeenUids(account, first.folder, uids, Boolean(seen))
    );
    pendingSeenByFolder.set(key, job);
    job.catch(error => console.warn('[LibraMail] Mise à jour des indicateurs IMAP :',
      sanitizeSyncDiagnosticError(error, account)))
      .finally(() => {
        if (pendingSeenByFolder.get(key) === job) pendingSeenByFolder.delete(key);
      });
  }
}

function resolveSelection(items) {
  const messageIds = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.type === 'thread' && item.threadKey) {
      for (const message of db.getConversation(String(item.threadKey))) messageIds.add(Number(message.id));
    } else if (Number.isInteger(Number(item?.id))) {
      messageIds.add(Number(item.id));
    }
  }
  return db.getMessagesByIds([...messageIds]);
}

function selectionItemsForView(target = {}, conversationMode = true) {
  const filters = markReadFiltersForView(target);
  // Never expand a sender selection to a conversation.
  const useConversations = target.type !== 'sender' && conversationMode !== false;
  const counts = useConversations
    ? db.countConversations(filters)
    : db.countMessages(filters);
  const total = Math.max(0, Number(counts?.n) || 0);

  if (!total) {
    return { items: [], total: 0, messages: 0 };
  }

  const rows = useConversations
    ? db.listConversations({
        ...filters,
        limit: total,
        offset: 0,
        sortBy: 'date',
        sortDirection: 'desc',
      })
    : db.listMessages({
        ...filters,
        limit: total,
        offset: 0,
        sortBy: 'date',
        sortDirection: 'desc',
      });

  const items = rows.map(row => ({
    type: useConversations ? 'thread' : 'message',
    id: Number(row.id),
    threadKey: useConversations ? String(row.thread_key || '') : undefined,
    count: useConversations ? Math.max(1, Number(row.thread_count) || 1) : 1,
    folderRole: String(row.folder_role || ''),
    isSpam: Boolean(row.is_spam),
    seen: Boolean(row.seen),
    flagged: Boolean(row.flagged),
  })).filter(item => Number.isInteger(item.id) && item.id > 0);

  return {
    items,
    total: items.length,
    messages: useConversations
      ? Math.max(0, Number(counts?.messages) || 0)
      : items.length,
  };
}

// LibraMail 0.4.8 — marquer toute la vue comme lue.
// Le frontend n'envoie jamais de clause SQL ni une sélection de 500 lignes :
// il transmet seulement le type de vue, puis le backend reconstruit une liste
// blanche de filtres identique à listParams().
function markReadFiltersForView(target = {}) {
  const type = String(target?.type || '');
  const filters = {
    folderRole: 'inbox',
    spam: 0,
    excludeLocalFolders: true,
  };

  if (type === 'sender') {
    const fromAddress = target.fromAddress;
    if (typeof fromAddress !== 'string' || fromAddress.length > 320 || !/^[^\s<>@]+@[^\s<>@]+$/.test(fromAddress)) {
      throw new Error('Invalid sender address');
    }
    const senderFilters = { fromAddress, folderRoles: ['inbox', 'other', 'junk'], spam: null, excludeLocalFolders: false };
    if (target.scope === 'account') {
      const accountId = String(target.accountId || '');
      if (!getAccount(accountId)) throw new Error('Invalid account');
      senderFilters.accountId = accountId;
    } else if (target.scope !== 'all') throw new Error('Invalid sender scope');
    return senderFilters;
  }

  if (type === 'unified') return filters;

  if (type === 'account') {
    const accountId = String(target.accountId || '').trim();
    if (!accountId || !getAccount(accountId)) throw new Error('Compte invalide');
    filters.accountId = accountId;
    return filters;
  }

  if (type === 'spam') {
    delete filters.folderRole;
    filters.folderRoles = ['inbox', 'junk'];
    filters.spam = 1;
    return filters;
  }

  if (type === 'sent') {
    filters.folderRole = 'sent';
    filters.spam = null;
    return filters;
  }

  if (type === 'trash') {
    filters.excludeLocalFolders = false;
    filters.folderRole = 'trash';
    filters.spam = null;
    return filters;
  }

  if (type === 'localFolder') {
    const localFolderId = Number(target.localFolderId);
    if (!Number.isInteger(localFolderId) || localFolderId <= 0) {
      throw new Error('Dossier local invalide');
    }
    filters.excludeLocalFolders = false;
    delete filters.folderRole;
    filters.folderRoles = ['inbox', 'sent', 'other'];
    filters.spam = 0;
    filters.localFolderId = localFolderId;
    return filters;
  }

  if (type === 'label') {
    const labelId = Number(target.labelId);
    if (!Number.isInteger(labelId) || labelId <= 0) throw new Error('Étiquette invalide');
    filters.excludeLocalFolders = false;
    delete filters.folderRole;
    filters.spam = null;
    filters.labelId = labelId;
    return filters;
  }

  throw new Error('Vue non prise en charge');
}

async function markViewRead(target = {}) {
  const filters = markReadFiltersForView(target);
  const unread = db.listUnreadMessages(filters);
  if (!unread.length) {
    return { requested: 0, processed: 0, remoteGroups: 0, errors: [] };
  }

  const localIds = [];
  const remoteMessages = [];
  const errors = [];

  for (const message of unread) {
    const account = getAccount(message.account_id);

    if (isLocalImportedMessage(message) || account?.receiveProtocol === 'pop3') {
      localIds.push(message.id);
      continue;
    }

    if (!account) {
      errors.push({
        accountId: message.account_id,
        folder: message.folder,
        error: 'Compte introuvable',
      });
      continue;
    }

    remoteMessages.push(message);
  }

  const succeededRemoteIds = [];
  let remoteGroups = 0;

  for (const group of groupMessages(remoteMessages)) {
    const first = group[0];
    const account = getAccount(first.account_id);
    try {
      const uids = group.map(message => Number(message.uid))
        .filter(uid => Number.isInteger(uid) && uid > 0);
      if (uids.length !== group.length) {
        throw new Error('UID IMAP invalide dans la sélection');
      }
      await imap.setSeenUids(account, first.folder, uids, true);
      succeededRemoteIds.push(...group.map(message => message.id));
      remoteGroups++;
    } catch (error) {
      errors.push({
        accountId: first.account_id,
        folder: first.folder,
        count: group.length,
        error: error.message,
      });
    }
  }

  const changed = db.setMessagesSeen(
    [...localIds, ...succeededRemoteIds],
    true
  );

  return {
    requested: unread.length,
    processed: changed,
    remoteGroups,
    errors,
  };
}

async function setMessageSpamState(message, isSpam, { persistSenderRule = false } = {}) {
  if (!message || !['inbox','junk'].includes(message.folder_role)) return false;
  const senderAddress = String(message.from_addr || '').trim().toLowerCase();
  const validSender = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderAddress);
  const automaticRulePrefix = 'LibraMail:manual-spam:';
  const existingRule = validSender ? db.listSpamRules().find(rule => rule.kind === 'email' && rule.value === senderAddress) : null;
  const decision = db.spamRuleDecision(senderAddress);
  if (isSpam && (decision?.action === 'allow' || db.isTrustedEmail(senderAddress))) {
    throw new Error('Cet expéditeur est autorisé. Retirez-le d’abord des expéditeurs autorisés ou du carnet de confiance.');
  }
  // An explicit user block must not be silently erased by a message action.
  // A manual not-junk action can remove an automatic block or create an
  // exact-address exception to a domain rule (the UI explains this).
  if (!isSpam && existingRule?.action === 'block' && !String(existingRule.notes || '').startsWith(automaticRulePrefix)) {
    throw new Error('Cet expéditeur est bloqué manuellement. Modifiez d’abord sa règle antispam.');
  }
  const raw = readLocalMessage(message);
  const parsed = await simpleParser(raw);
  const contentHash = crypto.createHash('sha256').update(raw).digest('hex');
  const corpus = `${message.subject || ''} ${message.from_addr || ''} ${parsed.text || ''}`;
  const wanted = isSpam ? 1 : 0;
  let movedToInbox = false, remoteMoved = false, localMove = false, account, inbox;
  if (!isSpam && message.folder_role === 'junk') {
    account = getAccount(message.account_id);
    if (!account) throw new Error('Compte introuvable');
    const local = isLocalImportedMessage(message) || account.receiveProtocol === 'pop3';
    const folders = local ? account.folderMap || {} : await ensureFolderMap(account);
    inbox = isLocalImportedMessage(message) ? 'Local/Imported' : folders.inbox || 'INBOX';
    const alreadyInbox = message.folder === inbox || (String(message.folder).toUpperCase() === 'INBOX' && String(inbox).toUpperCase() === 'INBOX');
    if (!local && !alreadyInbox) {
      // Do not move an arbitrary folder just because a stale index says junk.
      if (!folders.junk || message.folder !== folders.junk) throw new Error('Dossier indésirable non confirmé. Effectuez une relève avant de réessayer.');
      const validity = Number(db.getSyncState(account.id,message.folder)?.uidvalidity);
      if (!Number.isSafeInteger(validity) || validity <= 0 || !Number.isSafeInteger(Number(message.uid)) || Number(message.uid) <= 0) throw new Error('SENDER_SELECTION_CHANGED');
      await imap.moveUids(account,message.folder,[message.uid],inbox,{expectedUidValidity:validity});
      remoteMoved = true;
    } else { movedToInbox = true; localMove = local; }
  }
  let rule = null, changed = 0;
  db.db.transaction(() => {
    // Only undo training actually recorded by this version. Old spam flags
    // do not prove that the message was trained as spam.
    const previous = message.spam_training;
    if (previous !== wanted) {
      if (previous === 0 || previous === 1) spam.untrain(corpus,previous===1);
      spam.train(corpus,isSpam);
    }
    if (movedToInbox && localMove) {
      // Local UIDs may collide when the same account has several folders.
      const clash = db.db.prepare('SELECT id FROM messages WHERE account_id=? AND folder=? AND uid=? AND id<>?').get(message.account_id,inbox,message.uid,message.id);
      const uid = clash ? db.nextLocalUid(message.account_id,inbox) : message.uid;
      db.db.prepare("UPDATE messages SET folder=?, folder_role='inbox', uid=?, is_spam=0, spam_training=0 WHERE id=?").run(inbox,uid,message.id);
    } else if (movedToInbox) db.db.prepare("UPDATE messages SET folder_role='inbox', is_spam=0, spam_training=0 WHERE id=?").run(message.id);
    else db.db.prepare('UPDATE messages SET is_spam=?, spam_training=? WHERE id=?').run(remoteMoved ? 1 : wanted,wanted,message.id);
    if (persistSenderRule && validSender) {
      if (isSpam) {
        rule = existingRule?.action === 'block' ? existingRule : db.saveSpamRule({kind:'email',value:senderAddress,action:'block',label:'Déclaration manuelle',notes:automaticRulePrefix+Buffer.from('null').toString('base64')});
      } else {
        // Never allow an entire domain from a single message action.
        rule = existingRule?.action === 'allow' ? existingRule : db.saveSpamRule({kind:'email',value:senderAddress,action:'allow',label:'Pas indésirable',notes:'LibraMail:manual-ham'});
      }
      changed = db.applySpamRuleToExistingMessages(rule);
    }
    if (Number(message.is_spam) !== wanted || previous !== wanted) db.recordSenderSeen({email:message.from_addr,name:message.from_name,subject:message.subject,date:message.date,isSpam:wanted});
  })();
  if (rule) broadcast('spam.rules.updated',{rule,changed,automatic:true});
  if (remoteMoved) {
    // A confirmed MOVE changes UID. Keep the old encrypted cache until an
    // INBOX refresh succeeds; if it fails, do not claim a successful local
    // restoration or discard the only cached MIME copy.
    try { await syncRole(account,inbox,'inbox','not-spam'); }
    catch { throw new Error('Message déplacé sur le serveur. Relève de la boîte de réception à réessayer.'); }
    const copy = db.db.prepare("SELECT id FROM messages WHERE account_id=? AND folder=? AND folder_role='inbox' AND storage_sha256=? AND id<>? LIMIT 1").get(account.id,inbox,contentHash,message.id);
    if (!copy) throw new Error('Message déplacé sur le serveur, copie locale conservée. Relancez la relève pour confirmer sa présence dans la boîte de réception.');
    removeLocalFiles(db.deleteMessages([message.id]));
    broadcast('folder.updated',{kind:'inbox',accountId:account.id});
  }
  return true;
}
async function resolveSenderIconsForEmails(emails = []) {
  const unique = [...new Set((Array.isArray(emails) ? emails : [])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(Boolean))].slice(0, 80);
  const result = {};
  for (const email of unique) {
    const contact = db.findContactByEmail(email);
    if (contact?.avatarData) {
      result[email] = { email, iconData: contact.avatarData, source: 'contact' };
      continue;
    }
    result[email] = await iconCache.resolveSenderIcon({ email, db, dataDir: DATA });
  }
  return result;
}

// A sender-filter deletion must never expand threads or include a row that
// has left the filter since selection (in particular a row now in Trash).
function resolveSenderDeletion(items, target) {
  const filters = markReadFiltersForView(target);
  if (target.type !== 'sender' || !Array.isArray(items) || items.some(item =>
      item?.type !== 'message' || !Number.isSafeInteger(Number(item.id)) || Number(item.id) <= 0)) {
    throw new Error('Invalid sender selection');
  }
  const ids = [...new Set(items.map(item => Number(item.id)))];
  const messages = db.getMessagesByIds(ids);
  // Match SQLite NOCASE (ASCII case folding); do not broaden to names or domains.
  const fold = value => String(value || '').replace(/[A-Z]/g, c => c.toLowerCase());
  if (messages.length !== ids.length || messages.some(message =>
      fold(message.from_addr) !== fold(filters.fromAddress)
      || !filters.folderRoles.includes(message.folder_role)
      || (filters.accountId && message.account_id !== filters.accountId))) {
    throw new Error('SENDER_SELECTION_CHANGED');
  }
  return messages;
}

async function moveMessagesToTrash(messages, { source = 'manual', onProgress = null, trashOnly = false } = {}) {
  const total = Array.isArray(messages) ? messages.length : 0;
  let completed = 0;
  const succeededIds = [];
  const localMovedIds = [];
  const localDeletedIds = [];
  const affectedAccounts = new Set();
  const errors = [];
  const gmailMaps = new Map();

  // Plusieurs dossiers IMAP peuvent être traités en parallèle, sans ouvrir
  // plus de trois connexions simultanées pour préserver les serveurs.
  const groups = groupMessages(messages);
  // Capture the UID namespace before the first network await. A stale UID
  // must never identify a different message after a mailbox has been rebuilt.
  const senderUidValidity = new Map();
  const senderSnapshots = new Map();
  if (trashOnly) for (const group of groups) {
    const first = group[0];
    const account = getAccount(first.account_id);
    if (account && account.receiveProtocol !== 'pop3' && !isLocalImportedMessage(first)) {
      senderUidValidity.set(group, Number(db.getSyncState(account.id, first.folder)?.uidvalidity));
      for (const message of group) senderSnapshots.set(message.id, { message, group });
    }
  }
  let nextGroupIndex = 0;
  await Promise.all(Array.from({ length: Math.min(3, groups.length) }, async () => {
    while (nextGroupIndex < groups.length) {
      const group = groups[nextGroupIndex++];
      const first = group[0];
      const account = getAccount(first.account_id);
      if (!account) {
        errors.push({ accountId: first.account_id, error: 'Compte introuvable' });
        completed += group.length;
        if (typeof onProgress === 'function') onProgress({ completed, total });
        continue;
      }

      try {
        const assertSenderGroupCurrent = () => {
          if (!trashOnly) return;
          const current = new Map(db.getMessagesByIds(group.map(message => message.id)).map(message => [message.id, message]));
          if (current.size !== group.length || group.some(message => {
            const row = current.get(message.id);
            return !row || !['inbox', 'other', 'junk'].includes(row.folder_role)
              || row.account_id !== message.account_id || row.folder !== message.folder
              || row.uid !== message.uid || row.from_addr !== message.from_addr;
          })) throw new Error('SENDER_SELECTION_CHANGED');
          if (senderUidValidity.has(group)) {
            const expected = senderUidValidity.get(group);
            if (!Number.isSafeInteger(expected) || expected <= 0 || Number(db.getSyncState(account.id, first.folder)?.uidvalidity) !== expected) {
              throw new Error('SENDER_SELECTION_CHANGED');
            }
          }
        };
        assertSenderGroupCurrent();
        if (isLocalImportedMessage(first)) {
          const ids = group.map(message => message.id);
          if (first.folder_role === 'trash') localDeletedIds.push(...ids);
          else {
            db.moveLocalMessages(ids, 'Local/Imported/Trash', 'trash');
            localMovedIds.push(...ids);
          }
        } else {
          // Refresh Gmail's authoritative special-use map once per account
          // and operation, even if a legacy map is already cached.
          const gmail = gmailPolicy.isGmailImap(account);
          if (gmail && !gmailMaps.has(account.id)) {
            gmailMaps.set(account.id, ensureFolderMap(account, { force: true }));
          }
          const folders = gmail ? await gmailMaps.get(account.id) : await ensureFolderMap(account, { force: trashOnly });
          assertSenderGroupCurrent();
          if (trashOnly && account.receiveProtocol !== 'pop3' && (!folders.trash || first.folder === folders.trash)) {
            throw new Error('SENDER_TRASH_UNAVAILABLE');
          }
          if (account.receiveProtocol === 'pop3') {
            const ids = group.map(message => message.id);
            if (first.folder_role === 'trash') localDeletedIds.push(...ids);
            else {
              db.moveLocalMessages(ids, folders.trash || 'Local/Trash', 'trash');
              localMovedIds.push(...ids);
            }
          } else {
            const uids = group.map(message => message.uid);
            if (gmail) {
              const mode = gmailPolicy.deletionMode(folders, first);
              // All rows share a folder, but stale local roles must not turn a
              // normal deletion into a permanent deletion.
              if (!group.every(message => gmailPolicy.deletionMode(folders, message) === mode)) {
                throw new Error('Dossier Gmail incohérent. Actualisez le compte.');
              }
              if (trashOnly && mode === 'delete') throw new Error('SENDER_TRASH_UNAVAILABLE');
              if (mode === 'delete') await imap.deleteUids(account, first.folder, uids);
              else {
                await imap.moveUids(account, first.folder, uids, folders.trash, trashOnly ? { expectedUidValidity: senderUidValidity.get(group) } : undefined);
                affectedAccounts.add(account.id);
              }
            } else if (first.folder_role === 'trash' || !folders.trash || first.folder === folders.trash) {
              await imap.deleteUids(account, first.folder, uids);
            } else {
              await imap.moveUids(account, first.folder, uids, folders.trash, trashOnly ? { expectedUidValidity: senderUidValidity.get(group) } : undefined);
              affectedAccounts.add(account.id);
            }
            succeededIds.push(...group.map(message => message.id));
          }
        }
      } catch (error) {
        errors.push({ accountId: account.id, folder: first.folder, error: error.message });
      } finally {
        completed += group.length;
        if (typeof onProgress === 'function') onProgress({ completed, total });
      }
    }
  }));

  // SQLite rowids can be reused when a concurrent sync rebuilds a folder.
  // Do not remove a replacement cache row after an earlier MOVE succeeded.
  let confirmedIds = succeededIds;
  if (trashOnly && succeededIds.length) {
    const currentRows = db.getMessagesByIds(succeededIds);
    const currentValidity = new Map();
    confirmedIds = currentRows.filter(row => {
      const snapshot = senderSnapshots.get(row.id);
      if (!snapshot) return false;
      const { message, group } = snapshot;
      if (!currentValidity.has(group)) currentValidity.set(group, Number(db.getSyncState(message.account_id, message.folder)?.uidvalidity));
      return currentValidity.get(group) === senderUidValidity.get(group)
        && row.account_id === message.account_id && row.folder === message.folder
        && row.uid === message.uid && row.from_addr === message.from_addr
        && row.folder_role === message.folder_role;
    }).map(row => row.id);
  }
  const removed = db.deleteMessages([...confirmedIds, ...localDeletedIds]);
  removeLocalFiles(removed);

  // Le déplacement a déjà été confirmé par le serveur. Ne pas bloquer
  // l'opération utilisateur pendant la relève de la corbeille (parfois >30s).
  // La relève est déclenchée après le retour de la réponse RPC, et signale la
  // mise à jour de la corbeille quand elle est réellement terminée.
  if (affectedAccounts.size) {
    const accountIds = [...affectedAccounts];
    setTimeout(() => {
      for (const accountId of accountIds) {
        const account = getAccount(accountId);
        const trash = account?.folderMap?.trash;
        if (!account || !trash || shuttingDown || maintenanceOperation || !runtimeInitialized) continue;
        syncRole(account, trash, 'trash', source)
          .then(() => broadcast('folder.updated', { kind: 'trash', accountId }))
          .catch(error => console.warn('[LibraMail] Relève de corbeille :',
            sanitizeSyncDiagnosticError(error, account)));
      }
    }, 500).unref?.();
  }

  return {
    processed: removed.length + localMovedIds.length,
    moved: (affectedAccounts.size ? succeededIds.length : 0) + localMovedIds.length,
    errors,
  };
}



// LibraMail 0.2.25 — restauration des messages supprimés par inadvertance.
// Faute de métadonnée historique fiable sur le dossier d'origine, le message
// est replacé dans la boîte de réception de son compte.


// LibraMail 0.2.25 v2 — une restauration demandée sur un message concerne
// tous les messages de la même conversation encore présents dans la corbeille.
function resolveTrashRestoreSelection(items) {
  const messageIds = new Set();

  const includeRows = rows => {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.folder_role === 'trash' && Number.isInteger(Number(row.id))) {
        messageIds.add(Number(row.id));
      }
    }
  };

  const includeMessageConversation = message => {
    if (!message) return;
    const threadKey = String(message.thread_key || '').trim();
    if (threadKey) includeRows(db.getConversation(threadKey));
    else includeRows([message]);
  };

  for (const item of Array.isArray(items) ? items : []) {
    if (item?.type === 'thread' && item.threadKey) {
      includeRows(db.getConversation(String(item.threadKey)));
      continue;
    }
    const id = Number(item?.id);
    if (Number.isInteger(id)) includeMessageConversation(db.getMessage(id));
  }

  return db.getMessagesByIds([...messageIds])
    .filter(message => message?.folder_role === 'trash');
}

async function restoreMessagesFromTrash(messages, { source = 'manual', onProgress = null } = {}) {
  const requested = Array.isArray(messages) ? messages : [];
  const eligible = requested.filter(message => message?.folder_role === 'trash');
  const total = eligible.length;
  let completed = 0;
  const succeededIds = [];
  const localRestoredIds = [];
  const affectedAccounts = new Set();
  const errors = [];

  for (const group of groupMessages(eligible)) {
    const first = group[0];
    const account = getAccount(first.account_id);
    if (!account) {
      errors.push({ accountId: first.account_id, error: 'Compte introuvable' });
      completed += group.length;
      if (typeof onProgress === 'function') onProgress({ completed, total });
      continue;
    }
    try {
      if (!first.folder) throw new Error('Dossier de corbeille introuvable');
      if (isLocalImportedMessage(first)) {
        const ids = group.map(message => message.id);
        db.moveLocalMessages(ids, 'Local/Imported', 'inbox');
        localRestoredIds.push(...ids);
      } else {
        const folders = await ensureFolderMap(account);
        const inbox = folders.inbox || 'INBOX';
        if (first.folder === inbox) throw new Error('Le message se trouve déjà dans la boîte de réception');
        if (account.receiveProtocol === 'pop3') {
          const ids = group.map(message => message.id);
          db.moveLocalMessages(ids, inbox, 'inbox');
          localRestoredIds.push(...ids);
        } else {
          await imap.moveUids(account, first.folder, group.map(message => message.uid), inbox);
          succeededIds.push(...group.map(message => message.id));
          affectedAccounts.add(account.id);
        }
      }
    } catch (error) {
      errors.push({ accountId: account.id, folder: first.folder, error: error.message });
    } finally {
      completed += group.length;
      if (typeof onProgress === 'function') onProgress({ completed, total });
    }
  }

  const removed = db.deleteMessages(succeededIds);
  removeLocalFiles(removed);

  // IMAP MOVE crée normalement de nouveaux UID dans INBOX. Une relève ciblée
  // rend donc la restauration visible sans attendre le prochain minuteur.
  for (const accountId of affectedAccounts) {
    const account = getAccount(accountId);
    const inbox = account?.folderMap?.inbox || 'INBOX';
    if (!account) continue;
    try { await syncRole(account, inbox, 'inbox', source); } catch {}
  }

  return {
    processed: removed.length + localRestoredIds.length,
    restored: removed.length + localRestoredIds.length,
    skipped: Math.max(0, requested.length - eligible.length),
    errors,
  };
}

async function emptyTrash({ source = 'manual', onProgress = null } = {}) {
  const messages = db.listMessagesByRole('trash');
  const total = messages.length;
  let completed = 0;
  const removedIds = [];
  const errors = [];
  const localByAccountFolder = new Map();
  for (const group of groupMessages(messages)) {
    const first = group[0];
    localByAccountFolder.set(`${first.account_id}\u0000${first.folder}`, group);
  }

  for (const account of accounts) {
    const localImported = messages.filter(message =>
      message.account_id === account.id && message.folder_role === 'trash' && isLocalImportedMessage(message)
    );
    if (localImported.length) {
      removedIds.push(...localImported.map(message => message.id));
      completed += localImported.length;
      if (typeof onProgress === 'function') onProgress({ completed, total });
    }

    let folders;
    const gmail = gmailPolicy.isGmailImap(account);
    try {
      folders = await ensureFolderMap(account, { force: gmail });
      if (gmail) gmailPolicy.requireTrash(folders);
    }
    catch (error) {
      errors.push({ accountId: account.id, error: error.message });
      continue;
    }

    if (account.receiveProtocol === 'pop3') {
      const local = messages.filter(message =>
        message.account_id === account.id
        && message.folder_role === 'trash'
        && !isLocalImportedMessage(message)
      );
      removedIds.push(...local.map(message => message.id));
      completed += local.length;
      if (typeof onProgress === 'function') onProgress({ completed, total });
      continue;
    }

    const candidates = new Set();
    if (folders.trash) candidates.add(folders.trash);
    for (const group of gmail ? [] : localByAccountFolder.values()) {
      if (group[0]?.account_id === account.id && !isLocalImportedMessage(group[0])) {
        candidates.add(group[0].folder);
      }
    }

    for (const folder of candidates) {
      const local = localByAccountFolder.get(`${account.id}\u0000${folder}`) || [];
      try {
        await imap.emptyFolder(account, folder);
        removedIds.push(...local.map(message => message.id));
        completed += local.length;
        db.clearSyncState(account.id, folder);
      } catch (error) {
        errors.push({ accountId: account.id, folder, error: error.message });
        completed += local.length;
      } finally {
        if (typeof onProgress === 'function') onProgress({ completed, total });
      }
    }
  }

  const removed = db.deleteMessages(removedIds);
  removeLocalFiles(removed);
  return { deleted: removed.length, errors, source };
}

async function cleanupExpiredSpamForAccount(account, { source = 'retention', silent = false } = {}) {
  if (!runtimeInitialized || shuttingDown || maintenanceOperation || folderMaintenanceOperation) return { processed: 0, skipped: 'maintenance' };
  if (!account || !Number(account.spamRetentionDays)) return { processed: 0, disabled: true };
  if (activeSyncs.has(account.id)) return { processed: 0, skipped: 'sync-active' };
  if (activeCleanups.has(account.id)) return activeCleanups.get(account.id);

  const task = (async () => {
    const cutoff = Date.now() - Number(account.spamRetentionDays) * 86400000;
    const expired = db.listMessagesForRetention(account.id, cutoff);
    if (!expired.length) return { processed: 0 };
    if (!silent) broadcast('retention.started', {
      accountId: account.id,
      days: account.spamRetentionDays,
      count: expired.length,
    });
    const result = await moveMessagesToTrash(expired, { source });
    broadcast('retention.done', {
      accountId: account.id,
      days: account.spamRetentionDays,
      count: result.processed,
      errors: result.errors,
    });
    return result;
  })().catch(error => {
    broadcast('retention.error', { accountId: account.id, error: error.message });
    throw error;
  }).finally(() => activeCleanups.delete(account.id));

  activeCleanups.set(account.id, task);
  return task;
}

async function cleanupAllExpiredSpam({ silent = false } = {}) {
  const results = [];
  for (const account of accounts) {
    try { results.push(await cleanupExpiredSpamForAccount(account, { silent })); }
    catch (error) { results.push({ error: error.message }); }
  }
  return results;
}

function statsWithAccounts(options = {}) {
  const statistics = db.getStatistics(options);
  const decorateAccount = row => {
    const account = getAccount(row.account_id);
    return {
      ...row,
      displayName: account?.displayName || account?.email || row.account_id,
      email: account?.email || '',
      color: account?.color || '#8b7dd8',
    };
  };
  statistics.byAccount = statistics.byAccount.map(decorateAccount);
  statistics.largestMessages = statistics.largestMessages.map(decorateAccount);
  return statistics;
}

async function syncCalendarSubscription(id, { announce = true } = {}) {
  const subscription = db.getCalendarSubscription(id);
  if (!subscription) throw new Error('Abonnement de calendrier introuvable');
  if (!subscription.enabled) return { subscription, skipped: true, reason: 'disabled' };
  // Le choix effectué dans LibraMail (couleur / compte associé) reste
  // prioritaire, même si le serveur répond 304 Not Modified.
  db.updateCalendarSubscriptionEventsPresentation(subscription.id, {
    accountId: subscription.accountId,
    color: subscription.color,
  });
  try {
    const remote = await calendarSubscriptions.fetchCalendar(subscription.url, {
      etag: subscription.etag,
      lastModified: subscription.lastModified,
    });
    if (remote.notModified) {
      const current = db.updateCalendarSubscriptionSync(subscription.id, {
        etag: remote.etag,
        lastModified: remote.lastModified,
        lastSyncAt: Date.now(),
        lastStatus: 'ok',
        lastError: '',
      });
      if (announce) broadcast('calendar.subscriptions.changed', { action: 'synced', id: subscription.id, notModified: true });
      return { subscription: current, notModified: true, created: 0, updated: 0, unchanged: 0, removed: 0, total: 0 };
    }
    let fileName = 'calendar.ics';
    try { fileName = decodeURIComponent(new URL(remote.url || subscription.url).pathname.split('/').filter(Boolean).pop() || 'calendar.ics'); } catch {}
    const parsed = calendarImport.parseCalendarImport({
      text: remote.text,
      fileName,
      accountId: subscription.accountId,
      color: subscription.color,
      locale: config.locale || 'fr',
      importNamespace: `sub-${subscription.id}`,
    });
    const result = db.syncCalendarSubscriptionEvents(subscription.id, parsed.events);
    cleanupOrphanCalendarAttachmentFiles();
    let current = subscription;
    if (!subscription.name && parsed.calendarName) {
      current = db.saveCalendarSubscription({ ...subscription, name: parsed.calendarName }, subscription.id);
    }
    current = db.updateCalendarSubscriptionSync(subscription.id, {
      etag: remote.etag,
      lastModified: remote.lastModified,
      lastSyncAt: Date.now(),
      lastStatus: 'ok',
      lastError: '',
    });
    if (announce) {
      broadcast('calendar.changed', { action: 'subscription-synced', id: subscription.id, ...result });
      broadcast('calendar.subscriptions.changed', { action: 'synced', id: subscription.id, ...result });
    }
    return {
      ...result,
      subscription: current,
      format: parsed.format,
      calendarName: parsed.calendarName || '',
      recurringSeries: parsed.recurringSeries || 0,
      cancelled: parsed.cancelled || 0,
      truncated: Boolean(parsed.truncated),
    };
  } catch (error) {
    const current = db.updateCalendarSubscriptionSync(subscription.id, {
      lastSyncAt: Date.now(),
      lastStatus: 'error',
      lastError: error.message,
    });
    if (announce) broadcast('calendar.subscriptions.changed', { action: 'error', id: subscription.id, error: error.message });
    error.subscription = current;
    throw error;
  }
}

function calendarSubscriptionIsDue(subscription, now = Date.now()) {
  const refreshMinutes = Math.max(0, Number(subscription?.refreshMinutes) || 0);
  if (!refreshMinutes) return false;
  const lastSyncAt = Math.max(0, Number(subscription?.lastSyncAt) || 0);
  return !lastSyncAt || (now - lastSyncAt) >= refreshMinutes * 60 * 1000;
}

async function syncAllCalendarSubscriptions({ announce = false, dueOnly = false } = {}) {
  if (!runtimeInitialized || calendarSubscriptionSyncBusy || maintenanceOperation || shuttingDown) return [];
  calendarSubscriptionSyncBusy = true;
  const results = [];
  try {
    const now = Date.now();
    for (const subscription of db.listCalendarSubscriptions({ enabledOnly: true })) {
      if (dueOnly && !calendarSubscriptionIsDue(subscription, now)) continue;
      try { results.push(await syncCalendarSubscription(subscription.id, { announce })); }
      catch (error) { results.push({ id: subscription.id, subscription, error: error.message }); }
    }
    return results;
  } finally {
    calendarSubscriptionSyncBusy = false;
  }
}


function stopAccountRuntime() {
  if (caldavTimer) clearInterval(caldavTimer);
  if (caldavInitialTimer) clearTimeout(caldavInitialTimer);
  caldavTimer = caldavInitialTimer = null;
  caldavRuntime.stop();
  cancelActiveSyncs();
  for (const timer of syncTimers.values()) clearInterval(timer);
  syncTimers.clear();
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = null;
  if (scheduledSendTimer) clearInterval(scheduledSendTimer);
  scheduledSendTimer = null;
  if (calendarSubscriptionTimer) clearInterval(calendarSubscriptionTimer);
  calendarSubscriptionTimer = null;
  imap.stopAllWatches?.();
}

function startAccountRuntime({ resolveFolders = false } = {}) {
  if (!runtimeInitialized || masterPassword.isLocked() || maintenanceOperation || shuttingDown) return;
  if (caldavTimer) clearInterval(caldavTimer);
  if (caldavInitialTimer) clearTimeout(caldavInitialTimer);
  const syncCalDavDue = () => caldavRuntime.syncAll({ dueOnly: true }).catch(() => {});
  caldavTimer = setInterval(syncCalDavDue, 60000);
  caldavTimer.unref?.();
  caldavInitialTimer = setTimeout(syncCalDavDue, 5000);
  caldavInitialTimer.unref?.();
  for (const account of accounts) {
    if (resolveFolders) initializeAccount(account).catch(() => {});
    else {
      startWatch(account);
      scheduleAccount(account);
    }
  }
  if (retentionTimer) clearInterval(retentionTimer);
  retentionTimer = setInterval(() => cleanupAllExpiredSpam({ silent: true }).catch(() => {}), RETENTION_CHECK_MS);
  retentionTimer.unref?.();
  // Au démarrage, éviter de lancer le nettoyage pendant une relève.
  // S'il reste une relève en cours, on reporte simplement de cinq secondes.
  const runInitialRetentionCleanup = () => {
    if (!runtimeInitialized || maintenanceOperation || shuttingDown) return;
    if (activeSyncs.size || activeSyncBatch) {
      setTimeout(runInitialRetentionCleanup, 5000).unref?.();
      return;
    }
    cleanupAllExpiredSpam({ silent: true }).catch(() => {});
  };
  setTimeout(runInitialRetentionCleanup, 8000).unref?.();
  if (scheduledSendTimer) clearInterval(scheduledSendTimer);
  scheduledSendTimer = setInterval(() => processScheduledMessages().catch(() => {}), OUTBOX_CHECK_MS);
  scheduledSendTimer.unref?.();
  setTimeout(() => processScheduledMessages().catch(() => {}), 1500).unref?.();
  if (calendarSubscriptionTimer) clearInterval(calendarSubscriptionTimer);
  calendarSubscriptionTimer = setInterval(() => syncAllCalendarSubscriptions({ announce: true, dueOnly: true }).catch(() => {}), CALENDAR_SUBSCRIPTION_CHECK_MS);
  calendarSubscriptionTimer.unref?.();
  setTimeout(() => syncAllCalendarSubscriptions({ announce: true, dueOnly: true }).catch(() => {}), 5000).unref?.();
}

function backupTimestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function ensureMaintenanceAvailable() {
  if (googleCalendarOperations.size) throw new Error('Google Calendar : synchronisation ou opération en cours');
  if (caldavRuntime.busy()) throw new Error('CalDAV: SYNC_BUSY');
  if (maintenanceOperation) throw new Error('Une opération de sauvegarde ou de restauration est déjà en cours');
  if (folderMaintenanceOperation) throw new Error('Une opération de maintenance des dossiers est en cours');
  if (activeSyncs.size) {
    throw new Error('Une relève est en cours. Réessayez lorsqu’elle est terminée.');
  }
}

async function withMaintenance(kind, task) {
  await startupMigrationPromise;
  ensureMaintenanceAvailable();
  maintenanceOperation = kind;
  stopGoogleCalendarSensitiveRuntime('Sauvegarde ou restauration en cours');
  stopAccountRuntime();
  if (activeCleanups.size) {
    await Promise.allSettled([...activeCleanups.values()]);
  }
  broadcast('backup.started', { kind });
  try {
    const result = await task();
    broadcast('backup.done', { kind, ...result });
    return result;
  } catch (error) {
    broadcast('backup.error', { kind, error: error.message });
    throw error;
  } finally {
    maintenanceOperation = null;
    if (!shuttingDown) startAccountRuntime({ resolveFolders: false });
  }
}

async function withEmlImportMaintenance(task) {
  await startupMigrationPromise;
  ensureMaintenanceAvailable();
  maintenanceOperation = 'eml-import';
  stopGoogleCalendarSensitiveRuntime('Import EML en cours');
  stopAccountRuntime();
  if (activeCleanups.size) {
    await Promise.allSettled([...activeCleanups.values()]);
  }
  try {
    return await task();
  } finally {
    maintenanceOperation = null;
    if (!shuttingDown) startAccountRuntime({ resolveFolders: false });
  }
}

function progressBroadcaster(kind, step, { useProgressStep = false } = {}) {
  let lastSent = 0;
  return progress => {
    const now = Date.now();
    if (progress.completed !== progress.total && now - lastSent < 120) return;
    lastSent = now;
    broadcast('backup.progress', {
      kind,
      step: useProgressStep && progress.step ? progress.step : step,
      completed: Number(progress.completed) || 0,
      total: Number(progress.total) || 0,
      name: progress.name || '',
    });
  };
}

async function exportCompleteBackup(targetPath, { kind = 'export', step = 'archive', password = '' } = {}) {
  const reportProgress = progressBroadcaster(kind, step, {
    useProgressStep: kind === 'export' && step === 'archive',
  });
  return backup.exportArchive({
    dataDir: DATA,
    database: db.db,
    targetPath,
    appVersion: APP_VERSION,
    password,
    onProgress: progress => {
      // Pendant la sauvegarde de sécurité précédant un import, la phase
      // « prepare » ne doit pas faire passer artificiellement la jauge à 100 %
      // avant que les milliers de fichiers soient réellement compressés.
      if (kind === 'import' && step === 'safety' && progress.step === 'prepare') return;
      reportProgress(progress);
    },
  });
}

function publicBackupInspection(inspection) {
  return {
    sourcePath: inspection.source,
    archiveSize: inspection.fileSize,
    uncompressedSize: inspection.uncompressedSize,
    fileCount: inspection.entries.length,
    manifest: inspection.manifest,
  };
}

// A9c3b: no hot reload after changing a profile. Pending callbacks and
// cached vault state must never see the restored database. Require exit and
// a fresh engine process, including after any error following DB closure.
async function importCompleteBackup({ sourcePath, password = '', archivedMasterPassword = '', currentMasterPassword = '', allowCredentialReset = false, allowWithoutSafetyBackup = false } = {}) {
  ensureMaintenanceAvailable();
  if (shuttingDown || !profileRuntime.isReady()) throw new Error('RESTORE_PROFILE_NOT_READY');
  if (activeRpcRequests !== 1 || activeAccountInitializations || activeRoleSyncs || activeServerActions.size || pendingSeenByFolder.size || activeSyncMeta.size || activeSyncBatch || activeCleanups.size || scheduledSendBusy || calendarSubscriptionSyncBusy || imapMigrationManager.status().running || (runtimeInitialized && !startupMigrationCompleted)) {
    throw new Error('RESTORE_BUSY');
  }
  const hadRuntime = runtimeInitialized;
  if (!hadRuntime && allowWithoutSafetyBackup !== true) throw new Error('RESTORE_SAFETY_REQUIRED');
  maintenanceOperation = 'import';
  let staged = null, safetyBackupPath = '';
  try {
    stopGoogleCalendarSensitiveRuntime('Restauration en cours');
    stopAccountRuntime();
    broadcast('backup.started', { kind: 'import' });
    staged = await prepareRestore(sourcePath, STATE_ROOT, { password, onProgress: progressBroadcaster('import', 'extract') });
    broadcast('backup.progress', { kind: 'import', step: 'validate', completed: 0, total: 1, name: '' });
    const plan = profileRuntime.prepareRestoreSecrets(staged, { recoveryPassword: password, archivedMasterPassword, currentMasterPassword, allowCredentialReset: allowCredentialReset === true });
    broadcast('backup.progress', { kind: 'import', step: 'validate', completed: 1, total: 1, name: '' });
    if (hadRuntime && allowWithoutSafetyBackup !== true) {
      fs.mkdirSync(BACKUPS_DIR, { recursive: true });
      const target = path.join(BACKUPS_DIR, `LibraMail-avant-restauration-${backupTimestamp()}-${crypto.randomBytes(4).toString('hex')}.zip`);
      try { await exportCompleteBackup(target, { kind: 'import', step: 'safety', password }); }
      catch { throw new Error('RESTORE_SAFETY_FAILED'); }
      safetyBackupPath = target;
    }
    if (shuttingDown) throw new Error('RESTORE_BUSY');
    // Do not swallow a close failure or restart in this process. The plan
    // is rechecked against raw keyring values at transaction application.
    restoreRestartRequired = true;
    runtimeInitialized = false;
    mailStore.close();
    db.close();
    masterPassword.lock();
    accounts = [];
    broadcast('backup.progress', { kind: 'import', step: 'apply', completed: 0, total: 1, name: '' });
    profileRuntime.applyRestore(staged, plan);
    const result = { restored: true, restartRequired: true, safetyBackupPath,
      accounts: staged.summary.accounts, messages: Number(staged.manifest?.summary?.messages) || staged.summary.messages,
      resetAccountSecrets: plan.summary.resetAccountSecrets, resetCalendarSecrets: plan.summary.resetCalendarSecrets };
    broadcast('backup.done', { kind: 'import', ...result });
    return result;
  } catch (error) {
    // Never delete staged data referenced by a pending or ambiguous journal.
    if (staged) {
      try {
        profileRuntime.assertNoInterruptedRestore();
        fs.rmSync(staged.stagingRoot, { recursive: true, force: true });
      } catch {}
    }
    const message = restoreRestartRequired ? `RESTORE_RESTART_REQUIRED:${error.message}` : error.message;
    broadcast('backup.error', { kind: 'import', error: message });
    throw new Error(message);
  } finally {
    if (!restoreRestartRequired) {
      maintenanceOperation = null;
      if (hadRuntime && !shuttingDown) startAccountRuntime({ resolveFolders: false });
    }
  }
}

function normalizeExternalUrl(value) {
  let raw = String(value || '').trim()
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '');
  if (!raw) throw new Error('Adresse du lien vide');
  if (raw.startsWith('//')) raw = `https:${raw}`;
  else if (/^www\./i.test(raw)) raw = `https://${raw}`;

  let parsed;
  try { parsed = new URL(raw); }
  catch { throw new Error('Adresse du lien invalide'); }
  const protocol = parsed.protocol.toLowerCase();
  if (!['http:', 'https:', 'mailto:'].includes(protocol)) {
    throw new Error(`Protocole de lien interdit : ${protocol || '(absent)'}`);
  }
  if ((protocol === 'http:' || protocol === 'https:') && !parsed.hostname) {
    throw new Error('Le lien ne contient aucun domaine valide');
  }
  return parsed.href;
}

function openExternalWithSystem(value) {
  const url = normalizeExternalUrl(value);
  let command = '';
  let args = [];
  if (process.platform === 'linux') {
    command = 'xdg-open';
    args = [url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    command = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', url];
  } else {
    throw new Error(`Ouverture externe non prise en charge sur ${process.platform}`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', error => reject(new Error(`Impossible de lancer ${command} : ${error.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve({ opened: true, url });
    });
  });
}



// LibraMail 0.4.4 — ouverture locale sécurisée des pièces jointes.
// La pièce jointe est extraite dans un répertoire temporaire isolé puis ouverte
// avec l'application associée par le système. Les types actifs restent
// enregistrables, mais LibraMail refuse volontairement de les lancer.
const ATTACHMENT_OPEN_BLOCKED_EXTENSIONS = new Set([
  '.exe', '.com', '.bat', '.cmd', '.ps1', '.psm1', '.psd1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.hta',
  '.msi', '.msp', '.mst', '.scr', '.cpl', '.reg', '.lnk', '.url',
  '.sh', '.bash', '.zsh', '.fish', '.command', '.desktop',
  '.appimage', '.jar', '.html', '.htm', '.xhtml', '.svg',
  '.docm', '.dotm', '.xlsm', '.xltm', '.xlam',
  '.pptm', '.potm', '.ppam', '.sldm',
]);

function attachmentOpenIsBlocked(filename) {
  return ATTACHMENT_OPEN_BLOCKED_EXTENSIONS.has(
    path.extname(String(filename || '')).toLowerCase()
  );
}

function safeTemporaryAttachmentName(filename, index = 0) {
  let name = path.basename(String(filename || ''))
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!name) name = `piece-jointe-${Number(index) + 1}`;
  if (name.length > 180) {
    const originalExt = path.extname(name);
    const ext = originalExt.slice(0, 24);
    const base = path.basename(name, originalExt)
      .slice(0, Math.max(1, 180 - ext.length));
    name = `${base}${ext}`;
  }
  return name;
}

function openLocalFileWithSystem(filePath) {
  const target = path.resolve(String(filePath || ''));
  let command = '';
  let args = [];

  if (process.platform === 'linux') {
    command = 'xdg-open';
    args = [target];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [target];
  } else if (process.platform === 'win32') {
    command = 'explorer.exe';
    args = [target];
  } else {
    throw new Error(`Ouverture de fichier non prise en charge sur ${process.platform}`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', error =>
      reject(new Error(`Impossible d’ouvrir la pièce jointe : ${error.message}`))
    );
    child.once('spawn', () => {
      child.unref();
      resolve({ opened: true, path: target });
    });
  });
}

async function extractAttachmentForOpen(messageId, index) {
  const message = db.getMessage(messageId);
  if (!message) throw new Error('Message introuvable');

  const parsed = await simpleParser(readLocalMessage(message));
  const attachmentIndex = Number(index);
  if (!Number.isInteger(attachmentIndex) || attachmentIndex < 0) {
    throw new Error('Indice de pièce jointe invalide');
  }

  const attachment = (parsed.attachments || [])[attachmentIndex];
  if (!attachment) throw new Error('Pièce jointe introuvable');

  const filename = safeTemporaryAttachmentName(
    attachment.filename || `piece-jointe-${attachmentIndex + 1}`,
    attachmentIndex,
  );

  if (attachmentOpenIsBlocked(filename)) {
    throw new Error('ATTACHMENT_OPEN_BLOCKED');
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libramail-attachment-'));
  const targetPath = path.join(tempDir, filename);
  fs.writeFileSync(targetPath, attachment.content, { flag: 'wx' });

  const cleanup = setTimeout(() => {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }, 6 * 60 * 60 * 1000);
  cleanup.unref?.();

  return {
    path: targetPath,
    filename,
    size: Number(attachment.size) || attachment.content?.length || 0,
  };
}


function publicCalendarAttachment(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    eventId: Number(row.eventId),
    filename: String(row.filename || ''),
    size: Math.max(0, Number(row.size) || 0),
    createdAt: Number(row.createdAt) || 0,
  };
}

function calendarAttachmentStoredPath(row) {
  const eventId = Number(row?.eventId);
  const storedName = path.basename(String(row?.storedName || ''));
  if (!(eventId > 0) || !storedName) throw new Error('Pièce jointe de rendez-vous invalide');
  const eventDir = path.join(CALENDAR_ATTACHMENTS_DIR, String(eventId));
  const target = path.resolve(eventDir, storedName);
  const allowedRoot = path.resolve(CALENDAR_ATTACHMENTS_DIR) + path.sep;
  if (!target.startsWith(allowedRoot)) throw new Error('Chemin de pièce jointe invalide');
  return target;
}

function cleanupCalendarEventAttachmentDirectory(eventId) {
  const numericId = Number(eventId);
  if (!(numericId > 0)) return;
  const directory = path.join(CALENDAR_ATTACHMENTS_DIR, String(numericId));
  try { fs.rmSync(directory, { recursive: true, force: true }); } catch {}
}

function cleanupOrphanCalendarAttachmentFiles() {
  if (!fs.existsSync(CALENDAR_ATTACHMENTS_DIR) || !db.db) return;
  const referenced = new Set();
  for (const row of db.listAllCalendarAttachments()) {
    try { referenced.add(calendarAttachmentStoredPath(row)); } catch {}
  }

  for (const entry of fs.readdirSync(CALENDAR_ATTACHMENTS_DIR, { withFileTypes: true })) {
    const absolute = path.join(CALENDAR_ATTACHMENTS_DIR, entry.name);
    if (!entry.isDirectory()) {
      try { fs.rmSync(absolute, { force: true }); } catch {}
      continue;
    }

    for (const child of fs.readdirSync(absolute, { withFileTypes: true })) {
      const childPath = path.resolve(absolute, child.name);
      if (!child.isFile() || !referenced.has(childPath)) {
        try { fs.rmSync(childPath, { recursive: true, force: true }); } catch {}
      }
    }

    try {
      if (!fs.readdirSync(absolute).length) fs.rmdirSync(absolute);
    } catch {}
  }
}

function calendarAttachmentSelectionInfo(sourcePath) {
  const resolved = path.resolve(String(sourcePath || ''));
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) throw new Error('Le chemin sélectionné n’est pas un fichier');
  return {
    path: resolved,
    name: safeTemporaryAttachmentName(path.basename(resolved)),
    size: Number(stat.size) || 0,
  };
}

function copyCalendarAttachmentFiles(eventId, sourcePaths = []) {
  const numericEventId = Number(eventId);
  if (!(numericEventId > 0) || !db.getCalendarEvent(numericEventId)) {
    throw new Error('Rendez-vous introuvable');
  }

  const uniquePaths = [...new Set((Array.isArray(sourcePaths) ? sourcePaths : [])
    .map(value => String(value || '').trim())
    .filter(Boolean))];
  if (!uniquePaths.length) return db.listCalendarAttachments(numericEventId).map(publicCalendarAttachment);

  const eventDir = path.join(CALENDAR_ATTACHMENTS_DIR, String(numericEventId));
  fs.mkdirSync(eventDir, { recursive: true });
  const copied = [];

  try {
    for (const sourcePath of uniquePaths) {
      const source = calendarAttachmentSelectionInfo(sourcePath);
      const originalExt = path.extname(source.name).slice(0, 24);
      const storedName = `${crypto.randomUUID()}${originalExt}`;
      const target = path.join(eventDir, storedName);
      fs.copyFileSync(source.path, target, fs.constants.COPYFILE_EXCL);
      copied.push({
        path: target,
        filename: source.name,
        storedName,
        size: source.size,
      });
    }

    const rows = db.addCalendarAttachments(numericEventId, copied.map(item => ({
      filename: item.filename,
      storedName: item.storedName,
      size: item.size,
    })));
    return rows.map(publicCalendarAttachment);
  } catch (error) {
    for (const item of copied) {
      try { fs.rmSync(item.path, { force: true }); } catch {}
    }
    throw error;
  }
}

async function openCalendarAttachment(attachmentId) {
  const row = db.getCalendarAttachment(attachmentId);
  if (!row) throw new Error('Pièce jointe introuvable');
  if (attachmentOpenIsBlocked(row.filename)) throw new Error('ATTACHMENT_OPEN_BLOCKED');

  const source = calendarAttachmentStoredPath(row);
  if (!fs.existsSync(source)) throw new Error('Fichier de pièce jointe introuvable');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libramail-planner-attachment-'));
  const target = path.join(tempDir, safeTemporaryAttachmentName(row.filename));
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);

  const cleanup = setTimeout(() => {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }, 6 * 60 * 60 * 1000);
  cleanup.unref?.();

  await openLocalFileWithSystem(target);
  return publicCalendarAttachment(row);
}

function removeCalendarAttachmentFile(attachmentId) {
  const row = db.getCalendarAttachment(attachmentId);
  if (!row) return false;
  const removed = db.removeCalendarAttachment(row.id);
  if (!removed) return false;
  try { fs.rmSync(calendarAttachmentStoredPath(row), { force: true }); } catch {}
  const eventDir = path.join(CALENDAR_ATTACHMENTS_DIR, String(row.eventId));
  try {
    if (fs.existsSync(eventDir) && !fs.readdirSync(eventDir).length) fs.rmdirSync(eventDir);
  } catch {}
  return true;
}

async function checkLatestRelease() {
  const endpoint = 'https://api.github.com/repos/technifree/LibraMail/releases/latest';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    if (typeof fetch !== 'function') throw new Error('fetch indisponible dans ce runtime Node.js');
    const response = await fetch(endpoint, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `LibraMail/${APP_VERSION}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    const payload = await response.json();
    const latest = String(payload.tag_name || payload.name || '').replace(/^v/i, '');
    return {
      current: APP_VERSION,
      latest,
      tagName: payload.tag_name || '',
      name: payload.name || '',
      url: payload.html_url || 'https://github.com/technifree/LibraMail/releases',
      publishedAt: payload.published_at || '',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function sendMailNow(accountId, mail) {
  const account = getAccount(accountId || config.defaultAccountId);
  if (!account) throw new Error('Aucun compte expéditeur');
  const sent = await smtp.send(account, mail);
  const folders = await ensureFolderMap(account).catch(() => account.folderMap || {});
  let savedToSent = false;
  let sentCopyWarning = null;
  if (sent.raw) {
    try {
      if (account.receiveProtocol === 'pop3') {
        await pop3.storeRawMessage(account, sent.raw, { folder: folders.sent || 'Local/Sent', role: 'sent', seen: 1 });
        savedToSent = true;
      } else if (folders.sent) {
        const appended = await imap.appendSentCopy(account, folders.sent, sent.raw, sent.messageId);
        savedToSent = appended.appended || appended.reason === 'already-present';
        await imap.syncFolder(account, folders.sent, DATA, null, { role: 'sent' });
      }
    } catch (error) {
      sentCopyWarning = error.message;
      broadcast('sent.copy.error', { accountId: account.id, error: error.message });
    }
  }
  return {
    messageId: sent.messageId,
    accepted: sent.accepted,
    rejected: sent.rejected,
    savedToSent,
    sentCopyWarning,
  };
}

async function processScheduledMessages() {
  if (!runtimeInitialized || scheduledSendBusy || maintenanceOperation || shuttingDown) return;
  scheduledSendBusy = true;
  try {
    let item;
    while ((item = outbox.claimDue(Date.now()))) {
      try {
        const result = await sendMailNow(item.accountId, item.mail || {});
        outbox.remove(item.id, 'scheduled');
        broadcast('scheduled.sent', {
          id: item.id,
          accountId: item.accountId,
          subject: item.subject,
          ...result,
        });
      } catch (error) {
        outbox.markFailed(item.id, error.message);
        broadcast('scheduled.failed', {
          id: item.id,
          accountId: item.accountId,
          subject: item.subject,
          error: error.message,
        });
      }
      broadcast('outbox.updated', outbox.counts());
    }
  } finally {
    scheduledSendBusy = false;
  }
}


// LibraMail 0.5.0 - temporisation progressive du deverrouillage.
// Protection cote moteur pour qu'un appel RPC direct ne contourne pas l'attente.
const SECURITY_UNLOCK_FREE_FAILURES = 4;
const SECURITY_UNLOCK_BASE_DELAY_MS = 10_000;
const SECURITY_UNLOCK_MAX_DELAY_MS = 5 * 60_000;
const securityUnlockThrottle = {
  failures: 0,
  blockedUntil: 0,
};

function securityUnlockRetryAfterMs(now = Date.now()) {
  return Math.max(0, Number(securityUnlockThrottle.blockedUntil) - Number(now));
}

function securityUnlockThrottleStatus(now = Date.now()) {
  return {
    failedAttempts: Math.max(0, Number(securityUnlockThrottle.failures) || 0),
    retryAfterMs: securityUnlockRetryAfterMs(now),
  };
}

function resetSecurityUnlockThrottle() {
  securityUnlockThrottle.failures = 0;
  securityUnlockThrottle.blockedUntil = 0;
}

function registerSecurityUnlockFailure(now = Date.now()) {
  securityUnlockThrottle.failures++;
  const failures = securityUnlockThrottle.failures;
  if (failures <= SECURITY_UNLOCK_FREE_FAILURES) {
    securityUnlockThrottle.blockedUntil = 0;
    return securityUnlockThrottleStatus(now);
  }

  const exponent = failures - SECURITY_UNLOCK_FREE_FAILURES - 1;
  const delay = Math.min(
    SECURITY_UNLOCK_MAX_DELAY_MS,
    SECURITY_UNLOCK_BASE_DELAY_MS * (2 ** exponent),
  );
  securityUnlockThrottle.blockedUntil = Number(now) + delay;
  return securityUnlockThrottleStatus(now);
}

function assertSecurityUnlockAllowed() {
  const retryAfterMs = securityUnlockRetryAfterMs();
  if (retryAfterMs > 0) {
    throw new Error(`SECURITY_RETRY_AFTER:${Math.ceil(retryAfterMs)}`);
  }
}

const methods = {
  // ---------- Sécurité 0.4.8 ----------
  'security.status': async () => {
    // Le thème et la langue ne sont pas des secrets. Les lire directement dans
    // config.json permet d'afficher l'écran de déverrouillage sans ouvrir la DB,
    // sans hydrater les comptes et sans charger la clé du mailstore.
    const publicConfig = loadJson(CONFIG_FILE, {});
    return {
      ...masterPassword.status(),
      runtimeReady: runtimeInitialized,
      recoveryOnly: runtimeInitError,
      restoreAvailable: profileRuntime.isReady(),
      locale: ['fr', 'en'].includes(String(publicConfig.locale || ''))
        ? String(publicConfig.locale)
        : defaultConfig.locale,
      theme: ['dark', 'light'].includes(String(publicConfig.theme || ''))
        ? String(publicConfig.theme)
        : defaultConfig.theme,
      ...securityUnlockThrottleStatus(),
    };
  },

  'security.unlock': async ({ password = '' } = {}) => {
    if (runtimeInitError) throw new Error('RESTORE_PROFILE_NOT_READY');
    const before = masterPassword.status();
    if (!before.enabled) {
      if (!runtimeInitialized) initializeRuntimeState();
      return { ...masterPassword.status(), runtimeReady: runtimeInitialized };
    }
    if (!before.locked) {
      return { ...before, runtimeReady: runtimeInitialized };
    }

    assertSecurityUnlockAllowed();
    try {
      masterPassword.unlock(password);
      resetSecurityUnlockThrottle();
    } catch (error) {
      if (/Mot de passe principal incorrect/i.test(String(error?.message || ''))) {
        const throttle = registerSecurityUnlockFailure();
        if (throttle.retryAfterMs > 0) {
          throw new Error(`SECURITY_RETRY_AFTER:${Math.ceil(throttle.retryAfterMs)}`);
        }
      }
      throw error;
    }

    const migrationWasAlreadyComplete = startupMigrationCompleted;
    try {
      // Une coupure brutale pendant l'activation peut laisser un mélange de
      // secrets anciens et protégés. Après authentification, on termine
      // silencieusement cette migration avant de charger le moindre compte.
      profileRuntime.ensureReady();
      credentialStore.ensureProtectedSecrets(
        securityAccountIds({ fromDisk: true }),
        SECURITY_SERVICE_SECRETS,
      );

      initializeRuntimeState();
      if (!migrationWasAlreadyComplete) {
        await ensureStartupStorageMigration();
      } else if (!shuttingDown) {
        startAccountRuntime({ resolveFolders: true });
      }
    } catch (error) {
      closeRuntimeStateForLock();
      masterPassword.lock();
      throw error;
    }

    const state = { ...masterPassword.status(), runtimeReady: runtimeInitialized };
    broadcast('security.unlocked', state);
    return state;
  },

  'security.lock': async () => {
    if (!masterPassword.isEnabled()) {
      return { ...masterPassword.status(), runtimeReady: runtimeInitialized };
    }
    stopGoogleCalendarSensitiveRuntime('LibraMail a été verrouillé');
    closeRuntimeStateForLock();
    masterPassword.lock();
    const state = { ...masterPassword.status(), runtimeReady: false };
    broadcast('security.locked', state);
    return state;
  },

  'security.enable': async ({ password = '' } = {}) => {
    if (masterPassword.isEnabled()) throw new Error('Le mot de passe principal est déjà activé');
    assertSecurityMigrationReady();
    const accountIds = securityAccountIds();
    const snapshot = credentialStore.snapshotSecrets(accountIds, SECURITY_SERVICE_SECRETS);
    if (snapshot.some(item => credentialStore.isProtectedValue(item.value))) {
      throw new Error('Des secrets sont déjà protégés par un coffre inaccessible. Récupération nécessaire avant activation du mot de passe principal.');
    }
    stopGoogleCalendarSensitiveRuntime('Activation du mot de passe principal');
    stopAccountRuntime();

    let enabled = false;
    try {
      masterPassword.enable(password);
      enabled = true;

      credentialStore.ensureProtectedSecrets(accountIds, SECURITY_SERVICE_SECRETS);
      const summary = credentialStore.protectionSummary(accountIds, SECURITY_SERVICE_SECRETS);
      if (summary.plain > 0) {
        throw new Error(`${summary.plain} secret(s) restent non protégés`);
      }

      // accounts.json ne doit jamais conserver les mots de passe hydratés.
      saveAccounts();
      const state = {
        ...masterPassword.status(),
        runtimeReady: runtimeInitialized,
        protectedSecrets: summary.protected,
      };
      broadcast('security.enabled', state);
      return state;
    } catch (error) {
      const rollbackErrors = [];
      try { credentialStore.restoreSnapshot(snapshot); } catch (rollbackError) {
        rollbackErrors.push(`secrets : ${rollbackError.message}`);
      }
      if (enabled && masterPassword.isEnabled()) {
        try { masterPassword.disable(password); } catch (rollbackError) {
          rollbackErrors.push(`configuration : ${rollbackError.message}`);
        }
      }
      if (rollbackErrors.length) {
        throw new Error(`${error.message} ; retour arrière incomplet (${rollbackErrors.join(' ; ')})`);
      }
      throw error;
    } finally {
      restartRuntimeAfterSecurityChange();
    }
  },

  'security.changePassword': async ({ currentPassword = '', newPassword = '' } = {}) => {
    if (!masterPassword.isEnabled()) throw new Error('Le mot de passe principal n’est pas activé');
    if (masterPassword.isLocked()) throw new Error('LibraMail est verrouillé');
    caldavRuntime.stop();
    stopGoogleCalendarSensitiveRuntime('Modification du mot de passe principal');
    masterPassword.changePassword(currentPassword, newPassword);
    const state = { ...masterPassword.status(), runtimeReady: runtimeInitialized };
    broadcast('security.passwordChanged', state);
    return state;
  },

  'security.disable': async ({ password = '' } = {}) => {
    if (!masterPassword.isEnabled()) {
      return { ...masterPassword.status(), runtimeReady: runtimeInitialized };
    }
    if (masterPassword.isLocked()) throw new Error('LibraMail est verrouillé');
    assertSecurityMigrationReady();
    masterPassword.verify(password);
    stopGoogleCalendarSensitiveRuntime('Désactivation du mot de passe principal');

    const accountIds = securityAccountIds();
    const snapshot = credentialStore.snapshotSecrets(accountIds, SECURITY_SERVICE_SECRETS);
    stopAccountRuntime();

    let disabled = false;
    try {
      credentialStore.transformSnapshot(snapshot, { protect: false });
      const summary = credentialStore.protectionSummary(accountIds, SECURITY_SERVICE_SECRETS);
      if (summary.protected > 0) {
        throw new Error(`${summary.protected} secret(s) restent protégés`);
      }

      masterPassword.disable(password);
      disabled = true;
      const state = { ...masterPassword.status(), runtimeReady: runtimeInitialized };
      broadcast('security.disabled', state);
      return state;
    } catch (error) {
      if (!disabled && masterPassword.isEnabled()) {
        try {
          credentialStore.restoreSnapshot(snapshot);
        } catch (rollbackError) {
          throw new Error(`${error.message} ; retour arrière des secrets impossible : ${rollbackError.message}`);
        }
      }
      throw error;
    } finally {
      restartRuntimeAfterSecurityChange();
    }
  },

  // ---------- Configuration / comptes ----------
  'config.get': async () => ({ config, accounts: accounts.map(publicAccount) }),
  'config.set': async patch => {
    config = { ...config, ...patch };
    saveJson(CONFIG_FILE, config);
    return config;
  },

  // ---------- Sauvegarde et restauration ----------
  'backup.selectExportPath': async ({ defaultName } = {}) => ({
    path: await nativeDialog.showBackupDialog({
      mode: 'save',
      defaultName,
      title: 'Enregistrer la sauvegarde complète de LibraMail',
    }),
  }),

  'backup.selectImportPath': async () => ({
    path: await nativeDialog.showBackupDialog({
      mode: 'open',
      title: 'Choisir une sauvegarde LibraMail',
    }),
  }),

  'backup.inspect': async ({ sourcePath }) =>
    publicBackupInspection(await backup.inspectArchive(sourcePath)),

  'backup.export': async ({ targetPath, password = '' }) => withMaintenance('export', async () => {
    const result = await exportCompleteBackup(targetPath, { kind: 'export', step: 'archive', password });
    return {
      targetPath: result.targetPath,
      archiveSize: result.archiveSize,
      fileCount: result.fileCount,
      manifest: result.manifest,
    };
  }),

  'backup.import': importCompleteBackup,

  // ---------- Import local de messages EML ----------
  'eml.selectImportPaths': async () => ({
    paths: await nativeDialog.showEmlDialog({
      title: 'Importer des messages EML dans LibraMail',
    }),
  }),

  'eml.selectExportDirectory': async () => ({
    path: await nativeDialog.showDirectoryDialog({
      title: 'Choisir le dossier de destination des messages EML',
    }),
  }),


  'eml.import': async ({ accountId, paths = [], mode = 'auto', localFolderId = null } = {}) => {
    const account = getAccount(String(accountId || ''));
    if (!account) throw new Error('Compte de destination introuvable');

    const result = await withEmlImportMaintenance(() => emlImport.importFiles({
      account,
      paths,
      mode,
      localFolderId,
      onProgress: progress => broadcast('eml.import.progress', {
        accountId: account.id,
        ...progress,
      }),
    }));

    const folders = db.listLocalFolders();
    const logFile = writeEmlImportLog({
      account,
      result,
      localFolderId,
      selectedCount: Array.isArray(paths) ? paths.length : 0,
    });
    return {
      ...result,
      folders,
      logFile,
    };
  },

  'accounts.add': async input => {
    validateAccountInput(input);
    // Un mot de passe classique n'authentifie plus Outlook.com. Tant que le
    // support Microsoft OAuth2 est hors périmètre 0.7.0, refuser ce compte
    // au lieu de conserver une configuration vouée à échouer lors de la relève.
    if (providerKeyForAccount(input) === 'outlook') {
      throw new Error('Les comptes Outlook/Hotmail/Microsoft 365 nécessitent OAuth2 et ne sont pas pris en charge par LibraMail 0.7.1.');
    }
    const receiveProtocol = String(input.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
    const incomingInput = receiveProtocol === 'pop3' ? input.pop3 : input.imap;
    const incomingPassword = String(incomingInput?.pass || '');
    const smtpPassword = String(input.smtp?.pass || '') || incomingPassword;
    if (!incomingPassword) throw new Error(`Mot de passe ${receiveProtocol.toUpperCase()} obligatoire`);
    const account = normalizeAccount({
      id: crypto.randomUUID(),
      receiveProtocol,
      displayName: String(input.displayName || '').trim(),
      email: String(input.email || '').trim(),
      color: input.color || '#8b7dd8',
      logoData: normalizeLogoData(input.logoData),
      imap: receiveProtocol === 'imap' ? {
        host: String(input.imap.host || '').trim(),
        port: Number(input.imap.port) || 993,
        secure: input.imap.secure !== false,
        user: String(input.imap.user || '').trim(),
        pass: incomingPassword,
      } : {},
      pop3: receiveProtocol === 'pop3' ? {
        host: String(input.pop3.host || '').trim(),
        port: Number(input.pop3.port) || 995,
        secure: input.pop3.secure !== false,
        user: String(input.pop3.user || '').trim(),
        pass: incomingPassword,
        deletePolicy: input.pop3.deletePolicy || 'keep',
        deleteAfterDays: Number(input.pop3.deleteAfterDays) || 7,
      } : {},
      smtp: {
        host: String(input.smtp.host || '').trim(),
        port: Number(input.smtp.port) || 465,
        secure: input.smtp.secure !== false,
        user: String(input.smtp.user || incomingInput?.user || '').trim(),
        pass: smtpPassword,
      },
      syncIntervalMinutes: input.syncIntervalMinutes ?? 5,
      spamRetentionDays: input.spamRetentionDays ?? 30,
    });
    await smtp.verify(account).catch(error => { throw accountConnectionError('SMTP', account, error); });
    if (receiveProtocol === 'pop3') {
      await pop3.verify(account).catch(error => { throw accountConnectionError('POP3', account, error); });
      account.folderMap = { inbox: 'INBOX', sent: 'Local/Sent', trash: 'Local/Trash', junk: 'Local/Junk' };
    } else {
      account.folderMap = await imap.resolveFolderMap(account)
        .catch(error => { throw accountConnectionError('IMAP', account, error); });
    }

    try {
      credentialStore.storeIncoming(account.id, receiveProtocol, incomingPassword, smtpPassword);
      account.credentials = { store: 'system', version: 2, incoming: receiveProtocol, smtp: true };
    } catch (error) {
      throw new Error(`Stockage sécurisé des mots de passe impossible : ${error.message}`);
    }

    accounts.push(account);
    if (!config.defaultAccountId) {
      config.defaultAccountId = account.id;
      saveJson(CONFIG_FILE, config);
    }
    saveAccounts();
    startWatch(account);
    scheduleAccount(account);
    return publicAccount(account);
  },

  'accounts.getDetails': async ({ id }) => accountDetails(getAccount(id)),

  'accounts.update': async input => {
    const current = getAccount(input.id);
    if (!current) throw new Error('Compte introuvable');
    if (activeSyncs.has(current.id)) throw new Error('Une relève est en cours pour ce compte. Réessayez dans quelques instants.');
    validateAccountInput(input, current.id);

    const receiveProtocol = String(input.receiveProtocol || current.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
    const currentIncoming = receiveProtocol === 'pop3' ? current.pop3 : current.imap;
    const inputIncoming = receiveProtocol === 'pop3' ? input.pop3 : input.imap;
    const incomingPassword = String(inputIncoming?.pass || '') || String(currentIncoming?.pass || '');
    const smtpPassword = String(input.smtp?.pass || '') || current.smtp?.pass || incomingPassword;
    if (!incomingPassword) throw new Error(`Mot de passe ${receiveProtocol.toUpperCase()} obligatoire`);

    const candidate = normalizeAccount({
      ...current,
      receiveProtocol,
      displayName: String(input.displayName || '').trim(),
      email: String(input.email || '').trim(),
      color: input.color || current.color || '#8b7dd8',
      logoData: normalizeLogoData(input.logoData),
      imap: receiveProtocol === 'imap' ? {
        host: String(input.imap.host || '').trim(),
        port: Number(input.imap.port) || 993,
        secure: input.imap.secure !== false,
        user: String(input.imap.user || '').trim(),
        pass: incomingPassword,
      } : {},
      pop3: receiveProtocol === 'pop3' ? {
        host: String(input.pop3.host || '').trim(),
        port: Number(input.pop3.port) || 995,
        secure: input.pop3.secure !== false,
        user: String(input.pop3.user || '').trim(),
        pass: incomingPassword,
        deletePolicy: input.pop3.deletePolicy || current.pop3?.deletePolicy || 'keep',
        deleteAfterDays: Number(input.pop3.deleteAfterDays) || current.pop3?.deleteAfterDays || 7,
      } : {},
      smtp: {
        host: String(input.smtp.host || '').trim(),
        port: Number(input.smtp.port) || 465,
        secure: input.smtp.secure !== false,
        user: String(input.smtp.user || inputIncoming?.user || '').trim(),
        pass: smtpPassword,
      },
      syncIntervalMinutes: input.syncIntervalMinutes ?? current.syncIntervalMinutes,
      spamRetentionDays: input.spamRetentionDays ?? current.spamRetentionDays,
    });

    await smtp.verify(candidate).catch(error => { throw accountConnectionError('SMTP', candidate, error); });
    if (receiveProtocol === 'pop3') {
      await pop3.verify(candidate).catch(error => { throw accountConnectionError('POP3', candidate, error); });
      candidate.folderMap = { inbox: 'INBOX', sent: 'Local/Sent', trash: 'Local/Trash', junk: 'Local/Junk' };
    } else {
      candidate.folderMap = await imap.resolveFolderMap(candidate)
        .catch(error => { throw accountConnectionError('IMAP', candidate, error); });
    }

    try {
      credentialStore.storeIncoming(candidate.id, receiveProtocol, incomingPassword, smtpPassword);
      candidate.credentials = { store: 'system', version: 2, incoming: receiveProtocol, smtp: true };
    } catch (error) {
      throw new Error(`Stockage sécurisé des mots de passe impossible : ${error.message}`);
    }

    imap.stopWatch(current.id);
    const timer = syncTimers.get(current.id);
    if (timer) clearInterval(timer);
    syncTimers.delete(current.id);
    const index = accounts.findIndex(account => account.id === current.id);
    accounts[index] = candidate;
    saveAccounts();
    startWatch(candidate);
    scheduleAccount(candidate);
    cleanupExpiredSpamForAccount(candidate, { source: 'settings', silent: true }).catch(() => {});
    return publicAccount(candidate);
  },

  'accounts.remove': async ({ id }) => {
    const account = getAccount(id);
    if (!account) throw new Error('Compte introuvable');
    if (activeSyncs.has(id)) throw new Error('Une relève est en cours pour ce compte. Réessayez dans quelques instants.');
    imap.stopWatch(id);
    const timer = syncTimers.get(id);
    if (timer) clearInterval(timer);
    syncTimers.delete(id);

    const localMessages = db.deleteAccountData(id);
    removeLocalFiles(localMessages);
    fs.rm(path.join(DATA, 'mail', id), { recursive: true, force: true }, () => {});
    mailStore.removeAccount(id);
    credentialStore.removePair(id);

    accounts = accounts.filter(item => item.id !== id);
    if (config.signatureProfiles?.[id]) {
      const signatureProfiles = { ...config.signatureProfiles };
      delete signatureProfiles[id];
      config.signatureProfiles = signatureProfiles;
    }
    if (config.defaultAccountId === id) config.defaultAccountId = accounts[0]?.id || null;
    saveAccounts();
    saveJson(CONFIG_FILE, config);
    return { accounts: accounts.map(publicAccount), defaultAccountId: config.defaultAccountId };
  },

  'accounts.setDefault': async ({ id }) => {
    config.defaultAccountId = id;
    saveJson(CONFIG_FILE, config);
    return true;
  },

  'accounts.setSyncInterval': async ({ id, minutes }) => {
    const account = getAccount(id);
    if (!account) throw new Error('Compte introuvable');
    account.syncIntervalMinutes = Math.max(0, Math.min(1440, Math.round(Number(minutes) || 0)));
    saveAccounts();
    scheduleAccount(account);
    return publicAccount(account);
  },

  'accounts.setSpamRetention': async ({ id, days }) => {
    const account = getAccount(id);
    if (!account) throw new Error('Compte introuvable');
    account.spamRetentionDays = Math.max(0, Math.min(3650, Math.round(Number(days) || 0)));
    saveAccounts();
    cleanupExpiredSpamForAccount(account, { source: 'settings', silent: true }).catch(() => {});
    return publicAccount(account);
  },

  'accounts.folders': async ({ id }) => {
    const account = getAccount(id);
    if (!account) throw new Error('Compte introuvable');
    if (account.receiveProtocol === 'pop3') return [
      { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Local/Sent', name: 'Envoyés', specialUse: '\\Sent' },
      { path: 'Local/Trash', name: 'Corbeille', specialUse: '\\Trash' },
      { path: 'Local/Junk', name: 'Indésirables', specialUse: '\\Junk' },
    ];
    return imap.listFolders(account);
  },

  // ---------- Migration IMAP (0.6.1, phase D : miroir destination protégé) ----------
  'migration.imap.status': async () => ({
    ...imapMigrationManager.status(),
    accounts: accounts
      .filter(account => String(account.receiveProtocol || 'imap').toLowerCase() === 'imap')
      .map(publicImapMigrationAccount),
  }),

  'migration.imap.test': async ({ sourceAccountId = '', destinationAccountId = '' } = {}) => {
    const sourceAccount = getImapMigrationAccount(sourceAccountId, 'Source');
    const destinationAccount = getImapMigrationAccount(destinationAccountId, 'Destination');
    return imapMigrationManager.run({ mode: 'login', sourceAccount, destinationAccount });
  },

  'migration.imap.discover': async ({ sourceAccountId = '', destinationAccountId = '' } = {}) => {
    const sourceAccount = getImapMigrationAccount(sourceAccountId, 'Source');
    const destinationAccount = getImapMigrationAccount(destinationAccountId, 'Destination');
    try {
      const [sourceFolders, destinationFolders] = await Promise.all([
        imap.listFolders(sourceAccount, { requireStartTls: true }),
        imap.listFolders(destinationAccount, { requireStartTls: true }),
      ]);
      return imapMigration.proposeFolderMappings(sourceFolders, destinationFolders);
    } catch (error) {
      const safe = imapMigration.redactLine(error?.message || error, [
        sourceAccount.imap?.pass,
        destinationAccount.imap?.pass,
      ]);
      throw new Error(safe || 'Découverte des dossiers IMAP impossible.');
    }
  },

  'migration.imap.preview': async ({ sourceAccountId = '', destinationAccountId = '', plan = {} } = {}) => {
    const sourceAccount = getImapMigrationAccount(sourceAccountId, 'Source');
    const destinationAccount = getImapMigrationAccount(destinationAccountId, 'Destination');
    return imapMigrationManager.run({ mode: 'preview', sourceAccount, destinationAccount, plan });
  },

  'migration.imap.copy': async ({ sourceAccountId = '', destinationAccountId = '', previewToken = '', plan = {}, mirrorConfirmation = '' } = {}) => {
    const sourceAccount = getImapMigrationAccount(sourceAccountId, 'Source');
    const destinationAccount = getImapMigrationAccount(destinationAccountId, 'Destination');
    return imapMigrationManager.run({
      mode: 'copy',
      sourceAccount,
      destinationAccount,
      previewToken,
      plan,
      mirrorConfirmation,
    });
  },

  'migration.imap.cancel': async () => ({ cancelled: imapMigrationManager.cancel() }),

  'migration.imap.invalidatePreview': async () => {
    imapMigrationManager.invalidatePreview();
    return true;
  },

  'migration.imap.history.list': async () => ({ items: imapMigrationHistoryStore.list() }),

  'migration.imap.history.clear': async () => {
    imapMigrationHistoryStore.clear();
    broadcast('migration.imap.history.changed', {});
    return true;
  },

  // ---------- Synchronisation ----------
  // Les anciennes méthodes restent disponibles pour compatibilité/tests.
  'sync.folder': async ({ accountId }) => syncAccount(getAccount(accountId), 'manual'),
  'sync.all': async () => syncAllAccounts('manual'),

  // Les actions UI 0.4.2 sont non bloquantes : le RPC rend la main dès que la
  // relève est acceptée. L'interface suit ensuite l'état réel via sync.*.
  'sync.start': async ({ accountId }) => {
    const account = getAccount(String(accountId || ''));
    if (!account) throw new Error('Compte introuvable');
    const existing = activeSyncMeta.get(account.id);
    if (existing) {
      return { started: false, alreadyRunning: true, accountId: account.id, runId: existing.runId };
    }
    syncAccount(account, 'manual').catch(error =>
      console.error(`[LibraMail] Relève manuelle ${account.email || account.id} :`, error.message)
    );
    return { started: true, accountId: account.id };
  },
  'sync.startAll': async () => {
    if (activeSyncBatch) {
      return { started: false, alreadyRunning: true, batchId: activeSyncBatch.id };
    }
    syncAllAccounts('manual').catch(error =>
      console.error('[LibraMail] Relève manuelle de toutes les boîtes :', error.message)
    );
    return { started: true, accounts: accounts.length };
  },
  'sync.cancel': async ({ accountId = null } = {}) => ({
    cancelled: cancelActiveSyncs(accountId ? String(accountId) : null),
    watchdogMs: SYNC_CANCEL_WATCHDOG_MS,
  }),
  'sync.status': async () => ({
    active: [...activeSyncMeta.keys()],
    batch: Boolean(activeSyncBatch),
    maintenance: folderMaintenanceOperation || null,
    runs: [...activeSyncMeta.entries()].map(([accountId, meta]) => ({
      accountId,
      runId: meta.runId,
      source: meta.source,
      startedAt: meta.startedAt,
      stopping: Boolean(meta.cancelRequestedAt),
    })),
  }),

  // L'interface appelle cette méthode une fois son démarrage terminé. La relève
  // initiale n'est lancée qu'une seule fois par exécution du moteur, y compris
  // si la connexion WebSocket est momentanément recréée.
  'app.ready': async () => {
    await startupMigrationPromise;
    if (startupSyncTriggered) return { started: false, accounts: accounts.length };
    startupSyncTriggered = true;
    setTimeout(() => {
      if (!shuttingDown && !maintenanceOperation) {
        syncAllAccounts('startup').catch(error =>
          console.error('[LibraMail] Relève au démarrage :', error.message)
        );
      }
    }, 250).unref?.();
    return { started: true, accounts: accounts.length };
  },

  // ---------- Listes / conversations / lecture ----------
  'messages.list': async params => ({
    rows: db.listMessages(params),
    counts: db.countMessages(params),
  }),
  'messages.sidebarSummary': async () => ({
    counts: db.sidebarCounts(),
    localFolders: db.listLocalFolders(),
    labels: db.listLabels(),
  }),
  'conversations.list': async params => ({
    rows: db.listConversations(params),
    counts: db.countConversations(params),
  }),
  'conversations.read': async ({ threadKey }) => ({
    threadKey,
    messages: db.getConversation(threadKey),
  }),
  'messages.search': async ({ query, limit, sortBy, sortDirection }) => {
    await startupMigrationPromise;
    return db.search(query, {
      limit, sortBy, sortDirection,
      bodyTokens: mailStore.status().available ? mailStore.searchTokens(query) : null,
    });
  },
  'messages.remote.allow': ({ id, urls }) => ({
    urls: db.allowMessageRemoteResources(id, urls),
  }),
  // LibraMail 0.4.5 — export EML sans reconstruction du message.
  'messages.exportEml': async ({ id, targetPath }) => {
    const message = db.getMessage(id);
    if (!message) throw new Error('Message introuvable');

    const requested = String(targetPath || '').trim();
    if (!requested) throw new Error('Chemin d’export EML invalide');

    const resolvedTarget = path.resolve(
      /\.eml$/i.test(requested) ? requested : `${requested}.eml`
    );

    const raw = readLocalMessage(message);
    fs.writeFileSync(resolvedTarget, raw);

    const size = Buffer.isBuffer(raw)
      ? raw.length
      : Buffer.byteLength(String(raw));

    return {
      saved: resolvedTarget,
      filename: path.basename(resolvedTarget),
      size,
    };
  },

  // LibraMail 0.4.6 — export EML multiple sans reconstruction.
  'messages.exportSelectionEml': async ({ items = [], targetDirectory } = {}) => {
    const requestedDirectory = String(targetDirectory || '').trim();
    if (!requestedDirectory) throw new Error('Dossier d’export EML invalide');

    const directory = path.resolve(requestedDirectory);
    let stats;
    try {
      stats = fs.statSync(directory);
    } catch {
      throw new Error('Dossier d’export EML introuvable');
    }
    if (!stats.isDirectory()) throw new Error('La destination EML n’est pas un dossier');

    const messages = resolveSelection(items);
    if (!messages.length) return { exported: 0, requested: 0, directory, errors: [] };

    const usedPaths = new Set();
    const errors = [];
    let exported = 0;

    const safeFilename = message => {
      let base = String(message?.subject || 'message')
        .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
        .replace(/[. ]+$/g, '')
        .trim();

      if (!base) base = 'message';
      base = base.replace(/\.eml$/i, '').replace(/[. ]+$/g, '').trim() || 'message';
      if (base.length > 140) base = base.slice(0, 140).replace(/[. ]+$/g, '').trim() || 'message';
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = `_${base}`;
      return base;
    };

    const uniqueTarget = message => {
      const base = safeFilename(message);
      for (let suffix = 1; suffix <= 9999; suffix += 1) {
        const filename = suffix === 1 ? `${base}.eml` : `${base} (${suffix}).eml`;
        const target = path.join(directory, filename);
        const key = process.platform === 'win32' ? target.toLowerCase() : target;
        if (usedPaths.has(key) || fs.existsSync(target)) continue;
        usedPaths.add(key);
        return target;
      }
      throw new Error(`Impossible de générer un nom de fichier unique pour « ${base} »`);
    };

    for (const message of messages) {
      try {
        const raw = readLocalMessage(message);
        let target = uniqueTarget(message);

        for (;;) {
          try {
            fs.writeFileSync(target, raw, { flag: 'wx' });
            break;
          } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
            target = uniqueTarget(message);
          }
        }

        exported += 1;
      } catch (error) {
        errors.push({
          id: Number(message?.id) || 0,
          subject: String(message?.subject || ''),
          error: error?.message || String(error),
        });
      }
    }

    return {
      exported,
      requested: messages.length,
      directory,
      errors,
    };
  },

  'messages.read': async ({ id }) => {
    const message = db.getMessage(id);
    if (!message) throw new Error('Message introuvable');
    const raw = readLocalMessage(message);
    const parsed = await simpleParser(raw);
    const outgoing = message.folder_role === 'sent';
    const correspondent = outgoing
      ? (parsed.to?.value?.[0] || null)
      : (parsed.from?.value?.[0] || null);
    const contactEmail = correspondent?.address
      || (outgoing ? String(message.to_addr || '').split(',')[0].trim() : message.from_addr)
      || '';
    return {
      meta: message,
      html: parsed.html || null,
      text: parsed.text || parsed.textAsHtml || '',
      remoteAllowedUrls: db.getMessageRemotePermissions(message.id),
      correspondent: {
        name: correspondent?.name || (outgoing ? '' : message.from_name || ''),
        email: contactEmail,
        contact: db.findContactByEmail(contactEmail),
      },
      headers: {
        from: parsed.from?.text,
        fromList: serializeAddressList(parsed.from),
        replyTo: parsed.replyTo?.text,
        replyToList: serializeAddressList(parsed.replyTo),
        to: parsed.to?.text,
        toList: serializeAddressList(parsed.to),
        cc: parsed.cc?.text,
        ccList: serializeAddressList(parsed.cc),
        date: parsed.date,
        subject: parsed.subject,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
      },
      attachments: (parsed.attachments || []).map((attachment, index) => {
        const calendarInvite = isCalendarAttachment(attachment);
        const calendarImportState = calendarInvite ? db.getCalendarMailImport(message.id, index) : null;
        return {
          index,
          filename: attachment.filename || (calendarInvite ? calendarAttachmentFilename(attachment, index) : `piece-jointe-${index + 1}`),
          contentType: attachment.contentType,
          size: attachment.size,
          calendarInvite,
          calendarImportedAt: calendarImportState?.importedAt || 0,
          calendarEventCount: calendarImportState?.eventCount || 0,
        };
      }),
    };
  },

  // ---------- Actions ----------
  'messages.setFlag': async ({ id, flag, value }) => {
    const message = db.getMessage(id);
    if (!message) throw new Error('Message introuvable');
    db.setFlag(id, flag, value);
    if (flag === 'seen') queueServerSeen([message], Boolean(value));
    else serverActionSafe(message, { type: value ? flag : 'un' + flag });
    return true;
  },
  'conversations.setSeen': async ({ threadKey, value }) => {
    const messages = db.setConversationSeen(threadKey, Boolean(value));
    queueServerSeen(messages, Boolean(value));
    return { changed: messages.length, seen: Boolean(value) };
  },
  'messages.delete': async ({ id }) => {
    const message = db.getMessage(id);
    if (!message) return { processed: 0 };
    return moveMessagesToTrash([message], { source: 'delete' });
  },
  'messages.markSpam': async ({ id, isSpam }) => withFolderMaintenance('spam-classification', async () => {
    const message = db.getMessage(id);
    if (!message) throw new Error('Message introuvable');
    await setMessageSpamState(message, Boolean(isSpam), { persistSenderRule: true });
    return spam.stats();
  }),
  'messages.markViewRead': async ({ view: target } = {}) => markViewRead(target),
  'messages.selectionForView': async ({ view: target, conversationMode = true } = {}) =>
    selectionItemsForView(target, conversationMode),
  'messages.batchSetFlag': async ({ items, flag, value }) => {
    if (!['seen', 'flagged'].includes(flag)) throw new Error('Drapeau invalide');
    const messages = resolveSelection(items);
    if (flag === 'seen') {
      db.setMessagesSeen(messages.map(message => message.id), Boolean(value));
      queueServerSeen(messages, Boolean(value));
    } else {
      for (const message of messages) {
        db.setFlag(message.id, flag, Boolean(value));
        serverActionSafe(message, { type: value ? flag : 'un' + flag });
      }
    }
    return { processed: messages.length, flag, value: Boolean(value) };
  },
  'messages.batchDelete': async ({ items, senderView }) => {
    const messages = senderView ? resolveSenderDeletion(items, senderView) : resolveSelection(items);
    return moveMessagesToTrash(messages, { source: 'batch-delete', trashOnly: Boolean(senderView) });
  },
  'messages.restore': async ({ id }) => {
    const messages = resolveTrashRestoreSelection([{ type: 'message', id }]);
    if (!messages.length) return { processed: 0, restored: 0, errors: [] };
    return restoreMessagesFromTrash(messages, { source: 'restore-conversation' });
  },
  'messages.batchRestore': async ({ items }) => {
    const messages = resolveTrashRestoreSelection(items);
    return restoreMessagesFromTrash(messages, { source: 'batch-restore-conversations' });
  },
  'messages.batchMarkSpam': async ({ items, isSpam }) => withFolderMaintenance('spam-classification', async () => {
    const messages = resolveSelection(items);
    let processed = 0;
    let skipped = 0;
    const errors = [];
    for (const message of messages) {
      if (!['inbox','junk'].includes(message.folder_role) || (!isSpam && !Number(message.is_spam) && message.folder_role !== 'junk')) {
        skipped++;
        continue;
      }
      try {
        if (await setMessageSpamState(db.getMessage(message.id), Boolean(isSpam), { persistSenderRule: true })) processed++;
        else skipped++;
      } catch (error) {
        errors.push({ id: message.id, error: error.message });
      }
    }
    return { processed, skipped, errors, stats: spam.stats() };
  }),

  'spam.rules.list': async () => ({
    rules: db.listSpamRules(),
    senders: db.listCollectedSenders({ limit: 300 }),
  }),
  'spam.rules.save': async input => {
    const rule = db.saveSpamRule(input || {});
    const changed = db.applySpamRuleToExistingMessages(rule);
    broadcast('spam.rules.updated', { rule, changed });
    return { rule, changed, rules: db.listSpamRules(), senders: db.listCollectedSenders({ limit: 300 }) };
  },
  'spam.rules.remove': async ({ id }) => {
    db.removeSpamRule(id);
    broadcast('spam.rules.updated', { id: Number(id) });
    return { rules: db.listSpamRules(), senders: db.listCollectedSenders({ limit: 300 }) };
  },
  'spam.rules.promoteSender': async ({ email, action = 'block', kind = 'email' } = {}) => {
    const value = String(kind) === 'domain' ? db.senderDomain(email) : email;
    const rule = db.saveSpamRule({ kind, value, action });
    const changed = db.applySpamRuleToExistingMessages(rule);
    broadcast('spam.rules.updated', { rule, changed });
    return { rule, changed, rules: db.listSpamRules(), senders: db.listCollectedSenders({ limit: 300 }) };
  },
  'icons.sender.resolveMany': async ({ emails } = {}) => resolveSenderIconsForEmails(emails),
  'spam.stats': async () => spam.stats(),
  'spam.empty': async () => withFolderMaintenance('spam', async () => {
      const messages = db.listSpamMessages();
      broadcast('folder.empty.started', { kind: 'spam', count: messages.length });
      try {
        const result = await moveMessagesToTrash(messages, {
          source: 'empty-spam',
          onProgress: progress => broadcast('folder.empty.progress', { kind: 'spam', ...progress }),
        });
        broadcast('folder.empty.done', { kind: 'spam', count: result.processed, errors: result.errors });
        return result;
      } catch (error) {
        broadcast('folder.empty.error', { kind: 'spam', error: error.message });
        throw error;
      }
    }),
  'trash.empty': async () => withFolderMaintenance('trash', async () => {
      const count = db.countMessages({ folderRole: 'trash', spam: null }).n;
      broadcast('folder.empty.started', { kind: 'trash', count });
      try {
        const result = await emptyTrash({
          source: 'empty-trash',
          onProgress: progress => broadcast('folder.empty.progress', { kind: 'trash', ...progress }),
        });
        broadcast('folder.empty.done', { kind: 'trash', count: result.deleted, errors: result.errors });
        return result;
      } catch (error) {
        broadcast('folder.empty.error', { kind: 'trash', error: error.message });
        throw error;
      }
    }),

  // ---------- Contacts ----------
  'contacts.list': async params => ({
    rows: db.listContacts(params || {}),
    groups: db.listContactGroups(),
    counts: db.countContacts(),
  }),
  'contacts.get': async ({ id }) => db.getContact(id),
  'contacts.directory': async () => db.listContactDirectory(),
  'contacts.findByEmail': async ({ email }) => db.findContactByEmail(email),
  'contacts.suggest': async ({ query, limit }) => db.suggestContacts(query, limit),
  'contacts.save': async ({ id = null, contact }) => {
    const saved = db.saveContact(contact || {}, id);
    const clearedSpam = saved.trusted ? db.clearSpamForContact(saved.id) : 0;
    broadcast('contacts.changed', { action: id ? 'updated' : 'created', id: saved.id, clearedSpam });
    return { contact: saved, clearedSpam, counts: db.countContacts() };
  },
  'contacts.addFromMessage': async ({ messageId, trusted = true }) => {
    const message = db.getMessage(messageId);
    if (!message) throw new Error('Message introuvable');
    const outgoing = message.folder_role === 'sent';
    const email = outgoing
      ? String(message.to_addr || '').split(',').map(value => value.trim()).find(Boolean)
      : String(message.from_addr || '').trim();
    if (!email) throw new Error('Aucune adresse exploitable dans ce message');
    const existing = db.findContactByEmail(email);
    if (existing) return { contact: existing, existing: true, counts: db.countContacts() };
    const saved = db.saveContact({
      displayName: outgoing ? email : (message.from_name || email),
      emails: [{ email, label: 'E-mail', isPrimary: true }],
      trusted: Boolean(trusted),
      preferredAccountId: message.account_id,
    });
    const clearedSpam = saved.trusted ? db.clearSpamForContact(saved.id) : 0;
    broadcast('contacts.changed', { action: 'created', id: saved.id, clearedSpam });
    return { contact: saved, existing: false, clearedSpam, counts: db.countContacts() };
  },
  'contacts.remove': async ({ id }) => {
    const contact = db.getContact(id);
    if (!contact) return { removed: false, counts: db.countContacts() };
    db.removeContact(id);
    broadcast('contacts.changed', { action: 'removed', id: Number(id) });
    return { removed: true, counts: db.countContacts() };
  },
  'contacts.groups.list': async () => db.listContactGroups(),
  'contacts.groups.remove': async ({ id }) => {
    db.removeContactGroup(id);
    broadcast('contacts.changed', { action: 'group-removed', id: Number(id) });
    return db.listContactGroups();
  },

  // ---------- Statistiques ----------
  'stats.get': async params => statsWithAccounts(params || {}),

  // ---------- Planning / calendrier ----------
  'calendar.list': async params => db.listCalendarEvents(params || {}),
  'calendar.get': async ({ id }) => db.getCalendarEvent(id),
  'calendar.save': async ({ id = null, event, expectedEtag } = {}) => {
    const numericId = Number(id) || null;
    const requestedRemoteCalendarId = Number(event?.remoteCalendarId) || null;
    assertCalDavReadOnly(requestedRemoteCalendarId);
    const writeEngine = googleCalendarWriteEngine();

    if (numericId) {
      const existing = db.getCalendarEvent(numericId);
      if (!existing) throw new Error('Rendez-vous introuvable');
      if (existing.subscriptionId) throw new Error('CALENDAR_ICS_READ_ONLY');
      if (existing.remoteCalendarId) {
        assertCalDavReadOnly(existing.remoteCalendarId);
        const result = await runGoogleCalendarWrite(existing.remoteCalendarId, assertActive => writeEngine.updateEvent(numericId, event || {}, {expectedEtag,assertActive}));
        if (result.conflict) {
          broadcast('calendar.changed', { action: 'google-write-conflict', id: numericId });
          return { ...(result.event || { id: numericId }), googleConflict: true, googleRemoved: Boolean(result.removed) };
        }
        broadcast('calendar.changed', { action: 'google-updated', id: result.event.id });
        broadcast('calendar.google.changed', { action: 'event-updated', remoteCalendarId: existing.remoteCalendarId });
        return result.event;
      }
      if (requestedRemoteCalendarId) {
        throw new Error('Le déplacement d’un rendez-vous local vers Google Calendar n’est pas encore pris en charge');
      }
      const saved = db.saveCalendarEvent(event || {}, numericId);
      broadcast('calendar.changed', { action: 'updated', id: saved.id });
      return saved;
    }

    if (requestedRemoteCalendarId) {
      const result = await runGoogleCalendarWrite(requestedRemoteCalendarId, assertActive => writeEngine.createEvent(requestedRemoteCalendarId, event || {}, {assertActive}));
      broadcast('calendar.changed', { action: 'google-created', id: result.event.id });
      broadcast('calendar.google.changed', { action: 'event-created', remoteCalendarId: requestedRemoteCalendarId });
      return result.event;
    }

    const saved = db.saveCalendarEvent(event || {}, null);
    broadcast('calendar.changed', { action: 'created', id: saved.id });
    return saved;
  },
  'calendar.remove': async ({ id, expectedEtag } = {}) => {
    const numericId = Number(id);
    const existing = db.getCalendarEvent(numericId);
    if (existing?.subscriptionId) throw new Error('CALENDAR_ICS_READ_ONLY');
    if (existing?.remoteCalendarId) {
      assertCalDavReadOnly(existing.remoteCalendarId);
      const result = await runGoogleCalendarWrite(existing.remoteCalendarId, assertActive => googleCalendarWriteEngine().deleteEvent(numericId, {expectedEtag,assertActive}));
      if (result.conflict) {
        broadcast('calendar.changed', { action: 'google-delete-conflict', id: numericId });
        return { removed: false, conflict: true, event: result.event || null, googleRemoved: Boolean(result.removed) };
      }
      if (result.removed) {
        cleanupCalendarEventAttachmentDirectory(numericId);
        broadcast('calendar.changed', { action: 'google-removed', id: numericId });
        broadcast('calendar.google.changed', { action: 'event-removed', remoteCalendarId: existing.remoteCalendarId });
      }
      return { removed: Boolean(result.removed) };
    }
    const removed = db.removeCalendarEvent(numericId);
    if (removed) {
      cleanupCalendarEventAttachmentDirectory(numericId);
      broadcast('calendar.changed', { action: 'removed', id: numericId });
    }
    return { removed };
  },
  // ---------- Google Calendar authentifié 0.6.0 ----------
  'calendar.connections.list': async () => db.listCalendarConnections(),
  'calendar.remoteCalendars.list': async ({ connectionId = null, selectedOnly = false, includeCachedCount = false } = {}) =>
    db.listCalendarRemoteCalendars({ connectionId, selectedOnly, includeCachedCount:includeCachedCount === true && Number(connectionId)>0 }),
  'calendar.remoteCalendars.select': async ({ id, selected = true } = {}) => {
    if (isCalDavCalendar(id)) return caldavRuntime.select(id, selected);
    assertGoogleCalendarIdle(db.getCalendarRemoteCalendar(id)?.connectionId);
    const result = db.setCalendarRemoteCalendarSelected(id, Boolean(selected));
    if (result.removedEvents) cleanupOrphanCalendarAttachmentFiles();
    broadcast('calendar.changed', {
      action: 'google-calendar-selection',
      remoteCalendarId: Number(id),
      selected: Boolean(selected),
      removed: result.removedEvents,
    });
    broadcast('calendar.google.changed', {
      action: 'calendar-selection',
      connectionId: result.calendar?.connectionId || null,
      remoteCalendarId: Number(id),
      selected: Boolean(selected),
    });
    return result;
  },

  // CalDAV authenticated local RPC. C5a uses dedicated conditional writes;
  // the legacy calendar.save/remove path remains guarded until the UI is ready.
  'calendar.caldav.preview': async params => caldavRuntime.preview(params),
  'calendar.caldav.add': async params => caldavRuntime.add(params),
  'calendar.caldav.configure': async params => caldavRuntime.configure(params),
  'calendar.caldav.replacePassword': async params => caldavRuntime.replacePassword(params),
  'calendar.caldav.sync': async ({ id } = {}) => caldavRuntime.sync(id),
  'calendar.caldav.syncAll': async () => caldavRuntime.syncAll(),
  'calendar.caldav.syncCalendar': async ({ id } = {}) => caldavRuntime.syncCalendar(id),
  'calendar.caldav.setColor': async params => caldavRuntime.setColor(params),
  'calendar.caldav.rediscover': async ({ id } = {}) => caldavRuntime.rediscover(id),
  'calendar.caldav.event.create': async params => caldavRuntime.write('create', params),
  'calendar.caldav.event.update': async params => caldavRuntime.write('update', params),
  'calendar.caldav.event.remove': async params => caldavRuntime.write('remove', params),

  'calendar.google.mock.status': async () => {
    const connection = GOOGLE_CALENDAR_MOCK_ENABLED ? googleCalendarMockConnection() : null;
    return {
      enabled: GOOGLE_CALENDAR_MOCK_ENABLED,
      connected: Boolean(connection),
      connectionId: connection?.id || null,
      mock: GOOGLE_CALENDAR_MOCK_ENABLED && googleCalendarMockService ? googleCalendarMockService.status() : null,
    };
  },
  'calendar.google.mock.connect': async () => connectGoogleCalendarMock(),
  'calendar.google.mock.advance': async () => {
    if (!GOOGLE_CALENDAR_MOCK_ENABLED || !googleCalendarMockService) throw new Error('Le simulateur Google Calendar n’est pas activé');
    const connection = googleCalendarMockConnection();
    if (!connection) throw new Error('Connectez d’abord le compte Google simulé');
    googleCalendarMockService.advance();
    return { result: await syncGoogleCalendarConnection(connection.id), mock: googleCalendarMockService.status() };
  },
  'calendar.google.mock.expireSyncToken': async () => {
    if (!GOOGLE_CALENDAR_MOCK_ENABLED || !googleCalendarMockService) throw new Error('Le simulateur Google Calendar n’est pas activé');
    const connection = googleCalendarMockConnection();
    if (!connection) throw new Error('Connectez d’abord le compte Google simulé');
    googleCalendarMockService.expireSyncTokens();
    return { result: await syncGoogleCalendarConnection(connection.id), mock: googleCalendarMockService.status() };
  },
  'calendar.google.mock.conflict': async () => {
    if (!GOOGLE_CALENDAR_MOCK_ENABLED || !googleCalendarMockService) throw new Error('Le simulateur Google Calendar n’est pas activé');
    const connection = googleCalendarMockConnection();
    if (!connection) throw new Error('Connectez d’abord le compte Google simulé');
    const conflict = googleCalendarMockService.simulateConflict();
    return { conflict, mock: googleCalendarMockService.status() };
  },
  'calendar.google.mock.reset': async () => {
    if (!GOOGLE_CALENDAR_MOCK_ENABLED || !googleCalendarMockService) throw new Error('Le simulateur Google Calendar n’est pas activé');
    const existing = googleCalendarMockConnection();
    if (existing) {
      clearGoogleCalendarTokenCache(existing.id);
      db.removeCalendarConnection(existing.id);
      cleanupOrphanCalendarAttachmentFiles();
    }
    googleCalendarMockService.reset();
    const result = await connectGoogleCalendarMock();
    broadcast('calendar.google.changed', { action: 'mock-reset', connectionId: result.connection.id });
    return result;
  },

  'calendar.google.oauth.config': async () => ({
    // Identifiant public du client OAuth2, configuré par le responsable du
    // projet. Aucun secret n'est transmis par cette méthode RPC.
    clientId: String(process.env.LIBRAMAIL_GOOGLE_CALENDAR_CLIENT_ID || '').trim(),
  }),
  'calendar.google.oauth.begin': async ({ clientId = '', clientSecret = '', loginHint = '' } = {}) => {
    const generation = googleCalendarGeneration;
    assertGoogleCalendarRuntime(generation);
    const publicClientId = String(process.env.LIBRAMAIL_GOOGLE_CALENDAR_CLIENT_ID || '').trim();
    const managedSecret = publicClientId ? String(process.env.LIBRAMAIL_GOOGLE_CALENDAR_CLIENT_SECRET || '').trim() : '';
    const flow = await googleCalendarOAuthManager.begin({ clientId: publicClientId || clientId, clientSecret: publicClientId ? managedSecret : clientSecret, loginHint });
    try {
      assertGoogleCalendarRuntime(generation);
      await openExternalWithSystem(flow.authUrl);
      assertGoogleCalendarRuntime(generation);
    } catch (error) {
      googleCalendarOAuthManager.cancel(flow.id, 'Impossible d’ouvrir le navigateur');
      throw error;
    }
    return flow;
  },
  'calendar.google.oauth.status': async ({ flowId = '' } = {}) => {
    const flow = googleCalendarOAuthManager.status(flowId);
    if (!flow) throw new Error('Connexion Google OAuth2 introuvable');
    return flow;
  },
  'calendar.google.oauth.cancel': async ({ flowId = '' } = {}) =>
    googleCalendarOAuthManager.cancel(flowId),

  'calendar.google.sync': async ({ id } = {}) =>
    syncGoogleCalendarConnection(Number(id)),

  'calendar.google.syncCalendar': async ({ id } = {}) => {
    const calendar = db.getCalendarRemoteCalendar(id);
    const connection = calendar && db.getCalendarConnection(calendar.connectionId);
    if (!connection || connection.provider !== 'google' || !connection.enabled || !calendar.selected) throw new Error('Calendrier Google indisponible');
    return runGoogleCalendarOperation(connection.id, async assertActive => {
      const engine = calendarGoogleSync.createGoogleCalendarSyncEngine({ db, client:googleCalendarClientForConnection(connection), assertActive });
      const result = await engine.syncRemoteCalendar(calendar);
      if (result.removed) cleanupOrphanCalendarAttachmentFiles();
      broadcast('calendar.changed', {action:'google-synced', remoteCalendarId:calendar.id});
      broadcast('calendar.google.changed', {action:'synced', connectionId:connection.id, remoteCalendarId:calendar.id});
      return result;
    });
  },
  'calendar.google.setColor': async ({ id, color } = {}) => {
    const calendar = db.getCalendarRemoteCalendar(id);
    if (!calendar || db.getCalendarConnection(calendar.connectionId)?.provider !== 'google') throw new Error('Calendrier Google introuvable');
    assertGoogleCalendarIdle(calendar.connectionId);
    const saved = db.setCalendarRemoteCalendarColor(id, color, 'google');
    broadcast('calendar.changed', {action:'google-color',remoteCalendarId:saved.id});
    broadcast('calendar.google.changed', {action:'color',connectionId:saved.connectionId});
    return saved;
  },
  'calendar.google.rediscover': async ({ id } = {}) => {
    const connection = db.getCalendarConnection(id);
    if (!connection || connection.provider !== 'google' || !connection.enabled) throw new Error('Connexion Google indisponible');
    return runGoogleCalendarOperation(connection.id, async assertActive => {
      const engine = calendarGoogleSync.createGoogleCalendarSyncEngine({db,client:googleCalendarClientForConnection(connection),assertActive});
      const result = await engine.rediscover(connection.id);
      broadcast('calendar.changed', {action:'google-discovery',connectionId:connection.id});
      broadcast('calendar.google.changed', {action:'discovery',connectionId:connection.id});
      return {added:result.created,missing:result.missing};
    });
  },

  'calendar.google.syncAll': async () => {
    const generation = googleCalendarGeneration;
    assertGoogleCalendarRuntime(generation);
    const rows = db.listCalendarConnections({ enabledOnly: true })
      .filter(connection => connection.provider === 'google');
    const results = [];
    for (const connection of rows) {
      assertGoogleCalendarRuntime(generation);
      if (db.getCalendarConnection(connection.id)?.credentialKey !== connection.credentialKey) continue;
      try {
        results.push({
          id: connection.id,
          ok: true,
          result: await syncGoogleCalendarConnection(connection.id),
        });
      } catch (error) {
        results.push({
          id: connection.id,
          ok: false,
          error: String(error?.message || error || 'Synchronisation Google Calendar impossible')
            .replace(/[\r\n\t]+/g, ' ').trim().slice(0, 2000),
        });
      }
    }
    return results;
  },

  'calendar.connections.remove': async ({ id } = {}) => {
    const connection = db.getCalendarConnection(id);
    if (!connection) return { removed: false, credentialRemoved: true };
    if (isCalDav(connection)) return caldavRuntime.remove(id);
    assertGoogleCalendarIdle(connection.id);
    clearGoogleCalendarTokenCache(connection.id);
    const result = db.removeCalendarConnection(connection.id);
    let credentialRemoved = true;
    if (result.removed && connection.credentialKey && !calendarGoogleMock.isGoogleCalendarMockConnection(connection)) {
      try {
        credentialStore.removeCalendarOAuthRefreshToken(connection.credentialKey);
      } catch {
        credentialRemoved = false;
      }
      try {
        const storedClientSecret = credentialStore.readCalendarOAuthClientSecret(connection.credentialKey);
        if (storedClientSecret) {
          credentialStore.removeCalendarOAuthClientSecret(connection.credentialKey);
        }
      } catch {
        credentialRemoved = false;
      }
    }
    if (result.removed) {
      cleanupOrphanCalendarAttachmentFiles();
      broadcast('calendar.changed', { action: 'google-connection-removed', connectionId: connection.id });
      broadcast('calendar.google.changed', { action: 'removed', connectionId: connection.id });
    }
    return { ...result, credentialRemoved };
  },

  'calendar.attachments.selectPaths': async ({ title = '' } = {}) => {
    const paths = await nativeDialog.showFilesDialog({
      title: String(title || 'Choisir des fichiers à joindre au rendez-vous'),
    });
    const items = [];
    for (const sourcePath of paths || []) {
      try { items.push(calendarAttachmentSelectionInfo(sourcePath)); }
      catch {}
    }
    return { items };
  },
  'calendar.attachments.list': async ({ eventId } = {}) =>
    db.listCalendarAttachments(eventId).map(publicCalendarAttachment),
  'calendar.attachments.addPaths': async ({ eventId, paths = [] } = {}) => {
    const event = db.getCalendarEvent(eventId);
    if (event?.subscriptionId) throw new Error('CALENDAR_ICS_READ_ONLY');
    if (event?.remoteCalendarId) throw new Error('Les pièces jointes LibraMail ne sont pas synchronisées avec Google Calendar');
    const attachments = copyCalendarAttachmentFiles(eventId, paths);
    broadcast('calendar.changed', { action: 'attachments-updated', id: Number(eventId) });
    return { attachments };
  },
  'calendar.attachments.open': async ({ id } = {}) =>
    openCalendarAttachment(id),
  'calendar.attachments.remove': async ({ id } = {}) => {
    const row = db.getCalendarAttachment(id);
    const event = row ? db.getCalendarEvent(row.eventId) : null;
    if (event?.subscriptionId) throw new Error('CALENDAR_ICS_READ_ONLY');
    if (event?.remoteCalendarId) throw new Error('Les pièces jointes LibraMail ne sont pas synchronisées avec Google Calendar');
    const removed = removeCalendarAttachmentFile(id);
    if (removed && row) {
      broadcast('calendar.changed', { action: 'attachments-updated', id: Number(row.eventId) });
    }
    return { removed };
  },
  'calendar.categories.list': async ({ activeOnly = false, ensureDefaults = false, locale = 'fr' } = {}) => {
    if (ensureDefaults) db.ensureDefaultCalendarCategories(locale);
    return db.listCalendarCategories({ activeOnly });
  },
  'calendar.categories.save': async ({ id = null, category } = {}) => {
    const saved = db.saveCalendarCategory(category || {}, id);
    broadcast('calendar.categories.changed', { action: id ? 'updated' : 'created', id: saved.id });
    broadcast('calendar.changed', { action: 'categories-updated', id: saved.id });
    return saved;
  },
  'calendar.categories.reorder': async ({ ids = [] } = {}) => {
    const categories = db.reorderCalendarCategories(ids);
    broadcast('calendar.categories.changed', { action: 'reordered' });
    broadcast('calendar.changed', { action: 'categories-reordered' });
    return categories;
  },
  'calendar.categories.remove': async ({ id } = {}) => {
    const removed = db.removeCalendarCategory(id);
    if (removed) {
      broadcast('calendar.categories.changed', { action: 'removed', id: Number(id) });
      broadcast('calendar.changed', { action: 'category-removed', id: Number(id) });
    }
    return { removed };
  },
  'calendar.import': async ({ text = '', fileName = '', accountId = '', color = '', locale = 'fr' } = {}) => {
    const parsed = calendarImport.parseCalendarImport({ text, fileName, accountId, color, locale });
    const result = db.importCalendarEvents(parsed.events);
    broadcast('calendar.changed', { action: 'imported', count: result.total });
    return {
      ...result,
      format: parsed.format,
      calendarName: parsed.calendarName || '',
      recurringSeries: parsed.recurringSeries || 0,
      cancelled: parsed.cancelled || 0,
      truncated: Boolean(parsed.truncated),
    };
  },
  'calendar.importAttachment': async ({ messageId, index } = {}) => {
    const message = db.getMessage(messageId);
    if (!message) throw new Error('Message introuvable');
    const parsedMessage = await simpleParser(readLocalMessage(message));
    const attachmentIndex = Number(index);
    const attachment = (parsedMessage.attachments || [])[attachmentIndex];
    if (!attachment) throw new Error('Pièce jointe introuvable');
    if (!isCalendarAttachment(attachment)) throw new Error('Cette pièce jointe n’est pas un calendrier compatible');

    const text = Buffer.isBuffer(attachment.content)
      ? attachment.content.toString('utf8')
      : String(attachment.content || '');
    const fileName = calendarAttachmentFilename(attachment, attachmentIndex);
    const accountId = String(message.account_id || '');
    const parsed = calendarImport.parseCalendarImport({
      text, fileName, accountId, color: '', locale: config.locale || 'fr',
    });
    const result = db.importCalendarEvents(parsed.events);
    const importState = db.markCalendarMailImport(message.id, attachmentIndex, result.total);
    broadcast('calendar.changed', {
      action: 'mail-invite-imported',
      messageId: Number(message.id),
      count: result.total,
    });
    return {
      ...result,
      importedAt: importState?.importedAt || Date.now(),
      eventCount: importState?.eventCount || result.total,
      calendarName: parsed.calendarName || '',
      recurringSeries: parsed.recurringSeries || 0,
      truncated: Boolean(parsed.truncated),
    };
  },
  'calendar.subscriptions.list': async () => db.listCalendarSubscriptions(),
  'calendar.subscriptions.add': async ({ name = '', url = '', accountId = '', color = '', refreshMinutes = 30 } = {}) => {
    const normalizedUrl = calendarSubscriptions.normalizeSubscriptionUrl(url);
    const subscription = db.saveCalendarSubscription({
      name: String(name || '').trim() || calendarSubscriptions.displayNameFromUrl(normalizedUrl),
      url: normalizedUrl, accountId, color, refreshMinutes, enabled: true,
    });
    broadcast('calendar.subscriptions.changed', { action: 'created', id: subscription.id });
    try {
      return await syncCalendarSubscription(subscription.id, { announce: true });
    } catch (error) {
      return { subscription: db.getCalendarSubscription(subscription.id), error: error.message };
    }
  },
  'calendar.subscriptions.update': async ({ id, name = '', url = '', accountId = '', color = '', refreshMinutes = 30 } = {}) => {
    const current = db.getCalendarSubscription(id);
    if (!current) throw new Error('Abonnement de calendrier introuvable');
    const normalizedUrl = calendarSubscriptions.normalizeSubscriptionUrl(url);
    const urlChanged = normalizedUrl !== current.url;
    let subscription = db.saveCalendarSubscription({
      ...current,
      name: String(name || '').trim() || calendarSubscriptions.displayNameFromUrl(normalizedUrl),
      url: normalizedUrl,
      accountId,
      color,
      refreshMinutes,
      enabled: true,
    }, id);
    db.updateCalendarSubscriptionEventsPresentation(subscription.id, {
      accountId: subscription.accountId,
      color: subscription.color,
    });
    if (urlChanged) {
      subscription = db.updateCalendarSubscriptionSync(subscription.id, {
        etag: '', lastModified: '', lastStatus: '', lastError: '',
      });
    }
    broadcast('calendar.changed', { action: 'subscription-updated', id: subscription.id });
    broadcast('calendar.subscriptions.changed', { action: 'updated', id: subscription.id });
    if (!urlChanged) return { subscription, updated: true, synced: false };
    try {
      const result = await syncCalendarSubscription(subscription.id, { announce: true });
      return { ...result, updated: true, synced: true };
    } catch (error) {
      return { subscription: db.getCalendarSubscription(subscription.id), updated: true, synced: false, error: error.message };
    }
  },
  'calendar.subscriptions.sync': async ({ id } = {}) => syncCalendarSubscription(id, { announce: true }),
  'calendar.subscriptions.syncAll': async () => syncAllCalendarSubscriptions({ announce: true }),
  'calendar.subscriptions.remove': async ({ id } = {}) => {
    const result = db.removeCalendarSubscription(id);
    if (result.removed) {
      cleanupOrphanCalendarAttachmentFiles();
      broadcast('calendar.changed', { action: 'subscription-removed', id: Number(id), removed: result.removedEvents });
      broadcast('calendar.subscriptions.changed', { action: 'removed', id: Number(id) });
    }
    return result;
  },


  // ---------- Dossiers locaux ----------
  'localFolders.list': async () => db.listLocalFolders(),
  'localFolders.add': async ({ name, color, parentId = null } = {}) => {
    db.addLocalFolder(name, color, parentId);
    return db.listLocalFolders();
  },
  'localFolders.update': async ({ id, name, color, parentId = undefined } = {}) => {
    db.updateLocalFolder(id, name, color, parentId);
    return db.listLocalFolders();
  },
  'localFolders.remove': async ({ id } = {}) => {
    const removed = db.removeLocalFolder(id);
    return { removed, folders: db.listLocalFolders() };
  },
  'localFolders.ofMessage': async ({ messageId } = {}) =>
    db.getMessageLocalFolder(messageId),
  'localFolders.assign': async ({ messageId, folderId = null } = {}) =>
    db.setMessageLocalFolder(messageId, folderId),
  'localFolders.batchAssign': async ({ messageIds = [], folderId = null } = {}) =>
    db.setMessagesLocalFolder(messageIds, folderId),
  'localFolders.assignSelection': async ({
    items = [],
    folderId = null,
    restoreFromTrash = false,
  } = {}) => {
    const shouldRestoreLocalTrash = Boolean(restoreFromTrash)
      && folderId !== null
      && folderId !== undefined
      && folderId !== '';

    let messages = shouldRestoreLocalTrash
      ? resolveTrashRestoreSelection(items)
      : resolveSelection(items);
    let restored = 0;

    if (shouldRestoreLocalTrash) {
      const targetId = Number(folderId);
      const targetExists = Number.isInteger(targetId)
        && targetId > 0
        && db.listLocalFolders().some(folder => Number(folder.id) === targetId);
      if (!targetExists) throw new Error('Dossier local introuvable');

      const unsupported = messages.filter(message => !isLocalImportedMessage(message));
      if (unsupported.length) {
        throw new Error('LOCAL_FOLDER_TRASH_REMOTE_UNSUPPORTED');
      }

      const ids = messages
        .map(message => Number(message.id))
        .filter(id => Number.isInteger(id) && id > 0);
      restored = db.moveLocalMessages(ids, 'Local/Imported', 'inbox');
    }

    const result = db.setMessagesLocalFolder(
      messages.map(message => message.id),
      folderId
    );
    return { ...result, restored, folders: db.listLocalFolders() };
  },

  // ---------- Étiquettes ----------
  'labels.list': async () => db.listLabels(),
  'labels.add': async ({ name, color }) => { db.addLabel(name, color); return db.listLabels(); },
  'labels.update': async ({ id, name, color }) => { db.updateLabel(id, name, color); return db.listLabels(); },
  'labels.remove': async ({ id }) => { db.removeLabel(id); return db.listLabels(); },
  'labels.ofMessage': async ({ messageId }) => db.db.prepare(`
    SELECT l.id, l.name, l.color,
           EXISTS(SELECT 1 FROM message_labels ml
                   WHERE ml.label_id = l.id AND ml.message_id = ?) AS applied
      FROM labels l ORDER BY l.name`).all(messageId),
  'labels.tag': async ({ messageId, labelId }) => { db.tagMessage(messageId, labelId); return true; },
  'labels.untag': async ({ messageId, labelId }) => { db.untagMessage(messageId, labelId); return true; },
  'labels.selectionState': async ({ items }) => {
    const messages = resolveSelection(items);
    return db.labelStateForMessages(messages.map(message => message.id));
  },
  'labels.batchSet': async ({ items, labelId, applied }) => {
    const messages = resolveSelection(items);
    const ids = messages.map(message => message.id);
    const changed = applied
      ? db.tagMessages(ids, labelId)
      : db.untagMessages(ids, labelId);
    return { processed: ids.length, changed, applied: Boolean(applied) };
  },

  // ---------- Pièces jointes ----------
  'attachments.compose.directory': async () => ({
    directory: composeAttachments.directory(DATA),
  }),
  'attachments.compose.cleanup': async ({ attachments = [] }) => ({
    removed: composeAttachments.cleanupPrepared(DATA, attachments),
  }),
  'attachments.forward.prepare': async ({ messageId, indexes = [] }) => {
    const message = db.getMessage(messageId);
    if (!message) throw new Error('Message introuvable');
    const parsed = await simpleParser(readLocalMessage(message));
    return {
      attachments: composeAttachments.stageForward(DATA, parsed.attachments || [], indexes),
    };
  },
  'attachments.save': async ({ messageId, index, targetPath }) => {
    const message = db.getMessage(messageId);
    if (!message) throw new Error('Message introuvable');
    const parsed = await simpleParser(readLocalMessage(message));
    const attachment = (parsed.attachments || [])[index];
    if (!attachment) throw new Error('Pièce jointe introuvable');
    fs.writeFileSync(targetPath, attachment.content);
    return { saved: targetPath, size: attachment.size };
  },

  'attachments.open': async ({ messageId, index }) => {
    const extracted = await extractAttachmentForOpen(messageId, index);
    await openLocalFileWithSystem(extracted.path);
    return {
      opened: true,
      filename: extracted.filename,
      size: extracted.size,
    };
  },

  // ---------- Brouillons et envois différés ----------
  'outbox.counts': async () => outbox.counts(),
  'outbox.list': async ({ kind }) => ({ items: outbox.list(kind), counts: outbox.counts() }),
  'outbox.get': async ({ id, kind }) => outbox.get(id, kind),
  'outbox.remove': async ({ id, kind }) => {
    const removed = outbox.remove(id, kind);
    const counts = outbox.counts();
    broadcast('outbox.updated', counts);
    return { removed, counts };
  },
  'drafts.save': async ({ id = null, state, removeScheduledId = null }) => {
    const item = outbox.saveDraft({ id, state, removeScheduledId });
    // Les pièces jointes sont désormais persistées sous data/outbox.
    composeAttachments.cleanupPrepared(DATA, state?.attachments);
    const counts = outbox.counts();
    broadcast('outbox.updated', counts);
    return { item, counts };
  },
  'scheduled.save': async ({ id = null, accountId, state, mail, sendAt, removeDraftId = null }) => {
    const item = outbox.saveScheduled({ id, accountId, state, mail, sendAt, removeDraftId });
    composeAttachments.cleanupPrepared(DATA, state?.attachments);
    const counts = outbox.counts();
    broadcast('outbox.updated', counts);
    return { item, counts };
  },
  'scheduled.sendNow': async ({ id }) => {
    const item = outbox.claim(id);
    if (!item) throw new Error('Envoi différé introuvable ou déjà traité');
    try {
      const result = await sendMailNow(item.accountId, item.mail || {});
      outbox.remove(item.id, 'scheduled');
      const counts = outbox.counts();
      broadcast('scheduled.sent', { id: item.id, accountId: item.accountId, subject: item.subject, ...result });
      broadcast('outbox.updated', counts);
      return result;
    } catch (error) {
      outbox.markFailed(item.id, error.message);
      broadcast('scheduled.failed', { id: item.id, accountId: item.accountId, subject: item.subject, error: error.message });
      broadcast('outbox.updated', outbox.counts());
      throw error;
    }
  },
  'scheduled.retry': async ({ id, sendAt }) => {
    const item = outbox.retry(id, sendAt || Date.now() + 60000);
    broadcast('outbox.updated', outbox.counts());
    return item;
  },
  // ---------- Envoi ----------
  'mail.send': async ({ accountId, mail, draftId = null, scheduledId = null }) => {
    const result = await sendMailNow(accountId, mail);
    // Supprimer uniquement les copies temporaires après confirmation de l'envoi.
    composeAttachments.cleanupPrepared(DATA, mail?.attachments);
    if (draftId) outbox.remove(draftId, 'draft');
    if (scheduledId) outbox.remove(scheduledId, 'scheduled');
    const counts = outbox.counts();
    broadcast('outbox.updated', counts);
    return result;
  },

  // ---------- Ouverture externe sécurisée ----------
  'app.openExternal': async ({ url }) => openExternalWithSystem(url),

  // ---------- Version ----------
  'app.checkLatestVersion': async () => checkLatestRelease(),

  // ---------- Arrêt ----------
  'app.shutdown': async () => {
    setTimeout(() => shutdown(0), 80);
    return true;
  },
};

wss.on('connection', socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('message', async buffer => {
    let request;
    try { request = JSON.parse(buffer.toString()); } catch { return; }
    const { id, method, params } = request;
    try {
      const allowedWhileLocked = new Set([
        'security.status',
        'security.unlock',
        'app.shutdown',
        'backup.selectImportPath',
        'backup.inspect',
        'backup.import',
      ]);
      if ((masterPassword.isLocked() || runtimeInitError || !runtimeInitialized) && !allowedWhileLocked.has(String(method || ''))) {
        throw new Error('LibraMail est verrouillé');
      }
      if (maintenanceOperation && !(restoreRestartRequired && method === 'app.shutdown')) {
        throw new Error(maintenanceOperation === 'import'
          ? 'Une restauration des données est en cours'
          : 'Une sauvegarde des données est en cours');
      }
      const handler = methods[method];
      if (!handler) throw new Error(`Méthode inconnue : ${method}`);
      activeRpcRequests++;
      let result;
      try { result = await handler(params || {}); }
      finally { activeRpcRequests--; }
      if (socket.readyState === 1) socket.send(JSON.stringify({ id, ok: true, result }));
    } catch (error) {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify({ id, ok: false, error: error.message }));
      }
    }
  });
});

let shutdownFinalized = false;

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  // Arm the fallback before cleanup. If WebSocket shutdown stalls, the lock
  // is explicitly released immediately before the process exits.
  let forceTimer;
  const finalize = code => {
    if (shutdownFinalized) return;
    shutdownFinalized = true;
    if (forceTimer) clearTimeout(forceTimer);
    try {
      if (!profileRuntime.release()) {
        console.error('[LibraMail] Le verrou du profil n’a pas pu être libéré proprement.');
      }
    } catch (error) {
      console.error('[LibraMail] Erreur pendant la libération du verrou :', error.message);
    }
    process.exit(code);
  };

  forceTimer = setTimeout(() => {
    console.error('[LibraMail] Arrêt gracieux incomplet : fermeture de secours.');
    finalize(exitCode);
  }, 2500);

  const runCleanup = (label, action) => {
    try { action(); }
    catch (error) {
      console.error(`[LibraMail] Nettoyage « ${label} » :`, error.message);
    }
  };

  runCleanup('session RPC', () => rpcSecurity.removeSessionFile(STATE_ROOT, RPC_SESSION_TOKEN));
  runCleanup('Google Calendar', () => stopGoogleCalendarSensitiveRuntime('Arrêt de LibraMail'));
  runCleanup('migration IMAP', () => imapMigrationManager.cancel());
  runCleanup('aperçu migration IMAP', () => imapMigrationManager.invalidatePreview());
  runCleanup('comptes', () => stopAccountRuntime());
  runCleanup('stockage des messages', () => mailStore.close());
  runCleanup('base de données', () => db.close());
  for (const socket of sockets) runCleanup('connexion WebSocket', () => socket.close());

  try {
    wss.close(() => finalize(exitCode));
  } catch (error) {
    console.error('[LibraMail] Fermeture WebSocket impossible :', error.message);
    finalize(1);
  }
}

async function initializeAccount(account) {
  if (maintenanceOperation || shuttingDown || !runtimeInitialized) return;
  activeAccountInitializations++;
  try {
    try { await ensureFolderMap(account, { force: true }); } catch {}
    if (maintenanceOperation || shuttingDown || !runtimeInitialized) return;
    startWatch(account);
    scheduleAccount(account);
  } finally { activeAccountInitializations--; }
}

const launcherParentArgument = process.argv.find(argument => String(argument).startsWith('--libramail-parent-pid='));
const launcherParentPid = Number(launcherParentArgument?.split('=')[1] || process.env.LIBRAMAIL_PARENT_PID || 0);
if (Number.isInteger(launcherParentPid) && launcherParentPid > 0) {
  const parentWatch = setInterval(() => {
    try {
      process.kill(launcherParentPid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') {
        console.warn('[LibraMail] Lanceur Windows fermé : arrêt du moteur.');
        shutdown();
      }
    }
  }, 2000);
  parentWatch.unref?.();
}

process.on('unhandledRejection', error => {
  // ImapFlow rejette les commandes encore en attente lorsqu'une relève est
  // interrompue volontairement. Ces NoConnection sont attendus uniquement
  // pour les connexions que LibraMail vient explicitement de couper.
  if (imap.isExpectedCancellationError?.(error)) return;
  console.error('[LibraMail] Promesse non interceptée :', error);
});
process.on('uncaughtException', error => {
  if (imap.isExpectedCancellationError?.(error)) return;
  console.error('[LibraMail] Erreur non interceptée :', error);
  // Node.js is no longer in a known-good state after an uncaught exception.
  // Stop instead of keeping a partially initialized engine and its profile lock.
  shutdown(1);
});

startupMigrationPromise.then(() => {
  if (!shuttingDown) startAccountRuntime({ resolveFolders: true });
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('exit', () => {
  try { profileRuntime.release(); } catch {}
  try { rpcSecurity.removeSessionFile(STATE_ROOT, RPC_SESSION_TOKEN); } catch {}
});

