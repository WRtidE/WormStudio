const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

function source(file,start,end){
  const script=fs.readFileSync(path.join(__dirname,'../web',file),'utf8');
  return script.slice(script.indexOf(start),script.indexOf(end,script.indexOf(start)));
}
function elements(){
  const nodes=new Map();
  return id=>{
    if(!nodes.has(id))nodes.set(id,{disabled:false});
    return nodes.get(id);
  };
}

test('preview correction freezes the displayed sequence; cancel restores playback without a POST',async()=>{
  const el=elements(),requests=[];
  const dialog={showModal(){this.open=true;}};
  const ctx=vm.createContext({el,editDialog:dialog,run:'run1',state:{status:'running',percent:31,token:'token',can_edit_preview_masks:true,
    active:0,stages:[{current:5,total:16,unit:'帧'}]},displayed:{frame:7,sequence:8},steps:1,jump:true,paused:false,editing:false,
    pendingEdit:null,disposed:false,controls(){},AbortSignal,window:{location:{assign(){}}},document:{querySelector(){}},
    fetch:async(_,options)=>{requests.push(JSON.parse(options.body));return {ok:true,json:async()=>({annotation_url:'/'})};}});
  vm.runInContext(source('live-preview.js',"  el('live-edit-mask').onclick",'  window.LivePreview ='),ctx);
  el('live-edit-mask').onclick();
  assert.equal(ctx.paused,true);assert.equal(ctx.steps,0);assert.match(el('mask-edit-progress').textContent,/5 \/ 16/);
  dialog.returnValue='cancel';await dialog.onclose();assert.equal(ctx.paused,false);assert.equal(requests.length,0);
  el('live-edit-mask').onclick();ctx.displayed={frame:11,sequence:12};
  dialog.returnValue='edit';await dialog.onclose();assert.deepEqual(requests,[{run:'run1',sequence:8}]);
  el('live-edit-mask').onclick();ctx.run='new-run';await dialog.onclose();assert.equal(requests.length,1);
});

test('sampled head marks can be revisited and replaced in source coordinates without duplicates',()=>{
  const $=elements(),worm={headPoints:[]},loads=[],timers=new Map();
  const ctx=vm.createContext({$,sampleView:{},sampleGesture:null,sampleReady:true,sampleIndex:0,sampleFrames:[2,8],sampleAdvance:null,
    sampleBounds:[30,10,130,60],sampleCanvas:{width:100,height:50,getBoundingClientRect:()=>({left:0,top:0,width:200,height:100,right:200,bottom:100})},
    setTimeout:f=>{timers.set(1,f);return 1;},clearTimeout:id=>timers.delete(id),active:()=>worm,
    cancelSampleGesture(){ctx.sampleGesture=null;},refresh(){},remember(){},paintSampleMark(){},
    showSample(){timers.clear();loads.push(ctx.sampleIndex);$('#sample-redo').disabled=!worm.headPoints.some(mark=>mark.frame===ctx.sampleFrames[ctx.sampleIndex]);},
    endSampling(){}});
  const script=source('manual_worm_annotation.js','sampleView.onpointerup=',"$('#sample-close').onclick");
  vm.runInContext(script,ctx);
  const click=(x,y)=>{
    ctx.sampleGesture={id:1,x,y,dragged:false};ctx.sampleView.onpointerup({pointerId:1,clientX:x,clientY:y});
  };
  ctx.paintSampleMark=()=>{};
  $('#sample-redo').disabled=true;click(40,20);assert.deepEqual(Array.from(worm.headPoints[0].point),[50,20]);
  timers.get(1)();assert.equal(ctx.sampleIndex,1);
  $('#sample-prev').onclick();assert.equal(ctx.sampleIndex,0);$('#sample-redo').onclick();assert.equal(worm.headPoints.length,0);
  click(60,30);assert.equal(worm.headPoints.length,1);assert.deepEqual(Array.from(worm.headPoints[0].point),[60,25]);
  $('#sample-redo').onclick();assert.equal(timers.size,0);
  assert.deepEqual(loads,[1,0,0,0]);
});
