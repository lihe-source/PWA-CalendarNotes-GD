import {dateKeyInZone,occursOn} from './recurrence.js';

export function shiftDay(key, days){
  const date=new Date(key+'T12:00:00Z');date.setUTCDate(date.getUTCDate()+days);return date.toISOString().slice(0,10);
}
export function normalizeSearch(value){
  return String(value??'').normalize('NFKC').trim().toLocaleLowerCase('zh-TW');
}
export function matchesSearch(query,...fields){
  const terms=normalizeSearch(query).split(/\s+/).filter(Boolean);
  const text=normalizeSearch(fields.join(' '));
  return terms.every(x=>text.includes(x));
}
export function makeDayIndex(events,tz){
  const cache=new Map(), rows=[];
  for(const event of events){
    const start=Date.parse(event.start_at);if(!Number.isFinite(start))continue;
    const rawEnd=Date.parse(event.end_at),end=rawEnd>start?rawEnd-1:start;
    rows.push({event,first:dateKeyInZone(start,tz),last:event.repeat_rule?null:dateKeyInZone(end,tz)});
  }
  return key=>{
    if(!cache.has(key)){
      if(cache.size>=180)cache.delete(cache.keys().next().value);
      cache.set(key,rows.filter(x=>key>=x.first&&(x.last?key<=x.last:occursOn(x.event,key,tz))).map(x=>x.event));
    }
    return cache.get(key);
  };
}
const sortEvents=(a,b)=>Number(!!b.all_day)-Number(!!a.all_day)||Date.parse(a.start_at)-Date.parse(b.start_at);
export function agendaGroups(start,index,length=14){
  return Array.from({length},(_,i)=>{const day=shiftDay(start,i);return {day,events:[...index(day)].sort(sortEvents)};}).filter(group=>group.events.length);
}
const titleOrder=new Intl.Collator('zh-Hant',{numeric:true,sensitivity:'base'});
const dateRank=value=>Date.parse(value)||0;
export function tagsOf(note){return Array.isArray(note.tags)?note.tags.filter(x=>typeof x==='string'):[];}
export function filterNotes(notes,{query='',filter='all',category='',sort='recent'}={}){
  return notes.filter(n=>(!category||n.category===category)&&matchesSearch(query,n.title,n.content,n.category,...tagsOf(n))&&
    (filter==='all'||filter==='open'&&!n.completed||filter==='completed'&&n.completed||filter==='pinned'&&n.pinned))
    .sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned)||(sort==='title'?titleOrder.compare(a.title,b.title):sort==='oldest'?dateRank(a.updated_at)-dateRank(b.updated_at):dateRank(b.updated_at)-dateRank(a.updated_at))||String(a.id).localeCompare(String(b.id)));
}
export const draftKey=(kind,id)=>id?'draft:record:'+kind+':'+id:'draft:'+kind;
export function editorBase(item){
  return JSON.stringify([Number(item.revision||0),item.updated_at||'',item.deleted_at||'']);
}
