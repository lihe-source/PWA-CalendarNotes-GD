import {calendarRange,orderDay,shiftDay} from './planner-ui.js';
import {dateKeyInZone} from './recurrence.js';
import {getTaiwanHoliday} from './holidays.js';

// Draw from the month data, never the DOM. A detached toolbar, user profile or
// hidden long description must never be baked into a desktop background.
const sizes=['1920x1080','1920x1200','2560x1440','2560x1600','3840x2160'];
export function wallpaperOptions(size){
  if(!sizes.includes(size))throw new Error('請選擇支援的解析度');
  const [width,height]=size.split('x').map(Number);
  return {width,height,scale:width/1920};
}
const themes={
  dark:{bg:'#101b26',panel:'#1a2b39',weekend:'#24303f',text:'#edf5f7',muted:'#a4b7c5',accent:'#76e0c9',mark:'#133733',rose:'#ffabb9',holiday:'#a9df99',faint:'#697d8a',today:'#1e3d43'},
  light:{bg:'#e7efee',panel:'#ffffff',weekend:'#fff6f5',text:'#172d38',muted:'#596e78',accent:'#116b5e',mark:'#ffffff',rose:'#b84057',holiday:'#287843',faint:'#92a5a8',today:'#e3f6f0'}
};
const months='JANUARY FEBRUARY MARCH APRIL MAY JUNE JULY AUGUST SEPTEMBER OCTOBER NOVEMBER DECEMBER'.split(' ');
const family='"Segoe UI","Microsoft JhengHei","PingFang TC","Noto Sans CJK TC",sans-serif';
function shorten(ctx,value,limit){
  const text=String(value).replace(/\s+/g,' ').trim();
  if(ctx.measureText(text).width<=limit)return text;
  const chars=Array.from(text);
  let low=0,high=chars.length;
  while(low<high){
    const mid=Math.ceil((low+high)/2);
    if(ctx.measureText(chars.slice(0,mid).join('')+'…').width<=limit)low=mid;
    else high=mid-1;
  }
  return chars.slice(0,low).join('')+'…';
}

export function drawWallpaper(canvas,{size,month,today,tz,index,theme,space,showDone}){
  const {width,height,scale}=wallpaperOptions(size);
  canvas.width=width;canvas.height=height;
  const c=canvas.getContext('2d',{alpha:false});
  if(!c)throw new Error('無法建立預覽，請改用較低解析度。');
  c.setTransform(scale,0,0,scale,0,0);
  const p=themes[theme]||themes.dark;
  const W=1920,H=height/scale,left=space?194:54,right=W-54,top=153;
  const {weeks,start}=calendarRange(month+'-01');
  const cw=(right-left)/7,ch=(H-top-80)/weeks;
  const clock=new Intl.DateTimeFormat('zh-TW',{timeZone:tz,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  function rect(x,y,w,h,r,color){
    c.fillStyle=color;
    if(!r||!c.roundRect){c.fillRect(x,y,w,h);return}
    c.beginPath();c.roundRect(x,y,w,h,r);c.fill();
  }
  function label(text,x,y,px,color,weight=500,align='left',max=Infinity,done=false){
    c.textAlign=align;c.textBaseline='middle';c.fillStyle=color;
    c.font=(done?'italic ':'')+weight+' '+px+'px '+family;
    const value=shorten(c,text,max);
    c.fillText(value,x,y);
    if(done)rect(x,y,c.measureText(value).width,1.5,0,color);
  }
  rect(0,0,W,H,0,p.bg);
  const [year,m]=month.split('-');
  label(m,left,65,76,p.accent,700);
  label(year+' 年  '+Number(m)+' 月',left+112,47,28,p.text,700);
  label(months[Number(m)-1],left+113,82,19,p.muted,600);
  const weekdays='日一二三四五六';
  for(let n=0;n<7;n++){
    label('星期'+weekdays[n],left+cw*(n+.5),127,20,n===0||n===6?p.rose:p.muted,600,'center');
  }
  let pending=0,completed=0,overflow=0;
  for(let i=0;i<weeks*7;i++){
    const day=shiftDay(start,i),active=day.slice(0,7)===month,now=active&&day===today;
    const col=i%7,weekend=col===0||col===6;
    const x=left+col*cw+3,y=top+Math.floor(i/7)*ch+3,w=cw-6,h=ch-6;
    if(!active)c.globalAlpha=.44;
    rect(x,y,w,h,12,now?p.accent:weekend?p.weekend:p.panel);
    if(now){
      rect(x+2,y+2,w-4,h-4,10,p.today);
      rect(x+9,y+7,39,32,10,p.accent);
    }
    label(String(Number(day.slice(-2))),x+28,y+24,23,now?p.mark:weekend?p.rose:p.text,700,'center');
    c.globalAlpha=1;
    if(!active)continue;
    const holiday=getTaiwanHoliday(day);
    if(holiday)label(holiday.name,x+55,y+24,16,p.holiday,600,'left',w-70);
    else if(now)label('今天',x+56,y+24,16,p.accent,600);
    const rows=orderDay(index(day).filter(e=>!e.deleted_at&&(showDone||!e.completed)),day,tz);
    for(const e of rows)e.completed?completed++:pending++;
    const capacity=Math.max(1,Math.floor((h-48)/25));
    const visible=rows.length>capacity?capacity-1:rows.length;
    for(let n=0;n<visible;n++){
      const e=rows[n],baseline=y+56+n*25;
      const carry=!e.repeat_rule&&dateKeyInZone(e.start_at,tz)<day;
      const time=e.all_day?'全天':carry?'跨日':clock.format(new Date(e.start_at));
      label(time,x+13,baseline,16,e.completed?p.muted:p.accent,600,'left',54);
      label(e.title,x+70,baseline,18,e.completed?p.muted:p.text,500,'left',w-85,!!e.completed);
    }
    if(rows.length>visible){
      overflow+=rows.length-visible;
      label('+ '+(rows.length-visible)+' 筆行程',x+14,y+56+visible*25,16,p.muted,600);
    }
  }
  const stats=pending+' 筆待辦'+(showDone?'   /   '+completed+' 筆已完成':'');
  label(stats,right-4,67,22,p.text,600,'right');
  return {weeks,pending,completed,overflow};
}
