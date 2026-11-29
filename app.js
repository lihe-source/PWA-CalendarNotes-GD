import {initializeStore,setScope,getScope,all,getMeta,setMeta,listQueue,applyRemote,replaceSnapshot,readLegacy,migrateLegacy,acknowledge,guestRecords} from './db.js';
import {api,saveRemote,deleteRemote,flushQueue} from './api.js';
import {restoreSession,resumeAuthentication,getAuthState,isAuthenticated,refreshAccess,prepareLogin,login,logout,getAuthConfig} from './auth.js';
import {extractFolderId,ensureAppFolders,getOrCreateItemFolder,uploadFile,uploadJson,listLatestBackups,downloadJson,downloadAttachment} from './google-drive.js';
import {enablePush,subscriptionState,disconnectPush,testPush} from './push.js';
import {getTaiwanHoliday,TAIWAN_HOLIDAY_OFFICIAL_YEARS} from './holidays.js';
import {zonedParts,dateKeyInZone,fromZoned,validTimezone} from './recurrence.js';
import {agendaGroups,draftKey,editorBase,filterNotes,makeDayIndex,matchesSearch,normalizeSearch,shiftDay,tagsOf} from './planner-ui.js';
const cfg=window.APP_CONFIG,$=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const state={events:[],notes:[],profile:null,workspace:null,members:[],view:'calendar',filter:'all',selected:'',year:0,month:0,timezone:cfg.DEFAULT_TIMEZONE,driveRoot:'',folders:null,categories:['工作','會議','生活'],editing:null,saving:false,restoring:false,backingUp:false,syncing:false,lastSync:null,authReady:false,authBusy:false};
let connectionPromise=null,syncPromise=null,toastTimer,legacy=null,uploadController=null,pendingRestore=null,registration=null,updatePromise=null,waitingVersion='',draftTimer,lastMembersAt=0;
let attachmentDownload=null,deferredConnection=false,reloadPending=false;
const icon=name=>`<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const connected=isAuthenticated;
const canEdit=()=>!state.restoring&&!state.saving&&!state.switching&&state.workspace?.role!=='viewer';
const task=fn=>Promise.resolve().then(fn).catch(e=>{console.error(e);toast(friendly(e))});
let formatZone='',formatCache=new Map();
function formatStamp(iso,mode){
  if(iso==null||!Number.isFinite(new Date(iso).getTime()))return '—';
  if(formatZone!==state.timezone){formatZone=state.timezone;formatCache.clear()}
  if(!formatCache.has(mode))formatCache.set(mode,new Intl.DateTimeFormat('zh-TW',{timeZone:formatZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23',...(mode?{month:'numeric',day:'numeric',...(mode===2?{year:'numeric'}:{})}:{})}));
  return formatCache.get(mode).format(new Date(iso));
}
const formatTime=iso=>formatStamp(iso,0);
const formatDateTime=(iso,year=false)=>formatStamp(iso,year?2:1);
const today=()=>dateKeyInZone(new Date(),state.timezone);
const dateKey=(y,m,d)=>`${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
const bytes=n=>Number(n)>1048576?`${(n/1048576).toFixed(1)} MB`:`${Math.ceil(Number(n||0)/1024)} KB`;
function friendly(e){const m=e?.message||String(e);return {EDITOR_CONFLICT:'這筆資料或時區已更新，未覆蓋原資料。請保留需要的內容，關閉並重新開啟最新版本。',GOOGLE_LOGIN_REQUIRED:'Google 授權需要更新，請在設定頁重新登入；本機資料已保留。',UNAUTHORIZED:'Google 授權已到期，請重新登入。',WORKSPACE_REQUIRED:'請先加入共享工作區。',READ_ONLY_MEMBER:'目前帳號為唯讀，無法修改資料。',ACCOUNT_CHANGED:'帳號已切換，已停止上一個帳號的同步。',RESTORE_CONFLICT:'其他成員剛更新資料，還原已中止。請重新預覽備份。',WORKSPACE_FOLDER_MISMATCH:'備份或資料夾屬於另一個共享工作區。',DRIVE_ACCESS_REVOKED:'共用資料夾權限已移除。',SERVER_ERROR:'伺服器未能完成操作。若剛升級，請先完成資料庫升級及 Worker 部署。',INVALID_TIMEZONE:'請輸入有效時區，例如 Asia/Taipei。',GOOGLE_OFFLINE_ACCESS_REQUIRED:'Google 尚未提供持續登入權限，請重新授權一次。',PERSISTENT_AUTH_NOT_CONFIGURED:'自動登入尚未完成伺服器設定。'}[m]||(e?.name==='TimeoutError'?'連線逾時；本機內容已保留，稍後可重試。':e?.name==='AbortError'?'操作已取消；已儲存的文字仍保留。':m);}
function toast(message){if($('#editorDialog').open){const el=$('#editorStatus');el.hidden=false;el.textContent=message;return}const el=$('#toast');el.textContent=message;el.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),5000)}
function status(message){$('#statusLine').textContent=message}
async function loadLocal(){[state.events,state.notes]=await Promise.all([all('events'),all('notes')]);state.events=state.events.filter(x=>!x.deleted_at);state.notes=state.notes.filter(x=>!x.deleted_at);state.lastSync=await getMeta('lastSyncAt',null);state.categories=await getMeta('categories',['工作','會議','生活']);state.timezone=await getMeta('timezone',cfg.DEFAULT_TIMEZONE);$('#timezoneInput').value=state.timezone;}
function renderAll(){if(state.view==='calendar'){renderCalendar();renderDay()}else if(state.view==='notes')renderNotes();renderSettings();}
let renderSig='';
const setHtml=(el,html)=>{if(el._html===html)return;el._html=html;el.innerHTML=html};
function dataSig(){return JSON.stringify([state.events.map(e=>[e.id,e.revision,e.updated_at,e.completed]),state.notes.map(n=>[n.id,n.revision,n.updated_at,n.completed,n.pinned]),state.categories,state.timezone,state.workspace?.role,state.members.length])}
function renderIfChanged(){const sig=dataSig();if(sig!==renderSig){renderSig=sig;renderAll()}else renderSettings()}
async function boot(){
  await initializeStore();legacy=await readLegacy();state.profile=await restoreSession(legacy);
  if(!state.profile)await setScope();
  else if(getScope()==='guest'){
    const root=await getMeta('lastDriveRoot',legacy?.meta.driveRoot||'');await setScope(state.profile.sub,root);await migrateLegacy(legacy,state.profile,root);
  }
  await loadLocal();state.driveRoot=await getMeta('lastDriveRoot',legacy?.meta.driveRoot||'');$('#driveFolderInput').value=state.driveRoot;
  const theme=localStorage.getItem('calendarNotesTheme')||legacy?.meta.theme||'dark';applyTheme(theme);
  const oldStyle=localStorage.getItem('calendarNotesUiStyle');applyStyle(localStorage.getItem('calendarNotesUiStyleV2')||(oldStyle&&oldStyle!=='cartoon-lime'?oldStyle:'mint'));
  state.selected=today();activeDay=state.selected;const [y,m]=state.selected.split('-').map(Number);state.year=y;state.month=m;
  $('#currentVersion').textContent=cfg.VERSION;$('#headerVersion').textContent=cfg.VERSION;
  try{const seen=localStorage.getItem('calendarNotesSeenVersion');pendingNotice=!!seen&&seen!==cfg.VERSION;localStorage.setItem('calendarNotesSeenVersion',cfg.VERSION)}catch{}
  bindUi();renderAll();updateQueueStatus();setupViewport();
  registerWorker().catch(e=>{$('#updateStatus').textContent=friendly(e)}).finally(()=>checkUpdate(true));
  prepareLogin().then(()=>{state.authReady=true;renderSettings();if(state.profile&&!connected())task(()=>resumeAutomaticLogin())}).catch(()=>{state.authReady=true;renderSettings()});
  if(state.profile&&connected()&&navigator.onLine)task(()=>resumeAutomaticLogin());
  else status(state.profile?'本機資料已載入；連線後自動同步':'本機模式 · 登入後可同步');
  setInterval(()=>{if(document.visibilityState==='visible'&&connected()&&navigator.onLine&&!state.restoring)task(()=>syncAll(false))},cfg.AUTO_SYNC_INTERVAL_MS);
  addEventListener('online',()=>{status('已連線，準備同步…');task(()=>prepareLogin().finally(()=>{state.authReady=true;renderSettings()}));if(state.profile)task(()=>resumeAutomaticLogin());task(()=>checkUpdate(true))});
  setInterval(()=>{if(document.visibilityState==='visible'&&navigator.onLine)task(()=>checkUpdate(true))},30*60*1000);
  addEventListener('offline',()=>status('離線模式 · 修改保留在此裝置'));
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){if(state.selected&&activeDay!==today())selectToday();task(()=>checkUpdate(true));if(state.profile&&navigator.onLine)task(()=>resumeAutomaticLogin())}});
  addEventListener('beforeunload',e=>{if(state.saving||state.restoring){e.preventDefault();e.returnValue=''}});
  openDeepLink(location.href);
}
function bindUi(){
  $$('.nav-btn[data-view]').forEach(b=>b.onclick=()=>showView(b.dataset.view));
  $('#statusBtn').onclick=()=>showView('settings');$('#syncBtn').onclick=()=>task(()=>syncAll(true));
  $('#prevMonthBtn').onclick=()=>changeMonth(-1);$('#nextMonthBtn').onclick=()=>changeMonth(1);$('#todayBtn').onclick=()=>{ $('#eventSearch').value=''; selectToday() };
  const debounced=(input,fn,list)=>{let timer;input.addEventListener('input',e=>{clearTimeout(timer);if(e.isComposing)return;timer=setTimeout(()=>{list.scrollTop=0;fn()},140)});input.addEventListener('compositionend',()=>{clearTimeout(timer);timer=setTimeout(()=>{list.scrollTop=0;fn()},140)})};
  debounced($('#eventSearch'),renderDay,$('#dayEvents'));debounced($('#noteSearch'),renderNotes,$('#notesList'));
  if(window.ResizeObserver)new ResizeObserver(scheduleFit).observe($('#monthGrid'));document.fonts?.ready.then(scheduleFit);
  $('#agendaMode').onclick=()=>{state.agenda=!state.agenda;$('#eventSearch').value='';$('#dayEvents').scrollTop=0;renderDay()};
  $('#dayEvents').onclick=e=>{const button=e.target.closest('button');if(!button)return;if(button.hasAttribute('data-empty-add'))task(()=>openEditor('events'));else if(button.dataset.openEvent){const item=state.events.find(x=>x.id===button.dataset.openEvent);if(item)task(()=>openEditor('events',item))}};
  const sort=$('#noteSort');try{sort.value=localStorage.getItem('calendarNotesNoteSort')||'recent';if(!sort.value)sort.value='recent'}catch{}
  sort.onchange=()=>{try{localStorage.setItem('calendarNotesNoteSort',sort.value)}catch{}$('#notesList').scrollTop=0;renderNotes()};
  $('#noteCategory').onchange=()=>{$('#notesList').scrollTop=0;renderNotes()};
  $$('.filter').forEach(b=>{b.setAttribute('aria-pressed',String(b.dataset.filter===state.filter));b.onclick=()=>{state.filter=b.dataset.filter;$$('.filter').forEach(x=>{x.classList.toggle('active',x===b);x.setAttribute('aria-pressed',String(x===b))});$('#notesList').scrollTop=0;renderNotes()}});
  $('#notesList').onclick=e=>{
    const button=e.target.closest('[data-note-action]');if(!button)return;
    const id=button.closest('[data-note-id]').dataset.noteId,action=button.dataset.noteAction,scope=getScope();
    const note=state.notes.find(x=>x.id===id);if(!note)return;
    if(action==='open'){task(()=>openEditor('notes',note));return;}
    if(!canEdit()||noteJobs.has(id))return;
    noteJobs.add(id);button.disabled=true;
    task(async()=>{try{
      if(scope!==getScope())return;
      await saveRemote('notes',{...note,[action==='pin'?'pinned':'completed']:action==='pin'?!note.pinned:!note.completed,updated_at:new Date().toISOString()},{scope,base:editorBase(note)});
      await loadLocal();renderAll();await updateQueueStatus();if(connected())task(()=>syncAll(false));
    }finally{noteJobs.delete(id);if(state.view==='notes')renderNotes()}});
  };
  $('#addEventBtn').onclick=()=>task(()=>openEditor('events'));$('#addNoteBtn').onclick=()=>task(()=>openEditor('notes'));
  $('#quickAddBtn').onclick=()=>{if(canEdit())$('#quickDialog').showModal()};$('#quickClose').onclick=()=>$('#quickDialog').close();$('#quickDialog').addEventListener('close',activateReadyUpdate);
  $('#quickEvent').onclick=()=>{$('#quickDialog').close();task(()=>openEditor('events'))};$('#quickNote').onclick=()=>{$('#quickDialog').close();task(()=>openEditor('notes'))};
  $('#editorForm').onsubmit=e=>{e.preventDefault();task(saveEditor)};$('#editorCloseBtn').onclick=()=>task(closeEditor);$('#editorCancelBtn').onclick=()=>task(closeEditor);
  $('#editorDialog').addEventListener('cancel',e=>{e.preventDefault();task(closeEditor)});$('#editorDialog').addEventListener('close',()=>{setupViewport();activateReadyUpdate();if(deferredConnection&&!state.editing&&state.profile){deferredConnection=false;task(()=>resumeAutomaticLogin())}});
  $('#deleteItemBtn').onclick=()=>task(deleteEditor);$('#discardDraftBtn').onclick=()=>task(async()=>{const ed=state.editing;if(state.saving||!ed||ed.scope!==getScope())return;if(!confirm('捨棄這份未完成的草稿？'))return;clearTimeout(draftTimer);await setMeta(ed.key,null);state.editing=null;closeEditorDialog();toast('草稿已捨棄')});$('#cancelUploadBtn').onclick=()=>uploadController?.abort();
  $('#googleLoginBtn').onclick=()=>login(profile=>task(()=>onLogin(profile)),e=>toast(friendly(e)));$('#googleLogoutBtn').onclick=()=>task(signOut);
  $('#verifyDriveBtn').onclick=()=>task(joinFolder);$('#backupBtn').onclick=()=>task(backupNow);$('#restoreBtn').onclick=()=>task(previewCloudRestore);
  $('#exportBtn').onclick=()=>task(()=>downloadBackup(makeBackup(),'calendar-backup'));$('#importBtn').onclick=()=>$('#importFile').click();$('#importFile').onchange=()=>task(async()=>{const file=$('#importFile').files[0];if(!file)return;if(file.size>1500000)throw new Error('備份檔案過大（上限約 1.5 MB）');const data=JSON.parse(await file.text());await previewRestore(data,file.name);$('#importFile').value=''});
  $('#guestImportBtn').onclick=()=>task(importGuest);$('#recoverBtn').onclick=()=>task(recoverRestore);
  $('#restoreCloseBtn').onclick=closeRestore;$('#restoreCancelBtn').onclick=closeRestore;$('#restoreConfirmBtn').onclick=()=>task(confirmRestore);$('#restoreDialog').addEventListener('cancel',e=>{e.preventDefault();closeRestore()});
  $('#enablePushBtn').onclick=()=>task(async()=>{if(!state.workspace)throw new Error('WORKSPACE_REQUIRED');await enablePush();await refreshPush();toast('此裝置已啟用通知')});$('#testPushBtn').onclick=()=>task(async()=>{const r=await testPush();toast(r.sent?'推播服務已接受本裝置的測試通知；請確認系統通知。':r.errors?.join('；')||'此裝置尚未訂閱通知');await refreshPush()});$('#refreshPushBtn').onclick=()=>task(refreshPush);
  $$('.theme-option').forEach(b=>b.onclick=()=>applyTheme(b.dataset.themeChoice));$('#uiStyleSelect').onchange=e=>applyStyle(e.target.value);
  $('#addCategoryBtn').onclick=()=>task(addCategory);$('#newCategory').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();task(addCategory)}};
  $('#timezoneInput').onchange=()=>task(async()=>{const tz=$('#timezoneInput').value.trim();if(!validTimezone(tz))throw new Error('INVALID_TIMEZONE');state.timezone=tz;await setMeta('timezone',tz);await savePreferences();renderAll()});
  $('#checkUpdateBtn').onclick=()=>task(()=>checkUpdate(false));$('#forceUpdateBtn').onclick=()=>task(()=>checkUpdate(false,true));
  const scrollArea=()=>state.view==='notes'?$('#notesList'):state.view==='calendar'?$('#dayEvents'):$('#main');for(const el of [$('#main'),$('#notesList'),$('#dayEvents')])el.onscroll=()=>$('#toTopBtn').classList.toggle('hidden',scrollArea().scrollTop<300);$('#toTopBtn').onclick=()=>scrollArea().scrollTo({top:0,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
  let touch=null;$('#monthGrid').addEventListener('touchstart',e=>{if(e.touches.length===1)touch={x:e.touches[0].clientX,y:e.touches[0].clientY}},{passive:true});$('#monthGrid').addEventListener('touchend',e=>{if(!touch)return;const dx=e.changedTouches[0].clientX-touch.x,dy=e.changedTouches[0].clientY-touch.y;touch=null;if(Math.abs(dx)>60&&Math.abs(dx)>Math.abs(dy)*1.5)changeMonth(dx<0?1:-1)},{passive:true});
}
function applyTheme(theme){const value=theme==='light'?'light':'dark';document.documentElement.dataset.theme=value;localStorage.setItem('calendarNotesTheme',value);document.querySelector('meta[name="theme-color"]').content=value==='light'?'#f3f7f6':'#111a24';$$('.theme-option').forEach(b=>b.classList.toggle('active',b.dataset.themeChoice===value))}
function applyStyle(style){if(![...$('#uiStyleSelect').options].some(o=>o.value===style))style='mint';document.documentElement.dataset.uiStyle=style;$('#uiStyleSelect').value=style;localStorage.setItem('calendarNotesUiStyleV2',style)}
function showView(name){if(!['calendar','notes','settings'].includes(name))return;state.view=name;document.body.dataset.view=name;$$('.view').forEach(x=>x.classList.toggle('active',x.id===name+'View'));$$('.nav-btn[data-view]').forEach(x=>{x.classList.toggle('active',x.dataset.view===name);if(x.dataset.view===name)x.setAttribute('aria-current','page');else x.removeAttribute('aria-current')});renderAll();$('#main').scrollTop=0;$('#toTopBtn').classList.add('hidden');if(name==='settings')task(refreshPush);if(name==='calendar')scheduleFit()}
function changeMonth(delta){const d=new Date(Date.UTC(state.year,state.month-1+delta,1));state.year=d.getUTCFullYear();state.month=d.getUTCMonth()+1;const wanted=Number(state.selected.slice(8));selectDate(dateKey(state.year,state.month,Math.min(wanted,new Date(Date.UTC(state.year,state.month,0)).getUTCDate())))}
function selectDate(key){state.selected=key;$('#dayEvents').scrollTop=0;renderCalendar();renderDay()}
let activeDay='';
function selectToday(){activeDay=today();const [y,m]=activeDay.split('-').map(Number);state.year=y;state.month=m;selectDate(activeDay);}
function isoWeek(d){const t=new Date(d);const n=t.getUTCDay()||7;t.setUTCDate(t.getUTCDate()+4-n);return Math.ceil(((t-Date.UTC(t.getUTCFullYear(),0,1))/86400000+1)/7)}
let indexedEvents,indexZone,dayIndex;
function eventsOn(key){if(indexedEvents!==state.events||indexZone!==state.timezone){indexedEvents=state.events;indexZone=state.timezone;dayIndex=makeDayIndex(state.events,state.timezone)}return dayIndex(key)}
let fitRaf=0;
function scheduleFit(){cancelAnimationFrame(fitRaf);fitRaf=requestAnimationFrame(fitCells)}
// Show only the holiday label / events that fit completely inside each day cell; the rest become a "+N" badge.
function fitCells(){
  const grid=$('#monthGrid');if(!grid||!grid.clientHeight)return;
  for(const cell of grid.children){
    const box=cell.querySelector('.day-content'),badge=cell.querySelector('.day-count');if(!box||!badge)continue;
    const events=[...box.querySelectorAll('.event-dot')],chip=box.querySelector('.holiday-chip'),over=()=>box.scrollHeight>box.clientHeight+1;
    events.forEach(e=>{e.hidden=false});if(chip)chip.hidden=false;cell.classList.remove('compact-holiday');
    let shown=events.length;while(shown>0&&over())events[--shown].hidden=true;
    if(chip&&over()){chip.hidden=true;cell.classList.add('compact-holiday')}
    const more=Number(cell.dataset.total||0)-shown;badge.hidden=more<=0;if(more>0)badge.textContent='+'+more;
  }
}
function renderCalendar(){
  if(!state.year)return;
  const now=today(),grid=$('#monthGrid'),signature=[state.year,state.month,state.timezone,now].join(':');
  if(grid._signature===signature&&grid._events===state.events){
    for(const cell of grid.children){const picked=cell.dataset.date===state.selected;if(cell.classList.contains('selected')!==picked){cell.classList.toggle('selected',picked);cell.setAttribute('aria-pressed',String(picked));}}
    return;
  }
  grid._signature=signature;grid._events=state.events;
  const focus=grid.contains(document.activeElement)?document.activeElement.dataset.date:null;
  $('#monthLabel').textContent=`${state.year} 年 ${state.month} 月`;
  $('#holidayHint').textContent=TAIWAN_HOLIDAY_OFFICIAL_YEARS.includes(state.year)?'假日以綠色標示':'此年份僅顯示固定日期假日';
  const first=new Date(Date.UTC(state.year,state.month-1,1)),start=new Date(first);start.setUTCDate(1-first.getUTCDay());
  const fragment=document.createDocumentFragment(),weeks=document.createDocumentFragment();let focusTarget;
  for(let i=0;i<42;i++){
    const d=new Date(start);d.setUTCDate(start.getUTCDate()+i);
    const key=d.toISOString().slice(0,10),items=eventsOn(key),holiday=getTaiwanHoliday(key),button=document.createElement('button');
    button.type='button';button.dataset.date=key;
    button.className=['day-cell',d.getUTCMonth()+1!==state.month?'muted':'',[0,6].includes(d.getUTCDay())?'weekend':'',key===now?'today':'',key===state.selected?'selected':'',holiday?'holiday':''].filter(Boolean).join(' ');
    button.setAttribute('aria-label',`${key}${holiday?' '+holiday.name:''}，${items.length} 個行程`);button.setAttribute('aria-pressed',String(key===state.selected));
    if(key===now)button.setAttribute('aria-current','date');if(key===focus)focusTarget=button;
    button.innerHTML=`<span class="day-num">${d.getUTCDate()}</span><span class="day-content">${holiday?`<span class="holiday-chip" title="${esc(holiday.name)}">${esc(holiday.name)}</span>`:''}${items.slice(0,6).map(e=>`<span class="event-dot">${e.all_day?'':formatTime(e.start_at)+' '}${esc(e.title)}</span>`).join('')}</span><span class="day-count" hidden></span><span class="mobile-dots">${items.slice(0,3).map(()=>'<i></i>').join('')}</span>`;
    button.dataset.total=items.length;button.onclick=()=>selectDate(key);fragment.append(button);
    if(i%7===0){const marker=new Date(d);marker.setUTCDate(marker.getUTCDate()+4);const week=document.createElement('span');week.className='week-number';week.textContent=isoWeek(marker);weeks.append(week)}
  }
  grid.replaceChildren(fragment);$('#weekNumbers').replaceChildren(weeks);focusTarget?.focus({preventScroll:true});scheduleFit();
}
function dayLabel(key,year=false){
  const [y,m,d]=key.split('-').map(Number);
  return (year?y+'/':'')+m+'/'+d+' 星期'+'日一二三四五六'[new Date(key+'T12:00:00Z').getUTCDay()];
}
function eventRow(e,context=''){
  return `<button type="button" class="list-item${e.completed?' event-done':''}" data-open-event="${esc(e.id)}"><span class="event-time">${e.all_day?'全天':formatTime(e.start_at)}</span><span class="grow"><strong class="item-title">${e.completed?'✓ ':''}${esc(e.title)}</strong><span class="meta item-meta">${esc([context,e.location||e.category,e.repeat_rule?'重複行程':''].filter(Boolean).join(' · '))}</span>${e.description?`<span class="snippet">${esc(e.description.slice(0,100))}</span>`:''}<span class="item-icons">${e.reminder_minutes?.length?icon('bell'):''}${e.attachment_meta?.length?icon('clip')+`<span class="meta">${e.attachment_meta.length}</span>`:''}</span></span></button>`;
}
function renderDay(){
  if(!state.selected)return;
  const q=normalizeSearch($('#eventSearch').value),agenda=!q&&state.agenda;
  const hol=q||agenda?null:getTaiwanHoliday(state.selected),box=$('#dayEvents');
  $('#agendaMode').setAttribute('aria-pressed',String(state.agenda));$('#agendaMode').textContent=state.agenda?'單日清單':'14 天清單';
  $('.calendar-main').classList.toggle('wide-results',Boolean(q||agenda));
  $('#addEventBtn').disabled=!canEdit();
  let title,summary,html;
  if(q){
    const results=state.events.filter(e=>matchesSearch(q,e.title,e.description,e.location,e.category)).sort((a,b)=>Date.parse(a.start_at)-Date.parse(b.start_at));
    title='搜尋行程';summary=`${results.length} 筆符合${results.length>100?' · 顯示前 100 筆':''}`;
    html=results.slice(0,100).map(e=>eventRow(e,formatDateTime(e.start_at,true))).join('');
  }else if(agenda){
    const groups=agendaGroups(state.selected,eventsOn),last=shiftDay(state.selected,13);
    title='未來 14 天';summary=`${dayLabel(state.selected).split(' ')[0]} – ${dayLabel(last).split(' ')[0]} · ${groups.reduce((n,g)=>n+g.events.length,0)} 筆`;
    html=groups.map(g=>`<section class="agenda-group"><h3>${dayLabel(g.day)}${g.day===today()?' · 今天':''}</h3>${g.events.map(e=>eventRow(e)).join('')}</section>`).join('');
  }else{
    const list=[...eventsOn(state.selected)].sort((a,b)=>Number(!!b.all_day)-Number(!!a.all_day)||Date.parse(a.start_at)-Date.parse(b.start_at));
    title=dayLabel(state.selected);summary=`當日事項 ${list.length}${hol?' · '+hol.name:''}`;html=list.map(e=>eventRow(e)).join('');
  }
  $('#selectedDateLabel').textContent=title;$('#daySummary').textContent=summary;
  setHtml(box,html||`<div class="empty-state">${icon('calendar')}${q?'找不到符合的行程':agenda?'這段期間沒有行程':'這天沒有行程'}${!q&&canEdit()?'<button type="button" class="secondary" data-empty-add>新增行程</button>':''}</div>`);
}
const noteJobs=new Set();
function renderNotes(){
  const q=$('#noteSearch').value,select=$('#noteCategory'),category=select.value,sort=$('#noteSort').value;
  const used=[...new Set([...state.categories,...state.notes.map(x=>x.category)].filter(Boolean))];
  setHtml(select,'<option value="">所有分類</option>'+used.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join(''));
  select.value=used.includes(category)?category:'';
  const items=filterNotes(state.notes,{query:q,filter:state.filter,category:select.value,sort});
  $('#notesSummary').textContent=`顯示 ${items.length} / ${state.notes.length} 則 · ${items.filter(n=>n.pinned).length} 則置頂`;
  const box=$('#notesList'), sections=[['置頂',items.filter(n=>n.pinned)],['其他備註',items.filter(n=>!n.pinned)]];
  const html=sections.filter(([,group])=>group.length).map(([label,group])=>
    (label==='置頂'||sections[0][1].length?`<h3 class="notes-group">${label}</h3>`:'')+group.map(n=>
    `<article class="note-card${n.completed?' completed':''}" data-note-id="${esc(n.id)}"><button type="button" class="note-open" data-note-action="open"><strong class="item-title">${esc(n.title)}</strong><span class="snippet">${esc(n.content?.slice(0,180)||'')}</span><span class="tags">${[n.category,...tagsOf(n)].filter(Boolean).slice(0,5).map(t=>`<span class="badge">${esc(t)}</span>`).join('')}</span></button><div class="note-footer"><span class="meta">${n.reminder_at?icon('bell')+' '+formatDateTime(n.reminder_at):formatDateTime(n.updated_at)}${n.attachment_meta?.length?' · 附件 '+n.attachment_meta.length:''}</span><button type="button" data-note-action="pin" class="note-done" aria-label="${n.pinned?'取消置頂':'置頂'}" aria-pressed="${!!n.pinned}">${icon('pin')}</button><button type="button" data-note-action="complete" class="note-done" aria-label="${n.completed?'標記未完成':'標記完成'}" aria-pressed="${!!n.completed}">${n.completed?icon('check'):'○'}</button></div></article>`).join('')).join('');
  setHtml(box,html||`<div class="empty-state">${icon('note')}${state.notes.length?'沒有符合搜尋或篩選的備註':'尚無備註，可點「新增備註」開始記錄'}</div>`);
  for(const card of box.querySelectorAll('[data-note-id]'))for(const button of card.querySelectorAll('button:not(.note-open)'))button.disabled=!canEdit()||noteJobs.has(card.dataset.noteId);
}
function renderSettings(){
  const p=state.profile,auth=getAuthState(),active=connected(),automatic=auth.persistent||auth.phase==='legacy-auto',retrying=auth.phase==='temporarily-unavailable'||auth.phase==='offline';$('#googleIdentityCard').classList.toggle('hidden',!p);$('#googleLoginBtn').classList.toggle('hidden',!!p&&active);$('#googleLogoutBtn').classList.toggle('hidden',!p);$('#googleLoginBtn').textContent=p?'重新授權 Google':'首次連線 Google';
  if(p){$('#googleIdentityName').textContent=p.name||p.email;$('#googleIdentityEmail').textContent=p.email||'';$('#googleIdentityBadge').textContent=state.authBusy?'登入中':retrying?'待重試':active?(automatic?'自動登入':'已連線'):'需授權';$('#googleAvatarFallback').textContent=(p.name||p.email||'G')[0];$('#navAvatar').textContent=(p.name||p.email||'G')[0];$('#navName').textContent=p.name||'Google 使用者'}else{$('#navAvatar').textContent='○';$('#navName').textContent='本機模式'}
  $('#googleStatus').textContent=state.authBusy?'正在背景恢復 Google 登入與共享資料…':retrying?'目前離線或服務暫時無法連線；稍後會自動重試。':p?(active?'帳號已連線，資料會在背景同步。':'授權已失效；本機資料仍保留。'):'首次使用需完成一次 Google 授權。';
  const expiryText=auth.sessionExpiresAt?` · 閒置期限 ${formatDateTime(new Date(auth.sessionExpiresAt))}`:'';
  $('#autoLoginStatus').textContent=auth.persistent?`伺服器自動登入已啟用${expiryText}`:auth.phase==='legacy-auto'?'已透過瀏覽器的 Google 工作階段自動登入，不需要再按重新授權。':!state.authReady?'正在檢查自動登入設定…':auth.serverReady?(p?'正在改用現有 Google 工作階段自動連線。':'自動登入服務已就緒；首次連線後會自動保持登入。'):auth.configAvailable?'已啟用瀏覽器工作階段自動登入；伺服器長效登入設定見 DEPLOY.md。':'暫時無法確認自動登入服務，恢復連線後會重試。';
  $('#workspaceStatus').textContent=state.workspace?`${state.workspace.name||'共享行事曆'} · ${{owner:'擁有者',editor:'可編輯',viewer:'唯讀'}[state.workspace.role]||''} · ${state.members.length||'—'} 位成員`:'登入後可加入共享工作區。';
  setHtml($('#workspaceMembers'),state.members.map(m=>`<div class="workspace-member">${esc(m.name||m.email)}<small>${esc(m.email)} · ${{owner:'擁有者',editor:'編輯者',viewer:'唯讀'}[m.role]||''}</small></div>`).join(''));$('#driveStatus').textContent=state.workspace?'共享資料夾已連線':state.driveRoot?'已記住資料夾，等待連線確認':'';$('#lastSync').textContent=formatDateTime(state.lastSync);
  ['quickAddBtn','addEventBtn','addNoteBtn','saveItemBtn','deleteItemBtn','restoreBtn','addCategoryBtn'].forEach(id=>$('#'+id).disabled=!canEdit());$('#backupBtn').disabled=state.backingUp||state.saving||state.restoring||state.workspace?.role==='viewer';$('#syncBtn').disabled=state.syncing||state.restoring;$('#timezoneInput').disabled=state.workspace?.role==='viewer';renderCategories();
}
function renderCategories(){const box=$('#categoryList');setHtml(box,state.categories.map((c,i)=>`<span class="category-chip">${esc(c)}<button data-category="${i}" aria-label="移除 ${esc(c)} 分類">×</button></span>`).join(''));box.querySelectorAll('button').forEach(b=>{b.disabled=!canEdit();b.onclick=()=>task(async()=>{state.categories.splice(Number(b.dataset.category),1);await setMeta('categories',state.categories);renderCategories();await savePreferences()})})}
async function addCategory(){if(!canEdit())return;const value=$('#newCategory').value.trim();if(!value)return;if(state.categories.includes(value)){toast('此分類已存在');return}state.categories.push(value.slice(0,40));$('#newCategory').value='';await setMeta('categories',state.categories);renderCategories();await savePreferences()}
async function savePreferences(){await setMeta('preferencesPending',true);if(connected()&&state.workspace){await api('/api/settings',{method:'PUT',body:JSON.stringify({timezone:state.timezone,categories:state.categories})});await setMeta('preferencesPending',false);toast('設定已同步')}else await setMeta('preferencesPending',true)}
async function updateQueueStatus(){const q=await listQueue();$('#queueCount').textContent=q.length;const box=$('#queueErrors');box.replaceChildren();for(const op of q.filter(x=>x.error).slice(0,5)){const p=document.createElement('p');p.textContent=`${op.item.title}：${friendly(new Error(op.error))}`;box.append(p);if(op.server){const keep=document.createElement('button');keep.textContent='保留雲端版本';keep.className='secondary';keep.onclick=()=>task(async()=>{await acknowledge(op,op.server);await loadLocal();renderAll();updateQueueStatus()});box.append(keep)}}return q.length;}
function timeOptions(max,value){return Array.from({length:max+1},(_,i)=>`<option value="${i}"${i===value?' selected':''}>${String(i).padStart(2,'0')}</option>`).join('')}
function dateTimeHtml(prefix,label,value,optional=false){const p=value?zonedParts(value,state.timezone):null;return `<section class="dt24-block"><div class="dt24-title">${label}<span class="format-24h">24 小時制</span></div><div class="dt24-date-field"><label for="${prefix}Date" class="dt24-label">日期${optional?'（可留空）':''}</label><input id="${prefix}Date" type="date" value="${p?dateKey(p.year,p.month,p.day):''}" ${optional?'':'required'}></div><div class="dt24-time-row"><div class="dt24-time-field"><label for="${prefix}Hour" class="dt24-label">時</label><select id="${prefix}Hour" aria-label="${label} 小時">${timeOptions(23,p?.hour??9)}</select></div><span class="dt24-colon">:</span><div class="dt24-time-field"><label for="${prefix}Minute" class="dt24-label">分</label><select id="${prefix}Minute" aria-label="${label} 分鐘">${timeOptions(59,p?.minute??0)}</select></div></div></section>`}
function readDateTime(prefix,optional=false){const value=$('#'+prefix+'Date').value;if(!value&&optional)return null;if(!/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error('請設定有效日期');const [year,month,day]=value.split('-').map(Number);const d=fromZoned({year,month,day,hour:Number($('#'+prefix+'Hour').value),minute:Number($('#'+prefix+'Minute').value),second:0},state.timezone);if(!d)throw new Error('此時間在指定時區不存在，請調整日期或時間');return d.toISOString()}
function setDateTime(prefix,value){const p=zonedParts(value,state.timezone);$('#'+prefix+'Date').value=dateKey(p.year,p.month,p.day);$('#'+prefix+'Hour').value=p.hour;$('#'+prefix+'Minute').value=p.minute;}
function categoryHtml(value=''){return `<label for="fCategory">分類</label><div class="input-action"><input id="fCategory" list="categoryOptions" value="${esc(value)}" maxlength="40" placeholder="搜尋或輸入分類"><button id="editorNewCategory" type="button" class="secondary" aria-label="加入分類">＋</button></div><datalist id="categoryOptions">${state.categories.map(c=>`<option value="${esc(c)}"></option>`).join('')}</datalist>`}
function attachmentRows(items){return items.map((a,i)=>`<div class="attachment">${icon('clip')}<div class="attachment-body"><button class="attachment-download" type="button" data-attachment-index="${i}" aria-label="下載 ${esc(a.name||'附件')}">${esc(a.name||'附件')}</button><p class="attachment-status hint" role="status"></p></div><span class="meta">${bytes(a.size)}</span></div>`).join('')}
function attachmentsHtml(items){return `<div class="attachment-list" id="editorAttachments">${attachmentRows(items)}</div><label for="fFiles">新增照片／附件</label><input class="upload-input" id="fFiles" type="file" multiple accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip"><p class="hint">點附件名稱可直接下載。上傳會先儲存文字；附件需登入並連線。</p>`}
async function saveAttachmentDownload(button){
  const editor=state.editing,scope=getScope(),account=state.profile?.sub;
  const item=editor?.item.attachment_meta?.[Number(button.dataset.attachmentIndex)];
  if(!item)return;
  const message=button.parentElement.querySelector('.attachment-status');
  if(attachmentDownload){if(attachmentDownload.button!==button)message.textContent='另一個附件正在下載，請稍候。';return;}
  if(!navigator.onLine){message.textContent='目前離線，請連線後再下載。';return;}
  const controller=new AbortController();
  const job={button,controller};attachmentDownload=job;
  button.setAttribute('aria-disabled','true');button.setAttribute('aria-busy','true');message.textContent='正在從 Google Drive 下載…';
  const check=()=>{if(state.editing!==editor||getScope()!==scope||state.profile?.sub!==account||!button.isConnected)throw new DOMException('已取消下載','AbortError');};
  try{
    const {blob,name,extension}=await downloadAttachment(item.id,{signal:controller.signal,check});check();
    let filename=String(name||item.name||'附件').replace(/[\/\\\u0000-\u001F\u007F]/g,'_').trim();
    if(!filename||filename==='.'||filename==='..')filename='附件';
    if(extension&&!filename.toLowerCase().endsWith(extension))filename+=extension;
    const url=URL.createObjectURL(new Blob([blob],{type:'application/octet-stream'}));
    const link=document.createElement('a');link.href=url;link.download=filename;link.hidden=true;
    button.closest('dialog').append(link);link.click();link.remove();
    // Safari may read the object URL after click dispatch; do not revoke it immediately.
    setTimeout(()=>URL.revokeObjectURL(url),60000);
    message.textContent='已交給瀏覽器儲存。';
  }catch(e){
    if(e.name==='AbortError')return;
    message.textContent=e.status===403?'無法下載：沒有下載權限，或 Google Drive 限制此檔案。':
      e.status===404?'找不到附件，或目前帳號無法存取。':
      e.status===401||e.message==='GOOGLE_LOGIN_REQUIRED'?'Google 授權已失效，請在設定重新登入後再試。':
      e.name==='TimeoutError'?'附件下載逾時，請確認網路後再試。':
      e instanceof TypeError?'無法連線到 Google Drive，請確認網路或公司網路限制後再試。':
      e.status?'Google Drive 暫時無法下載此附件，請稍後再試。':friendly(e);
  }finally{
    if(attachmentDownload===job)attachmentDownload=null;
    button.removeAttribute('aria-disabled');button.removeAttribute('aria-busy');
  }
}
async function openEditor(kind,item=null){
  if(state.restoring||state.saving||state.editing||state.switching)return;
  const scope=getScope(),key=draftKey(kind,item?.id),base=item?editorBase(item):null,timezone=state.timezone;
  let draft=await getMeta(key,null);
  if(state.editing||state.restoring||state.switching||scope!==getScope())return;
  const storedId=draft?.seed?.id||draft?.id;
  if(!item&&storedId&&state[kind].some(x=>x.id===storedId))draft=null;
  const raw=draft?.draftSchema===1?draft:null,restored=!!draft;
  if(!item&&draft)item=raw?.seed||draft;
  const now=zonedParts(new Date(),state.timezone),[year,month,day]=state.selected.split('-').map(Number);const start=fromZoned({year,month,day,hour:now.hour,minute:now.minute,second:0},state.timezone)||new Date();
  const value=item?structuredClone(item):{id:crypto.randomUUID(),title:'',start_at:start.toISOString(),end_at:new Date(start.getTime()+3600000).toISOString(),reminder_minutes:[0],attachment_meta:[],created_at:new Date().toISOString(),revision:0};
  const stale=!!raw&&(raw.base!==base||raw.timezone!==timezone);
  state.editing={kind,item:value,existing:base!==null,dirty:false,key,scope,base,timezone,stale};
  $('#editorStatus').hidden=true;$('#editorStatus').textContent='';
  $('#editorTitle').textContent=(state.editing.existing?'編輯':'新增')+(kind==='events'?'行程':'備註');$('#saveItemBtn').textContent=kind==='events'?'儲存行程':'儲存備註';$('#deleteItemBtn').classList.toggle('hidden',!state.editing.existing);$('#discardDraftBtn').classList.toggle('hidden',!restored);
  let content=`<label for="fTitle">標題</label><input id="fTitle" maxlength="300" required value="${esc(value.title)}" placeholder="${kind==='events'?'行程名稱':'備註標題'}">`;
  if(kind==='events')content+=`<div class="check-row"><label><input id="fAllDay" type="checkbox" ${value.all_day?'checked':''}>全天</label><label><input id="fCompleted" type="checkbox" ${value.completed?'checked':''}>已完成</label></div>${dateTimeHtml('fStart','開始',value.start_at)}${dateTimeHtml('fEnd','結束',value.all_day&&value.end_at?new Date(Date.parse(value.end_at)-1).toISOString():(value.end_at||new Date(Date.parse(value.start_at)+3600000).toISOString()))}${categoryHtml(value.category)}<label>提醒</label><div class="check-row">${[[0,'準時'],[10,'10 分鐘前'],[60,'1 小時前'],[1440,'1 天前'],[10080,'1 週前']].map(([n,t])=>`<label><input type="checkbox" name="reminder" value="${n}" ${(value.reminder_minutes||[]).includes(n)?'checked':''}>${t}</label>`).join('')}</div><details class="editor-section" ${value.repeat_rule||value.location||value.description?'open':''}><summary>更多選項</summary><label for="fRepeat">重複</label><select id="fRepeat"><option value="">不重複</option><option value="daily">每天</option><option value="weekly">每週</option><option value="monthly">每月</option><option value="yearly">每年</option></select><label for="fLocation">地點</label><input id="fLocation" maxlength="500" value="${esc(value.location)}"><label for="fDescription">說明</label><textarea id="fDescription" maxlength="30000">${esc(value.description)}</textarea></details>`;
  else content+=`<label for="fContent">內容</label><textarea id="fContent" maxlength="60000" rows="6">${esc(value.content)}</textarea>${categoryHtml(value.category)}<label for="fTags">標籤（以逗號分隔）</label><input id="fTags" value="${esc((value.tags||[]).join(', '))}"><div class="check-row"><label><input id="fPinned" type="checkbox" ${value.pinned?'checked':''}>置頂</label><label><input id="fCompleted" type="checkbox" ${value.completed?'checked':''}>已完成</label></div>${dateTimeHtml('fReminderAt','提醒時間',value.reminder_at,true)}`;
  $('#editorFields').innerHTML=content+attachmentsHtml(value.attachment_meta||[]);$('#uploadPanel').classList.add('hidden');
  $('#editorAttachments').onclick=e=>{const button=e.target.closest('button[data-attachment-index]');if(button)task(()=>saveAttachmentDownload(button))};
  $('#editorNewCategory').onclick=()=>task(async()=>{const c=$('#fCategory').value.trim();if(!c)return;if(!state.categories.includes(c)){state.categories.push(c);await setMeta('categories',state.categories);renderCategories();await savePreferences();$('#categoryOptions').innerHTML=state.categories.map(c=>`<option value="${esc(c)}"></option>`).join('');toast('已加入分類')}});
  if(kind==='events'){
    $('#fRepeat').value=value.repeat_rule||'';let autoEnd=!state.editing.existing;
    for(const suffix of ['Date','Hour','Minute']){$('#fStart'+suffix).addEventListener('change',()=>{if(autoEnd){try{setDateTime('fEnd',new Date(Date.parse(readDateTime('fStart'))+3600000))}catch{}}});$('#fEnd'+suffix).addEventListener('change',()=>{autoEnd=false})}
    const toggle=()=>{const checked=$('#fAllDay').checked;for(const prefix of ['fStart','fEnd'])for(const part of ['Hour','Minute'])$('#'+prefix+part).disabled=checked};$('#fAllDay').onchange=toggle;toggle();
  }
  if(raw&&Array.isArray(raw.fields)){
    const fields=new Map(editorDraftFields().map(el=>[draftFieldId(el),el]));
    raw.fields.forEach(([key,result])=>{const el=fields.get(key);if(!el)return;if(el.type==='checkbox')el.checked=result===true;else if(typeof result==='string')el.value=result});
    $('#fAllDay')?.dispatchEvent(new Event('change'));
  }
  $('#editorFields').oninput=()=>{state.editing.dirty=true;$('#discardDraftBtn').classList.remove('hidden');clearTimeout(draftTimer);draftTimer=setTimeout(()=>{task(persistDraft)},350)};
  if(state.workspace?.role==='viewer')$('#editorFields').querySelectorAll('input,textarea,select,button:not(.attachment-download)').forEach(x=>x.disabled=true);
  renderSettings();setupViewport();editorOpener=document.activeElement;$('#editorDialog').showModal();$('#editorFields').scrollTop=0;
  if(restored)toast(stale?'原始資料或時區已變更。請先複製要保留的內容，再捨棄草稿並重新編輯；不會覆蓋新版。':'已載入此筆草稿。附件需重新選取。');
}
function readEditor(validate=true){
  const ed=state.editing;if(!ed)return null;const title=$('#fTitle').value.trim();if(validate&&!title)throw new Error('請輸入標題');const item={...ed.item,title,category:$('#fCategory').value.trim(),completed:$('#fCompleted').checked,updated_at:new Date().toISOString(),deleted_at:null};
  if(ed.kind==='events'){
    item.start_at=readDateTime('fStart');item.end_at=readDateTime('fEnd');item.all_day=$('#fAllDay').checked;
    if(item.all_day){const a=zonedParts(item.start_at,state.timezone),b=zonedParts(item.end_at,state.timezone);const dayEnd=new Date(Date.UTC(b.year,b.month-1,b.day+1));item.start_at=fromZoned({...a,hour:0,minute:0,second:0},state.timezone).toISOString();item.end_at=fromZoned({year:dayEnd.getUTCFullYear(),month:dayEnd.getUTCMonth()+1,day:dayEnd.getUTCDate(),hour:0,minute:0,second:0},state.timezone).toISOString();}
    if(validate&&item.end_at<item.start_at)throw new Error('結束時間不可早於開始時間');item.repeat_rule=$('#fRepeat').value;item.location=$('#fLocation').value;item.description=$('#fDescription').value;item.reminder_minutes=$$('input[name="reminder"]:checked').map(x=>Number(x.value));
  }else {item.content=$('#fContent').value;item.tags=$('#fTags').value.split(/[,，]/).map(x=>x.trim()).filter(Boolean);item.pinned=$('#fPinned').checked;item.reminder_at=readDateTime('fReminderAt',true)}
  return item;
}
function editorDraftFields(){return $$('#editorFields input:not([type="file"]),#editorFields select,#editorFields textarea')}
function draftFieldId(el){return el.id||el.name+':'+el.value}
async function persistDraft(){
  const ed=state.editing;if(!ed?.dirty||ed.scope!==getScope()||ed.stale||state.saving)return;
  const fields=editorDraftFields().map(el=>[draftFieldId(el),el.type==='checkbox'?el.checked:el.value]);
  await setMeta(ed.key,{draftSchema:1,base:ed.base,timezone:ed.timezone,seed:ed.existing?null:ed.item,fields});
}
let editorOpener=null;
function closeEditorDialog(){attachmentDownload?.controller.abort();attachmentDownload=null;document.activeElement?.blur();$('#editorDialog').close();const o=editorOpener;editorOpener=null;const el=o&&o!==document.body&&o.isConnected&&o.getClientRects().length?o:(state.view==='notes'?$('#addNoteBtn'):state.view==='calendar'?$('#addEventBtn'):$('#quickAddBtn'));setTimeout(()=>{try{el?.focus({preventScroll:true})}catch{}},0)}
async function closeEditor(){
  const ed=state.editing;if(!ed||ed.closing)return;
  if(state.saving){toast('正在儲存；可先取消附件上傳');return;}
  ed.closing=true;clearTimeout(draftTimer);
  try{await persistDraft();if(state.editing===ed){state.editing=null;closeEditorDialog()}}finally{ed.closing=false}
}
async function saveEditor(){
  if(!canEdit()||!state.editing||state.editing.closing)return;
  const ed=state.editing;if(ed.scope!==getScope())throw new Error('ACCOUNT_CHANGED');
  if(ed.stale||ed.timezone!==state.timezone)throw new Error('EDITOR_CONFLICT');
  let item=readEditor(),textSaved=false;const files=[...$('#fFiles').files];state.saving=true;renderSettings();$('#editorCloseBtn').disabled=true;$('#editorCancelBtn').disabled=true;
  try{
    if(syncPromise)await syncPromise.catch(()=>{});
    if(ed.scope!==getScope()||state.workspace?.role==='viewer'||ed.timezone!==state.timezone)throw new Error('EDITOR_CONFLICT');
    item=await saveRemote(ed.kind,item,{scope:ed.scope,base:ed.base});textSaved=true;ed.item=item;ed.existing=true;ed.dirty=false;ed.base=editorBase(item);
    await setMeta(ed.key,null);ed.key=draftKey(ed.kind,item.id);$('#discardDraftBtn').classList.add('hidden');await loadLocal();renderAll();
    if(files.length){
      if(!navigator.onLine||!connected()||!state.workspace)throw new Error('文字已儲存；附件請在登入、連線並加入共享工作區後重試。');
      state.folders=state.folders||await ensureAppFolders(state.driveRoot);const folder=await getOrCreateItemFolder(state.folders.attachments.id,item.id);uploadController=new AbortController();$('#uploadPanel').classList.remove('hidden');
      for(let i=0;i<files.length;i++){
        $('#uploadStatus').textContent=`${i+1}/${files.length} ${files[i].name}`;
        const result=await uploadFile(files[i],folder.id,files[i].name,{signal:uploadController.signal,onProgress:(loaded,total)=>$('#uploadProgress').value=total?loaded/total*100:0});
        item.attachment_meta.push({id:result.id,name:result.name,mimeType:result.mimeType,size:Number(result.size||files[i].size),webViewLink:result.webViewLink||'',createdTime:result.createdTime||new Date().toISOString()});
        item=await saveRemote(ed.kind,item,{scope:ed.scope,base:ed.base});ed.item=item;ed.base=editorBase(item);
      }
    }
    await setMeta(ed.key,null);state.editing=null;closeEditorDialog();toast(connected()?'已儲存，準備同步':'已儲存在此裝置');
  }catch(e){toast(textSaved?`文字已儲存。${friendly(e)}`:friendly(e));if(textSaved){$('#fFiles').value='';$('#editorAttachments').innerHTML=attachmentRows(item.attachment_meta||[])}}
  finally{state.saving=false;uploadController=null;$('#uploadPanel').classList.add('hidden');$('#editorCloseBtn').disabled=false;$('#editorCancelBtn').disabled=false;await loadLocal();renderAll();await updateQueueStatus();if(connected())task(()=>syncAll(false));activateReadyUpdate()}
}
async function deleteEditor(){if(!canEdit()||!state.editing?.existing)return;const ed=state.editing;if(ed.closing||ed.stale)return;if(!confirm(`刪除「${ed.item.title}」？已上傳的 Drive 附件會保留。`))return;await deleteRemote(ed.kind,ed.item,{scope:ed.scope,base:ed.base});await setMeta(ed.key,null);ed.dirty=false;await closeEditor();await loadLocal();renderAll();updateQueueStatus();toast('刪除已儲存，連線後同步');if(connected())task(()=>syncAll(false))}
let autoLoginPromise=null,pendingNotice=false;
async function resumeAutomaticLogin(){
  if(autoLoginPromise)return autoLoginPromise;
  if(!state.profile){renderSettings();return}
  if(!navigator.onLine){status('離線模式 · 已載入帳號本機資料');renderSettings();return}
  autoLoginPromise=(async()=>{
    state.authBusy=true;status('正在自動登入…');renderSettings();
    try{const profile=await resumeAuthentication();if(profile)state.profile=profile;renderSettings();await connectWorkspace(false)}
    catch(e){console.error('automatic sign-in failed',e);renderSettings();status(e.status===401?'Google 授權需要更新 · 本機資料已保留':'自動登入暫時無法連線 · 稍後會重試')}
    finally{state.authBusy=false;renderSettings();autoLoginPromise=null}
  })();return autoLoginPromise;
}
async function onLogin(profile){
  if(syncPromise)await syncPromise.catch(()=>{});if(state.saving||state.restoring)return;
  state.profile=profile;state.workspace=null;state.folders=null;state.members=[];
  await setScope(profile.sub,state.driveRoot);await loadLocal();renderAll();await connectWorkspace(true);
}
async function connectWorkspace(showToast=false){
  if(connectionPromise)return connectionPromise;
  connectionPromise=connectWorkspaceInner(showToast).finally(()=>{connectionPromise=null});return connectionPromise;
}
async function connectWorkspaceInner(showToast=false){
  if(state.editing||state.restoring){deferredConnection=true;return;}
  if(!connected()||!navigator.onLine)return;status('正在連線共享工作區…');await refreshAccess();
  let response=await api('/api/workspace/status');if(!response.joined&&state.driveRoot)response=await api('/api/workspace/join',{method:'POST',body:JSON.stringify({drive_root_folder_id:state.driveRoot})});
  if(state.editing||state.restoring){deferredConnection=true;return;}
  if(!response.joined){state.workspace=null;status('Google 已連線 · 請設定共享資料夾');renderSettings();return;}
  state.switching=true;
  try{
    const root=response.workspace.drive_root_folder_id;
    if(state.driveRoot!==root)state.folders=null;
    state.workspace=response.workspace;state.driveRoot=root;
    await setScope(state.profile.sub,root);await setMeta('lastDriveRoot',root);if(document.activeElement!==$('#driveFolderInput'))$('#driveFolderInput').value=root;
    await migrateLegacy(legacy,state.profile,root);await loadLocal();
    if(response.workspace.timezone&&validTimezone(response.workspace.timezone)){state.timezone=response.workspace.timezone;await setMeta('timezone',state.timezone)}
  }finally{state.switching=false}
  renderAll();await syncAll(false);await resumePush();if(!state.editing)task(()=>openDeepLink(location.href));if(showToast)toast('Google 已連線，共享資料已同步');
}
async function joinFolder(){
  if(state.saving||state.restoring||state.backingUp)throw new Error('請等待目前的儲存、還原或備份完成');
  if(!connected())throw new Error('GOOGLE_LOGIN_REQUIRED');if(syncPromise)await syncPromise;
  const root=extractFolderId($('#driveFolderInput').value);if(!root)throw new Error('請貼上有效的 Google Drive 共用資料夾連結');
  const r=await api('/api/workspace/join',{method:'POST',body:JSON.stringify({drive_root_folder_id:root})});if(!r.joined)throw new Error('未能加入共享工作區');state.driveRoot=root;state.workspace=null;await setMeta('lastDriveRoot',root);await connectWorkspace(true);
}
async function signOut(){
  if(state.saving||state.restoring||state.backingUp){toast('請等待目前的儲存、還原或備份完成');return}if(syncPromise)await syncPromise.catch(()=>{});
  const count=await updateQueueStatus();if(count&&!confirm(`尚有 ${count} 個項目未同步。登出會保留在此帳號的本機資料區，下次登入同帳號才會繼續同步。確定登出？`))return;
  await disconnectPush().catch(()=>{});await logout();state.profile=null;state.workspace=null;state.members=[];state.folders=null;await setScope();await loadLocal();renderAll();await updateQueueStatus();status('已登出 · 本機模式');
}
async function syncAll(manual=false){
  if(syncPromise)return syncPromise;if(state.restoring||state.saving)return;
  if(connected()&&navigator.onLine&&!state.workspace)return connectWorkspace(manual);
  syncPromise=(async()=>{
    if(!connected()){if(manual)throw new Error('GOOGLE_LOGIN_REQUIRED');return}if(!navigator.onLine){if(manual)toast('目前離線，修改會保留在此裝置');return}
    state.syncing=true;renderSettings();status('正在同步…');
    try{
      await refreshAccess();const result=await flushQueue();const since=await getMeta('lastSync',null);const data=await api(`/api/sync${since!==null?'?since='+encodeURIComponent(since):''}`);
      await applyRemote(data.events||[],data.notes||[],data.cursor??data.serverTime);await setMeta('lastSyncAt',data.serverTime);
      const prefsPending=await getMeta('preferencesPending',false);
      if(!prefsPending&&data.settings?.timezone){state.timezone=data.settings.timezone;await setMeta('timezone',state.timezone)}
      if(prefsPending&&canEdit()){await savePreferences();await setMeta('preferencesPending',false)}else if(data.settings?.categories){state.categories=data.settings.categories;await setMeta('categories',state.categories)}
      if(data.workspace)state.workspace=data.workspace;
      if(Date.now()-lastMembersAt>300000){const members=await api('/api/workspace/members');state.members=members.members||[];lastMembersAt=Date.now()}
      await loadLocal();renderIfChanged();const remaining=await updateQueueStatus();status(remaining?`已儲存 · ${remaining} 項待處理`:'已同步');if(manual)toast(result.conflicts?'已保留衝突副本，請查看同步狀態。':remaining?`${remaining} 個項目待同步或處理衝突`:'同步完成');
    }catch(e){status('同步未完成 · 本機修改已保留');await updateQueueStatus();renderSettings();throw e}
    finally{state.syncing=false;renderSettings();activateReadyUpdate();}
  })().finally(()=>{syncPromise=null});return syncPromise;
}
function makeBackup(){return {schema:2,appVersion:cfg.VERSION,createdAt:new Date().toISOString(),timezone:state.timezone,events:state.events,notes:state.notes,settings:{driveRoot:state.workspace?state.driveRoot:'',categories:state.categories}}}
function downloadBackup(data,prefix){const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=`${prefix}-${new Date().toISOString().replace(/[:.]/g,'-')}.json`;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)}
async function backupNow(){
  if(state.backingUp)return;
  if(!state.workspace)throw new Error('WORKSPACE_REQUIRED');state.backingUp=true;$('#backupBtn').disabled=true;$('#backupStatus').textContent='正在確認同步與備份內容…';
  try{await syncAll(false);if((await listQueue()).length)throw new Error('尚有待同步或衝突項目，請先處理後再備份。');state.folders=state.folders||await ensureAppFolders(state.driveRoot);await uploadJson(makeBackup(),state.folders.backups.id,`backup-${new Date().toISOString().replace(/[:.]/g,'-')}.json`);$('#backupStatus').textContent='備份已上傳 Google Drive · '+formatDateTime(new Date());toast('備份完成')}finally{state.backingUp=false;$('#backupBtn').disabled=false;activateReadyUpdate()}
}
function validateBackup(data){if(!data||![1,2].includes(data.schema)||!Array.isArray(data.events)||!Array.isArray(data.notes))throw new Error('備份格式不正確');if(data.events.length+data.notes.length>2000)throw new Error('單次還原最多 2,000 筆記錄');for(const kind of ['events','notes']){const ids=new Set();for(const x of data[kind]){if(!x||typeof x.id!=='string'||!x.id||typeof x.title!=='string'||!x.title.trim()||ids.has(x.id))throw new Error('備份有無效或重複的記錄');ids.add(x.id);if(kind==='events'&&!Number.isFinite(Date.parse(x.start_at)))throw new Error('備份含無效行程日期');if(x.end_at&&!Number.isFinite(Date.parse(x.end_at))||x.reminder_at&&!Number.isFinite(Date.parse(x.reminder_at)))throw new Error('備份含無效提醒日期')}}}
async function previewCloudRestore(){if(!state.workspace)throw new Error('WORKSPACE_REQUIRED');state.folders=state.folders||await ensureAppFolders(state.driveRoot);const backups=await listLatestBackups(state.folders.backups.id);if(!backups.length)throw new Error('尚未找到備份');if(Number(backups[0].size)>1500000)throw new Error('備份超過安全還原上限（約 1.5 MB）');const data=await downloadJson(backups[0].id);await previewRestore(data,backups[0].name)}
async function previewRestore(data,name){
  if(!canEdit())return;validateBackup(data);if(state.workspace&&data.settings?.driveRoot&&data.settings.driveRoot!==state.driveRoot)throw new Error('WORKSPACE_FOLDER_MISMATCH');
  let snapshot=null;if(state.workspace){await syncAll(false);if((await listQueue()).length)throw new Error('請先處理待同步項目後再還原');snapshot=await api('/api/snapshot')}
  pendingRestore={data,name,generation:snapshot?.generation,scope:getScope()};const old=new Set([...state.events,...state.notes].map(x=>x.id)),items=[...data.events,...data.notes].filter(x=>!x.deleted_at),ids=new Set(items.map(x=>x.id));$('#restoreInfo').textContent=`${name}\n${data.events.filter(x=>!x.deleted_at).length} 個行程、${data.notes.filter(x=>!x.deleted_at).length} 則備註。新增 ${items.filter(x=>!old.has(x.id)).length} 筆，取代 ${items.filter(x=>old.has(x.id)).length} 筆，移除 ${[...old].filter(x=>!ids.has(x)).length} 筆。`;$('#restoreProgress').textContent='';$('#restoreDialog').showModal();
}
function closeRestore(){if(state.restoring)return;pendingRestore=null;$('#restoreDialog').close();activateReadyUpdate()}
async function confirmRestore(){
  if(!pendingRestore||state.restoring)return;if(pendingRestore.scope!==getScope())throw new Error('ACCOUNT_CHANGED');const pending=pendingRestore;
  state.restoring=true;renderSettings();$('#restoreConfirmBtn').disabled=true;$('#restoreCancelBtn').disabled=true;$('#restoreCloseBtn').disabled=true;
  try{
    if(syncPromise)await syncPromise;
    if(pending.scope!==getScope())throw new Error('ACCOUNT_CHANGED');
    const recovery=makeBackup();await setMeta('recoveryBackup',recovery);downloadBackup(recovery,'before-restore');$('#restoreProgress').textContent='正在還原，請保留此畫面…';
    if(state.workspace){const result=await api('/api/restore',{method:'POST',body:JSON.stringify({backup:pending.data,expectedGeneration:pending.generation})});await replaceSnapshot(result.events,result.notes,result.cursor);await setMeta('lastSyncAt',result.serverTime);}
    else {await replaceSnapshot(pending.data.events.filter(x=>!x.deleted_at),pending.data.notes.filter(x=>!x.deleted_at),null);}
    if(validTimezone(pending.data.timezone||''))await setMeta('timezone',pending.data.timezone);if(Array.isArray(pending.data.settings?.categories))await setMeta('categories',pending.data.settings.categories);
    await loadLocal();renderAll();pendingRestore=null;$('#restoreDialog').close();toast('還原完成；還原前資料已保存為復原備份');
  }catch(e){$('#restoreProgress').textContent=`${friendly(e)} 若連線在回應前中斷，請先重新同步確認結果，再重新預覽。`;throw e}
  finally{state.restoring=false;$('#restoreConfirmBtn').disabled=false;$('#restoreCancelBtn').disabled=false;$('#restoreCloseBtn').disabled=false;renderSettings();await updateQueueStatus();activateReadyUpdate()}
}
async function resumePush(){if(!state.workspace)return;const sub=await subscriptionState();if(sub.subscription&&sub.permission==='granted')await enablePush({requestPermission:false});await refreshPush()}
async function refreshPush(){const info=await subscriptionState();$('#pushStatus').textContent=info.supported?(info.permission==='denied'?'通知已封鎖，請至瀏覽器或系統設定允許。':info.subscription?'此裝置已訂閱通知':info.permission==='granted'?'已允許通知，尚未完成此裝置訂閱':'尚未啟用通知'):'此環境未提供 Web Push；iPhone／iPad 請由加入主畫面的 App 開啟。';if(connected()&&state.workspace){try{const r=await api('/api/push/diagnostics');$('#pushDiagnostics').textContent=`伺服器設定：${r.configured?'完成':'尚未完成'}；帳號裝置 ${r.devices.length} 個。${r.deliveries.map(x=>`${{accepted:'服務已接受',retry:'等待重試',sending:'處理中',gone:'訂閱失效'}[x.status]||x.status} ${x.n}`).join('、')}。系統勿擾、通知摘要或權限可能影響畫面顯示。`}catch(e){$('#pushDiagnostics').textContent=friendly(e)}}}
function setupViewport(){
  const viewport=window.visualViewport;const height=viewport?.height||innerHeight;document.documentElement.style.setProperty('--dialog-height',height+'px');document.documentElement.style.setProperty('--dialog-top',(viewport?.offsetTop||0)+'px');
  // The shell fills the layout viewport; only the editor follows the on-screen keyboard.
  if(!$('#editorDialog').open)document.documentElement.style.setProperty('--app-height',innerHeight+'px');
}
addEventListener('resize',()=>{setupViewport();scheduleFit()});window.visualViewport?.addEventListener('resize',setupViewport);window.visualViewport?.addEventListener('scroll',setupViewport);
async function registerWorker(){
  if(!('serviceWorker' in navigator))return;
  let hadController=!!navigator.serviceWorker.controller;
  registration=await navigator.serviceWorker.register('./service-worker.js',{scope:'./',updateViaCache:'none'});
  navigator.serviceWorker.addEventListener('controllerchange',()=>{const updating=hadController;hadController=!!navigator.serviceWorker.controller;if(updating){reloadPending=true;activateReadyUpdate()}});
  navigator.serviceWorker.addEventListener('message',e=>{if(e.data?.type==='OPEN_ITEM')openDeepLink(e.data.url)});
  registration.addEventListener('updatefound',()=>{const worker=registration.installing;worker?.addEventListener('statechange',()=>{if(worker.state==='installed')activateReadyUpdate()})});
  setInterval(()=>{if(document.visibilityState==='visible')activateReadyUpdate()},4000);
  activateReadyUpdate();
}
async function checkUpdate(silent=false,force=false){
  if(updatePromise)return updatePromise;
  updatePromise=(async()=>{
    const r=await fetch(`./version.json?t=${Date.now()}`,{cache:'no-store',signal:AbortSignal.timeout(12000)});if(!r.ok)throw new Error('版本資訊暫時無法取得');const v=await r.json();$('#latestVersion').textContent=v.version||'未知';$('#releaseNotes').textContent=v.notes?`版本說明：${v.notes}`:'';if(pendingNotice&&v.version===cfg.VERSION){pendingNotice=false;toast(`已更新至 ${cfg.VERSION}${v.notes?'：'+v.notes:''}`)}
    if(v.version===cfg.VERSION&&!force){sessionStorage.removeItem('calendar-update-reloading');sessionStorage.removeItem('calendar-update-target');$('#updateStatus').textContent='目前已是最新版本；啟動時會自動檢查。';if(!silent)toast('目前已是最新版本');return;}
    if(Number(v.build)<Number(cfg.BUILD)){if(!silent)toast('伺服器版本較舊，已保留目前版本');return;}
    if(sessionStorage.getItem('calendar-update-target')===v.version&&v.version!==cfg.VERSION){$('#updateStatus').textContent='已偵測到更新，但部分檔案尚未一致；稍後再檢查。';return;}
    waitingVersion=v.version;if(!registration)await registerWorker();if(!registration)throw new Error('此瀏覽器無法自動更新');
    $('#updateStatus').textContent='正在準備新版本…';await registration.update();
    if(force&&v.version===cfg.VERSION){if(updateBusy()){toast('請先完成編輯或上傳後重試');return;}const name=`calendar-notes:${new URL('./',location.href).pathname}:${cfg.VERSION}`;const cache=await caches.open(name);const paths=Object.keys(v.assets||{});if(!paths.length)throw new Error('版本檔案缺少完整性資訊');const downloads=await Promise.all(paths.map(async path=>{const response=await fetch(path,{cache:'reload',signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error('程式檔案下載未完成');const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await response.clone().arrayBuffer()))).map(n=>n.toString(16).padStart(2,'0')).join('');if(digest!==v.assets[path])throw new Error('程式檔案尚未發布完整，已保留目前版本');return [path,response]}));if(updateBusy()){toast('請先完成正在進行的操作，再檢查更新。');return;}for(const [path,response] of downloads)await cache.put(path,response);reloadPending=true;activateReadyUpdate();return;}
    activateReadyUpdate();
  })().catch(e=>{$('#latestVersion').textContent='暫時無法檢查';$('#updateStatus').textContent='離線時可繼續使用；連線後會再次檢查。';if(!silent)throw e}).finally(()=>{updatePromise=null});return updatePromise;
}
function updateBusy(){return !!(state.editing||state.saving||state.restoring||state.backingUp||state.syncing||state.switching||state.authBusy||noteJobs.size||$('#quickDialog').open||$('#restoreDialog').open);}
function activateReadyUpdate(){
  if(!registration?.waiting&&!reloadPending)return;
  if(updateBusy()){$('#updateStatus').textContent='新版本已準備完成；操作結束後自動更新。';return;}
  if(reloadPending){reloadPending=false;if(!sessionStorage.getItem('calendar-update-reloading')){sessionStorage.setItem('calendar-update-reloading','1');location.reload()}return;}
  if(waitingVersion){sessionStorage.setItem('calendar-update-target',waitingVersion);sessionStorage.removeItem('calendar-update-reloading')}
  registration.waiting.postMessage({type:'ACTIVATE_UPDATE'});
}
async function openDeepLink(value){try{const u=new URL(value,location.href);if(u.searchParams.get('new')){await openEditor(u.searchParams.get('new')==='note'?'notes':'events');history.replaceState(null,'',new URL('./',location.href));return;}const kind=u.searchParams.get('open'),id=u.searchParams.get('id');if(!id||!['event','note'].includes(kind))return;const table=kind==='event'?'events':'notes';let item=state[table].find(x=>x.id===id);if(!item&&connected()){await (state.workspace?syncAll(false):connectWorkspace(false));item=state[table].find(x=>x.id===id)}if(item){if(state.editing){toast('提醒已開啟，請先完成目前的編輯');return}if(table==='notes')showView('notes');await openEditor(table,item)}}catch(e){toast(friendly(e))}}
boot().catch(e=>{console.error(e);status('啟動未完成');toast(friendly(e))});

async function importGuest(){
 if(!state.workspace||!canEdit())throw new Error('WORKSPACE_REQUIRED');const data=await guestRecords();const n=data.events.length+data.notes.length;if(!n){toast('本機模式沒有可匯入的內容');return;}
 if(!confirm(`將本機模式的 ${n} 筆內容複製到目前帳號的共享工作區？原本本機資料仍會保留。`))return;
 for(const kind of ['events','notes'])for(const src of data[kind]){const id='guest-'+src.id;if(state[kind].some(x=>x.id===id))continue;await saveRemote(kind,{...src,id,revision:0});}
 await loadLocal();renderAll();await syncAll(true);
}
async function recoverRestore(){
 if(state.workspace){const r=await api('/api/restore/history');if(!r.history.length)throw new Error('沒有伺服器復原備份');const data=await api('/api/restore/history/'+encodeURIComponent(r.history[0].id));await previewRestore(data,'還原前復原備份 '+formatDateTime(r.history[0].created_at));}
 else{const data=await getMeta('recoveryBackup',null);if(!data)throw new Error('沒有本機復原備份');await previewRestore(data,'上次還原前的本機備份');}
}
