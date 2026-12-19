const test=require('node:test');
const assert=require('node:assert/strict');
const {build,chambers}=require('../web/result-navigation.js');
const fs=require('node:fs'),vm=require('node:vm');
const item=(sample,status='complete')=>({sample,name:sample+'.mp4',status});

for (const useFrameCallback of [true,false]) {
  test('video and timeline paint together once per '+(useFrameCallback?'video callback':'timeupdate'),()=>{
    const nodes = new Map();
    function element(id) {
      if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(),{setAttribute(){}}));
      return nodes.get(id);
    }
    const video = Object.assign(element('studio-result-video'),{
      videoWidth:320, videoHeight:240, readyState:4, paused:false, currentTime:0,
      pause(){this.paused=true;}
    });
    let paints = 0, nextFrame;
    if (useFrameCallback) video.requestVideoFrameCallback = callback => {nextFrame=callback;};
    Object.assign(element('result-canvas'),{
      closest:()=>element('player'), getBoundingClientRect:()=>({width:320,height:240}),
      getContext:()=>({setTransform(){},clearRect(){},save(){},translate(){},scale(){},restore(){},drawImage(){paints++;}})
    });
    const window = {ResultViewport:require('../web/result-viewport.js')};
    vm.runInNewContext(fs.readFileSync(require.resolve('../web/result-player.js'),'utf8'),{
      window,document:{getElementById:element},ResizeObserver:class {observe(){}}
    });
    const player=window.ResultPlayer;
    let position=-1;
    player.configure({frames:[],fps:10},(time,seeked)=>{
      const index=Math.floor(time*10);
      if (position===index && !seeked) return false;
      position=index;
      player.frame({mask_bbox_crop_xyxy:[index*10,40,index*10+30,70]},index);
      return true;
    });
    player.setVisible(true);
    element('result-focus').onclick();
    paints=0;
    function advance(time) {
      video.currentTime=time;
      if (useFrameCallback) nextFrame(0,{mediaTime:time});
      else video.dispatchEvent(new Event('timeupdate'));
    }
    advance(.5); assert.equal(position,5); assert.equal(paints,1);
    advance(.6); assert.equal(position,6); assert.equal(paints,2);
    advance(.61); assert.equal(paints,3);
    video.paused=true;
    advance(.3); assert.equal(position,6); assert.equal(paints,3);
    video.dispatchEvent(new Event('seeked')); assert.equal(position,3); assert.equal(paints,4);
    player.reset();
    video.paused=false; paints=0;
    advance(.8); assert.equal(position,3); assert.equal(paints,1);
  });
}

test('navigation stays in the submitted order and excludes old, failed and pending jobs',()=>{
  const progress={status:'complete',sample:'first',batch:{items:[item('old'),item('first'),item('last')],
    result_items:[item('first'),item('failed','failed'),item('pending','pending'),item('last')]}};
  const first=build(progress);
  assert.deepEqual(first.items.map(i=>i.sample),['first','last']);
  assert.equal(first.previous,null);assert.equal(first.next.sample,'last');
  const last=build({...progress,sample:'last'});
  assert.equal(last.previous.sample,'first');assert.equal(last.next,null);
});

test('opening unrelated history never borrows neighbours from a previous batch',()=>{
  const result=build({status:'complete',sample:'history',video_name:'history.mp4',
    batch:{result_items:[item('first'),item('last')]}});
  assert.deepEqual(result.items.map(i=>i.sample),['history']);
  assert.equal(result.grouped,false);assert.equal(result.previous,null);assert.equal(result.next,null);
});

test('empty and legacy sessions do not fall back to the global completed catalogue',()=>{
  assert.equal(build(null).index,-1);
  const result=build({status:'running',sample:'active',batch:{items:[item('old')]}});
  assert.equal(result.items.length,0);assert.equal(result.next,null);
  const single=build({status:'complete',sample:'one',video_name:'one.mp4'});
  assert.equal(single.index,0);assert.equal(single.items.length,1);
});

test('a running or failed last chamber keeps earlier results visible, including after restart',()=>{
  const rows=[{...item('first'),chamber_id:1},{...item('second','failed'),chamber_id:2}];
  for(const status of ['running','failed','cancelled']){
    const progress={sample:'second',status,batch:{result_items:rows}};
    assert.deepEqual(chambers(progress),rows);
  }
  assert.deepEqual(chambers({sample:'',status:'ready',batch:{result_items:rows}}),rows);
  assert.deepEqual(chambers({sample:'unrelated',status:'complete',batch:{result_items:rows}}),[]);
});

function headReview(){
  const source=fs.readFileSync(require.resolve('../web/studio-results.js'),'utf8');
  const buttons=new Map(),calls=[],refreshes=[];
  function node(){return {disabled:false,children:[],dataset:{},append(...items){this.children.push(...items)},replaceChildren(){this.children=[]},
    showModal(){this.open=true;},close(){this.open=false;}};}
  const el=id=>{if(!buttons.has(id))buttons.set(id,node());return buttons.get(id);};
  const video={seeking:false,readyState:4,pause(){this.paused=true;}};
  const context=vm.createContext({el,video,timeline:{sample:'first'},latest:{sample:'first',token:'session'},worm:2,position:37,
    submittingHead:false,headAnchors:{},rowAt:()=>({head_review_allowed:true}),document:{createElement:node},
    ReviewExport:require('../web/review-export.js'),AbortController,renderPhenotypes:{selected:()=>2},
    text:(id,value)=>{el(id).textContent=value;},window:{addEventListener(){},StudioWorkspace:{
      canStart:()=>true,exportSamples:()=>({video:new Set(['first']),group:new Set(['first','second'])}),
      refreshSession:async r=>refreshes.push(r)}},
    fetch:(url,options)=>new Promise(resolve=>calls.push({url,options,resolve}))});
  const run=code=>vm.runInContext(code,context);
  run(source.slice(source.indexOf('function canEditHead('),source.indexOf("el('head-first').onclick")));
  run(source.slice(source.indexOf('function trackApplication('),source.indexOf("el('head-auto').onclick")));
  run(source.slice(source.indexOf('function renderAnchors('),source.indexOf('function identityPair(')));
  context.updateHeadButtons();return {context,el,calls,refreshes,video,run};
}
test('head edits replace the choice on one frame, allow individual cancellation, and submit one scoped batch',async()=>{
  const {el,calls,refreshes,context,video,run}=headReview();
  el('head-a').onclick();el('head-b').onclick();context.position=52;el('head-a').onclick();
  run("stageReview('remove:old',{id:'old',frame:2});stageReview('remove:keep',{id:'keep',frame:3})");
  el('head-staged-list').children[3].children[0].onclick();
  assert.equal(video.paused,true);assert.equal(calls.length,0);
  const apply=el('head-apply').onclick();await el('head-apply').onclick();
  assert.equal(calls.length,1);assert.equal(calls[0].url,'/api/apply-head-reviews');
  assert.deepEqual(JSON.parse(calls[0].options.body),{sample:'first',worm_id:2,add:[{frame:37,endpoint:1},{frame:52,endpoint:0}],remove_ids:['old']});
  calls[0].resolve({ok:false,json:async()=>({error:'请重试'})});await apply;
  assert.equal(el('head-staged-list').children.length,3);
  context.latest={sample:'another',token:'other'};run('renderStaged()');assert.equal(el('head-staged').hidden,true);
  context.latest={sample:'first',token:'session'};run('renderStaged()');
  const retry=el('head-apply').onclick();calls[1].resolve({ok:true,json:async()=>({ok:true,sample:'new'})});await retry;
  run("trackApplication({status:'running',sample:'new'});trackApplication({status:'complete',sample:'other'})");
  assert.equal(run('stagedReviews.size'),1);
  run("trackApplication({status:'complete',sample:'new'});renderStaged()");
  assert.equal(refreshes.length,1);assert.equal(el('head-staged').hidden,true);
});
test('seeking and read-only results cannot stage head choices, and clearing discards all items',()=>{
  const {el,video,context,run}=headReview();
  video.seeking=true;el('head-a').onclick();assert.equal(run('stagedReviews.size'),0);
  video.seeking=false;el('head-a').onclick();el('head-clear').onclick();assert.equal(run('stagedReviews.size'),0);
  context.latest.read_only=true;context.updateHeadButtons();assert.equal(el('head-a').disabled,true);
});

test('replacing confirmed marks is one cancellable edit, limited to the chosen worm and frame',async()=>{
  const {context,el,calls,run}=headReview();
  context.headAnchors={1:[{id:'other-worm',frame:37}],2:[
    {id:'old',frame:37},{id:'also-old',frame:37},{id:'other-frame',frame:39}]};
  context.rowAt=()=>({head_review_allowed:true,endpoint_labels:['H','T']});
  run('renderStaged()');
  const anchors=el('head-anchor-list'), edits=el('head-staged-list');
  el('head-b').onclick();
  assert.equal(edits.children.length,1);
  assert.match(edits.children[0].textContent,/替换.*2.*T/);
  assert.deepEqual(anchors.children.map(row=>row.children[1].disabled),[true,true,false]);
  edits.children[0].children[0].onclick();
  assert.equal(anchors.children[0].children[1].disabled,false);
  await el('head-apply').onclick();
  assert.equal(calls.length,0);
  anchors.children[0].children[1].onclick();
  el('head-a').onclick();el('head-b').onclick();
  assert.equal(edits.children.length,1);
  const apply=el('head-apply').onclick();
  assert.deepEqual(JSON.parse(calls[0].options.body),{sample:'first',worm_id:2,
    add:[{frame:37,endpoint:1}],remove_ids:['old','also-old']});
  calls[0].resolve({ok:true,json:async()=>({ok:true,sample:'new'})});await apply;
  run("trackApplication({status:'failed',sample:'new'});renderStaged()");
  assert.equal(run('stagedReviews.size'),1);
  assert.equal(context.headAnchors[2].length,3);
});

test('export badges and actions cover only requested edits and never silently use old data after failure',async()=>{
  const {context,el,run}=headReview(), files=[];
  el('head-a').onclick();
  run("worm=3;stageReview('remove:old',{id:'old',frame:1})");
  run("latest.sample=timeline.sample='second';stageReview('remove:b',{id:'b',frame:1})");
  run("latest.sample=timeline.sample='first';worm=2;renderStaged()");
  for(const [id,n] of Object.entries({'summary-export':1,'summary-export-all':2,'export-video':2,'export-group':3}))
    assert.equal(el(id).dataset.reviewCount,n+' 项修正未应用');
  const start=wormId=>context.exportMetrics({samples:new Set(['first']),wormId,label:'单虫',download:r=>files.push(r)});
  start(9);assert.equal(files.length,1);
  start(2);assert.equal(el('review-export-dialog').open,true);
  assert.match(el('review-export-versions').children[0].textContent,/first.*线虫 2/);
  el('review-export-cancel').onclick();assert.equal(files.length,1);
  start(2);el('review-export-old').onclick();
  assert.equal(files.length,2);assert.equal(files[1].size,0);
  assert.equal(run('stagedReviews.size'),3);
  context.window.StudioWorkspace.recomputeExport=async()=>{throw Error('计算失败');};
  start(2);await el('review-export-new').onclick();
  assert.match(el('review-export-status').textContent,/暂存.*保留.*计算失败/);
  assert.equal(files.length,2);assert.equal(run('stagedReviews.size'),3);
  const updated=new Map([['first',{sample:'new'}]]);
  context.window.StudioWorkspace.recomputeExport=async()=>updated;
  await el('review-export-new').onclick();
  assert.equal(files[2],updated);assert.equal(run('stagedReviews.size'),2);
  assert.equal(el('summary-export').dataset.reviewCount,undefined);
  assert.equal(el('summary-export-all').dataset.reviewCount,'1 项修正未应用');
});

test('head choices cannot be staged or applied while saved anchors are unavailable',async()=>{
  const {context,el,calls,run}=headReview();
  context.headAnchors=null;
  context.updateHeadButtons();
  assert.equal(el('head-b').disabled,true);
  el('head-b').onclick();
  assert.equal(run('stagedReviews.size'),0);
  context.headAnchors={};context.updateHeadButtons();
  el('head-a').onclick();context.headAnchors=null;
  run('renderStaged()');
  assert.equal(el('head-apply').disabled,true);
  await el('head-apply').onclick();
  assert.equal(calls.length,0);
});

test('identity decisions pin the original edge and review, reject double clicks, and ignore stale replies',async()=>{
  const {context,el,calls,refreshes,run}=headReview();
  const source=fs.readFileSync(require.resolve('../web/studio-results.js'),'utf8');
  context.identityEdge={id:'A'};
  context.stopIdentity=()=>{};
  let closes=0;
  el('identity-dialog').close=()=>closes++;
  run(source.slice(source.indexOf('let submittingIdentity='),source.indexOf('function seek(')));
  const first=el('identity-same').onclick();
  for(const key of ['edge','same','different','unknown','undo'])assert.equal(el('identity-'+key).disabled,true);
  await el('identity-different').onclick();
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'/api/review-identity');
  assert.equal(calls[0].options.headers['X-Annotation-Token'],'session');
  assert.deepEqual(JSON.parse(calls[0].options.body),{sample:'first',link_id:'A',decision:'same'});
  context.identityEdge={id:'B',review:{id:'review-B'}};
  calls[0].resolve({ok:true,json:async()=>({ok:true})});await first;
  assert.equal(closes,0);assert.equal(refreshes.length,0);
  assert.equal(el('identity-edge').disabled,false);
  const undo=el('identity-undo').onclick();
  assert.equal(calls[1].url,'/api/remove-identity-review');
  assert.deepEqual(JSON.parse(calls[1].options.body),{sample:'first',review_id:'review-B'});
  calls[1].resolve({ok:false,json:async()=>({error:'重试'})});await undo;
  assert.equal(el('identity-message').textContent,'重试');
  assert.equal(el('identity-undo').disabled,false);
  const retry=el('identity-undo').onclick();
  calls[2].resolve({ok:true,json:async()=>({ok:true})});await retry;
  assert.equal(closes,1);assert.equal(refreshes.length,1);
  context.latest.read_only=true;
  await el('identity-same').onclick();assert.equal(calls.length,3);
});

test('the scrubber keeps all uncertain intervals yellow while filters and annotation follow the selected worm',async()=>{
 const source=fs.readFileSync(require.resolve('../web/studio-results.js'),'utf8');
 const nodes=new Map(),seeks=[];
 const node=()=>({children:[],style:{},dataset:{},replaceChildren(){this.children=[];},append(n){this.children.push(n);},
  focus(){},scrollIntoView(){},querySelector(){return this;}});
 const el=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
 const dimensions=Object.fromEntries(['source','mask','pose','identity','head','scale'].map(k=>[k,k]));
 const good=Object.fromEntries(Object.keys(dimensions).map(k=>[k,{valid:true,status:'passed'}]));
 const clean={worm_id:1,head_confirmed:true,head_review_allowed:true,posture_valid:true,display_source:'formal',
  measurement_mode:'pixels',speed_px_s:null,quality:{dimensions:{...good,scale:{valid:false,status:'pixels'}}}};
 const candidate={...clean,head_confirmed:false,head_direction_tracked:true};
 const partial={...clean,head_review_allowed:false};
 const mask={...candidate,head_review_allowed:false,quality:{dimensions:{...good,mask:{valid:false,status:'rejected'}}}};
 const rows=[candidate,clean,partial,mask,clean,candidate];
 const timeline={frame_count:rows.length,frames:rows.map(r=>[r,{...clean,worm_id:2}]),
  review_plan:{intervals:[{worm_id:1,action:'confirm_head',start:5,end:5,target:5}]}};
 const ctx=vm.createContext({el,dimensions,latest:{},timeline,worm:1,position:0,ranges:[],reviewTasks:[],
  document:{createElement:node},video:{pause(){}},showEvents(){},
  renderReviewPlan(){},text:(id,v)=>{el(id).textContent=v;},seek:f=>seeks.push(f)});
 ctx.rowAt=f=>timeline.frames[f]?.find(r=>r.worm_id===ctx.worm);
 vm.runInContext(source.slice(source.indexOf('  function needsReview('),source.indexOf('  let reviewTasks')),ctx);
 const filter=el('result-issue-filter'),button=el('timeline-review-go'),track=el('result-quality-track');
 filter.value='all';ctx.issueRanges();assert.deepEqual(Array.from(ctx.ranges,r=>[r.start,r.end]),[[0,0],[2,3],[5,5]]);
 const painted=track.children.map(n=>({...n.style}));
 filter.value='mask';ctx.issueRanges();assert.deepEqual(Array.from(ctx.ranges,r=>[r.start,r.end]),[[3,3]]);
 assert.deepEqual(track.children.map(n=>({...n.style})),painted);
 ctx.position=3;ctx.showTimelineReview(rows[3]);assert.equal(button.value,'5');
 await button.onclick({currentTarget:button});assert.deepEqual(seeks,[5]);assert.equal(el('head-correction').open,true);
 ctx.position=0;ctx.showTimelineReview(rows[0]);assert.equal(button.value,'0');assert.equal(button.dataset.action,'head');
 ctx.position=2;ctx.showTimelineReview(rows[2]);assert.equal(button.value,'2');assert.equal(button.dataset.action,'inspect');
 ctx.latest.read_only=true;ctx.position=0;ctx.showTimelineReview(rows[0]);assert.equal(button.dataset.action,'inspect');
 ctx.worm=2;ctx.issueRanges();ctx.showTimelineReview(ctx.rowAt(0));assert.equal(el('timeline-review').hidden,true);
 assert.equal(track.children.length,0);
 timeline.frames=[[{...clean,display_source:'diagnostic_candidate'}]];timeline.frame_count=1;ctx.worm=1;
 ctx.issueRanges();assert.equal(track.children[0].style.width,'100%');assert.ok(!track.children[0].style.left.includes('NaN'));
 assert.equal(ctx.needsReview({...clean,contact_bridge:{measured:true}},'pose'),true);
 assert.equal(ctx.needsReview(null,'all'),true);
});

test('the review banner opens the recommended frame for the selected worm and hides when quality needs no action',()=>{
 const source=fs.readFileSync(require.resolve('../web/studio-results.js'),'utf8'),calls=[],nodes=new Map();
 const el=id=>{if(!nodes.has(id))nodes.set(id,{});return nodes.get(id);};
 const subject={worm_id:2,head:{confirmation_needed:false},metrics:[]};
 const report={worms:[subject],review_plan:{intervals:[]}};
 const ctx=vm.createContext({el,text:(id,v)=>{el(id).textContent=v},timeline:null,latest:{sample:'sample',phenotypes:report},
  renderPhenotypes:{selected:()=>2},updateExportBadges(){},openFrame:(...args)=>calls.push(args)});
 vm.runInContext(source.slice(source.indexOf('function updateReviewAction()'),source.indexOf('  function openFrame(')),ctx);
 ctx.updateReviewAction();assert.equal(el('review-action-bar').hidden,true);
 report.review_plan.intervals=[{worm_id:9,target:1},{worm_id:2,target:4,action:'inspect'},{worm_id:2,target:7,action:'confirm_head'}];
 ctx.updateReviewAction();el('review-action-go').onclick();assert.deepEqual(calls,[[2,7,true]]);
 report.review_plan.intervals=[];subject.head.confirmation_needed=true;subject.metrics=[{key:'head_cycle_amplitude_deg',value:null}];
 ctx.updateReviewAction();assert.equal(el('review-action-bar').hidden,false);
});
