const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));

function workspace(save) {
  const files = ['A','B'].map(id => ({id, name:id, path:id+'.mp4', available:true, kind:'video'}));
  const nodes = new Map(), requests = [], drafts = new Map(), tasks = new Map();
  function node() {
    return {
      children:[], validity:{valid:true}, dataset:{}, style:{removeProperty(){}}, classList:{remove(){},toggle(){}},
      get valueAsNumber(){ return Number(this.value); },
      get firstElementChild(){ return this.children[0]; },
      get childElementCount(){ return this.children.length; },
      append(...items){ this.children.push(...items); }, replaceChildren(...items){ this.children = items; },
      getScreenCTM(){ return {a:1}; }, add(){}, addEventListener(){}, setAttribute(){}, removeAttribute(){}, toggleAttribute(){}
    };
  }
  function el(id) {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  }
  const document = {getElementById:el, createElement:node, createElementNS:node, querySelectorAll:()=>[]};
  const window = {
    WorkspaceLinks:{layoutStore:{read:()=>({}), subscribe(){}}},
    ResultViewport:{bindZoom:()=>({clear(){},layout(){}})},
    createChannelReview:()=>()=>{}, createChannelComparison:()=>()=>{}
  };
  const ctx = vm.createContext({
    document, window, URLSearchParams, ResizeObserver:class {observe(){}}, Option:class {},
    setTimeout, clearTimeout, sessionStorage:{setItem(){}}, location:{protocol:'http:'}, crypto:{randomUUID:()=>'batch'}
  });
  for (const name of ['channel-batch','channel-counts']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/'+name+'.js'), 'utf8'), ctx);
  }
  async function request(route, options) {
    const url = new URL(route, 'http://localhost'), id = url.searchParams.get('file');
    if (url.pathname === '/api/channel/state') {
      return {draft:{num_channels:32,...drafts.get(id)}, task:tasks.get(id), history:[]};
    }
    if (url.pathname === '/api/channel/setup') return {width:640, height:320, bounds:[[0,640]]};
    if (!options) return {available:true, items:[]};
    const body = JSON.parse(options.body);
    requests.push(body);
    if (url.pathname === '/api/channel/batch') return {id:body.id, items:[]};
    if (body.action === 'draft') {
      await save(body);
      drafts.set(body.file, body.settings);
      return {};
    }
    const task = {id:body.file, status:'complete', counts:[0]};
    tasks.set(body.file,task);
    return {task};
  }
  const video = id => channel.select(files.find(file=>file.id===id));
  const channel = window.createChannelWorkspace({request, token:async()=>'', openVideo:video, getFiles:()=>files, feedback(){}});
  const input = el('count-channels');
  async function change(n) { input.value=n; input.oninput(); input.onchange(); await tick(); }
  async function click(id) {
    const control = el('count-'+id);
    assert.ok(!control.hidden && !control.disabled, id+' should be available');
    control.onclick({detail:1});
    await tick();
  }
  return {channel, files, requests, drafts, input, change, click, el, select:async id=>{video(id);await tick();}};
}

test('start retries unsaved settings, staying in setup until the retry succeeds', async () => {
  let offline = true;
  const {channel, requests, change, select, el, click} = workspace(async()=>{if (offline) throw Error('offline');});
  await select('A');
  await change(31);
  assert.match(el('count-draft-error').textContent,/offline/);
  await click('start');
  assert.equal(el('count-draft-warning').hidden,false);
  assert.deepEqual(requests.map(r=>r.action),['draft','draft']);
  offline=false;
  await click('start');
  assert.deepEqual(requests.map(r=>[r.action,r.settings.num_channels]),[['draft',31],['draft',31],['draft',31],['start',31]]);
  assert.equal(channel.hasUnsavedDrafts(),false);
  assert.equal(el('count-draft-warning').hidden,true);
});

test('slow and failed writes stay with their video, including after switching modes', async () => {
  let reject;
  const {channel, requests, drafts, input, change, select, el, click} = workspace(({file})=>{
    if (file==='A' && !reject) return new Promise((_,fail)=>{reject=fail;});
  });
  await select('A');
  await change(25);
  await select('B');
  await click('start');
  assert.equal(requests[1].file,'B');
  assert.equal(requests[1].settings.num_channels,32);
  reject(Error('offline'));
  await tick();
  assert.equal(el('count-draft-warning').hidden,true);
  await channel.flush();
  await select(null);
  await channel.flush();
  assert.equal(requests.length,2);
  assert.equal(channel.hasUnsavedDrafts(),true);
  await select('A');
  assert.equal(input.valueAsNumber,25);
  await click('draft-retry');
  assert.equal(drafts.get('A').num_channels,25);
  assert.equal(channel.hasUnsavedDrafts(),false);
});

test('a stale failure cannot overwrite a newer edit or start with old settings', async () => {
  let reject;
  const {requests, change, select, click, el} = workspace(({settings})=>{
    if (settings.num_channels===31) return new Promise((_,fail)=>{reject=fail;});
  });
  await select('A');
  await change(31);
  await change(22);
  await click('start');
  assert.equal(requests.length,1);
  reject(Error('offline'));
  await tick();
  assert.deepEqual(requests.map(r=>[r.action,r.settings.num_channels]),[['draft',31],['draft',22],['start',22]]);
  assert.equal(el('count-draft-warning').hidden,true);
});

test('switching video during a retry never starts a task for the wrong video', async () => {
  let attempts = 0, finish;
  const {channel, requests, change, select, click, el} = workspace(async()=>{
    if (++attempts === 1) throw Error('offline');
    await new Promise(resolve=>{finish=resolve;});
  });
  await select('A');
  await change(16);
  await click('start');
  assert.equal(el('count-draft-retry').disabled,true);
  await select('B');
  finish();
  await tick();
  assert.deepEqual(requests.map(r=>[r.file,r.action]),[['A','draft'],['A','draft']]);
  assert.equal(channel.hasUnsavedDrafts(),false);
  await click('start');
  assert.equal(requests.at(-1).file,'B');
});

test('batch confirmation uses the recovered per-video settings', async () => {
  let offline = true;
  const {channel, files, requests, change, click, el} = workspace(async()=>{if (offline) throw Error('offline');});
  channel.batch.visible(true);
  channel.batch.stage(files);
  await tick();
  await change(12);
  assert.equal(el('count-batch-next').disabled,true);
  offline=false;
  await click('draft-retry');
  await click('batch-next');
  await click('batch-next');
  await click('batch-next');
  assert.deepEqual(requests.at(-1).settings_by_file,{A:{num_channels:12}, B:{num_channels:32}});
  channel.batch.visible(false);
});
