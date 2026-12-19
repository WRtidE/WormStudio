const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('comparison preserves measured zero, incomplete counts, unknown coverage and review targets', async () => {
  const entries = [
    {file:'A', run:'a1', counts:[0], valid_frames:8, skipped_frames:0},
    {file:'B', run:'b1', counts:[1, 0], valid_frames:6, skipped_frames:2, warning:'跳过 2 帧'},
    {file:'C', run:'c1', counts:[0], valid_frames:0, skipped_frames:8, warning:'画面噪声过高'},
    {file:'D', run:'d1', counts:[2], valid_frames:null, skipped_frames:null, warning:'旧警告'}
  ];
  function node() {
    return {
      children:[], get cells() {return this.children;}, style:{setProperty(){}},
      append(...items) {this.children.push(...items);},
      replaceChildren() {this.children = [];},
      insertCell() {const item = node(); this.append(item); return item;},
      insertRow() {return this.insertCell();},
      addEventListener(){}, setAttribute(){}
    };
  }
  const nodes = {};
  const el = id => nodes[id] ??= node();
  const table = el('channel-matrix');
  table.parentElement = node();
  table.createTHead = node;
  table.createTBody = () => table.body = node();
  el('count-comparison').open = true;
  const document = {getElementById:el, createElement:node, activeElement:{closest:()=>null}};
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../web/channel-comparison.js'),'utf8'), {document,window});
  const opened = [];
  const refresh = window.createChannelComparison({
    request:async()=>entries, getFiles:()=>entries.map(({file})=>({id:file, name:file})),
    openRun:(entry, channel)=>opened.push([entry.run,channel])
  });
  await refresh();
  const [full, partial, missing, legacy] = table.body.children.map(row=>row.cells);
  assert.equal(full[1].textContent, 0);
  assert.match(full[0].children[1].textContent, /8 \/ 8/);
  assert.equal(partial[1].textContent, 1);
  assert.match(partial[0].children[1].textContent, /6 \/ 8/);
  assert.equal(partial[0].children[2].textContent, '跳过 2 帧');
  assert.equal(missing[1].textContent, '—');
  assert.equal(missing[2].children[0].textContent, '—');
  assert.equal(legacy[1].textContent, 2);
  assert.match(legacy[0].children[1].textContent, /未记录/);
  assert.equal(legacy[0].children[2].textContent, '旧警告');
  partial[3].children[0].onclick();
  assert.deepEqual(opened, [['b1',2]]);
});
