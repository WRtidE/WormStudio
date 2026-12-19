'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../web/manual_worm_annotation.js'), 'utf8');

// Execute the actual annotation handlers with an already confirmed mask. The
// automatic detector's pixel-level behavior is covered by test_annotation_readiness.
function fixture() {
  const nodes = new Map(), keys = [], requests = [];
  function node() {
    return {
      dataset: {}, style: {}, classList: {toggle() {}}, validity: {}, value: '', checked: false,
      append() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {}, focus() {},
      scrollIntoView() {}, getContext() {return this;}, drawImage() {}, getImageData() {},
      toDataURL() {return 'mask';}
    };
  }
  const $ = id => { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); };
  const tools = ['scale', 'scale_auto'].map(mode => {
    const el = $(mode);
    el.dataset.mode = mode;
    return el;
  });
  const window = {addEventListener() {}};
  const document = {
    body: node(), defaultView: window, createElement: node, querySelector: $,
    querySelectorAll: selector => selector === '[data-mode]' ? tools : [],
    addEventListener(type, fn) {if (type === 'keydown') keys.push(fn);}
  };
  const context = vm.createContext({
    document, window, AbortController, ResizeObserver: class {observe() {}},
    ...require('../web/annotation-readiness.js'),
    matchMedia: () => ({matches: false}), WorkspaceLinks: {setPanelOpen() {}},
    AnalysisPresentation: {text: value => value}, requestAnimationFrame() {}, clearTimeout() {}, setTimeout() {},
    fetch(url) {if (url !== '/state') requests.push(url); return new Promise(() => {});},
    detectScaleBar: () => [[14, 80], [478, 80]]
  });
  const run = code => vm.runInContext(code, context);
  run(source.slice(source.indexOf('const CURRENT_HEAD_DETECTION')));
  run(`
    state={frame:2,frame_count:5,sam2_model_size:'large',algorithm:{available:true},
      objective_profile:{id:'profile',scales:{4:1.25}}};
    W=H=500;step=1;mode='scale_auto';$('#physical-mode').checked=true;
    objects.set(1,{...newWorm(),area:250,headPoint:[40,10]});
    draftSaver={mark(){}};decode=async()=>empty();refresh();
  `);
  function length(value) {
    const input = $('#scale-length');
    input.onfocus();
    input.value = value;
    input.oninput();
    input.onblur();
  }
  function confirm() {
    length('500');
    run('pickScale([90,80]);showStep(2);remember();active().confirmed=true;showStep(1)');
    assert.equal($('#next').disabled, false);
    assert.equal(Number($('#scale').value), Number((500/464).toPrecision(8)));
    return run('JSON.stringify(captureUnits())');
  }
  function key(key) {
    keys.forEach(fn => fn({key, ctrlKey: key === 'z', target: {matches: () => false}, preventDefault() {}}));
  }
  return {$, run, key, length, confirm, requests};
}

test('restarting automatic detection, including a missed click, never undoes mask confirmation', () => {
  const {$, run, key, confirm} = fixture(), before = confirm();
  for (const action of [() => key('z'), () => key('Escape'), $('#cancel-calibration').onclick]) {
    $('scale_auto').onclick();
    assert.equal($('#cancel-calibration').hidden, false);
    assert.equal($('#apply-calibration').disabled, true);
    assert.equal(Number($('#scale').value), Number((500/464).toPrecision(8)));
    assert.equal(run('readiness().ready'), false);
    run('detectScaleBar=()=>null;pickScale([30,40])');
    assert.equal(run('mode'), 'scale');
    action();
    assert.equal(run('JSON.stringify(captureUnits())'), before);
    assert.equal(run('active().confirmed'), true);
    assert.equal(run('readiness().ready'), true);
  }
});

test('the candidate is blocked until applied, then undo restores only the last calibration', async () => {
  const {$, run, confirm, requests} = fixture(), before = confirm();
  $('scale').onclick();
  run('pickScale([10,30])');
  assert.equal($('#apply-calibration').disabled, true);
  run('pickScale([260,30])');
  assert.equal($('#apply-calibration').disabled, false);
  assert.equal($('#save').disabled, true);
  assert.equal(run('frameMetricsScaleReady()'), false);
  assert.equal(run('calibration.points[1][0]'), 478);
  await $('#save').onclick();
  assert.deepEqual(requests, []);
  $('#apply-calibration').onclick();
  assert.equal(Number($('#scale').value), 2);
  assert.equal(run('calibration.frame'), 2);
  assert.equal(run('readiness().ready'), true);
  assert.equal(run('calibration.points[1][0]'), 260);
  await $('#undo').onclick();
  assert.equal(run('JSON.stringify(captureUnits())'), before);
  assert.equal(run('active().confirmed'), true);
  assert.equal(run('active().headPoint[0]'), 40);
  await $('#undo').onclick();
  assert.equal(run('active().confirmed'), false);
});

test('a draft preserves both the previous measurement and candidate across reload', async () => {
  const f = fixture(), before = f.confirm();
  f.length('');
  assert.equal(f.$('#apply-calibration').disabled, true);
  f.length('250');
  assert.equal(f.$('#apply-calibration').disabled, false);
  const draft = JSON.parse(f.run('JSON.stringify(draftBody())'));
  const restored = fixture();
  await restored.run('restoreDraft')(draft, 2);
  assert.equal(restored.run('step'), 1);
  assert.equal(restored.run('readiness().ready'), false);
  assert.equal(restored.$('#scale-length').value, '250');
  assert.equal(restored.$('#apply-calibration').disabled, false);
  restored.$('#cancel-calibration').onclick();
  assert.equal(restored.run('JSON.stringify(captureUnits())'), before);
  assert.equal(restored.run('active().confirmed'), true);
});

test('changing units or entering a known ratio is undoable as one edit', async () => {
  const {$, run, confirm} = fixture(), before = confirm();
  const ratio = $('#scale');
  for (const value of ['2','2.5']) {ratio.value = value; ratio.oninput();}
  ratio.onblur();
  await $('#undo').onclick();
  assert.equal(run('JSON.stringify(captureUnits())'), before);
  $('#physical-mode').checked = false;
  $('#objective-mode').checked = true;
  $('#objective-mode').onchange();
  $('#objective-select').value = '4';
  $('#objective-select').onchange();
  assert.equal(Number(ratio.value), 1.25);
  await $('#undo').onclick();
  assert.equal($('#objective-mode').checked, true);
  assert.equal(ratio.value, '');
  await $('#undo').onclick();
  assert.equal(run('JSON.stringify(captureUnits())'), before);
  assert.equal(run('active().confirmed'), true);
});

test('initial length can be entered before or after picking the ruler and stays a single undo', async () => {
  for (const pickFirst of [true, false]) {
    const {$, run} = fixture();
    if (pickFirst) run('pickScale([90,80])');
    const length = $('#scale-length');
    length.onfocus();
    for (const value of ['5','50','500']) {length.value = value;length.oninput();}
    length.onblur();
    if (!pickFirst) run('pickScale([90,80])');
    assert.equal($('#next').disabled, false);
    assert.equal(Number($('#scale').value), Number((500/464).toPrecision(8)));
    await $('#undo').onclick();
    assert.equal(run('readiness().scaleReady'), false);
    assert.equal(run('history.length'), 0);
    assert.equal(length.value, pickFirst ? '' : '500');
  }
});

test('a legacy unfinished draft has no implied physical scale and can be cancelled safely', async () => {
  const f = fixture();
  f.confirm();
  const draft = JSON.parse(f.run('JSON.stringify(draftBody())'));
  Object.assign(draft, {scale:'', calibration:null, calibrationPending:true, scalePoints:[[8,6]]});
  const {$,run} = fixture();
  await run('restoreDraft')(draft);
  assert.equal(run('readiness().scaleReady'), false);
  $('#cancel-calibration').onclick();
  assert.equal(run('readiness().scaleReady'), false);
  assert.equal(run('active().confirmed'), true);
});
