// SPDX-License-Identifier: GPL-3.0-or-later
import factory from './vendor/b1.mjs';
import {Store,SaveQueue,StateQueue,flushQueues,digest,STATE_MAJOR,STATE_MINOR} from './storage.mjs';
import {Pacer,Metrics} from './timing.mjs';
const send=(type,data={},transfer=[])=>postMessage({type,...data},transfer);
const CORE_REVISION='b86390e4428bf38ce4c1ce0e9ca446d6d25955e8';
const [core,store]=await Promise.all([factory({print:()=>{},printErr:()=>{}}),Store.open()]);
let key=null,diagnostic=false,running=false,keys=0,touch=[-1,-1],timer=null,leaseTimer=null;
let lastRevision=0,dirtyAt=0,lastChange=0,videoOutstanding=false,saveQueue=null,stateQueues={},stateTimer=null,stateCaptureBusy=false;
const USER_STATE_SLOTS=['slot1','slot2','slot3','slot4'];
let metrics=new Metrics(),pacer=new Pacer(),lastReport=0;
let releaseLock=null,lockRequest=null;
async function releaseROMLock(){
  if(!releaseLock)return;
  const release=releaseLock;releaseLock=null;
  release();
  // Wait until the Web Lock callback has returned; a reload must not race it.
  if(lockRequest)await lockRequest;
  lockRequest=null;
}
async function lockROM(key){
  if(!navigator.locks)return false;
  return new Promise((resolve,reject)=>{
    lockRequest=navigator.locks.request('reader-b1-'+key,{mode:'exclusive',ifAvailable:true},async lock=>{
      if(!lock){reject(Error('This ROM is open in another B1 window. Close that window first.'));return;}
      await new Promise(release=>{releaseLock=release;resolve(true);});
    });
    lockRequest.catch(reject);
  });
}
const bytes=(ptr,len)=>core.HEAPU8.slice(ptr,ptr+len);
const saveBytes=()=>bytes(core._b1_save(),core._b1_save_size());
function withBytes(data,fn){const p=core._malloc(data.length||1);if(!p)throw Error('Insufficient browser memory');try{core.HEAPU8.set(data,p);return fn(p,data.length);}finally{core._free(p);}}
function copySave(force=false){
  if(!key||diagnostic||!saveQueue)return Promise.resolve();
  const revision=core._b1_revision();
  if(!force&&revision===lastRevision)return Promise.resolve();
  const data=saveBytes();if(!data.length)return Promise.resolve();
  lastRevision=revision;dirtyAt=0;
  return saveQueue.enqueue(data,revision);
}
function pause(){running=false;clearTimeout(timer);clearInterval(stateTimer);stateTimer=null;keys=0;touch=[-1,-1];send('paused');}
function fault(){pause();send('error',{message:'Browser storage failed or another window took the writer lease. Current RAM is retained. Export your save now, then retry persistence.'});}
function checkpointInfo(slot,queueState){send('checkpoint',{slot,...queueState});}
function checkpointQueue(slot,romHash){
  return new StateQueue((data,meta)=>store.saveState(romHash,slot,data,{...meta,coreRevision:CORE_REVISION}),state=>checkpointInfo(slot,state));
}
async function saveCheckpoint(slot){
  if(!key||diagnostic)throw Error('Full-state checkpoints require a loaded game ROM.');
  if(stateCaptureBusy)throw Error('A full-state checkpoint is already being captured.');
  stateCaptureBusy=true;
  try{
    const started=performance.now();
    const length=core._b1_state_capture();
    if(!length)throw Error('The emulator could not serialize its full state.');
    const data=bytes(core._b1_state_data(),length);
    const captureMs=performance.now()-started;
    stateCaptureBusy=false;
    return await stateQueues[slot].enqueue(data,{coreRevision:CORE_REVISION,major:STATE_MAJOR,minor:STATE_MINOR,captureMs});
  }finally{stateCaptureBusy=false;}
}
async function restoreCheckpoint(slot){
  if(!key||diagnostic)throw Error('Load the matching ROM before restoring a checkpoint.');
  pause();
  if(USER_STATE_SLOTS.includes(slot))await saveCheckpoint('auto');
  const record=await store.loadState(key,slot,CORE_REVISION);
  if(!record)throw Error('No saved checkpoint exists in that slot.');
  const result=withBytes(record.bytes,(ptr,length)=>core._b1_state_load(ptr,length));
  if(result<0)throw Error('The checkpoint could not be loaded safely. The emulator was reset; reopen the ROM before continuing.');
  if(result===0)throw Error('This checkpoint is incompatible with the loaded ROM or core. The stored checkpoint was preserved.');
  // MelonDS restores cartridge SRAM from inside a full state. Treat that as the
  // restored machine baseline; only subsequent real cartridge writes update .sav.
  core._b1_sync_rtc();
  lastRevision=core._b1_revision();tick.seen=lastRevision;dirtyAt=0;
  send('state-restored',{slot,at:record.meta.at,recovered:record.recovered});
}
function startAutoCheckpoints(){
  clearInterval(stateTimer);
  stateTimer=setInterval(()=>{
    if(!running||stateCaptureBusy||!key||diagnostic)return;
    saveCheckpoint('auto').catch(error=>{
      pause();checkpointInfo('auto',{state:'failed',at:Date.now(),message:error.message});
    });
  },30000);
}
function tick(){
  if(!running)return;
  try{
    let count=0,now=performance.now();
    while(pacer.due(now)&&count++<2){const start=performance.now();const seconds=core._b1_step(keys,...touch);const end=performance.now();
      if(!seconds){pause();send('error',{message:'The core stopped. Export any current cartridge save.'});return;}
      metrics.frame(seconds,end-start,end);pacer.advance(seconds,end);
      const n=core._b1_audio_read();if(n){const samples=core.HEAP16.slice(core._b1_audio()>>1,(core._b1_audio()>>1)+n*2);send('audio',{samples},[samples.buffer]);}
      const revision=core._b1_revision();if(revision!==lastRevision){if(!dirtyAt)dirtyAt=end;
        if(revision!==tick.seen){lastChange=end;tick.seen=revision;send('save',{state:'dirty',revision});}
        if(end-lastChange>=500||end-dirtyAt>=2000)copySave().catch(fault);
      }
      now=performance.now();
    }
    if(count>0&&!videoOutstanding){const data=bytes(core._b1_video(),256*192*8);videoOutstanding=true;send('video',{data},[data.buffer]);}
    if(now-lastReport>1000){send('metrics',{metrics:metrics.report(now)});lastReport=now;}
    timer=setTimeout(tick,pacer.delay(performance.now()));
  }catch{pause();send('error',{message:'Emulation failed. Export your cartridge save if available; reload before continuing.'});}
}
async function openROM(rom,isDiagnostic=false,retained={}){
  pause();await copySave();if(saveQueue)await saveQueue.flush();
  await flushQueues(stateQueues);
  // Stop renewing, release the IndexedDB lease, then release the browser-wide
  // lock. This avoids a window where another tab owns the Web Lock but cannot
  // acquire the still-live IndexedDB lease from this session.
  clearInterval(leaseTimer);
  if(key&&!diagnostic)await store.lease(key,true);
  await releaseROMLock();
  key=null;saveQueue=null;diagnostic=false;
  const next=isDiagnostic?'diagnostic':retained.key||await digest(rom);let saved=null;
  if(!isDiagnostic){const exclusive=await lockROM(next);await store.lease(next,false,exclusive);saved=await store.loadSave(next);}
  const save=saved?.bytes||new Uint8Array();
  const ok=withBytes(save,(sp,sl)=>isDiagnostic?core._b1_diagnostic(sp,sl,0):withBytes(rom,(rp,rl)=>core._b1_load(rp,rl,sp,sl)));
  if(!ok){if(!isDiagnostic)await store.lease(next,true);key=null;throw Error('The core rejected this .nds file.');}
  key=next;diagnostic=isDiagnostic;lastRevision=core._b1_revision();dirtyAt=0;tick.seen=lastRevision;
  saveQueue=isDiagnostic?null:new SaveQueue((data,rev)=>store.save(key,data,rev),status=>send('save',{
    ...status,state:status.state==='persisted'&&status.revision!==core._b1_revision()?'dirty':status.state}));
  if(!isDiagnostic){if(!retained.retained){await store.put('roms',key,{bytes:rom});await store.put('roms','last',key);}
    stateQueues=Object.fromEntries(['auto','quick',...USER_STATE_SLOTS].map(slot=>[slot,checkpointQueue(slot,key)]));
    leaseTimer=setInterval(()=>store.lease(key).catch(fault),5000);}
  const checkpoints=isDiagnostic?{}:await store.stateOptions(key,CORE_REVISION);
  send('loaded',{diagnostic,hasSave:!!saved,recovered:!!saved?.recovered,checkpoints,romBytes:rom?.length||0,gameCode:isDiagnostic?'TEST':String.fromCharCode(...rom.slice(12,16))});
}
// Messages written for the user. Anything else (raw IndexedDB/quota errors) is
// replaced by a generic storage warning so internals are not shown.
const SAFE_ERRORS=['This ROM','No retained','Choose','Load the matching','Retry cartridge-save','Full-state checkpoints require',
  'A full-state checkpoint is already','The emulator could not serialize','No saved checkpoint','The checkpoint could not',
  'This checkpoint is incompatible','The core rejected','Core rejected','Retained ROM unavailable','Insufficient browser memory',
  'Unknown emulator checkpoint slot','Only user-managed','No pending checkpoint','Stored save checksums failed','The automatic recovery checkpoint','The Quick Save checkpoint','The Save State'];
// Serialize commands, particularly imports/switches with pending storage writes.
let chain=Promise.resolve();
onmessage=({data})=>{
  if(data.type==='input'){keys=data.keys;touch=data.touch;return;}
  if(data.type==='presented'){videoOutstanding=false;return;}
  chain=chain.then(async()=>{
    switch(data.type){
      case 'shutdown':
        pause();
        await copySave(true);
        if(saveQueue)await saveQueue.flush();
        await flushQueues(stateQueues);
        clearInterval(leaseTimer);leaseTimer=null;
        if(key&&!diagnostic)await store.lease(key,true);
        await releaseROMLock();key=null;
        send('shutdown-complete');
        break;
      case 'load': await openROM(data.rom);break;
      case 'diagnostic': await openROM(null,true);break;
      case 'reopen':{const retained=await store.getLastROM();if(!retained)throw Error('No retained ROM. Choose a .nds file first.');await openROM(retained.rom.bytes,false,{key:retained.key,retained:true});break;}
      case 'resume':if(running)break;if(!key)throw Error('Choose a ROM or run the diagnostic first.');if(saveQueue?.error)throw Error('Retry cartridge-save persistence or export before resuming.');
        if(!diagnostic){await store.lease(key);core._b1_sync_rtc();}metrics.reset(performance.now());pacer.reset(performance.now());running=true;tick();startAutoCheckpoints();send('running');break;
      case 'pause':pause();try{await copySave();}catch{}if(key&&!diagnostic)try{await saveCheckpoint('auto');}catch(error){checkpointInfo('auto',{state:'failed',at:Date.now(),message:error.message});}break;
      case 'pause-for-reader':
        pause();
        if(saveQueue)await copySave(true);
        if(saveQueue)await saveQueue.flush();
        if(key&&!diagnostic)await saveCheckpoint('auto');
        send('reader-ready',{romHash:key});
        break;
      case 'persist':if(saveQueue){await store.lease(key);await saveQueue.flush();await copySave(true);}break;
      case 'quick-save':try{await saveCheckpoint('quick');}catch(error){checkpointInfo('quick',{state:'failed',at:Date.now(),message:error.message});}break;
      case 'save-state':{
        if(!USER_STATE_SLOTS.includes(data.slot))throw Error('Choose one of the four user save-state slots.');
        await saveCheckpoint(data.slot);send('state-options',{options:await store.stateOptions(key,CORE_REVISION)});break;
      }
      case 'delete-state':{
        if(!USER_STATE_SLOTS.includes(data.slot))throw Error('Choose one of the four user save-state slots.');
        await store.deleteState(key,data.slot);send('state-options',{options:await store.stateOptions(key,CORE_REVISION)});break;
      }
      case 'get-state-options':send('state-options',{options:await store.stateOptions(key,CORE_REVISION)});break;
      case 'restore-state':await restoreCheckpoint(data.slot);break;
      case 'retry-state':{const queue=stateQueues[data.slot];if(!queue)throw Error('No pending checkpoint is available to retry.');await store.lease(key);await queue.flush();break;}
      case 'export':{pause();const data=saveBytes();send('export',{bytes:data},[data.buffer]);break;}
      case 'import':{
        if(!key||diagnostic)throw Error('Load the matching ROM before importing a raw save.');
        pause();await copySave(true);await store.lease(key);
        const r=await store.get('roms',key);if(!r)throw Error('Retained ROM unavailable.');
        // Restart from validated raw cartridge bytes. No native states accepted.
        const ok=withBytes(data.bytes,(sp,sl)=>withBytes(r.bytes,(rp,rl)=>core._b1_load(rp,rl,sp,sl)));
        if(!ok)throw Error('Core rejected imported save.');
        lastRevision=core._b1_revision();await copySave(true);send('imported');break;
      }
    }
  }).catch(error=>{pause();send('error',{message:SAFE_ERRORS.some(prefix=>error.message.startsWith(prefix))?error.message:'Operation failed. Storage may be full or unavailable. Current data is retained where possible; export your save before reloading.'});});
};
(async()=>{const last=await store.get('roms','last');const retained=!!(last&&await store.get('roms',last));send('ready',{hasRetainedROM:retained});})().catch(()=>send('ready',{hasRetainedROM:false}));
