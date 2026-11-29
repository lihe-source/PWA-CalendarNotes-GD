import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,webcrypto} from 'node:crypto';
import vm from 'node:vm';
import {agendaGroups,draftKey,editorBase,filterNotes,makeDayIndex,matchesSearch,shiftDay} from './planner-ui.js';
import {dateKeyInZone,occurrenceAt,zonedParts,fromZoned,validTimezone} from './recurrence.js';
import {getTaiwanHoliday,TAIWAN_HOLIDAY_OFFICIAL_YEARS} from './holidays.js';
const read=f=>readFileSync(new URL('./'+f,import.meta.url),'utf8');
const strip=s=>s.replace(/^import .*;\n/gm,'').replace(/\bexport /g,'');
test('calendar excludes an exclusive midnight end, indexes cross-day and weekly entries',()=>{
  const index=makeDayIndex([
    {id:'late',start_at:'2026-11-29T15:00:00Z',end_at:'2026-11-30T17:00:00Z'},
    {id:'midnight',start_at:'2026-11-29T10:00:00Z',end_at:'2026-11-29T16:00:00Z'},
    {id:'weekly',start_at:'2026-11-29T02:00:00Z',repeat_rule:'weekly'},
    {id:'bad',start_at:'invalid'},
  ],'Asia/Taipei');
  assert.deepEqual(index('2026-11-29').map(x=>x.id),['late','midnight','weekly']);
  assert.deepEqual(index('2026-11-30').map(x=>x.id),['late']);
  assert.deepEqual(index('2026-12-01').map(x=>x.id),['late']);
  assert.deepEqual(index('2026-12-02'),[]);
  assert.deepEqual(index('2026-12-06').map(x=>x.id),['weekly']);
  assert.equal(index('2026-11-30'),index('2026-11-30'));
});
test('agenda includes selected day, next 13 days and year transition; all-day first',()=>{
  const e=(id,start_at,all_day=false)=>({id,start_at,all_day});
  const start='2026-12-25',index=k=>k===start?[e('time','2026-12-25T02:00:00Z'),e('all','2026-12-25T12:00:00Z',true)]:k>='2027-01-07'?[e('future',k+'T00:00:00Z')]:[];
  const result=agendaGroups(start,index);
  assert.deepEqual(result.map(g=>g.day),['2026-12-25','2027-01-07']);
  assert.deepEqual(result[0].events.map(e=>e.id),['all','time']);
  assert.equal(shiftDay('2028-02-28',2),'2028-03-01');
});
test('notes compose search, category and status; retain pinned priority for all sorts',()=>{
  const notes=[
    {id:'a',title:'工單10',category:'工作',content:'ＡＢＣ',tags:['量測'],updated_at:'2026-11-28',pinned:true},
    {id:'b',title:'工單2',category:'工作',content:'abc',tags:['量測'],updated_at:'2026-11-29'},
    {id:'c',title:'工單1',category:'生活',content:'abc',tags:'legacy-invalid',updated_at:'bad',completed:true}
  ];
  assert.ok(matchesSearch('　ABC 量測',notes[0].content,notes[0].tags.join(' ')));
  assert.deepEqual(filterNotes(notes,{query:'abc 量測',category:'工作',filter:'open'}).map(n=>n.id),['a','b']);
  assert.deepEqual(filterNotes(notes,{query:'abc',sort:'title'}).map(n=>n.id),['a','c','b']);
  assert.deepEqual(filterNotes(notes,{filter:'completed'}).map(n=>n.id),['c']);
  assert.deepEqual(filterNotes(notes,{sort:'oldest'}).map(n=>n.id),['a','c','b']);
});
function authEnv(legacy=true){
  let now=100000,access='',session='',checks=0;
  const profile={sub:'a',email:'a@example.invalid'};
  const meta=legacy?{googleSession:{token:'old',expiresAt:101000,profile}}:{serverSession:{token:'session',profile}};
  const google={accounts:{oauth2:{initTokenClient:c=>({requestAccessToken(){checks++;queueMicrotask(()=>c.error_callback({type:'popup_failed_to_open'}))}})}}};
  const box=vm.createContext({window:{APP_CONFIG:{API_BASE_URL:'https://example.invalid'},google},google,document:{querySelector:()=>true},navigator:{onLine:true},Date:class extends Date{static now(){return now}},setTimeout,clearTimeout,AbortSignal,Error,getMeta:async(k,d)=>meta[k]??d,setMeta:async(k,v)=>meta[k]=v,getAccessToken:()=>access,setAccessToken:t=>access=t,getSessionToken:()=>session,setSessionToken:t=>session=t,setRefreshHook:()=>{},fetch:async()=>Response.json({accessToken:'new',profile,expiresIn:3600,persistent:true})});
  vm.runInContext(strip(read('auth.js')),box);
  return {box,expire:()=>{now+=3000},checks:()=>checks,access:()=>access};
}
test('expired legacy login resumes once; does not recurse; concurrent resumes share request',async()=>{
  const t=authEnv();await t.box.restoreSession();assert.equal(vm.runInContext('isAuthenticated()',t.box),true);
  t.expire();assert.equal(vm.runInContext('isAuthenticated()',t.box),false);
  const result=await Promise.allSettled([t.box.resumeAuthentication(),t.box.resumeAuthentication()]);
  assert.ok(result.every(x=>x.status==='rejected'&&x.reason.message==='GOOGLE_SILENT_LOGIN_BLOCKED'));
  assert.equal(t.checks(),1);assert.equal(t.access(),'');
});
test('persistent session restores without prompting Google',async()=>{
  const t=authEnv(false);await t.box.restoreSession();await t.box.resumeAuthentication();
  assert.equal(t.access(),'new');assert.equal(t.checks(),0);
});
function dbHarness(initial){
  const records=new Map(initial.map(x=>[x.id,x])), queue=new Map();
  let scope='a:x';
  const box=vm.createContext({crypto:webcrypto,Error,records,queue,getScope:()=>scope,transaction:async(_db,_stores,_mode,fn)=>{
    let pending=0,value,resolve;const result=new Promise(r=>resolve=r);
    const get=(map,k)=>{const job={};pending++;queueMicrotask(()=>{job.onsuccess({target:{result:map.get(k)}});if(!--pending)resolve(value)});return job};
    const tx={objectStore:n=>{const map=n==='queue'?queue:records;return {get:k=>get(map,k),put:v=>map.set(v.qid||v.id,v)}}};
    fn(tx,v=>{value=v});if(!pending)resolve(value);return result;
  },dataName:()=>scope});
  Object.defineProperty(box,'activeScope',{get:()=>scope});
  vm.runInContext(strip(read('db.js').slice(read('db.js').indexOf('export async function stage('),read('db.js').indexOf('export async function acknowledge('))),box);
  return {box,records,queue,setScope:x=>scope=x};
}
test('local guarded save cannot overwrite a newer record or cross workspace',async()=>{
  const first={id:'id',title:'first',revision:1,updated_at:'one'};
  const newest={...first,revision:2,title:'winner',updated_at:'two'};
  const t=dbHarness([newest]);
  await assert.rejects(t.box.stage('notes',first,'put',{scope:'a:x',base:editorBase(first)}),/EDITOR_CONFLICT/);
  assert.equal(t.records.get('id').title,'winner');assert.equal(t.queue.size,0);
  await assert.rejects(t.box.stage('notes',newest,'put',{scope:'b:x',base:editorBase(newest)}),/ACCOUNT_CHANGED/);
  const result=await t.box.stage('notes',{...newest,title:'mine',updated_at:'three'},'put',{scope:'a:x',base:editorBase(newest)});
  assert.equal(result.title,'mine');assert.equal(t.queue.size,1);
  await assert.rejects(t.box.stage('notes',{...newest,id:'gone'},'put',{scope:'a:x',base:editorBase(newest)}),/EDITOR_CONFLICT/);
});
function appHarness(){
 class Element{
   constructor(){this.children=[];this.attributes=new Map();this.dataset={};this.scrollTop=0;this.value='';this.innerHTML='';this.open=false}
   get classList(){const set=new Set((this.className||'').split(' '));return {contains:k=>set.has(k),toggle:(k,on)=>{if(on)set.add(k);else set.delete(k);this.className=[...set].join(' ')}};}
   setAttribute(k,v){this.attributes.set(k,v)}
   contains(x){return this.children.includes(x)}
   append(x){this.children.push(x)}
   querySelectorAll(){return []}
   replaceChildren(fragment){this.children=fragment?.children||[];}
 }
 const nodes=new Map(),fields=[],meta=new Map(),session=new Map(),actions=[];
 const get=s=>{if(!nodes.has(s))nodes.set(s,new Element());return nodes.get(s);};
 const document={activeElement:null,querySelector:get,querySelectorAll:()=>fields,createDocumentFragment:()=>new Element(),createElement:()=>new Element()};
 const defs={getTaiwanHoliday,TAIWAN_HOLIDAY_OFFICIAL_YEARS,dateKeyInZone,occurrenceAt,zonedParts,fromZoned,validTimezone,agendaGroups,draftKey,editorBase,filterNotes,makeDayIndex,matchesSearch,shiftDay,tagsOf:note=>note.tags||[],normalizeSearch:v=>v.trim().toLowerCase()};
 const box=vm.createContext({...defs,window:{APP_CONFIG:{DEFAULT_TIMEZONE:'Asia/Taipei'}},document,isAuthenticated:()=>false,Date,Error,DOMException,crypto:webcrypto,console,addEventListener:()=>{},cancelAnimationFrame:()=>{},requestAnimationFrame:()=>1,getScope:()=>'a:x',setMeta:async(k,v)=>meta.set(k,v),sessionStorage:{getItem:k=>session.get(k),setItem:(k,v)=>session.set(k,v),removeItem:k=>session.delete(k)},location:{reload:()=>actions.push('reload')}});
 vm.runInContext(strip(read('app.js')).replace(/^boot\(\).*$/m,''),box);
 return {box,document,get,fields,meta,actions,run:s=>vm.runInContext(s,box)};
}
test('selecting within a month preserves day-cell DOM and selected ARIA status',()=>{
  const t=appHarness();t.run("state.year=2026;state.month=11;state.selected='2026-11-29';renderCalendar()");
  const old=t.get('#monthGrid').children;assert.equal(old.length,42);t.document.activeElement=old[3];
  t.run("selectDate('2026-11-28')");
  assert.equal(t.get('#monthGrid').children,old);
  assert.equal(old.find(x=>x.dataset.date==='2026-11-28').attributes.get('aria-pressed'),'true');
  assert.equal(t.get('#selectedDateLabel').textContent,'11/28 星期六');
});
test('raw drafts preserve incomplete fields and separate new and existing records',async()=>{
  const t=appHarness();t.fields.push({id:'fStartDate',type:'date',value:''},{id:'fTitle',type:'text',value:'未完成草稿'});
  t.run("state.editing={kind:'events',scope:'a:x',dirty:true,existing:true,key:draftKey('events','record'),base:'initial',timezone:'Asia/Taipei'}");
  await t.box.persistDraft();const value=t.meta.get(draftKey('events','record'));
  assert.equal(value.fields[0][1],'');assert.equal(value.fields[1][1],'未完成草稿');
  assert.ok(!t.meta.has(draftKey('events')));assert.notEqual(draftKey('events','record'),draftKey('notes','record'));
});
test('background worker change waits for editing and download-bearing dialog to close',()=>{
  const t=appHarness();t.get('#quickDialog').open=true;
  t.run("reloadPending=true;activateReadyUpdate()");
  assert.equal(t.actions.length,0);
  t.get('#quickDialog').open=false;t.run("state.editing={};activateReadyUpdate()");
  assert.equal(t.actions.length,0);
  t.run("state.editing=null;activateReadyUpdate();activateReadyUpdate()");
  assert.deepEqual(t.actions,['reload']);
});
test('offline manifest precaches all 20 correct files and rejects a modified resource',async()=>{
 const version=JSON.parse(read('version.json'));
 assert.equal(version.build,303);assert.equal(version.version,'V3_3');assert.equal(Object.keys(version.assets).length,20);
 for(const [path,hash] of Object.entries(version.assets)){
   const bytes=readFileSync(new URL(path==='./'?'./index.html':path,import.meta.url));assert.equal(createHash('sha256').update(bytes).digest('hex'),hash);
 }
 const hooks={},writes=[];let broken=false;
 const ctx=vm.createContext({self:{registration:{scope:'https://example.invalid/app/'},addEventListener:(event,fn)=>hooks[event]=fn},URL,crypto:webcrypto,Uint8Array,Array,Request:class{constructor(p){this.path=p}},caches:{open:async()=>({put:async p=>writes.push(p)})},fetch:async r=>{
   if(typeof r==='string')return Response.json(version);
   const path=r.path==='./'?'./index.html':r.path;
   return new Response(broken&&path==='./planner-ui.js'?'bad':readFileSync(new URL(path,import.meta.url)));
 }});
 vm.runInContext(read('service-worker.js'),ctx);
 const install=()=>new Promise((resolve,reject)=>hooks.install({waitUntil:p=>p.then(resolve,reject)}));
 await install();assert.deepEqual(writes,Object.keys(version.assets));
 broken=true;await assert.rejects(install(),/Asset version mismatch/);
});

