'use strict';

// Real SQLite, fake Google API + fake keyring. Never touches the user's profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const db = require('../engine/lib/db');
const { createGoogleCalendarSyncEngine } = require('../engine/lib/calendar_google_sync');
const backend = fs.readFileSync(path.join(__dirname, '../engine/backend.js'), 'utf8');
const planner = fs.readFileSync(path.join(__dirname, '../resources/js/planner.js'), 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lm073-google-reconnect-'));
const primary = 'owner@example.test';
const row = (remoteId, extras = {}) => ({ remoteId, name: remoteId, color:'#112233', accessRole:'owner', selected:true, ...extras });
const main = row(primary, { primary:true, name:'Owner' });
const work1 = row('work-one@group.calendar.google.com', { name:'Travail' });
const work2 = row('work-two@group.calendar.google.com', { name:'Travail' });
const extra = row('extra@group.calendar.google.com');
const listing = {items:[main, work1, work2, extra]};
const ev = (id, title = id, revision = 1) => ({remoteEventId:id,title,startAt:1800000000000,endAt:1800003600000,remoteEtag:`"${revision}"`,remoteUpdatedAt:revision});
const credentials = new Map(), secrets = new Map();
const keysRemoved = [], cleared = [], queued = [];
let busy = new Set(), cancelled = false, failSecretWrite = false, failDiscovery = false, cancelDuringDiscovery = false;
let currentListing = listing;
function connection(key, provider='google', email=primary) {
  const c = db.saveCalendarConnection({provider, credentialKey:key, oauthClientId:'old-client', email, displayName:'Same display name'});
  credentials.set(key,'old-refresh'); secrets.set(key,'old-secret');
  return c;
}
function addCalendar(c, value) { return db.saveCalendarRemoteCalendar({...value,connectionId:c.id}); }
function addEvents(c, values) { db.syncCalendarRemoteEvents(c.id, values, {fullSync:false}); }
function section(source, from, to) {
  const a=source.indexOf(from), b=source.indexOf(to,a+from.length);
  assert(a>=0 && b>a); return source.slice(a,b);
}
const ctx = vm.createContext({
  crypto, db, console, googleCalendarGeneration:0,
  assertGoogleCalendarRuntime:() => {},
  assertGoogleCalendarIdle:id => { if(busy.has(id)) throw new Error('opération en cours'); },
  calendarAuth:{exchangeAuthorizationCode:async()=>({refreshToken:'new-refresh',accessToken:'new-access',expiresIn:3600})},
  calendarGoogle:{createGoogleCalendarClient:({getAccessToken})=>({listCalendars:async()=>{
    assert.equal(await getAccessToken(),'new-access');
    if(failDiscovery) throw new Error('discovery failed');
    if(cancelDuringDiscovery) cancelled=true;
    return currentListing;
  }})},
  credentialStore:{
    writeCalendarOAuthRefreshToken:(key,value)=>credentials.set(key,value),
    readCalendarOAuthRefreshToken:key=>credentials.get(key)||null,
    writeCalendarOAuthClientSecret:(key,value)=>{secrets.set(key,value); if(failSecretWrite) throw Error('write then throw');},
    readCalendarOAuthClientSecret:key=>secrets.get(key)||null,
    removeCalendarOAuthRefreshToken:key=>{keysRemoved.push(key); credentials.delete(key);},
    removeCalendarOAuthClientSecret:key=>secrets.delete(key),
  },
  clearGoogleCalendarTokenCache:id=>cleared.push(id),
  cacheGoogleCalendarAccessToken:(id,token)=>assert.equal(token,'new-access'),
  startInitialGoogleCalendarSync:(id,options)=>queued.push({id,...options}),
  broadcast:()=>{},
});
vm.runInContext(section(backend,'async function completeGoogleCalendarOAuth(','const googleCalendarOAuthManager ='),ctx);
const reconnect = (secret='new-secret',hint='not-the-account@example.test') => ctx.completeGoogleCalendarOAuth({clientId:'new-client',clientSecret:secret,loginHint:hint,isActive:()=>!cancelled});
const snapshot = () => JSON.stringify({
  connections:db.listCalendarConnections(), calendars:db.listCalendarRemoteCalendars(),
  events:db.db.prepare('SELECT * FROM calendar_events ORDER BY id').all(),
  attachments:db.listAllCalendarAttachments(), credentials:[...credentials].sort(), secrets:[...secrets].sort(),
});
async function rejectUnchanged(pattern, action=reconnect) {
  const before=snapshot();
  await assert.rejects(action,pattern); assert.equal(snapshot(),before,'rollback must preserve DB and old secrets');
}
(async()=>{
  try {
    db.init(root);
    const a=connection('google:oldest'), b=connection('google:duplicate'), c=connection('google:duplicate2');
    const ap=addCalendar(a,main), bp=addCalendar(b,main), cp=addCalendar(c,main);
    const aw1=addCalendar(a,work1), bw1=addCalendar(b,work1), bw2=addCalendar(b,work2), ce=addCalendar(c,extra);
    db.setCalendarRemoteCalendarColor(ap.id,'#abcdef','google');
    db.setCalendarRemoteCalendarColor(bp.id,'#123456','google');
    db.setCalendarRemoteCalendarColor(bw1.id,'#f01234','google');
    db.setCalendarRemoteCalendarSelected(aw1.id,false);
    addEvents(ap,[ev('same','Old title'),ev('old-only')]); addEvents(bp,[ev('same','New title',2),ev('new-only')]);
    addEvents(cp,[ev('same','Newest title',3),ev('third-only')]);
    addEvents(bw1,[ev('shared-event')]); addEvents(bw2,[ev('shared-event','Distinct calendar')]); addEvents(ce,[ev('extra-event')]);
    const canonicalEvent=db.getCalendarEventByRemote(ap.id,'same');
    const uniqueEvent=db.getCalendarEventByRemote(bp.id,'new-only');
    const category=db.saveCalendarCategory({name:'Local category',color:'#abcdef'});
    db.db.prepare('UPDATE calendar_events SET category_id=? WHERE id=?').run(category.id,db.getCalendarEventByRemote(bp.id,'same').id);
    db.addCalendarAttachments(canonicalEvent.id,[{filename:'local.txt',storedName:'local.txt',size:1}]);
    db.updateCalendarRemoteCalendarSync(ap.id,{syncToken:'old-sync',lastSyncAt:100,lastStatus:'error',lastError:'invalid_grant'});
    db.updateCalendarConnectionSync(a.id,{lastSyncAt:100,lastStatus:'error',lastError:'invalid_grant'});
    const other=connection('google:other','google',primary); // forged/stale hint must not match.
    const otherPrimary=addCalendar(other,row('other@example.test',{primary:true}));
    const otherShared=addCalendar(other,work1); addEvents(otherShared,[ev('shared-event','Other account')]);
    const unknown=connection('google:unknown'); addCalendar(unknown,work1); // no verified primary; no merge.
    const apple=connection('caldav:test','caldav'); addCalendar(apple,row(primary,{primary:true}));
    const mock=connection('mock-google:local'); addCalendar(mock,main);
    const local=db.saveCalendarEvent({title:'Local',startAt:1800000000000,endAt:1800003600000});
    const otherBefore=JSON.stringify(db.getCalendarEventByRemote(otherShared.id,'shared-event'));
    // Failure paths before the transaction and during it.
    failDiscovery=true; await rejectUnchanged(/discovery failed/); failDiscovery=false;
    cancelDuringDiscovery=true; await rejectUnchanged(/interrompue/); cancelDuringDiscovery=false;cancelled=false;
    currentListing={items:[work1]}; await rejectUnchanged(/Identité/);
    currentListing={items:[...listing.items,main]}; await rejectUnchanged(/invalide/);
    currentListing={items:[...listing.items,row('other@example.test',{primary:true})]}; await rejectUnchanged(/ambigu/);
    currentListing={items:[main,work1,work2]}; await rejectUnchanged(/absent ou inaccessible/); currentListing=listing;
    busy.add(c.id); await rejectUnchanged(/opération en cours/); busy.clear();
    failSecretWrite=true; await rejectUnchanged(/write then throw/); failSecretWrite=false;
    // Late conflict on the THIRD connection: all earlier SQL work must roll back.
    const conflict=db.getCalendarEventByRemote(cp.id,'same');
    db.addCalendarAttachments(conflict.id,[{filename:'other.txt',storedName:'other.txt',size:2}]);
    await rejectUnchanged(/pièce jointe locale/);
    db.removeCalendarAttachment(db.listCalendarAttachments(conflict.id)[0].id);
    const category2=db.saveCalendarCategory({name:'Other category',color:'#445566'});
    db.db.prepare('UPDATE calendar_events SET category_id=? WHERE id=?').run(category2.id,conflict.id);
    await rejectUnchanged(/métadonnées locales en conflit/);
    db.db.prepare('UPDATE calendar_events SET category_id=NULL WHERE id=?').run(conflict.id);
    // Success: stable canonical connection and calendar IDs, no duplicate events.
    const result=await reconnect(); const saved=db.getCalendarConnection(a.id);
    assert.equal(result.connection.id,a.id); assert.equal(result.mergedConnections,2); assert(result.reconnected);
    assert.equal(saved.email,primary); assert.equal(saved.oauthClientId,'new-client');
    assert.equal(saved.lastStatus,'syncing'); assert.equal(saved.lastError,'');
    assert.equal(credentials.get(saved.credentialKey),'new-refresh'); assert.equal(secrets.get(saved.credentialKey),'new-secret');
    for (const old of [a,b,c]) assert(!credentials.has(old.credentialKey) && !secrets.has(old.credentialKey));
    assert.deepEqual(cleared,[a.id,b.id,c.id]); assert.equal(queued.at(-1).credentialKey,saved.credentialKey); assert(queued.at(-1).preserveMissing);
    assert.equal(db.getCalendarConnection(b.id),null); assert.equal(db.getCalendarConnection(c.id),null);
    const calendars=db.listCalendarRemoteCalendars({connectionId:a.id}); assert.equal(calendars.length,4);
    assert.equal(db.getCalendarRemoteCalendar(ap.id).color,'#ABCDEF'); assert(db.getCalendarRemoteCalendar(ap.id).localColorOverride);
    assert.equal(db.getCalendarRemoteCalendar(aw1.id).color,'#F01234'); assert(db.getCalendarRemoteCalendar(aw1.id).selected);
    assert.equal(db.getCalendarRemoteCalendar(bw2.id).connectionId,a.id); assert.equal(db.getCalendarRemoteCalendar(ce.id).connectionId,a.id);
    assert.equal(calendars.filter(x=>x.name==='Travail').length,2);
    assert(calendars.every(x=>x.syncToken===''));
    const event=db.getCalendarEventByRemote(ap.id,'same'); assert.equal(event.id,canonicalEvent.id); assert.equal(event.title,'Newest title');
    assert.equal(event.categoryId,category.id); assert.equal(event.remoteEtag,''); assert.equal(db.listCalendarAttachments(event.id).length,1);
    assert.equal(db.getCalendarEventByRemote(ap.id,'new-only').id,uniqueEvent.id);
    assert(db.getCalendarEventByRemote(ap.id,'old-only')); assert(db.getCalendarEventByRemote(ap.id,'third-only'));
    assert(db.getCalendarEventByRemote(aw1.id,'shared-event')); assert(db.getCalendarEventByRemote(bw2.id,'shared-event'));
    assert.equal(JSON.stringify(db.getCalendarEventByRemote(otherShared.id,'shared-event')),otherBefore);
    for (const untouched of [other,unknown,apple,mock]) {assert(db.getCalendarConnection(untouched.id)); assert(credentials.has(untouched.credentialKey));}
    assert(db.getCalendarEvent(local.id)); assert(db.getCalendarRemoteCalendar(otherPrimary.id));
    assert.equal(db.db.pragma('foreign_key_check').length,0);
    // Repeated authorization with no secret must not keep the previous one.
    const again=await reconnect(''); assert.equal(again.connection.id,a.id); assert.equal(again.mergedConnections,0); assert(again.reconnected);
    assert(!credentials.has(saved.credentialKey)); assert(!secrets.has(saved.credentialKey));
    assert(!secrets.has(again.connection.credentialKey));
    // Full authoritative sync clears the error and restores ETags. An agenda
    // disappearing between authorization and first sync is preserved locally.
    const sync=createGoogleCalendarSyncEngine({db,client:{
      listCalendars:async()=>({items:[main,work1,work2]}),
      listEventChanges:async({calendarId,syncToken})=>{
        assert.equal(syncToken,'');
        const items=calendarId===primary?[ev('same','Synced title',4),ev('old-only'),ev('new-only'),ev('third-only')]:[ev('shared-event')];
        return {items,fullSync:true,nextSyncToken:'fresh-token'};
      },
    }});
    const synced=await sync.syncConnection(a.id,{preserveMissing:true}); assert.equal(synced.failedCalendars,1);
    assert.equal(db.getCalendarRemoteCalendar(ce.id).accessRole,'missing'); assert(db.getCalendarEventByRemote(ce.id,'extra-event'));
    assert.equal(db.getCalendarEventByRemote(ap.id,'same').remoteEtag,'"4"');
    const recovered=createGoogleCalendarSyncEngine({db,client:{
      listCalendars:async()=>listing,
      listEventChanges:async({calendarId,syncToken})=>({
        items:calendarId===extra.remoteId?[ev('extra-event')]:[],
        fullSync:!syncToken,nextSyncToken:'next-token',
      }),
    }});
    assert.equal((await recovered.syncConnection(a.id)).failedCalendars,0);
    assert.equal(db.getCalendarConnection(a.id).lastStatus,'ok');
    assert.equal(db.getCalendarConnection(a.id).lastError,'');
    assert(db.getCalendarEventByRemote(ce.id,'extra-event'));
    // Different verified Google account creates a distinct connection, even
    // with an identical hint/name or a shared secondary calendar.
    currentListing={items:[row('new@example.test',{primary:true,name:'Owner'}),work1]};
    const fresh=await reconnect('',primary); assert.notEqual(fresh.connection.id,a.id); assert(!fresh.reconnected); assert.equal(fresh.connection.email,'new@example.test');
    assert(db.getCalendarConnection(a.id));
    db.close(); db.init(root);
    assert.equal(db.getCalendarEventByRemote(ap.id,'same').id,canonicalEvent.id);
    assert.equal(db.getCalendarRemoteCalendar(ap.id).color,'#ABCDEF');
    assert(db.getCalendarConnection(fresh.connection.id)); assert.equal(db.db.pragma('foreign_key_check').length,0);
    // UI keys exist in both locales; a partial sync cannot look successful.
    for(const lang of ['fr','en']) {
      const locale=JSON.parse(fs.readFileSync(path.join(__dirname,`../resources/locales/${lang}.json`),'utf8'));
      for(const key of ['planner.googleAuthorizationExpired','planner.googleSyncConnectionsPartial','planner.googleReconnectedSyncing','planner.googleReconnectedMerged']) assert(locale[key]);
    }
    assert(planner.includes("t('planner.googleAuthorizationExpired')"));
    assert(planner.includes("t('planner.googleSyncConnectionsPartial', { count: failed })"));
    console.log('[OK] LibraMail 0.7.3 : reconnexion Google, identité vérifiée, fusion SQLite, cache/couleurs, coffre, annulation et refus sûrs');
  } finally {db.close(); fs.rmSync(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
