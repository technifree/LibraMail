'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readBoundedJson } = require('../engine/lib/http_bounded_json');
const { createGoogleCalendarClient } = require('../engine/lib/calendar_google');
const { refreshAccessToken } = require('../engine/lib/calendar_auth');
const { createGoogleOAuthFlowManager } = require('../engine/lib/calendar_google_oauth');

// Archive parsing/extraction does not use the encrypted mail store. Isolate
// that unrelated native dependency; existing backup tests exercise it for real.
const storePath = require.resolve('../engine/lib/mail_store');
const previous = require.cache[storePath];
require.cache[storePath] = { id: storePath, filename: storePath, loaded: true, exports: {} };
const backup = require('../engine/lib/backup');
if (previous) require.cache[storePath] = previous;
else delete require.cache[storePath];

const google = fetchImpl => createGoogleCalendarClient({getAccessToken:async()=> 'synthetic-token', fetchImpl, timeoutMs:1000});
const refresh = fetchImpl => refreshAccessToken({clientId:'test-client', refreshToken:'synthetic-refresh', fetchImpl, timeoutMs:1000});
const response = (payload, status=200) => new Response(JSON.stringify(payload), {status});
function stalledBody(_url, {signal}) {
  return Promise.resolve(new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'));
      signal.addEventListener('abort', () => controller.error(new DOMException('aborted','AbortError')), {once:true});
    },
  })));
}
async function testHTTP() {
  assert.deepEqual(await readBoundedJson(response({ok:true}), 100), {ok:true});
  let cancelled = false;
  const oversized = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(32)); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(readBoundedJson(oversized, 16), /RESPONSE_TOO_LARGE/);
  assert(cancelled);
  const start = Date.now();
  await Promise.all([
    assert.rejects(google(stalledBody).listCalendars(), e=>e.reason==='timeout'),
    assert.rejects(refresh(stalledBody), /délai d’attente dépassé/),
  ]);
  assert(Date.now()-start < 5000);
  await assert.rejects(refresh(async()=>response({access_token:'x'.repeat(270000)})), /trop volumineuse/);
  await assert.rejects(refresh(async()=>response({error:'invalid_grant',error_description:'synthetic-refresh'},400)), e=>e.message.includes('invalid_grant') && !e.message.includes('synthetic-refresh'));
  await assert.rejects(google(async()=>response({error:{message:'private-event',errors:[{reason:'private-event'}]}},403)).listCalendars(), e=>e.status===403 && !JSON.stringify(e).includes('private-event') && !e.message.includes('private-event'));
  await assert.rejects(google(async()=>{throw new Error('synthetic-token');}).listCalendars(), e=>e.reason==='network' && !e.message.includes('synthetic-token'));
  let calls=0;
  const paginated=google(async()=>response({items:[],nextPageToken:String(++calls)}));
  await assert.rejects(paginated.listCalendars(), /Pagination/);
  assert.strictEqual(calls,128);
  await assert.rejects(paginated.listEventChanges({calendarId:'..'}), /invalide/);
  assert.strictEqual(calls,128);
  const manager=createGoogleOAuthFlowManager({onCode:async()=>{throw new Error('unexpected');}});
  try {
    const flow=await manager.begin({clientId:'test-client'});
    const state=new URL(flow.authUrl).searchParams.get('state');
    const url=new URL(flow.redirectUri);
    url.search=new URLSearchParams({state,error:'access_denied',error_description:'synthetic-secret'});
    const result=await fetch(url);
    assert.equal(result.status,200); await result.text();
    assert.equal(manager.status(flow.id).status,'cancelled');
    assert(!JSON.stringify(manager.status(flow.id)).includes('synthetic-secret'));
  } finally { manager.cancelAll(); }
}
async function testZIP() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'libramail-g2-'));
  try {
    const archive=path.join(root,'backup.zip');
    const files=[['manifest.json',JSON.stringify({format:backup.FORMAT,formatVersion:backup.FORMAT_VERSION})],['data/accounts.json','[]'],['data/config.json','{}'],['data/index.db','fake-db'],['data/payload.bin',Buffer.alloc(1024*1024,65)]];
    const entries=[];
    for (let i=0;i<files.length;i++) {
      const [name,content]=files[i]; const file=path.join(root,`source-${i}`);
      await fs.writeFile(file,content); entries.push({name,path:file});
    }
    await backup.createZip(archive,entries);
    const normal=await backup.extractArchive(archive,path.join(root,'normal'));
    assert.equal((await fs.stat(path.join(normal.dataDir,'payload.bin'))).size,1024*1024);
    const bytes=await fs.readFile(archive);
    const eocd=bytes.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
    let cursor=bytes.readUInt32LE(eocd+16);
    let changed=false;
    for (let i=0;i<entries.length;i++) {
      assert.equal(bytes.readUInt32LE(cursor),0x02014b50);
      const len=bytes.readUInt16LE(cursor+28);
      if (bytes.subarray(cursor+46,cursor+46+len).toString()==='data/payload.bin') {
        bytes.writeUInt32LE(1,cursor+24); changed=true; break;
      }
      cursor+=46+len+bytes.readUInt16LE(cursor+30)+bytes.readUInt16LE(cursor+32);
    }
    assert(changed); await fs.writeFile(archive,bytes);
    const target=path.join(root,'hostile');
    await assert.rejects(backup.extractArchive(archive,target), /Taille décompressée supérieure/);
    await assert.rejects(fs.stat(path.join(target,'data','payload.bin')), {code:'ENOENT'});
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}
(async()=>{await testHTTP(); await testZIP(); console.log('[OK] LibraMail 0.7.0 G2 : délais HTTP complets, bornes JSON/ZIP, pagination et confidentialité OAuth');})().catch(error=>{console.error(error);process.exitCode=1;});
