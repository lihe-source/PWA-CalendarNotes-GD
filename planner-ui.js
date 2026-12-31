import {fromZoned,dateKeyInZone,occursOn,zonedParts} from './recurrence.js';

export function shiftDay(key, days){
  const date=new Date(key+'T12:00:00Z');date.setUTCDate(date.getUTCDate()+days);return date.toISOString().slice(0,10);
}
export function allDayRange(first,last,timezone){
  if(!first||!last||last<first)throw new Error('全天行程的結束日期不可早於開始日期');
  function midnight(key){
    const [year,month,day]=key.split('-').map(Number);
    const instant=fromZoned({year,month,day,hour:0,minute:0,second:0},timezone);
    if(!instant)throw new Error('指定時區沒有此日期的午夜，請調整日期');
    return instant.toISOString();
  }
  return {start_at:midnight(first),end_at:midnight(shiftDay(last,1))};
}
export function normalizeSearch(value){
  return String(value??'').normalize('NFKC').trim().toLocaleLowerCase('zh-TW');
}
export function compileSearch(query){
  const terms=normalizeSearch(query).split(/\s+/).filter(Boolean);
  if(!terms.length)return ()=>true;
  return (...fields)=>{
    const text=normalizeSearch(fields.join(' '));
    return terms.every(term=>text.includes(term));
  };
}
export const matchesSearch=(query,...fields)=>compileSearch(query)(...fields);

export function calendarRange(key,mode='month'){
  const first=mode==='week'?key:key.slice(0,8)+'01';
  const offset=new Date(first+'T12:00:00Z').getUTCDay();
  const [y,m]=key.split('-').map(Number);
  const weeks=mode==='week'?1:Math.ceil((offset+new Date(Date.UTC(y,m,0)).getUTCDate())/7);
  return {start:shiftDay(first,-offset),weeks};
}
export function monthAt(year,month,preferred){
  const last=new Date(Date.UTC(year,month,0));
  last.setUTCDate(Math.min(last.getUTCDate(),preferred));
  return last.toISOString().slice(0,10);
}
export function stepPeriod(key,mode,delta,preferred=Number(key.slice(8))){
  if(mode==='week'||mode==='agenda')return shiftDay(key,delta*(mode==='week'?7:14));
  const [y,m]=key.split('-').map(Number);
  return monthAt(y,m+delta,preferred);
}

// Keep one-day entries out of the scan. Test only possible start days for
// repeated entries, including carry-over from the previous month or year.
const DAY=86400000;
const dayNumber=key=>Date.parse(key+'T00:00:00Z')/DAY;
const samePattern=(rule,first,key,diff)=>{
  if(rule==='weekly')return diff%7===0;
  if(rule==='monthly')return key.slice(8)===first.slice(8);
  if(rule==='yearly')return key.slice(5)===first.slice(5);
  return true;
};
function repeatMatches(row,key,tz){
  if(key<row.first)return false;
  const diff=dayNumber(key)-row.day;
  // Use calendar-day arithmetic only in fixed-offset periods. Other zones
  // keep the shared DST-aware occurrence logic, including missing local times.
  if(!row.fixed)return occursOn(row.event,key,tz);
  const span=Math.min(diff,row.span,3660);
  if(row.event.repeat_rule==='weekly')return diff%7<=span;
  if(row.event.repeat_rule==='daily')return true;
  for(let i=0;i<=span;i++){
    if(samePattern(row.event.repeat_rule,row.first,i?shiftDay(key,-i):key,diff-i))return true;
  }
  return false;
}
export function makeDayIndex(events,tz){
  const cache=new Map(),singles=new Map(),ranges=[];
  events.forEach((event,order)=>{
    const start=Date.parse(event.start_at);if(!Number.isFinite(start))return;
    const rawEnd=Date.parse(event.end_at),end=rawEnd>start?rawEnd-1:start;
    const first=dateKeyInZone(start,tz),last=end===start?first:dateKeyInZone(end,tz);
    const row={event,order,first,last};
    if(event.repeat_rule){
      row.fixed=tz==='UTC'||(tz==='Asia/Taipei'&&first>='1980-01-01');
      row.day=dayNumber(first);row.span=dayNumber(last)-row.day;
      ranges.push(row);
    }else if(first!==last)ranges.push(row);
    else{
      if(!singles.has(first))singles.set(first,[]);
      singles.get(first).push(row);
    }
  });
  return key=>{
    if(!cache.has(key)){
      if(cache.size>=180)cache.delete(cache.keys().next().value);
      const hits=[...(singles.get(key)||[])];
      for(const row of ranges){
        if(row.event.repeat_rule?repeatMatches(row,key,tz):key>=row.first&&key<=row.last)hits.push(row);
      }
      cache.set(key,hits.sort((a,b)=>a.order-b.order).map(row=>row.event));
    }
    return cache.get(key);
  };
}
// Sort recurring entries by their local time on the displayed day, not creation year.
export function orderDay(items,key,tz='Asia/Taipei'){
  return items.map(e=>{
    const p=zonedParts(e.start_at,tz);
    const first=Date.UTC(p.year,p.month-1,p.day);
    const prior=!e.repeat_rule&&first<Date.parse(key+'T00:00:00Z');
    return {e,rank:e.all_day?-2:prior?-1:p.hour*3600+p.minute*60+p.second};
  }).sort((a,b)=>a.rank-b.rank).map(x=>x.e);
}
export function agendaGroups(start,index,length=14,tz='Asia/Taipei'){
  return Array.from({length},(_,i)=>{const day=shiftDay(start,i);return {day,events:orderDay(index(day),day,tz)};}).filter(group=>group.events.length);
}
const titleOrder=new Intl.Collator('zh-Hant',{numeric:true,sensitivity:'base'});
const dateRank=value=>Date.parse(value)||0;
export function tagsOf(note){return Array.isArray(note.tags)?note.tags.filter(x=>typeof x==='string'):[];}
export function filterNotes(notes,{query='',filter='all',category='',sort='recent'}={}){
  const matches=compileSearch(query);
  return notes.filter(n=>(!category||n.category===category)&&matches(n.title,n.content,n.category,...tagsOf(n))&&
    (filter==='all'||filter==='open'&&!n.completed||filter==='completed'&&n.completed||filter==='pinned'&&n.pinned))
    .sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||(sort==='title'?titleOrder.compare(a.title,b.title):sort==='oldest'?dateRank(a.updated_at)-dateRank(b.updated_at):dateRank(b.updated_at)-dateRank(a.updated_at))||String(a.id).localeCompare(String(b.id)));
}
export const draftKey=(kind,id)=>id?'draft:record:'+kind+':'+id:'draft:'+kind;
export function editorBase(item){
  return JSON.stringify([Number(item.revision||0),item.updated_at||'',item.deleted_at||'']);
}
