'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../web/manual_worm_annotation.js'),'utf8');
const start=source.indexOf('function frameMetricsRoi('),end=source.indexOf("$('#calculate-frame-metrics').onclick=calculateFrameMetrics;")+"$('#calculate-frame-metrics').onclick=calculateFrameMetrics;".length;
function fixture(){
 const nodes=new Map();function node(){return{children:[],value:'',checked:false,get options(){return this.children},replaceChildren(...items){this.children=items},append(...items){this.children.push(...items)}};}
 const $=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)};
 $('#scale').value='2';
 const worm={confirmed:true,mask:{toDataURL:()=> 'mask-png'}};
 const context=vm.createContext({$,document:{createElement:node},state:{frame:4},selected:1,objects:new Map([[1,worm]]),roi:[0,0,100,100],calibrationPending:false,step:2,busy:false,saved:false,poly:[],chamberLabel:id=>'线虫 '+id,setBusy:value=>{context.busy=value},draw(){},annotationPost:async()=>({frame:4,pose_available:true,metrics:[{key:'area',label:'当前帧面积',value:0,unit:'μm²'}]})});
 context.encodedMask=canvas=>canvas.toDataURL();
 context.Option=class{constructor(text,value){this.text=text;this.value=value;}};
 vm.runInContext(source.slice(start,end),context);return{context,nodes,worm,run:code=>vm.runInContext(code,context)};
}
test('confirmed frame measurements become stale after ROI, scale, unit, frame or mask confirmation changes',async()=>{
 const f=fixture();await f.run('calculateFrameMetrics()');assert.ok(f.run('currentFrameMetrics()'));
 for(const update of ["roi=[1,0,100,100]","$('#scale').value='3'","$('#pixel-mode').checked=true","state.frame=5"]){
  const f=fixture();await f.run('calculateFrameMetrics()');f.run(update);assert.equal(f.run('currentFrameMetrics()'),null);
 }
 f.worm.confirmed=false;assert.equal(f.run('currentFrameMetrics()'),null);
});
test('late response cannot appear on a changed frame and real zero is not replaced by missing',async()=>{
 const f=fixture();await f.run('calculateFrameMetrics()');f.run('refreshFrameMetrics()');
 assert.equal(f.nodes.get('#annotation-metrics-values').children[0].children[1].textContent,'0 μm²');
 let resolve;f.context.annotationPost=()=>new Promise(r=>{resolve=r});const request=f.run('calculateFrameMetrics()');f.run('state.frame=9');resolve({frame:4,metrics:[]});await request;assert.equal(f.run('currentFrameMetrics()'),null);
});
test('unconfirmed masks do not trigger a measurement request',async()=>{
 const f=fixture();f.worm.confirmed=false;f.context.annotationPost=()=>{throw Error('should not request')};
 await f.run('calculateFrameMetrics()');f.run('refreshFrameMetrics()');assert.equal(f.nodes.get('#calculate-frame-metrics').disabled,true);
});

test('scrubbing saves once and keeps the preview until the new image and draft are ready without navigation',async()=>{
 const nodes=new Map();
 const $=id=>{
  if(!nodes.has(id))nodes.set(id,{value:'',checked:false,getContext:()=>({drawImage(){}})});
  return nodes.get(id);
 };
 let finishDraft,finishPreview,finishImage,finishRead,handoff;
 const calls=[];
 const original={id:'base',style:{cssText:'width:300px'},replaceWith(image){calls.push(image.src);}};
 const context=vm.createContext({$,state:{token:'old',frame:3,frame_count:12},step:2,
  base:original,history:['old'],navigationPointers:new Map(),canvasHint(){},render(){calls.push('paint');},active:()=>null,
  Image:class{style={};naturalWidth=100;naturalHeight=50;decode(){return new Promise(resolve=>{finishImage=resolve;})}},
  readFrameDraft:()=>new Promise(resolve=>{finishRead=resolve;}),
  readAnnotationState:async()=>({token:'new',frame:9,width:100,height:50,frame_count:12}),
  decodeDraftObjects:async d=>d.objects,enhancedRequest:null,
  initDrafts:async(transition,draft)=>{calls.push(draft.decoded[0]);},
  busy:false,saved:false,allowLeave:false,W:100,H:50,zoom:2,panX:18,panY:-3,viewport:{scrollLeft:24,scrollTop:6},roi:[0,0,80,50],selected:1,
  calibration:{frame:3,points:[[0,0],[50,0]],length_um:25},
  frameMetricsScaleReady:()=>true,blockForPolygon:()=>false,setBusy:v=>{context.busy=v;},say(){},
  fetch:async url=>{calls.push(url);return {ok:true,blob:()=>new Promise(r=>{finishPreview=r;})};},
  createImageBitmap:async()=>({close(){}}),draftSaver:{mark(){},flush:()=>new Promise(r=>{finishDraft=r;}),stop(){}},
  annotationPost:async(url,body)=>{calls.push([url,body.frame]);return {token:'new'};},
  window:{history:{replaceState:value=>{handoff=value.annotationSwitch;}}},
  location:{reload:()=>assert.fail('must not navigate')}
 });
 const run=js=>vm.runInContext(js,context);
 run(source.slice(source.indexOf('const anchorSlider='),source.indexOf("$('#pan-tool').onclick")));
 $('#scale').value='0.5';
 const preview=run('previewAnchor(6)');
 await run('previewAnchor(9)');
 assert.deepEqual(calls,['/api/scrub-preview?frame=6']);
 const change=run('switchAnchor(9)');
 await run('switchAnchor(8)');
 finishPreview();await preview;
 assert.notEqual($('#anchor-preview').hidden,false);
 $('#anchor-preview').hidden=false;
 finishDraft();await new Promise(setImmediate);
 assert.equal(context.busy,true);assert.equal(context.base,original);assert.equal(context.draftSaver,null);
 finishRead({body:{objects:['new mask']}});await new Promise(setImmediate);
 assert.equal($('#anchor-preview').hidden,false);assert.equal(context.base,original);
 finishImage();await change;
 assert.deepEqual(calls,['/api/scrub-preview?frame=6',['/api/annotation-frame',9],'new mask','paint','/image.png?frame=9']);
 assert.equal(context.base.style.cssText,original.style.cssText);assert.equal(context.history.length,0);
 assert.equal(context.state.frame,9);assert.equal(context.state.token,'new');
 assert.equal($('#anchor-preview').hidden,true);assert.equal(context.busy,false);
 assert.equal(handoff.fromFrame,3);assert.deepEqual({...handoff.view},{zoom:2,fit:false,panX:18,panY:-3,left:24,top:6});
 assert.equal(handoff.token,'new');assert.equal(handoff.step,2);assert.equal(handoff.units.scale,'0.5');
 assert.equal(handoff.units.calibration.frame,3);assert.equal(handoff.objects,undefined);
});

test('a late preview cannot cover a later drag to the same position',async()=>{
 const painted=[],nodes=new Map(),pending=[];
 const $=id=>{
  if(!nodes.has(id))nodes.set(id,{getContext:()=>({drawImage:b=>painted.push(b.id)})});
  return nodes.get(id);
 };
 const ctx=vm.createContext({$,state:{frame:0,frame_count:10,token:'old'},busy:false,saved:false,
  fetch:()=>new Promise(resolve=>pending.push(id=>resolve({ok:true,blob:async()=>id}))),
  createImageBitmap:async id=>({id,close(){}})});
 vm.runInContext(source.slice(source.indexOf('const anchorSlider='),source.indexOf('async function prepareAnchor(')),ctx);
 const reading=ctx.previewAnchor(5);
 ctx.resetFramePicker();ctx.state.token='new';
 await ctx.previewAnchor(5);
 pending.shift()('old');await new Promise(setImmediate);
 assert.deepEqual(painted,[]);
 pending.shift()('new');await reading;
 assert.deepEqual(painted,['new']);
});

test('failed switches keep the old editor only while its server token is still valid',async()=>{
 for(const outcome of ['unsaved','rejected','lost-response','stale-image']){
  const nodes=new Map(),$=id=>{
   if(!nodes.has(id))nodes.set(id,{replaceChildren(link){this.link=link;}});
   return nodes.get(id);
  };
  let stopped=false,posts=0,reloads=0;
  const ctx=vm.createContext({$,state:{token:'old',frame:3,frame_count:10},busy:false,saved:false,
   document:{createElement:()=>({})},window:{history:{replaceState(){}}},location:{reload:()=>reloads++},
   step:1,roi:null,selected:1,zoom:1,panX:0,panY:0,viewport:{},frameMetricsScaleReady:()=>false,
   setBusy:v=>{ctx.busy=v;},blockForPolygon:()=>false,say(){},
   draftSaver:{mark(){},stop(){stopped=true;},async flush(){if(outcome==='unsaved')throw Error('unsaved');}},
   annotationPost:async()=>{posts++;if(outcome==='stale-image')return {token:'new'};throw Error('failed');},
   readAnnotationState:async()=>({token:outcome==='rejected'?'old':'changed'}),
   Image:class{async decode(){}},readFrameDraft:async()=>({body:null})});
  vm.runInContext(source.slice(source.indexOf('const anchorSlider='),source.indexOf("$('#pan-tool').onclick")),ctx);
  await ctx.switchAnchor(7);
  const locked=['lost-response','stale-image'].includes(outcome);
  assert.equal(posts,outcome==='unsaved'?0:1);
  assert.equal(ctx.busy,locked);
  assert.equal(stopped,locked);
  assert.equal(reloads,0);
  if(locked){
   assert.equal(ctx.draftSaver,null);
   $('#anchor-position').link.onclick({preventDefault(){}});
   assert.equal(reloads,1);
  }else assert.equal($('#anchor-slider').value,3);
 }
});

test('switching recognition frames carries calibration but restores only destination masks',async()=>{
 const nodes=new Map(),$=id=>{if(!nodes.has(id))nodes.set(id,{dataset:{},removeAttribute(){}});return nodes.get(id);};
 const history={state:{annotationSwitch:{token:'target'}},replaceState(value){this.state=value;}};
 const c=vm.createContext({$,window:{history},state:{chamber_mode:true,token:'target'},step:1,objects:new Map(),selected:1,roi:null,
  calibration:null,calibrationPending:false,scalePoints:[],scalePointMethod:'manual',poly:[],
  mode:'sam_positive',modes:{sam_positive:true},empty:()=>({pixels:0}),decode:async mask=>({mask}),
  active:()=>c.objects.get(c.selected),showStep:n=>{c.step=n;},setMode(){},refresh(){},draw(){},
  say:(message,kind)=>{if(kind==='error')throw Error(message);},
  createDraftAutosave:require('../web/draft-autosave.js').createDraftAutosave,draftSaver:null,
  encodedMask:mask=>mask.mask||'',analysisMethod:()=>'body_sequence',CURRENT_HEAD_DETECTION:'twardis',
  measureCalibration(){},calibrationText:()=>'μm/px'
 });
 const run=js=>vm.runInContext(js,c);
 for(const [start,end] of [['function selectObject','function chamberLabel'],['function newWorm','function add('],['function draftBody','async function saveDraft']]){
  run(source.slice(source.indexOf(start),source.indexOf(end)));
 }
 const transition={step:2,regions:[[24,[12,0,80,40]]],selected:24,contrast:'edge_refine',
  units:{pixelMode:false,scale:'0.75',calibration:{frame:3,points:[[0,0],[20,0]],length_um:15},scalePoints:[[0,0],[20,0]]}};
 let body=null;
 c.fetch=async()=>({ok:true,json:async()=>({body})});c.transition=transition;
 await run('initDrafts(transition)');
 assert.equal(c.step,2);assert.equal(c.selected,24);assert.equal($('#scale').value,'0.75');
 assert.equal(c.objects.get(24).confirmed,false);assert.equal(c.objects.get(24).area,0);
 assert.deepEqual(c.roi,[12,0,80,40]);
 c.annotationPost=async()=>{throw Error('写入失败');};
 await assert.rejects(c.draftSaver.flush(),/写入失败/);
 assert.equal(history.state.annotationSwitch.token,'target');
 c.annotationPost=async(_url,draft)=>{body=draft;};
 await c.draftSaver.flush();
 assert.equal(history.state,null);
 c.calibration=null;c.selected=1;c.step=1;
 await run('initDrafts(null)');
 assert.equal(c.calibration.frame,3);assert.equal(c.selected,24);assert.equal(c.step,2);
 body={objects:[[24,{mask:'target-mask',confirmed:true}]],selected:24,roi:[11,0,81,41],
  step:1,mode:'view',scale:'1',pixelMode:true,trackingContrast:'none'};
 await run('initDrafts(transition)');
 assert.equal(c.step,2);assert.equal(c.objects.get(24).mask.mask,'target-mask');
 assert.equal(c.objects.get(24).confirmed,true);assert.equal(c.calibration.frame,3);
 assert.equal($('#pixel-mode').checked,false);assert.deepEqual(c.roi,[11,0,81,41]);
 await c.draftSaver.flush();
 assert.equal(body.objects[0][1].mask,'target-mask');
});
test('confirmation starts on the active chamber and switches measurements without switching the annotation target',async()=>{
 const f=fixture(),c=f.context,calls=[];
 c.state.chamber_mode=true;c.step=3;c.selected=24;c.objects.clear();
 for(const id of [24,22,23])c.objects.set(id,{confirmed:true,roi:[id,0,id+1,50],mask:{toDataURL:()=>String(id)}});
 c.roi=c.objects.get(24).roi;
 let fail=true;
 c.annotationPost=async(_url,body)=>{
  calls.push(body.worm_id);
  assert.equal(body.mask,String(body.worm_id));assert.equal(body.roi,c.objects.get(body.worm_id).roi);
  if(fail&&body.worm_id===23)throw Error('轮廓超出区域');
  return {metrics:[{key:'area',label:'当前帧面积',value:body.worm_id,unit:'μm²'}]};
 };
 f.run('refreshFrameMetrics()');
 const picker=f.nodes.get('#annotation-metrics-chamber');
 const choose=async value=>{picker.value=value;await picker.onchange();};
 const cells=id=>f.nodes.get(id).children[0].children.map(n=>n.textContent);
 assert.equal(picker.value,'24');assert.deepEqual(picker.options.map(o=>o.value),['22','23','24','all']);
 await f.run('calculateFrameMetrics({missingOnly:true})');
 assert.deepEqual(calls,[24]);assert.deepEqual(cells('#annotation-metrics-values'),['面积','24 μm²']);
 await choose('22');assert.deepEqual(cells('#annotation-metrics-values'),['面积','22 μm²']);
 await choose('23');assert.equal(f.nodes.get('#annotation-metrics-table').hidden,true);
 assert.match(f.nodes.get('#annotation-metrics-status').textContent,/轮廓超出区域/);
 await choose('24');assert.doesNotMatch(f.nodes.get('#annotation-metrics-status').textContent,/超出区域/);
 assert.deepEqual(calls,[24,22,23]);assert.equal(c.selected,24);assert.equal(c.roi,c.objects.get(24).roi);
 fail=false;await choose('all');
 assert.deepEqual(calls,[24,22,23,23]);assert.deepEqual(cells('#annotation-metrics-columns'),['指标','槽 22','槽 23','槽 24']);
 assert.deepEqual(cells('#annotation-metrics-values'),['面积','22','23','24']);
 await choose('23');assert.deepEqual(cells('#annotation-metrics-values'),['面积','23 μm²']);
 assert.equal(f.nodes.get('#annotation-metrics-columns').children.length,0);
 c.step=2;f.run('refreshFrameMetrics()');assert.equal(f.nodes.get('#annotation-metrics-picker').hidden,true);
 assert.deepEqual(cells('#annotation-metrics-values'),['面积','24 μm²']);
});
