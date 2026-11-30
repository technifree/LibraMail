'use strict';

const masterPassword = require('./master_password');

const SERVICE = 'LibraMail';
const OAUTH_REFRESH_KIND = 'oauth2-refresh'; // LibraMail 0.5.1 — jeton OAuth2 de renouvellement
// LibraMail 0.6.0 — les connexions calendrier ne dépendent pas forcément d'un
// compte mail. Leurs refresh tokens sont regroupés dans une entrée de service
// dédiée afin de rester couverts par la migration du mot de passe principal.
const CALENDAR_OAUTH_SERVICE_SECRET = 'calendar-oauth-refresh-tokens';
const CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET = 'calendar-oauth-client-secrets';
// LibraMail 0.7.0 — CalDAV credentials remain in the system keyring.
const CALENDAR_CALDAV_SERVICE_SECRET = 'calendar-caldav-passwords';

// LibraMail 0.4.8 — secrets du trousseau protégés par le coffre principal.
// Les entrées restent dans le keyring de l'OS mais, lorsque la protection est
// activée, la valeur qui y est stockée est un blob AES-GCM "vault1:".
let Entry = null;
let loadError = null;
let profileKeyring = null;

// The engine binds its profile before any credential access. Standalone
// legacy module consumers (including existing unit fixtures) are unchanged.
function bindProfileKeyring(ring) {
  if (!ring || typeof ring.readRaw !== 'function' || typeof ring.writeRaw !== 'function'
      || typeof ring.removeRaw !== 'function' || typeof ring.isReady !== 'function') {
    throw new Error('Coffre de profil invalide');
  }
  if (profileKeyring && profileKeyring !== ring) throw new Error('Coffre de profil déjà lié au moteur');
  profileKeyring = ring;
}

function scopedEntry(key) {
  if (!profileKeyring) return new (loadEntry())(SERVICE, key);
  return {
    getPassword: () => profileKeyring.readRaw(key),
    setPassword: value => profileKeyring.writeRaw(key, value),
    deletePassword: () => {
      if (profileKeyring.readRaw(key) === null) return false;
      profileKeyring.removeRaw(key);
      return true;
    },
  };
}

function loadEntry() {
  if (Entry) return Entry;
  if (loadError) throw loadError;
  try {
    Entry = require('@napi-rs/keyring').Entry;
    if (typeof Entry !== 'function') throw new Error('API Entry indisponible');
    return Entry;
  } catch (error) {
    loadError = new Error(`Coffre-fort système indisponible : ${error.message}`);
    throw loadError;
  }
}

function entryFor(accountId, kind) {
  return scopedEntry(`account:${String(accountId)}:${kind}`);
}

function entryForServiceSecret(name) {
  return scopedEntry(`service:${String(name)}`);
}

function accountSecretContext(accountId, kind) {
  return `keyring:account:${String(accountId)}:${String(kind)}`;
}

function serviceSecretContext(name) {
  return `keyring:service:${String(name)}`;
}

function isProtectedValue(value) {
  return String(value || '').startsWith('vault1:');
}

function decodeForStorage(value, context) {
  const raw = value == null ? '' : String(value);
  if (!raw || !isProtectedValue(raw)) return raw;
  return masterPassword.unprotectSecret(raw, context);
}

function encodeForStorage(value, context) {
  const plain = String(value || '');
  if (!plain || !masterPassword.isEnabled()) return plain;
  return masterPassword.protectSecret(plain, context);
}

function readRawEntry(entry) {
  const value = entry.getPassword();
  return value == null ? null : String(value);
}

function writeRawEntry(entry, value) {
  if (value == null) {
    if (readRawEntry(entry) != null) entry.deletePassword();
    if (readRawEntry(entry) != null) throw new Error('Suppression du secret impossible');
    return true;
  }
  const raw = String(value);
  entry.setPassword(raw);
  const verified = entry.getPassword();
  if (String(verified == null ? '' : verified) !== raw) {
    throw new Error('Vérification du secret stocké impossible');
  }
  return true;
}

function read(accountId, kind) {
  const value = readRawEntry(entryFor(accountId, kind));
  return decodeForStorage(value, accountSecretContext(accountId, kind));
}

function write(accountId, kind, password) {
  const value = String(password || '');
  if (!value) throw new Error(`Mot de passe ${kind.toUpperCase()} vide`);
  const context = accountSecretContext(accountId, kind);
  const stored = encodeForStorage(value, context);
  const entry = entryFor(accountId, kind);
  writeRawEntry(entry, stored);
  const verified = decodeForStorage(readRawEntry(entry), context);
  if (verified !== value) throw new Error(`Vérification du secret ${kind.toUpperCase()} impossible`);
  return true;
}

function remove(accountId, kind) {
  try { return Boolean(entryFor(accountId, kind).deletePassword()); }
  catch { return false; }
}

function storeIncoming(accountId, protocol, incomingPassword, smtpPassword) {
  const kind = String(protocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
  // Preserve the actual keyring values, including vault1 blobs which cannot
  // currently be decrypted. Never turn a read failure into a missing secret.
  const snapshot = secretDescriptors([accountId])
    .filter(item => item.kind !== OAUTH_REFRESH_KIND)
    .map(item => ({ ...item, value: readRawEntry(descriptorEntry(item)) }));
  try {
    write(accountId, kind, incomingPassword);
    write(accountId, 'smtp', smtpPassword || incomingPassword);
    const otherKind = kind === 'pop3' ? 'imap' : 'pop3';
    const other = snapshot.find(item => item.kind === otherKind);
    if (other?.value != null) writeRawEntry(descriptorEntry(other), null);
  } catch (error) {
    try { restoreSnapshot(snapshot); }
    catch { throw new Error('Échec de mise à jour des identifiants ; retour arrière incomplet dans le trousseau'); }
    throw error;
  }
}

function storePair(accountId, imapPassword, smtpPassword) {
  return storeIncoming(accountId, 'imap', imapPassword, smtpPassword);
}

function removePair(accountId) {
  remove(accountId, 'imap');
  remove(accountId, 'pop3');
  remove(accountId, 'smtp');
  remove(accountId, OAUTH_REFRESH_KIND);
}

function readOAuthRefreshToken(accountId) {
  return read(accountId, OAUTH_REFRESH_KIND);
}

function writeOAuthRefreshToken(accountId, refreshToken) {
  return write(accountId, OAUTH_REFRESH_KIND, refreshToken);
}

function removeOAuthRefreshToken(accountId) {
  return remove(accountId, OAUTH_REFRESH_KIND);
}

function hydrate(account) {
  if (!account?.id || account.credentials?.store !== 'system') return account;
  const protocol = String(account.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
  const incomingPassword = read(account.id, protocol);
  const smtpPassword = read(account.id, 'smtp') || incomingPassword;
  if (protocol === 'pop3' && account.pop3) account.pop3.pass = incomingPassword;
  if (protocol === 'imap' && account.imap) account.imap.pass = incomingPassword;
  if (account.smtp) account.smtp.pass = smtpPassword;
  return account;
}

function migrateLegacy(account) {
  if (!account?.id || account.credentials?.store === 'system') return { migrated: false, account };
  const protocol = String(account.receiveProtocol || 'imap').toLowerCase() === 'pop3' ? 'pop3' : 'imap';
  const incomingPassword = String((protocol === 'pop3' ? account.pop3?.pass : account.imap?.pass) || '');
  const smtpPassword = String(account.smtp?.pass || '') || incomingPassword;
  if (!incomingPassword) return { migrated: false, account };
  storeIncoming(account.id, protocol, incomingPassword, smtpPassword);
  account.credentials = { store: 'system', version: 2, incoming: protocol, smtp: true };
  return { migrated: true, account };
}

function readServiceSecret(name) {
  const value = readRawEntry(entryForServiceSecret(name));
  return decodeForStorage(value, serviceSecretContext(name));
}

function writeServiceSecret(name, value) {
  const secret = String(value || '');
  if (!secret) throw new Error('Secret vide');
  const context = serviceSecretContext(name);
  const stored = encodeForStorage(secret, context);
  const entry = entryForServiceSecret(name);
  writeRawEntry(entry, stored);
  const verified = decodeForStorage(readRawEntry(entry), context);
  if (verified !== secret) throw new Error('Vérification du secret impossible');
  return true;
}

function removeServiceSecret(name) {
  try { return Boolean(entryForServiceSecret(name).deletePassword()); }
  catch { return false; }
}

function calendarOAuthConnectionKey(connectionId) {
  const key = String(connectionId || '').trim();
  if (!key || key.length > 160 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new Error('Identifiant de connexion calendrier invalide');
  }
  return key;
}

function parseCalendarOAuthRefreshBundle(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw new Error('Coffre OAuth2 calendrier illisible'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Coffre OAuth2 calendrier invalide');
  }

  const result = {};
  for (const [key, value] of Object.entries(parsed)) {
    const normalizedKey = calendarOAuthConnectionKey(key);
    const token = String(value || '');
    if (!token || token.length > 20000 || /[\r\n]/.test(token)) {
      throw new Error('Refresh token OAuth2 calendrier invalide');
    }
    result[normalizedKey] = token;
  }
  return result;
}

function serializeCalendarOAuthRefreshBundle(bundle = {}) {
  return JSON.stringify(parseCalendarOAuthRefreshBundle(JSON.stringify(bundle || {})));
}

function calendarOAuthIo(options = {}) {
  return {
    readSecret: typeof options.readSecret === 'function' ? options.readSecret : readServiceSecret,
    writeSecret: typeof options.writeSecret === 'function' ? options.writeSecret : writeServiceSecret,
    removeSecret: typeof options.removeSecret === 'function' ? options.removeSecret : removeServiceSecret,
  };
}

function readCalendarOAuthRefreshToken(connectionId, options = {}) {
  const key = calendarOAuthConnectionKey(connectionId);
  const { readSecret } = calendarOAuthIo(options);
  const bundle = parseCalendarOAuthRefreshBundle(readSecret(CALENDAR_OAUTH_SERVICE_SECRET));
  return bundle[key] || null;
}

function writeCalendarOAuthRefreshToken(connectionId, refreshToken, options = {}) {
  const key = calendarOAuthConnectionKey(connectionId);
  const token = String(refreshToken || '').trim();
  if (!token || token.length > 20000 || /[\r\n]/.test(token)) {
    throw new Error('Refresh token OAuth2 calendrier invalide');
  }
  const { readSecret, writeSecret } = calendarOAuthIo(options);
  const bundle = parseCalendarOAuthRefreshBundle(readSecret(CALENDAR_OAUTH_SERVICE_SECRET));
  bundle[key] = token;
  writeSecret(CALENDAR_OAUTH_SERVICE_SECRET, serializeCalendarOAuthRefreshBundle(bundle));
  return true;
}

function removeCalendarOAuthRefreshToken(connectionId, options = {}) {
  const key = calendarOAuthConnectionKey(connectionId);
  const { readSecret, writeSecret, removeSecret } = calendarOAuthIo(options);
  const bundle = parseCalendarOAuthRefreshBundle(readSecret(CALENDAR_OAUTH_SERVICE_SECRET));
  if (!Object.prototype.hasOwnProperty.call(bundle, key)) return false;
  delete bundle[key];
  if (!Object.keys(bundle).length) return Boolean(removeSecret(CALENDAR_OAUTH_SERVICE_SECRET));
  writeSecret(CALENDAR_OAUTH_SERVICE_SECRET, serializeCalendarOAuthRefreshBundle(bundle));
  return true;
}

function parseCalendarOAuthClientSecretBundle(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { throw new Error('Coffre des secrets clients OAuth2 calendrier illisible'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Coffre des secrets clients OAuth2 calendrier invalide');
  }

  const result = {};
  for (const [key, value] of Object.entries(parsed)) {
    const normalizedKey = calendarOAuthConnectionKey(key);
    const secret = String(value || '').trim();
    if (!secret || secret.length > 4000 || /[\r\n]/.test(secret)) {
      throw new Error('Client secret OAuth2 calendrier invalide');
    }
    result[normalizedKey] = secret;
  }
  return result;
}

function serializeCalendarOAuthClientSecretBundle(bundle = {}) {
  return JSON.stringify(parseCalendarOAuthClientSecretBundle(JSON.stringify(bundle || {})));
}

function readCalendarOAuthClientSecret(connectionId, options = {}) {
  const key = calendarOAuthConnectionKey(connectionId);
  const { readSecret } = calendarOAuthIo(options);
  const bundle = parseCalendarOAuthClientSecretBundle(
    readSecret(CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET),
  );
  return bundle[key] || null;
}

function writeCalendarOAuthClientSecret(connectionId, clientSecret, options = {}) {
  const key = calendarOAuthConnectionKey(connectionId);
  const secret = String(clientSecret || '').trim();
  if (!secret || secret.length > 4000 || /[\r\n]/.test(secret)) {
    throw new Error('Client secret OAuth2 calendrier invalide');
  }
  const { readSecret, writeSecret } = calendarOAuthIo(options);
  const bundle = parseCalendarOAuthClientSecretBundle(
    readSecret(CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET),
  );
  bundle[key] = secret;
  writeSecret(
    CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET,
    serializeCalendarOAuthClientSecretBundle(bundle),
  );
  return true;
}

function removeCalendarOAuthClientSecret(connectionId, options = {}) {
  const key = calendarOAuthConnectionKey(connectionId);
  const { readSecret, writeSecret, removeSecret } = calendarOAuthIo(options);
  const bundle = parseCalendarOAuthClientSecretBundle(
    readSecret(CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET),
  );
  if (!Object.prototype.hasOwnProperty.call(bundle, key)) return false;
  delete bundle[key];
  if (!Object.keys(bundle).length) {
    return Boolean(removeSecret(CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET));
  }
  writeSecret(
    CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET,
    serializeCalendarOAuthClientSecretBundle(bundle),
  );
  return true;
}

function secretDescriptors(accountIds = [], serviceNames = []) {
  const descriptors = [];
  const ids = [...new Set((Array.isArray(accountIds) ? accountIds : [])
    .map(value => String(value || '').trim()).filter(Boolean))];
  for (const accountId of ids) {
    for (const kind of ['imap', 'pop3', 'smtp', OAUTH_REFRESH_KIND]) {
      descriptors.push({
        scope: 'account',
        accountId,
        kind,
        context: accountSecretContext(accountId, kind),
      });
    }
  }
  for (const name of [...new Set((Array.isArray(serviceNames) ? serviceNames : [])
    .map(value => String(value || '').trim()).filter(Boolean))]) {
    descriptors.push({
      scope: 'service',
      name,
      context: serviceSecretContext(name),
    });
  }
  return descriptors;
}

function descriptorEntry(item) {
  return item.scope === 'service'
    ? entryForServiceSecret(item.name)
    : entryFor(item.accountId, item.kind);
}

function snapshotSecrets(accountIds = [], serviceNames = []) {
  return secretDescriptors(accountIds, serviceNames).map(item => ({
    ...item,
    value: readRawEntry(descriptorEntry(item)),
  }));
}

function restoreSnapshot(snapshot = []) {
  let failed = false;
  for (const item of Array.isArray(snapshot) ? snapshot : []) {
    try {
      const entry = descriptorEntry(item);
      writeRawEntry(entry, item.value == null ? null : String(item.value));
    } catch { failed = true; }
  }
  if (failed) throw new Error('Retour arrière incomplet dans le trousseau');
  return true;
}

function transformSnapshot(snapshot = [], { protect = true } = {}) {
  let changed = 0;
  for (const item of Array.isArray(snapshot) ? snapshot : []) {
    const raw = item.value == null ? null : String(item.value);
    if (raw == null || raw === '') continue;

    const plain = decodeForStorage(raw, item.context);
    const next = protect
      ? masterPassword.protectSecret(plain, item.context)
      : plain;

    if (next === raw) continue;
    const entry = descriptorEntry(item);
    writeRawEntry(entry, next);

    const verifiedRaw = readRawEntry(entry);
    const verifiedPlain = decodeForStorage(verifiedRaw, item.context);
    if (verifiedPlain !== plain) {
      throw new Error('Vérification de la migration d’un secret impossible');
    }
    changed++;
  }
  return changed;
}

function protectionSummary(accountIds = [], serviceNames = []) {
  const summary = { protected: 0, plain: 0, missing: 0, total: 0 };
  for (const item of snapshotSecrets(accountIds, serviceNames)) {
    const raw = item.value == null ? '' : String(item.value);
    if (!raw) {
      summary.missing++;
      continue;
    }
    summary.total++;
    if (isProtectedValue(raw)) summary.protected++;
    else summary.plain++;
  }
  return summary;
}

function ensureProtectedSecrets(accountIds = [], serviceNames = []) {
  if (!masterPassword.isEnabled()) return { changed: 0, ...protectionSummary(accountIds, serviceNames) };
  const snapshot = snapshotSecrets(accountIds, serviceNames);
  // Verify that pre-existing encrypted entries belong to this vault before
  // transforming any plaintext entries (a prefix alone proves nothing).
  for (const item of snapshot) {
    if (item.value && isProtectedValue(item.value)) decodeForStorage(item.value, item.context);
  }
  const pending = snapshot.filter(item => item.value && !isProtectedValue(item.value));
  if (!pending.length) return { changed: 0, ...protectionSummary(accountIds, serviceNames) };

  try {
    const changed = transformSnapshot(pending, { protect: true });
    return { changed, ...protectionSummary(accountIds, serviceNames) };
  } catch (error) {
    try { restoreSnapshot(snapshot); } catch (rollbackError) {
      throw new Error(`${error.message} ; retour arrière impossible : ${rollbackError.message}`);
    }
    throw error;
  }
}

function serialize(account) {
  const copy = JSON.parse(JSON.stringify(account));
  delete copy.providerKey;
  delete copy._credentialWarning;

  // Les access tokens OAuth2 sont éphémères et ne doivent jamais atteindre
  // accounts.json, même si un futur appelant les place par erreur sur le compte.
  delete copy._oauthAccessToken;
  if (copy.oauth2 && typeof copy.oauth2 === 'object') {
    delete copy.oauth2.accessToken;
    delete copy.oauth2.refreshToken;
  }
  if (copy.authentication && typeof copy.authentication === 'object') {
    delete copy.authentication.accessToken;
    delete copy.authentication.refreshToken;
  }

  if (copy.credentials?.store === 'system') {
    if (copy.imap) delete copy.imap.pass;
    if (copy.pop3) delete copy.pop3.pass;
    if (copy.smtp) delete copy.smtp.pass;
  }
  return copy;
}

module.exports = {
  bindProfileKeyring,
  read, write, storePair, storeIncoming, removePair, hydrate, migrateLegacy, serialize,
  readOAuthRefreshToken, writeOAuthRefreshToken, removeOAuthRefreshToken, OAUTH_REFRESH_KIND,
  readServiceSecret, writeServiceSecret, removeServiceSecret,
  CALENDAR_OAUTH_SERVICE_SECRET, CALENDAR_OAUTH_CLIENT_SECRET_SERVICE_SECRET,
  CALENDAR_CALDAV_SERVICE_SECRET,
  readCalendarOAuthRefreshToken, writeCalendarOAuthRefreshToken, removeCalendarOAuthRefreshToken,
  readCalendarOAuthClientSecret, writeCalendarOAuthClientSecret, removeCalendarOAuthClientSecret,
  parseCalendarOAuthRefreshBundle, serializeCalendarOAuthRefreshBundle,
  parseCalendarOAuthClientSecretBundle, serializeCalendarOAuthClientSecretBundle,
  accountSecretContext, serviceSecretContext, isProtectedValue,
  encodeForStorage, decodeForStorage,
  snapshotSecrets, restoreSnapshot, transformSnapshot,
  protectionSummary, ensureProtectedSecrets,
};
