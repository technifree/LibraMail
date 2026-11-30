'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.join(__dirname,'..');
const read = p => fs.readFileSync(path.join(root,p),'utf8');
const backend = read('engine/backend.js');
const extract = (s,a,b) => s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)));
async function main() {
  const events=[];
  const mark = n => () => events.push(n);
  const staged={stagingRoot:'/stage',summary:{accounts:1,messages:2}};
  const context={ensureMaintenanceAvailable(){},shuttingDown:false,profileRuntime:{isReady:()=>true,prepareRestoreSecrets(){events.push('plan');return {summary:{resetAccountSecrets:0,resetCalendarSecrets:0}};},applyRestore:mark('apply'),assertNoInterruptedRestore(){}},activeRpcRequests:1,activeAccountInitializations:0,activeRoleSyncs:0,activeServerActions:new Set(),pendingSeenByFolder:new Map(),activeSyncMeta:new Map(),activeSyncBatch:null,activeCleanups:new Set(),scheduledSendBusy:false,calendarSubscriptionSyncBusy:false,imapMigrationManager:{status:()=>({running:false})},runtimeInitialized:true,startupMigrationCompleted:true,restoreRestartRequired:false,maintenanceOperation:null,stopGoogleCalendarSensitiveRuntime:mark('stopGoogle'),stopAccountRuntime:mark('stopMail'),broadcast(){},prepareRestore:async()=>{events.push('preflight');return staged;},STATE_ROOT:'/root',BACKUPS_DIR:'/backups',progressBroadcaster(){},fs:{mkdirSync(){},rmSync:mark('cleanup')},path,crypto,backupTimestamp:()=> 'date',exportCompleteBackup:async()=>events.push('backup'),mailStore:{close:mark('closeMail')},db:{close:mark('closeDb')},masterPassword:{lock:mark('lock')},accounts:[1],startAccountRuntime:mark('resume')};
  const run=vm.runInNewContext(extract(backend,'async function importCompleteBackup','function normalizeExternalUrl')+'\nimportCompleteBackup',context);
  context.activeRpcRequests=2;
  await assert.rejects(run({}),/RESTORE_BUSY/); assert.equal(events.length,0);
  context.activeRpcRequests=1;
  const preflight=context.prepareRestore;
  context.prepareRestore=async()=>{throw Error('wrong password');};
  await assert.rejects(run({}),/wrong password/); assert(events.includes('resume')); assert(!events.includes('apply'));
  events.length=0; context.prepareRestore=preflight;
  const result=await run({});
  assert(result.restartRequired); assert(context.restoreRestartRequired); assert(!context.runtimeInitialized);
  assert.deepEqual(events,['stopGoogle','stopMail','preflight','plan','backup','closeMail','closeDb','lock','apply']);
  context.runtimeInitialized=true; context.restoreRestartRequired=false; events.length=0;
  context.profileRuntime.applyRestore=()=>{throw Error('disk error');}; context.profileRuntime.assertNoInterruptedRestore=()=>{throw Error('pending');};
  await assert.rejects(run({}),/RESTORE_RESTART_REQUIRED/); assert(!events.includes('cleanup')); assert(!events.includes('resume'));
  // Bayesian model must abstain if either training class is underrepresented.
  let ham=204,spam=3;
  const module={exports:{}};
  vm.runInNewContext(read('engine/lib/spam.js'),{module,require:()=>({db:{prepare:q=>q.includes('spam_stats')?{all:()=>[{k:'ham_msgs',v:ham},{k:'spam_msgs',v:spam}]}:{get:()=>({ham:0,spam:20})}}})});
  assert.equal(module.exports.classify('offre urgente'),0); ham=3;spam=204;assert.equal(module.exports.classify('offre urgente'),0); ham=30;spam=30;assert(module.exports.classify('offre urgente')>0.9);
  // Trusted and explicitly allowed senders win over a broader block.
  const rows=[{from_addr:'trusted@example.test',folder_role:'inbox',is_spam:1},{from_addr:'allowed@example.test',folder_role:'inbox',is_spam:1},{from_addr:'blocked@example.test',folder_role:'inbox',is_spam:0},{from_addr:'trusted@example.test',folder_role:'junk',is_spam:1}];
  const decision=s=>({action:s.startsWith('allowed')?'allow':'block'});
  const mockDb={prepare:q=>q.startsWith('SELECT')?{all:()=>rows.filter(r=>r.folder_role==='inbox'&&(!q.includes('is_spam=1')||r.is_spam===1))}:{run:(...args)=>{const [state,sender]=args.length===1?[0,args[0]]:args;let changes=0;for(const r of rows)if(r.folder_role==='inbox'&&r.from_addr===sender&&r.is_spam!==state){r.is_spam=state;changes++;}return {changes};}},transaction:fn=>fn};
  const funcs=vm.runInNewContext(extract(read('engine/lib/db.js'),'function applySpamRuleToExistingMessages','function recordSenderSeen')+'\n({applySpamRuleToExistingMessages,reconcileAllowedInboxSpam})',{db:mockDb,spamRuleDecision:decision,isTrustedEmail:s=>s.startsWith('trusted'),normalizeContactEmail:s=>s.toLowerCase(),senderDomain:s=>s.split('@')[1]});
  assert.equal(funcs.reconcileAllowedInboxSpam(),2); assert.equal(funcs.applySpamRuleToExistingMessages({kind:'domain',value:'example.test',action:'block'}),1);assert.deepEqual(rows.map(r=>r.is_spam),[0,0,1,1]);
  // A local false positive must not trigger a move on the IMAP server.
  const calls=[]; const msg={id:1,account_id:1,folder_role:'inbox',folder:'INBOX',from_addr:'a@example.test',is_spam:1,spam_training:null,uid:7};
  let explicit=[]; let validity=8;let copy=true;
  const spamContext={db:{listSpamRules:()=>explicit,spamRuleDecision:()=>null,isTrustedEmail:()=>false,db:{transaction:fn=>fn,prepare:q=>({run:()=>calls.push('update'),get:()=>q.includes('storage_sha256')&&copy?{id:2}:undefined})},getSyncState:()=>({uidvalidity:validity}),saveSpamRule:r=>r,applySpamRuleToExistingMessages:()=>1,recordSenderSeen(){},deleteMessages:()=>{calls.push('delete');return[];}},readLocalMessage:()=>Buffer.from('raw'),simpleParser:async()=>({text:'hello'}),crypto,Buffer,spam:{train:()=>calls.push('train'),untrain:()=>calls.push('untrain')},broadcast(){},getAccount:()=>({id:1,receiveProtocol:'imap'}),isLocalImportedMessage:()=>false,ensureFolderMap:async()=>({inbox:'INBOX',junk:'Junk'}),imap:{moveUids:async()=>calls.push('move')},syncRole:async()=>calls.push('sync'),removeLocalFiles:()=>calls.push('remove')};
  const markSpam=vm.runInNewContext(extract(backend,'async function setMessageSpamState','async function resolveSenderIconsForEmails')+'\nsetMessageSpamState',spamContext);
  await markSpam(msg,false,{persistSenderRule:true});assert(!calls.includes('move'));assert(!calls.includes('untrain'));
  explicit=[{kind:'email',value:msg.from_addr,action:'block'}];await assert.rejects(markSpam(msg,false),/bloqué manuellement/);explicit=[];
  const junk={...msg,folder_role:'junk',folder:'Junk'};validity=0;await assert.rejects(markSpam(junk,false),/SENDER_SELECTION_CHANGED/);validity=8;calls.length=0;copy=false;
  await assert.rejects(markSpam(junk,false),/copie locale conservée/);assert(calls.includes('move'));assert(!calls.includes('delete'));copy=true;calls.length=0;await markSpam(junk,false);assert(calls.indexOf('delete')>calls.indexOf('sync'));
  // Native focus must not attach to an unrelated active window.
  let title='LibraMail';
  const native=vm.runInNewContext(extract(read('engine/lib/native_dialog.js'),'function linuxDialogArgs','function runCommand')+'\n({linuxDialogArgs,psLiteral,windowsOwnedDialogScript})',{process:{platform:'linux',env:{DISPLAY:':0'}},spawnSync:(cmd,args)=>({stdout:cmd!=='xprop'?'--attach=WINDOW --on-top ':args[0]==='-root'?'0x123':`_NET_WM_NAME = "${title}"`})});
  assert(native.linuxDialogArgs('zenity',[]).includes('--attach=0x123'));title='Firefox';assert.equal(native.linuxDialogArgs('zenity',[]).length,0);assert(native.linuxDialogArgs('yad',[]).includes('--on-top'));assert.equal(native.psLiteral("a'b"),"'a''b'");assert(native.windowsOwnedDialogScript('$dialog.ShowDialog()').includes('$dialog.ShowDialog($owner)'));
  console.log('[OK] LibraMail 0.7.1 : intégration restauration, refus sûr, antispam, déplacement IMAP et dialogues natifs');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
