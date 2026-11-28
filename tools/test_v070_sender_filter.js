'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const backend = read('engine/backend.js');
const dbSource = read('engine/lib/db.js');
const app = read('resources/js/app.js');
const html = read('resources/index.html');
const mailList = read('resources/js/maillist.js');
function section(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert(a >= 0 && b > a, start);
  return source.slice(a, b);
}
// Prefer LibraMail's real SQLite binding; the built-in SQLite engine is a
// fallback for development environments without the native module.
let sqlite;
try { const Database = createRequire(path.join(root, 'engine/lib/db.js'))('better-sqlite3'); sqlite = new Database(':memory:'); }
catch { sqlite = new (require('node:sqlite').DatabaseSync)(':memory:'); }
sqlite.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY, account_id TEXT, from_addr TEXT COLLATE BINARY, from_name TEXT, folder_role TEXT, folder TEXT, is_spam INTEGER, seen INTEGER, flagged INTEGER, uid INTEGER);
CREATE TABLE message_local_folder (message_id INTEGER, folder_id INTEGER);`);
const insert = sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)');
const add = (id, account, address, role='inbox', spam=0) => insert.run(id, account, address, 'Same Name', role, role, spam, id);
for (let id=1; id<=510; id++) add(id, 'a', id%2 ? 'alice@example.org' : 'ALICE@example.org');
add(511,'b','alice@example.org'); add(512,'a','alice2@example.org'); add(513,'a','alice@example.org.evil');
add(514,'a','alice@example.org','trash'); add(515,'a','alice@example.org','sent');
add(516,'a','alice@example.org','junk',1); add(517,'a','alice@example.org','other');
add(518,'a','ali_e@example.org'); add(519,'a','alixe@example.org');
sqlite.exec('INSERT INTO message_local_folder VALUES (517,1)');
const filterContext = vm.createContext({});
vm.runInContext(section(dbSource,'function buildFilter({','\nfunction listMessages('), filterContext);
const sqlFilter = filters => filterContext.buildFilter(filters);
const rowsFor = (filters, limit=-1) => {
  const f = sqlFilter(filters);
  return sqlite.prepare(`SELECT m.* FROM messages m ${f.join} WHERE ${f.where} ORDER BY id LIMIT ${Number(limit)}`).all({...f.params});
};
let uidValidity = 17;
const mockDb = {
  getSyncState: () => ({ uidvalidity: uidValidity }),
  listMessages: params => rowsFor(params,params.limit),
  countMessages: params => ({ n: rowsFor(params).length }),
  countConversations: () => { throw Error('Must not expand threads'); },
  listConversations: () => { throw Error('Must not expand threads'); },
  getMessagesByIds: ids => sqlite.prepare('SELECT * FROM messages').all().filter(row=>ids.includes(row.id)),
  deleteMessages: ids => ids.map(id=>({id})),
  moveLocalMessages: () => {},
};
const accounts = [{id:'a',receiveProtocol:'imap'},{id:'b',receiveProtocol:'imap'}];
let folderMap = { trash:'Trash' }, moved = [], deleted = [];
const back = vm.createContext({ db:mockDb, getAccount:id=>accounts.find(a=>a.id===id),
  groupMessages:rows=>[rows], isLocalImportedMessage:()=>false,
  gmailPolicy:{isGmailImap:()=>false}, ensureFolderMap:async()=>folderMap,
  imap:{moveUids:async(...args)=>moved.push(args),deleteUids:async(...args)=>deleted.push(args)},
  removeLocalFiles:()=>{}, setTimeout:()=>({unref(){}}),
});
vm.runInContext(section(backend,'function selectionItemsForView(','\nasync function markViewRead('),back);
vm.runInContext(section(backend,'function resolveSenderDeletion(','\n// LibraMail 0.2.25 — restauration'),back);
const target = {type:'sender',scope:'account',accountId:'a',fromAddress:'alice@example.org'};
const all = {...target,scope:'all'};
const first = back.selectionItemsForView(target,true);
assert.equal(first.total,512); assert(first.items.every(i=>i.type==='message' && i.count===1));
assert.equal(back.selectionItemsForView(all,true).total,513);
assert.equal(rowsFor(back.markReadFiltersForView(target),500).length,500);
assert.equal(back.selectionItemsForView({...target,fromAddress:'ali_e@example.org'}).total,1);
assert.throws(()=>back.selectionItemsForView({...target,fromAddress:''}));
assert.throws(()=>back.selectionItemsForView({...target,accountId:'missing'}));
assert.throws(()=>back.selectionItemsForView({...target,scope:'unknown'}));
const item = id=>({type:'message',id});
for(const id of [511,512,513,514,515,999]) assert.throws(()=>back.resolveSenderDeletion([item(id)],target),/SENDER_SELECTION_CHANGED/);
assert.throws(()=>back.resolveSenderDeletion([{type:'thread',id:1}],target),/Invalid sender selection/);
assert.equal(back.resolveSenderDeletion([item(1),item(1),item(517)],target).length,2);
assert.equal(back.resolveSenderDeletion([item(511)],all).length,1);
// Real UI filter builder and selection RPC: exact same SQL scope, never conversations.
const dom = { 'search-input': {value:''} };
let selected = null, pending = null;
const front = vm.createContext({ view:{...target,limit:500},config:{conversationView:true},
  document:{getElementById:id=>dom[id]}, list:{setAllViewSelection:items=>selected=items},
  currentMarkReadTarget:()=>null, bulkSelectionMeta:{allView:false}, listRefreshToken:1,
  renderedListCacheKey:'key',listViewCacheKey:()=> 'key',
  rpc:(_method,args)=>{ assert.equal(args.conversationMode,false); return pending || Promise.resolve(back.selectionItemsForView(args.view,args.conversationMode)); },
});
vm.runInContext(section(app,'  function senderFilterTarget()','\n  function decorateRows('),front);
vm.runInContext(section(app,'  async function selectAllCurrentView()','\n  function handleGlobalSelectAllShortcut('),front);
assert.equal(rowsFor(front.listParams()).length,512);
assert.equal(front.listParams().limit,500);
// The filter's responsive header is active only in sender view. Keep the
// scope option short and expose the account separately so neither is clipped.
const fakeElement = () => ({textContent:'', classList:{toggle(name,on){this[name]=on;}}});
for(const id of ['sender-filter-bar','list-pane','sender-filter-address','sender-filter-account','list-title']) dom[id]=fakeElement();
dom['sender-filter-scope']={options:[{},{}],value:''};
front.accounts=accounts;
front.t=key=>key;
front.accountLabel=()=> 'Long account label';
front.senderFilterBar();
assert.equal(dom['list-pane'].classList['sender-filter-active'],true);
assert.equal(dom['sender-filter-scope'].options[0].textContent,'senderFilter.account');
assert.equal(dom['sender-filter-account'].textContent,'Long account label');
assert.equal(dom['sender-filter-account'].classList.hidden,false);
front.view={...all}; front.senderFilterBar();
assert.equal(dom['sender-filter-account'].classList.hidden,true);
front.view={type:'unified'}; front.senderFilterBar();
assert.equal(dom['list-pane'].classList['sender-filter-active'],false);
assert.equal(dom['sender-filter-bar'].classList.hidden,true);
front.view={...target,limit:500};

assert.equal(rowsFor({...front.listParams(),limit:1000}).length,512);
for(const key of ['action','title','scope','account','all','clear','received','shown','selectionChanged','invalidAccount','deleteMessage','deletePartial','more']) for(const lang of ['fr','en']) assert(JSON.parse(read(`resources/locales/${lang}.json`))[`senderFilter.${key}`]);
assert(html.includes('id="btn-r-filter-sender"') && html.includes('id="btn-sender-more"'));
assert(mailList.includes('data-action="filter-sender"'));
(async()=>{
  await front.selectAllCurrentView(); assert.equal(selected.length,512);
  selected=null; let finish; pending=new Promise(resolve=>finish=resolve);
  const old=front.selectAllCurrentView(); front.view={...all}; front.listRefreshToken++;
  finish(first); await old; assert.equal(selected,null,'stale selection after scope change');
  // Trash-only operation never falls back to permanent deletion.
  const messages=back.resolveSenderDeletion([item(1)],target);
  folderMap={}; let result=await back.moveMessagesToTrash(messages,{trashOnly:true});
  assert.equal(result.processed,0); assert.equal(deleted.length,0); assert.equal(moved.length,0);
  folderMap={trash:'inbox'}; result=await back.moveMessagesToTrash(messages,{trashOnly:true});
  assert.equal(result.processed,0); assert.equal(deleted.length,0);
  folderMap={trash:'Trash'};
  uidValidity=0; result=await back.moveMessagesToTrash(messages,{trashOnly:true});
  assert.equal(result.processed,0); assert.equal(moved.length,0);
  uidValidity=17;
  back.ensureFolderMap=async()=>{uidValidity=18;return folderMap;};
  result=await back.moveMessagesToTrash(messages,{trashOnly:true});
  assert.equal(result.processed,0); assert.equal(moved.length,0);
  back.ensureFolderMap=async()=>folderMap;
  result=await back.moveMessagesToTrash(messages,{trashOnly:true});
  assert.equal(result.processed,1); assert.equal(moved.length,1); assert.equal(moved[0][4].expectedUidValidity,18); assert.equal(deleted.length,0);
  // A concurrent sync can replace the cache row during the network MOVE.
  // Never delete the replacement by its reused SQLite rowid.
  back.imap.moveUids=async()=>{uidValidity=19;};
  result=await back.moveMessagesToTrash(messages,{trashOnly:true});
  assert.equal(result.processed,0); assert.equal(deleted.length,0);
  sqlite.close(); console.log('[OK] LibraMail 0.7.0 : filtre expéditeur exact, multi-comptes, sélection intégrale et corbeille protégée');
})().catch(error=>{console.error(error);process.exitCode=1;});
