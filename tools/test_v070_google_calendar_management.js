#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGoogleCalendarSyncEngine } = require('../engine/lib/calendar_google_sync');
const { createGoogleCalendarWriteEngine } = require('../engine/lib/calendar_google_write');
const { GoogleCalendarApiError, createGoogleCalendarClient } = require('../engine/lib/calendar_google');

const def = (remoteId, color='#112233') => ({remoteId,name:remoteId,color,accessRole:'owner',selected:true});
const item = (remoteEventId, title='Test') => ({remoteEventId,title,startAt:1800000000000,endAt:1800003600000,remoteEtag:'"v2"'});
async function exercise(db) {
  const c = db.saveCalendarConnection({provider:'google',credentialKey:'google-e2',oauthClientId:'test.apps.googleusercontent.com'});
  const other = db.saveCalendarConnection({provider:'google',credentialKey:'google-other'});
  const apple = db.saveCalendarConnection({provider:'icloud',credentialKey:'apple-e2',caldavServerURL:'https://caldav.icloud.com/'});
  const a = db.saveCalendarRemoteCalendar({...def('a'),connectionId:c.id});
  const b = db.saveCalendarRemoteCalendar({...def('b'),connectionId:c.id});
  const x = db.saveCalendarRemoteCalendar({...def('a'),connectionId:other.id});
  const ic = db.saveCalendarRemoteCalendar({...def('https://caldav.icloud.com/test/'),connectionId:apple.id});
  db.syncCalendarRemoteEvents(a.id,[item('a1')],{fullSync:true});
  db.syncCalendarRemoteEvents(b.id,[item('b1')],{fullSync:true});
  db.syncCalendarRemoteEvents(x.id,[item('x1')],{fullSync:true});
  const before = db.getCalendarEventByRemote(a.id,'a1');
  assert.equal(db.setCalendarRemoteCalendarColor(a.id,'#abcdef','google').color,'#ABCDEF');
  assert.throws(()=>db.setCalendarRemoteCalendarColor(ic.id,'#abcdef','google'));
  assert.throws(()=>db.setCalendarRemoteCalendarColor(a.id,'#abcdef'));
  assert.throws(()=>db.setCalendarRemoteCalendarColor(a.id,'bad','google'));
  assert.equal(db.getCalendarEventByRemote(a.id,'a1').color,'#ABCDEF');
  let listing={items:[def('a','#ffffff'),def('new')]};
  let changes={items:[item('a1','Updated'),item('a2')],fullSync:true,nextSyncToken:'t1'};
  let eventCalls=[];
  const client={listCalendars:async()=>listing,listEventChanges:async args=>{eventCalls.push(args);return changes;}};
  const engine=createGoogleCalendarSyncEngine({db,client});
  const discovered=await engine.rediscover(c.id);
  assert.equal(discovered.created,1);assert.equal(discovered.missing,1);assert.equal(discovered.removed,0);
  assert.equal(db.getCalendarRemoteCalendar(a.id).color,'#ABCDEF');
  assert.equal(db.getCalendarRemoteCalendar(b.id).accessRole,'missing');
  assert(db.getCalendarEventByRemote(b.id,'b1'));
  const n=db.getCalendarRemoteCalendarByRemoteId(c.id,'new');assert.equal(n.selected,false);
  assert.equal(eventCalls.length,0);
  await assert.rejects(engine.syncRemoteCalendar(n));await assert.rejects(engine.syncRemoteCalendar(b));
  await assert.rejects(engine.syncRemoteCalendar(ic));
  await engine.syncRemoteCalendar(a);
  assert.equal(eventCalls.length,1);assert.equal(eventCalls[0].calendarId,'a');
  assert.equal(db.getCalendarEventByRemote(a.id,'a1').id,before.id);
  assert.equal(db.getCalendarEventByRemote(a.id,'a2').color,'#ABCDEF');
  assert.equal(db.getCalendarConnection(c.id).lastSyncAt,0);
  assert.equal(db.listCalendarRemoteCalendars({connectionId:c.id,includeCachedCount:true}).find(row=>row.id===a.id).cachedEventCount,2);
  changes={fullSync:false,nextSyncToken:'t2'};
  await assert.rejects(engine.syncRemoteCalendar(a));
  assert.equal(db.getCalendarRemoteCalendar(a.id).syncToken,'t1');
  assert(db.getCalendarEventByRemote(a.id,'a2'));
  changes={items:[{remoteEventId:'broken'}],fullSync:false,nextSyncToken:'t2'};
  await assert.rejects(engine.syncRemoteCalendar(a));assert(db.getCalendarEventByRemote(a.id,'a2'));
  listing={};await assert.rejects(engine.syncConnection(c.id));assert(db.getCalendarEventByRemote(b.id,'b1'));
  listing={items:[def('a'),def('new'),def('b')]};await engine.rediscover(c.id);assert.equal(db.getCalendarRemoteCalendar(b.id).accessRole,'owner');
  assert.equal(db.getCalendarRemoteCalendar(a.id).color,'#ABCDEF');
  let stopped=false;const stoppedEngine=createGoogleCalendarSyncEngine({db,client:{...client,listEventChanges:async()=>{stopped=true;return {items:[],fullSync:false,nextSyncToken:'t2'};}},assertActive:()=>{if(stopped)throw Error('interrupted');}});
  await assert.rejects(stoppedEngine.syncRemoteCalendar(a),/interrupted/);assert.equal(db.getCalendarRemoteCalendar(a.id).syncToken,'t1');
  let writes=0;const writeClient={patchEvent:async()=>{writes++;throw new GoogleCalendarApiError('conflict',{status:412});},deleteEvent:async()=>{writes++;},getEvent:async()=>({id:'invalid'})};
  const write=createGoogleCalendarWriteEngine({db,clientForConnection:()=>writeClient});
  assert.equal((await write.updateEvent(before.id,{title:'stale'},{expectedEtag:'"old"'})).conflict,true);
  assert.equal((await write.deleteEvent(before.id,{expectedEtag:'"old"'})).conflict,true);assert.equal(writes,0);
  await assert.rejects(write.updateEvent(before.id,{title:'conflict'},{expectedEtag:'"v2"'}),/invalide/);assert.equal(writes,1);assert(db.getCalendarEvent(before.id));
  assert(db.getCalendarEventByRemote(x.id,'x1'));
  // Real Google calendars can contain events before 1970, including the epoch itself.
  const historic = {...item('historic'),startAt:Date.parse('1965-05-01T10:00:00Z'),endAt:Date.parse('1965-05-01T11:00:00Z')};
  const epoch = {...item('epoch'),startAt:0,endAt:3600000};
  const h=db.saveCalendarRemoteCalendar({...def('historical'),connectionId:c.id});
  changes={items:[historic,epoch,item('current')],fullSync:true,nextSyncToken:'t3'};
  await engine.syncRemoteCalendar(h);
  assert.equal(db.getCalendarEventByRemote(h.id,'historic').startAt,historic.startAt);
  assert.equal(db.getCalendarEventByRemote(h.id,'epoch').startAt,0);
  assert(db.getCalendarEventByRemote(h.id,'current'));
  assert.equal(db.getCalendarRemoteCalendar(h.id).syncToken,'t3');
  changes={items:[{...item('bad'),startAt:NaN}],fullSync:false,nextSyncToken:'t4'};
  await assert.rejects(engine.syncRemoteCalendar(h),/dates de rendez-vous invalides/);
  assert.equal(db.getCalendarRemoteCalendar(h.id).syncToken,'t3');
  assert(db.getCalendarEventByRemote(h.id,'historic'));
  assert(db.getCalendarEventByRemote(h.id,'current'));
  if(typeof db.saveCalendarEvent==='function') {
    assert.throws(()=>db.saveCalendarEvent(historic),/Date de début invalide/);
    const result=db.syncCalendarRemoteEvents(ic.id,[historic],{fullSync:false});
    assert.equal(result.skipped,1);
    assert.equal(db.getCalendarEventByRemote(ic.id,'historic'),null);
  }
}

// The standalone test double permits the same contract tests without a native SQLite module.
function memoryDb(){
  const cs=new Map(),rs=new Map(),es=new Map();let seq=0;const copy=v=>v?{...v}:null;
  const d={saveCalendarConnection:x=>{const c={enabled:true,lastSyncAt:0,...x,id:++seq};cs.set(c.id,c);return copy(c);},getCalendarConnection:id=>copy(cs.get(id)),
    saveCalendarRemoteCalendar:(x,id)=>{const r={selected:true,syncToken:'',lastSyncAt:0,...rs.get(id),...x,id:id||++seq};rs.set(r.id,r);return copy(r);},getCalendarRemoteCalendar:id=>copy(rs.get(id)),
    getCalendarRemoteCalendarByRemoteId:(id,rid)=>copy([...rs.values()].find(r=>r.connectionId===id&&r.remoteId===rid)),
    listCalendarRemoteCalendars:({connectionId,selectedOnly,includeCachedCount}={})=>[...rs.values()].filter(r=>r.connectionId===connectionId&&(!selectedOnly||r.selected)).map(r=>({...r,...(includeCachedCount?{cachedEventCount:[...es.values()].filter(e=>e.remoteCalendarId===r.id).length}:{})})),
    getCalendarEventByRemote:(id,rid)=>copy([...es.values()].find(e=>e.remoteCalendarId===id&&e.remoteEventId===rid)),getCalendarEvent:id=>copy(es.get(id)),
    setCalendarRemoteCalendarColor:(id,color,provider='caldav')=>{const r=rs.get(id),p=cs.get(r.connectionId).provider;if((provider==='google'?p!=='google':!['caldav','icloud'].includes(p))||!/^#[0-9a-f]{6}$/i.test(color))throw Error('color');r.color=color.toUpperCase();r.localColorOverride=true;for(const e of es.values())if(e.remoteCalendarId===id)e.color=r.color;return copy(r);},
    syncCalendarRemoteCalendars:(id,items,{preserveMissing=false,newDisabled=false}={})=>{let created=0,missing=0,removed=0;const prior=d.listCalendarRemoteCalendars({connectionId:id});for(const input of items){const old=d.getCalendarRemoteCalendarByRemoteId(id,input.remoteId);d.saveCalendarRemoteCalendar({...input,connectionId:id,color:old?.localColorOverride?old.color:input.color,selected:old?old.selected:!newDisabled},old?.id);if(!old)created++;}for(const r of prior)if(!items.some(x=>x.remoteId===r.remoteId)){missing++;if(preserveMissing)rs.get(r.id).accessRole='missing';else{rs.delete(r.id);removed++;}}return {created,missing,removed};},
    syncCalendarRemoteEvents:(id,items)=>{for(const input of items){const old=d.getCalendarEventByRemote(id,input.remoteEventId);const e={...input,remoteCalendarId:id,color:rs.get(id).color,id:old?.id||++seq};es.set(e.id,e);}return {created:items.length,removed:0};},
    updateCalendarRemoteCalendarSync:(id,p)=>copy(Object.assign(rs.get(id),p)),updateCalendarConnectionSync:(id,p)=>copy(Object.assign(cs.get(id),p)),removeCalendarEvent:id=>es.delete(id)};return d;
}
async function transportTests(){
  const clientFor = payload => createGoogleCalendarClient({getAccessToken:async()=> 'test-token',fetchImpl:async()=>({ok:true,status:200,json:async()=>payload})});
  await assert.rejects(clientFor({}).listCalendars(),/invalide/);
  await assert.rejects(clientFor({items:[{id:'a'}]}).listCalendars(),/invalide/);
  await assert.rejects(clientFor({items:[],nextPageToken:'loop'}).listCalendars(),/Pagination/);
  await assert.rejects(clientFor({items:[{id:'broken'}],nextSyncToken:'t'}).listEventChanges({calendarId:'a'}),/interprétable/);
  await assert.rejects(clientFor({nextSyncToken:'t'}).listEventChanges({calendarId:'a'}),/invalide/);
  await assert.rejects(clientFor({items:[],nextPageToken:'loop'}).listEventChanges({calendarId:'a'}),/Pagination/);
  const historical=await clientFor({items:[{id:'old',start:{dateTime:'1965-05-01T10:00:00Z'},end:{dateTime:'1965-05-01T11:00:00Z'}}],nextSyncToken:'t'}).listEventChanges({calendarId:'a'});
  assert.equal(historical.items[0].startAt,Date.parse('1965-05-01T10:00:00Z'));
  assert.equal(historical.fullSync,true);
}
(async()=>{
  await transportTests();
  await exercise(memoryDb());
  if(!process.argv.includes('--unit-only')){
    const db=require('../engine/lib/db');const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'libramail-google-e2-'));
    try{db.init(tmp);await exercise(db);db.close();db.init(tmp);const c=db.listCalendarConnections().find(x=>x.credentialKey==='google-e2');assert.equal(db.getCalendarRemoteCalendarByRemoteId(c.id,'a').color,'#ABCDEF');}
    finally{try{db.close();}catch{}fs.rmSync(tmp,{recursive:true,force:true});}
  }
  console.log('[OK] LibraMail 0.7.0 : gestion Google, couleurs, cache, redécouverte, conflits et interruption'+(process.argv.includes('--unit-only')?' (simulé uniquement)':''));
})().catch(error=>{console.error(error);process.exitCode=1;});
