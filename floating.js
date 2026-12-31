import {dateKeyInZone,fromZoned} from './recurrence.js';
import {allDayRange,orderDay} from './planner-ui.js';

// The prefix travels with existing event records, including older clients and backups.
const PENDING='待排程｜';
const waiting=e=>e.title?.startsWith(PENDING);
export const unscheduled=e=>waiting(e)&&!!e.all_day&&!e.reminder_minutes?.length;
const validClock=value=>typeof value==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const validMode=value=>['10','30','60','custom','none'].includes(value);
export function taskDate(day){
  const dow=['Sun.','Mon.','Tue.','Wed.','Thur.','Fri.','Sat.'][new Date(day+'T12:00:00Z').getUTCDay()];
  return day.replaceAll('-','/')+' ('+dow+') 代辦事項';
}
export function taskTime(choice,zone,now){
  if(['10','30','60'].includes(choice))return new Date((Math.floor(now.getTime()/60000)+Number(choice))*60000);
  if(!validClock(choice))throw new Error('請選擇提醒時間。');
  const [year,month,day]=dateKeyInZone(now,zone).split('-').map(Number);
  const [hour,minute]=choice.split(':').map(Number);
  const target=fromZoned({year,month,day,hour,minute},zone);
  if(!target||target<=now)throw new Error('此時間已過或無效。請選今天稍後的時間，或改用「不指定」。');
  return target;
}
export function createTask(raw,choice,zone,now=new Date(),id=crypto.randomUUID()){
  if(!raw.trim())throw new Error('請先輸入代辦事項。');
  if(raw.length>30000)throw new Error('超過 30,000 字元，請分成多筆儲存。');
  const untimed=choice==='none',stamp=now.toISOString();
  let range;
  if(untimed){
    const day=dateKeyInZone(now,zone);
    range=allDayRange(day,day,zone);
  }else{
    const start=taskTime(choice,zone,now);
    range={start_at:start.toISOString(),end_at:new Date(+start+1800000).toISOString()};
  }
  const summary=Array.from(raw.trim().replace(/\s+/gu,' ')).slice(0,120).join('');
  return {id,title:PENDING+summary,description:raw,category:'',location:'',completed:false,
    ...range,reminder_minutes:untimed?[]:[0],repeat_rule:'',all_day:untimed,attachment_meta:[],
    created_at:stamp,updated_at:stamp,deleted_at:null,revision:0};
}
export function scheduledTitle(before,after){
  if(!waiting(before)||!waiting(after)||(unscheduled(before)&&after.all_day))return after.title;
  const changed=!!before.all_day!==!!after.all_day||['start_at','end_at'].some(k=>Date.parse(before[k])!==Date.parse(after[k]));
  return changed?after.title.slice(PENDING.length).trim()||after.title:after.title;
}
export function todayRows(all,dayItems,day,zone){
  const ids=new Set(dayItems.map(e=>e.id));
  // A late capture may have a provisional reminder after midnight.
  const late=all.filter(e=>!ids.has(e.id)&&waiting(e)&&Number.isFinite(Date.parse(e.created_at))&&dateKeyInZone(e.created_at,zone)===day);
  const rows=[...late,...orderDay(dayItems,day,zone)];
  const rank=e=>e.completed?2:waiting(e)?0:1;
  return rows.sort((a,b)=>rank(a)-rank(b)||(rank(a)===0?Date.parse(b.created_at)-Date.parse(a.created_at):0));
}
export const submitKey=e=>e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229&&!e.repeat;

// Keep listeners and the persistence pipeline in the owning calendar tab.
export function bindFloat({root=document,host=window,now=()=>new Date(),context,commit,refresh,edit,subscription,onIdle,explain}){
  const el=id=>root.querySelector('#float'+id);
  const panel=el('Panel'),toggle=el('Btn'),input=el('Input'),list=el('Rows'),save=el('Save');
  const heading=el('Date'),count=el('Count'),miniCount=el('MiniCount'),fold=el('Fold');
  let mini=false,fullSize=null,reopenFull=false;
  const delay=el('Delay'),clock=el('Clock'),status=el('Status');
  let pip=null,busy=false,opening=false,scope=null,day='',lastEvents=null,zone='',lastId='',notice='',noticeId='';
  const message=(text,error=false)=>{status.textContent=text;status.dataset.error=String(error)};
  const storageKey=()=>new URL('./',root.baseURI).href+':floating:'+scope;
  let lastClock='';
  function preferences(){
    try{return JSON.parse(host.localStorage.getItem(storageKey()+':reminder'))||{}}catch{return {}}
  }
  function remember(mode,value){
    if(mode==='custom')lastClock=value;
    else{
      const stored=preferences().clock;
      if(validClock(stored))lastClock=stored;
    }
    try{host.localStorage.setItem(storageKey()+':reminder',JSON.stringify({mode,clock:lastClock}))}catch{}
    clock.value=lastClock;
    clock.hidden=mode!=='custom';
  }
  function draft(){
    if(scope===null)return;
    try{
      if(input.value)host.sessionStorage.setItem(storageKey(),JSON.stringify([input.value,delay.value,clock.value]));
      else host.sessionStorage.removeItem(storageKey());
    }catch{}
  }
  function restore(next){
    if(scope===next&&(input.value||busy))return;
    scope=next;lastEvents=null;lastId='';notice='';noticeId='';input.value='';delay.value='30';clock.value='';
    const prefs=preferences();
    lastClock=validClock(prefs.clock)?prefs.clock:'';
    clock.value=lastClock;
    if(validMode(prefs.mode))delay.value=prefs.mode;
    try{
      const saved=JSON.parse(host.sessionStorage.getItem(storageKey()));
      if(Array.isArray(saved)&&typeof saved[0]==='string'&&validMode(saved[1])){
        input.value=saved[0];delay.value=saved[1];
        if(validClock(saved[2]))clock.value=saved[2];
        else if(delay.value==='custom'&&saved[2]==='')clock.value='';
      }
    }catch{}
    clock.hidden=delay.value!=='custom';
  }
  function setMini(value){
    mini=value;
    panel.dataset.mini=String(mini);
    fold.title=mini?'展開代辦小窗':'縮小代辦小窗';
    fold.setAttribute('aria-label',fold.title);
    fold.setAttribute('aria-expanded',String(!mini));
  }
  fold.onclick=()=>{
    if(panel.hidden)return;
    if(!mini)draft();
    setMini(!mini);
    panel.scrollTop=0;
    if(pip&&!pip.closed){
      // Resize directly in the click handler, accounting for the browser frame.
      const w=pip.outerWidth||382,h=pip.outerHeight||510;
      if(mini)fullSize=[w,h];
      const frameW=Math.max(0,w-(pip.innerWidth||w)),frameH=Math.max(0,h-(pip.innerHeight||h));
      const size=mini?[Math.min(w,304+frameW),Math.min(h,62+frameH)]:fullSize;
      try{pip.resizeTo(...size)}catch{/* The in-window compact bar still works. */}
    }
    if(!mini&&!input.readOnly)input.focus({preventScroll:true});
  };
  function close(){
    draft();
    if(pip)reopenFull=mini;
    setMini(false);
    panel.hidden=true;toggle.setAttribute('aria-pressed','false');
    const child=pip;pip=null;
    if(panel.ownerDocument!==root)root.body.append(panel);
    if(child&&!child.closed)child.close();
    onIdle();
  }
  function syncStyle(){
    if(!pip)return;
    const data=root.documentElement.dataset;
    Object.assign(pip.document.documentElement.dataset,{theme:data.theme,uiStyle:data.uiStyle});
  }
  function render(){
    if(panel.hidden)return;
    const ctx=context();
    if(ctx.scope!==scope){close();restore(ctx.scope);list.replaceChildren();return}
    syncStyle();
    input.readOnly=busy||!ctx.writable;
    save.disabled=delay.disabled=clock.disabled=input.readOnly;
    if(noticeId&&!busy&&(day!==ctx.day||!ctx.events.some(e=>e.id===noticeId&&waiting(e)&&!e.completed))){
      notice='';noticeId='';
    }
    if(!ctx.writable)message(ctx.blocked);
    else if(status.dataset.error!=='true')message(notice||(delay.value==='none'?'先存為今日待排程，不提醒。點項目可補時間。':'點上方項目可回行事曆排程。'+ctx.hint));
    if(day===ctx.day&&lastEvents===ctx.events&&zone===ctx.zone)return;
    day=ctx.day;lastEvents=ctx.events;zone=ctx.zone;
    heading.textContent=taskDate(day);
    const items=todayRows(ctx.events,ctx.items(),day,zone);
    const pending=items.filter(e=>!e.completed).length;
    count.textContent=pending+' 未完成 / '+items.length+' 筆';
    miniCount.textContent=pending+' 筆未完成';
    const doc=panel.ownerDocument,fragment=doc.createDocumentFragment();
    if(!items.length){
      const p=doc.createElement('p');p.textContent='今天還沒有紀錄';fragment.append(p);
    }
    for(const e of items){
      const btn=doc.createElement('button'),label=doc.createElement('span'),time=doc.createElement('small');
      btn.type='button';btn.dataset.id=e.id;btn.title=e.title+' · 點選編輯排程';
      btn.className=e.completed?'done':waiting(e)?'pending':'';
      label.textContent=waiting(e)?e.title.slice(PENDING.length):e.title;
      const date=dateKeyInZone(e.start_at,zone);
      const stamp=e.all_day?'全天':!e.repeat_rule&&date<day?'跨日':(!e.repeat_rule&&date>day?'明天 ':'')+ctx.format(e.start_at);
      time.textContent=unscheduled(e)?(e.completed?'✓ ':'')+'未指定':(e.completed?'✓ ':waiting(e)?'待排 ':'')+stamp;
      btn.append(label,time);fragment.append(btn);
    }
    list.replaceChildren(fragment);
    if(lastId!==items[0]?.id){lastId=items[0]?.id;list.scrollTop=0}
  }

  async function open(){
    if(opening)return;
    if(!panel.hidden){close();return}
    opening=true;
    const initial=context().scope;
    try{
      if(host.documentPictureInPicture?.requestWindow){
        try{
          const child=await host.documentPictureInPicture.requestWindow({width:382,height:510,preferInitialWindowPlacement:reopenFull});
          if(initial!==context().scope){child.close();return}
          pip=child;
          const doc=child.document,link=doc.createElement('link');
          doc.documentElement.lang='zh-Hant';doc.title='代辦事項';doc.body.className='float-window';
          link.rel='stylesheet';link.href=new URL('./style.css',root.baseURI).href;doc.head.append(link);
          child.addEventListener('pagehide',()=>{if(child===pip)close()},{once:true});
          doc.body.append(panel);
        }catch{
          if(pip)close();
        }
      }
      restore(context().scope);
      panel.hidden=false;toggle.setAttribute('aria-pressed','true');
      lastEvents=null;status.dataset.error='false';render();
      if(!input.readOnly)input.focus();
    }finally{opening=false}
  }
  async function submit(){
    if(busy||mini||panel.hidden)return;
    const ctx=context();
    if(scope!==ctx.scope||!ctx.writable){render();return}
    let item;
    const mode=delay.value,value=clock.value;
    try{item=createTask(input.value,mode==='custom'?value:mode,ctx.zone,now())}
    catch(e){message(e.message,true);return}
    busy=true;render();
    try{
      await commit(item,ctx.scope);
      if(scope===ctx.scope&&context().scope===ctx.scope){
        input.value='';draft();remember(mode,value);
        const when=(dateKeyInZone(item.start_at,ctx.zone)!==ctx.day?'明天 ':'')+ctx.format(item.start_at);
        noticeId=item.id;notice=mode==='none'?'已存入今日行事曆，不提醒。請點項目補上時間。':'已存入行事曆，暫定 '+when+' 提醒。請點項目編輯排程。'+ctx.hint;
        message(notice);
        if(mode!=='none')subscription().then(info=>{
          if(scope===ctx.scope&&noticeId===item.id&&notice&&(!info.subscription||info.permission!=='granted')&&!ctx.hint){
            notice+='此裝置請先在設定啟用通知。';if(status.dataset.error!=='true')message(notice);
          }
        }).catch(()=>{});
      }
      try{await refresh(ctx.scope)}
      catch{if(scope===ctx.scope)message('已存入本機，清單更新失敗，請重新同步。',true)}
    }catch(error){
      if(scope===ctx.scope)message('未儲存：'+explain(error),true);
    }finally{
      busy=false;render();
      if(!panel.hidden&&!mini&&!input.readOnly)input.focus();
      onIdle();
    }
  }
  list.onclick=event=>{
    const id=event.target.closest('button[data-id]')?.dataset.id,ctx=context();
    if(!id||busy||scope!==ctx.scope)return;
    const item=ctx.events.find(e=>e.id===id);
    if(!item){lastEvents=null;render();return}
    if(ctx.dialog){message('請先完成主視窗中的操作。',true);host.focus();return}
    status.dataset.error='false';host.focus();edit(item);
  };
  toggle.onclick=open;el('Close').onclick=close;save.onclick=submit;
  function changed(){draft();notice='';noticeId='';status.dataset.error='false';render()}
  delay.onchange=()=>{
    clock.hidden=delay.value!=='custom';
    if(!clock.hidden){if(!clock.value)clock.value=lastClock;clock.focus()}
    changed();
  };
  clock.oninput=input.oninput=changed;
  input.onkeydown=e=>{
    if(submitKey(e)){e.preventDefault();return submit()}
    if(e.key==='Enter'&&e.repeat&&!e.isComposing&&!e.shiftKey)e.preventDefault();
  };
  panel.onkeydown=e=>{if(e.key==='Escape'&&!e.isComposing){e.preventDefault();close();toggle.focus()}};
  return {render,close,syncStyle,get visible(){return !panel.hidden},get busy(){return busy||opening||(!panel.hidden&&!!input.value)}};
}
