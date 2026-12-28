import test from 'node:test';
import assert from 'node:assert/strict';
import {drawWallpaper,wallpaperOptions} from './wallpaper.js';

function canvas(){
  const labels=[],strokes=[];
  const ctx={scale(){},setTransform(){},fillRect(){},beginPath(){},moveTo(){},lineTo(){},arc(){},fill(){},stroke(){strokes.push(1)},roundRect(){},save(){},restore(){},
    measureText(txt){return {width:Array.from(txt).length*19}},
    fillText(txt,x,y){labels.push({txt,x,y,font:this.font})}};
  return {labels,strokes,getContext:()=>ctx};
}
const config={month:'2026-12',today:'2026-12-28',tz:'Asia/Taipei',index:()=>[],theme:'dark',space:true,showDone:true};
test('PNG renderer always sets the selected physical size and covers 4, 5 and 6 weeks',()=>{
  for(const size of ['1920x1080','1920x1200','2560x1440','2560x1600','3840x2160']){
    for(const [month,weeks] of [['2026-02',4],['2026-12',5],['2026-08',6]]){
      const out=canvas(),report=drawWallpaper(out,{...config,size,month});
      assert.equal(out.width+'x'+out.height,size);assert.equal(report.weeks,weeks);
      assert.ok(out.labels.every(p=>p.x>=0&&p.y>=0&&p.x<=1920&&p.y<=1200));
    }
  }
  assert.throws(()=>wallpaperOptions('9999x9999'));
});
test('wallpaper keeps dates and titles, clips overflow, omits metadata and filters completed entries',()=>{
  const rows=Array.from({length:11},(_,i)=>({title:'會議'+i,description:'不要輸出',start_at:'2026-12-28T04:00:00Z',completed:i===0}));
  rows[1].title='測試'.repeat(40);
  const data={...config,size:'1920x1080',index:d=>d==='2026-12-28'?rows:[]};
  const a=canvas(),report=drawWallpaper(a,data);
  assert.ok(report.overflow>0);
  assert.ok(a.labels.some(p=>p.txt.includes('會議0')&&p.font.includes('italic')));
  assert.ok(a.labels.some(p=>p.txt.endsWith('…')));
  assert.ok(!a.labels.some(p=>p.txt.includes('不要輸出')));
  const b=canvas();drawWallpaper(b,{...data,showDone:false,space:false,theme:'light'});
  assert.ok(!b.labels.some(p=>p.txt.includes('會議0')));
});
