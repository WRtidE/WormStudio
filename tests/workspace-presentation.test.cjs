const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

test('workspace path and open-file shortcut use the Chromium host, including the legacy platform API', () => {
  function hints(navigator) {
    const window = {};
    vm.runInNewContext(read('src/platforms/workspace-ui.js'), {window, navigator});
    return window.WorkspacePlatform;
  }
  const windows = hints({platform:'Win32'});
  assert.equal(windows.openShortcut,'Ctrl O');
  assert.ok(path.win32.isAbsolute(windows.videoPathExample));
  const mac = hints({userAgentData:{platform:'macOS'}, platform:'Win32'});
  assert.equal(mac.openShortcut,'⌘ O');
  assert.ok(mac.videoPathExample.startsWith('/Users/'));
  assert.equal(hints({platform:'MacIntel'}).openShortcut,mac.openShortcut);
  assert.ok(hints({platform:'Linux x86_64'}).videoPathExample.startsWith('/home/'));
});

test('evaluation controls stay locked until there are tasks, and loading requires a selected task', async () => {
  const html = read('web/studio.html');
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) {
      const tag = html.match(new RegExp('<[^>]+\\bid="'+id+'"[^>]*>'))?.[0] || '';
      nodes.set(id, Object.assign(new EventTarget(), {
        disabled:/\bdisabled\b/.test(tag), value:'', children:[], style:{}, classList:{toggle(){}},
        replaceChildren(){ this.children=[]; }, append(...children){ this.children.push(...children); }
      }));
    }
    return nodes.get(id);
  }
  element('eval-canvas').getContext = () => ({clearRect(){}});
  const window = Object.assign(new EventTarget(), {location:{protocol:'http:'}});
  const roles = ['eval-author','eval-role','eval-load'];
  let replies = [];
  vm.runInNewContext(read('web/studio-evaluation.js'), {
    window, document:{getElementById:element, createElement:() => ({append(){}}), querySelectorAll:() => []},
    localStorage:{getItem(){return '';},setItem(){}}, ResizeObserver:class {observe(){}},
    fetch:() => new Promise(resolve => replies.push(data => resolve({ok:true,json:async()=>data})))
  });
  for (const list of [{configured:false,tasks:[],message:'未设置数据集'},{configured:true,tasks:[]}]) {
    const visible=window.EvaluationUI.setVisible(true);
    await window.EvaluationUI.setVisible(true);
    assert.equal(replies.length,1);
    replies.shift()(list);
    await visible;
    assert.deepEqual(roles.map(id=>element(id).disabled),[true,true,true]);
    assert.ok(element('eval-feedback').textContent);
  }
  const loaded=window.EvaluationUI.setVisible(true);
  replies.shift()({configured:true,dataset:'test',counts:{},tasks:[{task_id:'a',name:'视频 A',stratum:'random',first_frame:0}]});
  await loaded;
  assert.deepEqual(roles.map(id=>element(id).disabled),[false,false,true]);
  await element('eval-task-list').children[0].onclick();
  assert.equal(element('eval-load').disabled,false);
  assert.equal(element('eval-title').textContent,'视频 A');
});

test('frame evidence preserves zero area, negative checks and uninterpreted historical records', () => {
  const source=read('web/studio-results.js');
  class Node {
    constructor(tag){this.tag=tag;this.children=[];}
    get childElementCount(){return this.children.length;}
    append(...nodes){this.children.push(...nodes);}
    replaceChildren(){this.children=[];}
  }
  const cards=new Node('div');
  const ctx=vm.createContext({document:{createElement:tag=>new Node(tag)},el:()=>cards,
    text(){},worm:2,position:7,dimensions:{mask:'掩膜',scale:'尺度',head:'头端'},statuses:{},reasons:{}});
  vm.runInContext(source.slice(source.indexOf('  const headReasons='),source.indexOf("  el('quality-open').onclick")),ctx);
  const evidence={area_px:0,fragmented:false,frame:0,contact_ids:[]};
  ctx.renderQuality({quality:{dimensions:{mask:{evidence:JSON.stringify(evidence)},scale:{evidence:'unparsed historical scale'}}}});
  const [mask,scale,head]=cards.children;
  const facts=mask.children[1].children.map(node=>node.textContent);
  assert.ok(facts.includes('0 px²'));assert.ok(facts.includes('否'));
  const raw=mask.children[2];assert.equal(raw.tag,'details');
  assert.deepEqual(JSON.parse(raw.children[1].textContent),evidence);
  assert.equal(scale.children[2].children[1].textContent,'unparsed historical scale');
  assert.equal(head.children.length,2);
});
