import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {taskDate,taskTime,createTask,todayRows,submitKey,scheduledTitle,bindFloat} from './floating.js';
const zone='Asia/Taipei',now=new Date('2026-12-31T15:48:27Z');
const item=(raw='聯絡客戶',delay='30')=>createTask(raw,delay,zone,now,'task1');
test('heading uses workspace day, not the selected date or system timezone',()=>{
  assert.equal(taskDate('2026-12-31'),'2026/12/31 (Thur.) 代辦事項');
  assert.equal(taskDate('2027-01-01'),'2027/01/01 (Fri.) 代辦事項');
});
test('one paste preserves the complete body and uses a short, Unicode-safe title',()=>{
  const raw='  交接\n  <文字>  '+ '📂'.repeat(500)+'\n';
  const x=item(raw);
  assert.equal(x.description,raw);assert.ok(x.title.startsWith('待排程｜交接 <文字> 📂'));
  assert.ok(x.title.length<=300 && x.title.isWellFormed());
  assert.deepEqual(x.reminder_minutes,[0]);
  assert.throws(()=>item('\n  '));assert.throws(()=>item('a'.repeat(30001)));
});
test('midnight, selected reminder time and invalid past times',()=>{
  assert.equal(item().start_at,'2026-12-31T16:18:00.000Z');
  assert.equal(item('早點','10').start_at,'2026-12-31T15:58:00.000Z');
  assert.equal(taskTime('23:59',zone,now).toISOString(),'2026-12-31T15:59:00.000Z');
  assert.throws(()=>taskTime('05:00',zone,now));
  assert.throws(()=>taskTime('',zone,now));
});
test('today includes late-night captures exactly once plus regular events and omits unrelated dates',()=>{
  const next=item(),same=item('報告','10');same.id='s';
  const normal={id:'other',title:'開會',start_at:same.start_at};
  const unrelated={...next,id:'future',title:'出差'};
  const all=[same,next,normal,unrelated];
  assert.deepEqual(todayRows(all,[normal,same],'2026-12-31',zone).map(x=>x.id).sort(),['other','s','task1']);
  assert.deepEqual(todayRows(all,[next,unrelated],'2027-01-01',zone).map(x=>x.id).sort(),['future','task1']);
});
test('IME, Shift+Enter and auto-repeat never submit',()=>{
  assert.ok(submitKey({key:'Enter'}));
  for(const flags of [{key:'a'},{keyCode:229},{isComposing:true},{shiftKey:true},{repeat:true}])assert.ok(!submitKey({key:'Enter',...flags}));
});
test('editing the schedule retires only the pending prefix',()=>{
 const e=item();
 assert.equal(scheduledTitle(e,e),e.title);
 assert.equal(scheduledTitle(e,{...e,start_at:'2027-01-01T08:00:00Z'}),'聯絡客戶');
 assert.equal(scheduledTitle(e,{...e,title:'正式標題',all_day:true}),'正式標題');
});
test('pending push points back to the actual calendar record without including pasted body',async()=>{
 const hooks={},messages=[];
 const self={registration:{scope:'https://example.org/app/',showNotification:(title,data)=>messages.push({title,...data})},addEventListener:(name,fn)=>hooks[name]=fn};
 vm.runInNewContext(readFileSync(new URL('service-worker.js',import.meta.url),'utf8'),{self,URL});
 for(const title of [item().title,'一般事項'])hooks.push({waitUntil(){},data:{json:()=>({title,body:'私人內容',url:'?open=event&id=task1',tag:'calendar-event:w:task1'})}});
 assert.match(messages[0].body,/行事曆.*排程/);assert.doesNotMatch(messages[0].body,/私人內容/);
 assert.equal(messages[0].data.url,'?open=event&id=task1');assert.equal(messages[1].body,'私人內容');
});

function floatHarness(usePip=false){
  const nodes=new Map(),storage=new Map(),writes=[],edits=[],ctx={scope:'A',day:'2026-12-31',zone,writable:true,events:[],items:()=>ctx.events,format:()=> '15:45',hint:''};
  const element=()=>({dataset:{},children:[],value:'',hidden:false,focus(){},setAttribute(k,v){this[k]=v},
    append(...xs){this.children.push(...xs)},replaceChildren(f){this.children=f?.children||[]}});
  const get=id=>{if(!nodes.has(id))nodes.set(id,element());return nodes.get(id)};
  const panel=get('Panel');panel.hidden=true;
  function doc(){
    const d={baseURI:'https://example.org/calendar/',head:element(),documentElement:element(),body:{append:p=>p.ownerDocument=d},
      createElement:element,createDocumentFragment:element,querySelector:q=>panel.ownerDocument===d?get(q.slice(6)):null};
    return d;
  }
  const root=doc();panel.ownerDocument=root;
  const child={document:doc(),closed:false,addEventListener(k,fn){this[k]=fn},close(){this.closed=true;this.pagehide()}};
  const host={focus(){},sessionStorage:{setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k)||null,removeItem:k=>storage.delete(k)}};
  if(usePip)host.documentPictureInPicture={requestWindow:async()=>child};
  const config={root,host,context:()=>ctx,commit:async(item,scope)=>{writes.push({item,scope});ctx.events=[item]},refresh:async()=>{},
    edit:item=>edits.push(item),subscription:async()=>({permission:'granted',subscription:{}}),onIdle(){},explain:e=>e.message};
  const api=bindFloat({...config,commit:(...args)=>config.commit(...args)});
  return {api,config,ctx,get,root,child,writes,edits,panel,host,storage};
}
test('PiP moves the panel, refreshes in its own document, follows midnight and returns on close',async()=>{
  const h=floatHarness(true);await h.get('Btn').onclick();
  assert.equal(h.panel.ownerDocument,h.child.document);
  assert.equal(h.get('Date').textContent,taskDate(h.ctx.day));
  h.ctx.day='2027-01-01';h.api.render();assert.equal(h.get('Date').textContent,taskDate(h.ctx.day));
  h.child.close();assert.equal(h.panel.ownerDocument,h.root);assert.equal(h.api.visible,false);
  assert.equal(h.get('Btn')['aria-pressed'],'false');
});
test('blocked PiP falls back; Enter persists once, shows the item and opens that same event',async()=>{
  const h=floatHarness(true);
  h.host.documentPictureInPicture.requestWindow=async()=>{throw new Error('not supported')};
  await h.get('Btn').onclick();assert.equal(h.panel.ownerDocument,h.root);assert.ok(h.api.visible);
  const input=h.get('Input');input.value='需處理\n下一行';input.oninput();assert.ok(h.api.busy);
  await Promise.all([input.onkeydown({key:'Enter',preventDefault(){}}),h.get('Save').onclick()]);
  assert.equal(h.writes.length,1);assert.equal(h.writes[0].item.description,'需處理\n下一行');
  assert.equal(input.value,'');assert.equal(h.storage.size,0);assert.equal(h.api.busy,false);
  const row=h.get('Rows').children[0];assert.equal(row.children[0].textContent,'需處理 下一行');
  h.get('Rows').onclick({target:{closest:()=>row}});assert.equal(h.edits[0].id,h.writes[0].item.id);
  await h.get('Btn').onclick();assert.ok(h.panel.hidden);
});
test('failure keeps text; draft is isolated by workspace; viewer cannot submit',async()=>{
  const h=floatHarness();await h.get('Btn').onclick();
  h.config.commit=async()=>{throw new Error('寫入失敗')};
  const input=h.get('Input');input.value='A專用';input.oninput();
  await h.get('Save').onclick();assert.match(h.get('Status').textContent,/寫入失敗/);assert.equal(input.value,'A專用');
  h.ctx.scope='B';h.api.render();assert.equal(input.value,'');assert.ok(h.panel.hidden);
  await h.get('Btn').onclick();assert.equal(input.value,'');
  h.ctx.scope='A';h.api.render();h.ctx.writable=false;h.ctx.blocked='唯讀';await h.get('Btn').onclick();
  assert.equal(input.value,'A專用');assert.equal(h.get('Save').disabled,true);
  await h.get('Save').onclick();assert.equal(h.get('Status').textContent,'唯讀');
});
