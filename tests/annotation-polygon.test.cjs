'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../web/manual_worm_annotation.js'), 'utf8');

function fixture(state = {}) {
  const nodes = new Map(), keys = [], requests = [];
  function node() {
    return {
      children: [], dataset: {}, style: {}, classList: {toggle() {}}, value: '',
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      showModal() { this.open = true; }, close() { this.open = false; },
      setAttribute() {}, addEventListener() {}, getContext() { return this; },
      pixels: 'base', toDataURL() { return this.pixels; },
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() { this.pixels += '+fill'; }
    };
  }
  const $ = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const window = {addEventListener() {}};
  const document = {
    body: node(), defaultView: window, createElement: node, querySelector: $, querySelectorAll: () => [],
    addEventListener(type, fn) { if (type === 'keydown') keys.push(fn); }
  };
  const context = vm.createContext({
    document, window, AbortController, ResizeObserver: class { observe() {} },
    ...require('../web/annotation-readiness.js'),
    matchMedia: () => ({matches: false}), WorkspaceLinks: {setPanelOpen() {}},
    AnalysisPresentation: {text: value => value}, requestAnimationFrame() {},
    fetch(url) { if (url !== '/state') requests.push(url); return new Promise(() => {}); },
    settings: {frame: 1, frame_count: 8, sam2_model_size: 'large', algorithm: {available: true}, ...state}
  });
  const run = code => vm.runInContext(code, context);
  run(script.slice(script.indexOf('const CURRENT_HEAD_DETECTION')));
  run(`
    state=settings; W=H=100; step=2; mode='polygon'; roi=[0,0,W,H];
    $('#pixel-mode').checked=true;
    objects.set(1,{...newWorm(roi),area:25,headPoint:[1,1]});
    area=()=>35; point=event=>event.point;
    decode=async pixels=>Object.assign(empty(),{pixels});
    draftSaver={mark(){}};
    refresh();
  `);
  const draw = () => {
    for (const point of [[1,1], [5,1], [5,5]]) $('#overlay').onpointerdown({button: 0, point});
  };
  const key = key => keys.forEach(fn => fn({key, target: {matches: () => false}, preventDefault() {}}));
  return {$, run, draw, key, requests, dialog: $('#polygon-dialog')};
}

test('unfinished polygons block confirmation, submission and shortcuts for both single and sequential tasks', async () => {
  for (const settings of [{}, {sequence_total: 2, sequence_index: 1}]) {
    const {$, run, draw, key, requests, dialog} = fixture(settings);
    draw();
    for (const action of [$('#confirm-worm').onclick, $('#save').onclick, () => run('showStep(3)'),
                          () => key('3'), () => key('Escape'), $('#anchor-next').onclick]) {
      await action();
      assert.equal(dialog.open, true);
      key('1');
      $('#polygon-continue').onclick();
      assert.equal(run('step'), 2);
      assert.equal(run('mode'), 'polygon');
      assert.equal(run('poly.length'), 3);
      assert.equal(run('active().confirmed'), false);
    }
    assert.deepEqual(requests, []);
  }
});

test('fill requires a fresh confirmation and undo restores the original mask, head and editable vertices', async () => {
  const {$, run, draw} = fixture();
  run('active().confirmed=true;refresh()');
  draw();
  $('#next').onclick();
  $('#polygon-fill').onclick();
  assert.equal(run('step'), 2);
  assert.equal(run('active().confirmed'), false);
  assert.equal(run('active().headPoint'), null);
  assert.equal(run('draftBody().objects[0][1].mask'), 'base+fill');
  assert.equal(run('poly.length'), 0);
  await $('#undo').onclick();
  assert.equal(run('draftBody().objects[0][1].mask'), 'base');
  assert.equal(run('active().confirmed'), true);
  assert.deepEqual(Array.from(run('active().headPoint')), [1,1]);
  assert.equal(run('poly.length'), 3);
  await $('#undo').onclick();
  $('#pan-tool').onclick();
  assert.equal($('#polygon-fill').disabled, true);
  assert.equal(run('poly.length'), 2);
});

test('chamber changes preserve the owner and discard is reversible even after leaving the step', async () => {
  const {$, run, draw, dialog} = fixture({chamber_mode: true});
  run('active().confirmed=true;objects.set(2,newWorm(roi));refresh()');
  draw();
  const [select, remove] = $('#worm-list').children[1].children;
  for (const action of [select.onclick, remove.onclick, $('#add').onclick]) {
    action();
    assert.equal(dialog.open, true);
    $('#polygon-continue').onclick();
    assert.equal(run('selected'), 1);
    assert.equal(run('objects.size'), 2);
  }
  const draft = run('JSON.parse(JSON.stringify(draftBody()))');
  select.onclick();
  $('#polygon-discard').onclick();
  assert.equal(run('active().confirmed'), true);
  assert.equal(run('draftBody().poly.length'), 0);
  run('showStep(1)');
  await $('#undo').onclick();
  assert.equal(run('step'), 2);
  assert.equal(run('poly.length'), 3);
  const reopened = fixture({chamber_mode: true});
  await reopened.run('restoreDraft')(draft, 1);
  assert.equal(reopened.run('step'), 2);
  assert.equal(reopened.run('mode'), 'polygon');
  assert.equal(reopened.run('draftBody().poly.length'), 3);
  assert.equal(reopened.run('selected'), 1);
});
