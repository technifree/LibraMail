'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createGoogleOAuthFlowManager } = require('../engine/lib/calendar_google_oauth');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const backend = read('engine/backend.js');
const imap = read('engine/lib/imap.js');
const planner = read('resources/js/planner.js');
function section(source, from, to) {
  const a = source.indexOf(from), b = source.indexOf(to, a + from.length);
  assert(a >= 0 && b > a, from);
  return source.slice(a,b);
}
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
async function testGoogleRuntime() {
  let locked = false, writes = 0, dbReads = 0, queued, syncCalls = 0;
  let refresh = deferred(), sync = deferred();
  const ctx = vm.createContext({runtimeInitialized:true, maintenanceOperation:null, shuttingDown:false,
    masterPassword:{isLocked:()=>locked},
    credentialStore:{readCalendarOAuthRefreshToken:()=> 'refresh-old', readCalendarOAuthClientSecret:()=>'', writeCalendarOAuthRefreshToken:()=>{writes++;}},
    calendarAuth:{refreshAccessToken:()=>refresh.promise},
    googleCalendarOAuthManager:{cancelAll:()=>{}},
    caldavRuntime:{busy:()=>false}, folderMaintenanceOperation:null, activeSyncs:new Map(), activeCleanups:new Map(), scheduledSendBusy:false, calendarSubscriptionSyncBusy:false, accounts:[],
    setImmediate:fn=>{queued=fn;}, db:{getCalendarConnection:()=>{dbReads++;return null;}},
    syncGoogleCalendarConnection:()=>{syncCalls++;return sync.promise;},
    updateGoogleCalendarConnectionIdentity:()=>{dbReads++;}, broadcast:()=>{},
  });
  vm.runInContext(section(backend,'const googleCalendarTokenCache =','function googleCalendarClientForConnection('),ctx);
  vm.runInContext(section(backend,'const googleCalendarOperations =','function runGoogleCalendarWrite('),ctx);
  vm.runInContext(section(backend,'function stopGoogleCalendarSensitiveRuntime(','function accountFoldersChanged('),ctx);
  vm.runInContext(section(backend,'function ensureMaintenanceAvailable()','async function withMaintenance('),ctx);
  vm.runInContext(section(backend,'function assertSecurityMigrationReady()','function restartRuntimeAfterSecurityChange('),ctx);
  vm.runInContext(section(backend,'function startInitialGoogleCalendarSync(','async function completeGoogleCalendarOAuth('),ctx);
  const connection={id:1,provider:'google',oauthClientId:'test',credentialKey:'synthetic'};
  // Late refresh after lock/unlock cannot write a rotated credential, return an
  // access token, or reset the new runtime's in-flight refresh promise.
  const old=ctx.googleCalendarAccessToken(connection);
  locked=true;ctx.stopGoogleCalendarSensitiveRuntime();locked=false;
  const stale=refresh; refresh=deferred();
  const fresh=ctx.googleCalendarAccessToken(connection);
  stale.resolve({refreshToken:'stale-rotated',accessToken:'stale-token',expiresIn:3600});
  await assert.rejects(old,/interrompue/);
  assert.equal(writes,0);
  const second=ctx.googleCalendarAccessToken(connection);
  refresh.resolve({refreshToken:'fresh-rotated',accessToken:'fresh-token',expiresIn:3600});
  assert.equal(await fresh,'fresh-token');assert.equal(await second,'fresh-token');assert.equal(writes,1);
  assert.equal(await ctx.googleCalendarAccessToken(connection),'fresh-token');
  // The actual operation lock blocks maintenance and password migration.
  const pending=deferred();
  const operation=ctx.runGoogleCalendarOperation(1,()=>pending.promise);
  assert.throws(()=>ctx.ensureMaintenanceAvailable(),/opération en cours/);
  assert.throws(()=>ctx.assertSecurityMigrationReady(),/opération est en cours/);
  pending.resolve(true);await operation;ctx.ensureMaintenanceAvailable();ctx.assertSecurityMigrationReady();
  // Queued or interrupted initial sync must not touch the closed/restored DB.
  ctx.startInitialGoogleCalendarSync(1);ctx.stopGoogleCalendarSensitiveRuntime();await queued();assert.equal(syncCalls,0);
  ctx.startInitialGoogleCalendarSync(1);const initial=queued();assert.equal(syncCalls,1);
  ctx.stopGoogleCalendarSensitiveRuntime();ctx.runtimeInitialized=false;sync.resolve({});await initial;assert.equal(dbReads,0);
  ctx.runtimeInitialized=true;sync=deferred();ctx.startInitialGoogleCalendarSync(1);const failed=queued();
  ctx.stopGoogleCalendarSensitiveRuntime();sync.resolve(Promise.reject(new Error('interrupted')));await failed;assert.equal(dbReads,0);
}
async function testOAuthStarting() {
  // Actual loopback listener: begin() yields before it binds, so a second
  // begin and a cancellation must also cover the 'starting' state.
  const manager=createGoogleOAuthFlowManager({onCode:async()=>{throw Error('unexpected callback');}});
  const first=manager.begin({clientId:'desktop-test.apps.googleusercontent.com'});
  await assert.rejects(manager.begin({clientId:'desktop-test.apps.googleusercontent.com'}),/déjà en cours/);
  const flow=await first;assert.equal(flow.status,'pending');manager.cancel(flow.id);
  const starting=manager.begin({clientId:'desktop-test.apps.googleusercontent.com'});
  assert.equal(manager.cancelAll(),1);
  await assert.rejects(starting,/interrompue/);
  const next=await manager.begin({clientId:'desktop-test.apps.googleusercontent.com'});manager.cancel(next.id);
}
async function testImapNamespace() {
  let moves=0,releases=0,closes=0,ok=true;
  const client={mailbox:{uidValidity:18n},connect:async()=>{},getMailboxLock:async()=>({release(){releases++;}}),messageMove:async()=>{moves++;return ok;}};
  const ctx=vm.createContext({makeClient:()=>client,closeClientGracefully:async()=>{closes++;}});
  vm.runInContext(section(imap,'async function moveUids(','async function deleteUids('),ctx);
  await assert.rejects(ctx.moveUids({},'INBOX',[1],'Trash',{expectedUidValidity:17}),/SENDER_SELECTION_CHANGED/);
  assert.equal(moves,0);assert.equal(releases,1);assert.equal(closes,1);
  assert.equal(await ctx.moveUids({},'INBOX',[1],'Trash',{expectedUidValidity:18}),1);
  ok=false;await assert.rejects(ctx.moveUids({},'INBOX',[1],'Trash',{expectedUidValidity:18}),/SENDER_MOVE_FAILED/);
  assert.equal(moves,2);assert.equal(releases,3);assert.equal(closes,3);
}
async function testNoGoogleAccount() {
  let calls=0;const messages=[];const button={disabled:true};
  const ctx=vm.createContext({state:{googleConnections:[],googleSyncAllBusy:false},document:{getElementById:id=>id==='btn-planner-google-sync-all'?button:null},
    App:{rpc:async()=>{calls++;return [];}},loadGoogleConnections:async()=>{},refreshSummary:async()=>{},googleStatus:(...args)=>messages.push(args),t:key=>key});
  vm.runInContext(section(planner,'  async function syncAllGoogleConnections()','  async function setGoogleCalendarSelected('),ctx);
  await ctx.syncAllGoogleConnections();assert.equal(calls,0);
  ctx.state.googleConnections=[{enabled:true}];await ctx.syncAllGoogleConnections();assert.equal(calls,1);
  assert.deepEqual(messages.at(-1),['planner.googleNoConnections','info']);
}
(async()=>{await testGoogleRuntime();await testOAuthStarting();await testImapNamespace();await testNoGoogleAccount();console.log('[OK] LibraMail 0.7.0 G1 : isolation du runtime Google, maintenance, OAuth concurrent, UIDVALIDITY et synchronisation vide');})().catch(error=>{console.error(error);process.exitCode=1;});
