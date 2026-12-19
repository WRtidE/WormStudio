const test=require('node:test');
const assert=require('node:assert/strict');
const {collect,recompute,revisedBatch}=require('../web/review-export.js');
const complete=sample=>({status:'complete',sample,token:'session',video_name:sample+'.mp4',
  phenotypes:{worms:[{worm_id:1},{worm_id:2}]}});
const edits=new Map([['frame:0',{frame:0,endpoint:1,replaces:['old']}]]);
const staged=new Map([['["a",1]',edits],['["a",2]',new Map([['remove:b',{id:'b'}]])],
  ['["c",2]',edits],['["unrelated",1]',edits]]);
const groups=collect(staged,new Set(['a','c']));

test('group export recomputes each affected run once and preserves unedited rows and versions',async()=>{
  const calls=[];
  let state=complete('a');
  const request=async (url,options)=>{
    if(url==='/api/progress')return state;
    const body=JSON.parse(options.body);
    calls.push([url,body]);
    assert.equal(options.headers['X-Annotation-Token'],'session');
    if(url==='/api/open-run'){state=complete(body.sample);return {ok:true};}
    state=complete(body.sample+'-new');
    return {sample:state.sample};
  };
  const results=await recompute(groups,state,request,new AbortController().signal,()=>{});
  assert.deepEqual(calls.map(c=>c[0]),['/api/apply-head-reviews','/api/open-run','/api/apply-head-reviews']);
  assert.deepEqual(calls[0][1].reviews,[{worm_id:1,add:[{frame:0,endpoint:1}],remove_ids:['old']},
    {worm_id:2,add:[],remove_ids:['b']}]);
  const items=['a','b','c'].map(sample=>({sample})), reports={a:{old:true},b:{old:true}};
  const [rows,data]=revisedBatch(items,reports,results);
  assert.deepEqual(rows.map(r=>r.sample),['a-new','b','c-new']);
  assert.equal(data['c-new'].sample,'c-new');
  assert.equal(data.b,reports.b);
  assert.equal(items[0].sample,'a');
  assert.equal(reports['a-new'],undefined);
});

test('no stale fallback for interrupted, incomplete, failed or switched tasks',async()=>{
  for(const data of [complete('other'),{...complete('new'),status:'failed'},
    {...complete('new'),status:'cancelled'},{...complete('new'),phenotypes:{worms:[{worm_id:1}]}}]){
    const request=async url=>url==='/api/progress'?data:{sample:'new'};
    await assert.rejects(recompute(groups,complete('a'),request,new AbortController().signal,()=>{}));
  }
  const abort=new AbortController();
  await assert.rejects(recompute(groups,complete('a'),async()=>{
    abort.abort();return {sample:'new'};
  },abort.signal,()=>{}),{name:'AbortError'});
  assert.equal(staged.size,4);
});
