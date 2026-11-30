'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProfileKeyring, profileScope, accountKey, serviceKey, LEGACY_SERVICE } = require('../engine/lib/profile_keyring');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm071-vault-'));
const entries = new Map();
let fail = null;
class Entry {
  constructor(service, key) { this.id = `${service}|${key}`; }
  getPassword() { return entries.get(this.id) ?? null; }
  setPassword(value) {
    entries.set(this.id, value);
    if (fail === this.id) { fail = null; throw Error('simulated failure after write'); }
  }
  deletePassword() { return entries.delete(this.id); }
}
const make = name => { const dir = path.join(root, name); fs.mkdirSync(dir); return createProfileKeyring(dir, { Entry }); };
const key = serviceKey('mailstore-master-key-v1');
const account = accountKey('same-id', 'imap');
const google = serviceKey('calendar-oauth-refresh-tokens');
const legacy = k => `${LEGACY_SERVICE}|${k}`;
const scoped = (v,k) => `${v.scope.service}|${k}`;
const plan = (v, keys) => v.inspectLegacy(keys).map(({key,value})=>({key, source:value, value}));
try {
  const a = make('installed'); const b = make('portable');
  assert.notEqual(a.scope.service,b.scope.service);
  assert.equal(profileScope(path.join(a.scope.root,'.')).service,a.scope.service);
  if(process.platform !== 'win32') {
    fs.symlinkSync(a.scope.root,path.join(root,'alias'));
    assert.equal(profileScope(path.join(root,'alias')).service,a.scope.service);
  }
  entries.set(legacy(key),'legacy-key'); entries.set(legacy(account),'legacy-pass');
  entries.set(legacy(google),'{"owned":"token","other":"foreign"}');
  assert.throws(()=>a.readRaw(key), /non initialisé/);
  const p = plan(a,[key,account,google]); p[2].value='{"owned":"token"}';
  assert.throws(()=>a.migrate(p,()=>false),/non confirmée/);
  assert.equal(entries.has(scoped(a,key)),false);
  assert.throws(()=>a.migrate(p,()=>{ entries.set(legacy(account),'changed-during-validation'); return true; }),/changé pendant la validation/);
  assert.equal(entries.has(scoped(a,key)),false); entries.set(legacy(account),'legacy-pass');
  assert.throws(()=>a.migrate([...p,p[0]],()=>true),/dupliqué/);
  assert.throws(()=>a.inspectLegacy(['service:mailstore-rollback-1-2']),/non migrable/);
  fail=scoped(a,account);
  assert.throws(()=>a.migrate(p,()=>true),/retour arrière effectué/);
  assert.equal(a.isReady(),false);
  assert.equal(entries.has(scoped(a,key)),false); assert.equal(entries.has(scoped(a,account)),false);
  assert.equal(entries.get(legacy(key)),'legacy-key');
  entries.set(scoped(a,key),'conflicting-key');
  assert.throws(()=>a.migrate(p,()=>true),/Conflit/);
  assert.equal(entries.get(scoped(a,key)),'conflicting-key'); entries.delete(scoped(a,key));
  entries.set(legacy(account),'changed');
  assert.throws(()=>a.migrate(p,()=>true),/changé/); entries.set(legacy(account),'legacy-pass');
  entries.set(scoped(a,key),'legacy-key'); // interrupted copy, identical value
  assert.equal(a.migrate(p,()=>true).copied,3);
  assert.equal(a.isReady(),true);
  assert.equal(a.readRaw(google),'{"owned":"token"}');
  assert.equal(entries.get(legacy(google)),'{"owned":"token","other":"foreign"}');
  assert.throws(()=>a.inspectLegacy([key]),/déjà effectuée/);
  assert.throws(()=>a.migrate(p,()=>true),/déjà effectuée/);
  b.migrate(plan(b,[key,account]),()=>true);
  a.writeRaw(account,'new-a'); a.writeRaw(key,'new-key-a');
  assert.equal(b.readRaw(account),'legacy-pass'); assert.equal(b.readRaw(key),'legacy-key');
  assert.equal(entries.get(legacy(key)),'legacy-key');
  a.removeRaw(account); assert.equal(a.readRaw(account),null);
  assert.equal(b.readRaw(account),'legacy-pass'); // no legacy fallback
  const rollback='service:mailstore-rollback-123-456';
  a.writeRaw(rollback,'rollback-a'); assert.equal(b.readRaw(rollback),null);
  const reopened = createProfileKeyring(a.scope.root,{Entry});
  assert.equal(reopened.readRaw(key),'new-key-a');
  const c=make('copied'); fs.copyFileSync(a.scope.marker,c.scope.marker);
  assert.throws(()=>c.isReady(),/incompatible/);
  fs.writeFileSync(c.scope.marker,'invalid'); assert.throws(()=>c.isReady(),/illisible/);
  assert.equal(fs.readFileSync(a.scope.marker,'utf8').includes('legacy-pass'),false);
  // A fresh empty profile can commit an empty plan, and remains isolated.
  const d=make('new'); d.migrate([],()=>true); assert.equal(d.readRaw(key),null);
  console.log('[OK] LibraMail 0.7.1 A9b1 : espaces de coffre, copie vérifiée, reprise, rollback et absence de fallback');
} finally { fs.rmSync(root,{recursive:true,force:true}); }
