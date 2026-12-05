'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {annotationReadiness, measureCalibration, detectScaleBar} = require('../web/annotation-readiness.js');
const fixture = {scale: '', worms: [{area: 300, confirmed: true, headPoint: [10, 20]}], method: 'body_sequence'};

test('confirmed mask and head cannot replace missing scale; identifies the repair step', () => {
  const check = annotationReadiness(fixture);
  assert.deepEqual(check.blockers.map(b => [b.key, b.step]), [['scale', 1]]);
  assert.equal(check.masksReady, true);
  assert.equal(annotationReadiness({...fixture, scale: 1.25}).ready, true);
});
test('invalid or unfinished scale never enables saving', () => {
  for (const scale of ['', 0, -1, NaN, Infinity, 'bad']) assert.equal(annotationReadiness({...fixture, scale}).scaleReady, false);
  assert.equal(annotationReadiness({...fixture, scale: 1.25, calibrationPending: true}).ready, false);
});
test('every worm needs a nonempty reviewed mask; head annotation is optional', () => {
  for (const worms of [[], [{area: 19, confirmed: true}], [{area: 100, confirmed: false}], [...fixture.worms, {area: 100, confirmed: false}]]) {
    assert.equal(annotationReadiness({...fixture, scale: 1, worms}).masksReady, false);
  }
  assert.equal(annotationReadiness({...fixture, scale: 1, worms: [{area: 100, confirmed: true}]}).ready, true);
});
test('explicit pixel mode needs no fabricated physical scale', () => {
  assert.equal(annotationReadiness({...fixture,pixelMode:true,scale:'',calibrationPending:true}).ready,true);
  assert.equal(annotationReadiness({...fixture,pixelMode:false,scale:''}).ready,false);
});
test('current analysis needs its dependencies and archived methods cannot submit', () => {
  const input = {...fixture, scale: 1, algorithmIssue: '依赖不可用'};
  const check = annotationReadiness(input);
  assert.deepEqual(check.blockers.map(b => b.key), ['method']);
  for (const method of [undefined,'self_contact','topology','wormtracer','niu','hybrid']) {
    assert.equal(annotationReadiness({...input, method, algorithmIssue: ''}).methodReady, false);
  }
});
test('all missing requirements remain visible together', () => {
  const check = annotationReadiness({...fixture, worms: [], method: 'body_sequence', algorithmIssue: '不可用'});
  assert.deepEqual(check.blockers.map(b => b.step), [1, 2, 3]);
});
test('ruler computes physical scale and recomputes when its real length changes', () => {
  const points = [[20, 40], [120, 40]];
  assert.equal(measureCalibration(points, 250).scale, 2.5);
  assert.equal(measureCalibration(points, 500).scale, 5);
  assert.deepEqual(measureCalibration(points, 500).calibration, {points, length_um: 500});
});
test('incomplete ruler, coincident points, and invalid lengths have no usable scale', () => {
  const points = [[20, 40], [120, 40]];
  for (const [p, length] of [[[], 100], [[[0, 0]], 100], [[[0, 0], [0, 0]], 100], [points, ''], [points, 0], [points, -1], [points, Infinity]]) {
    const result = measureCalibration(p, length);
    assert.ok(result.error);
    assert.equal(result.scale, undefined);
    assert.equal(result.calibration, undefined);
  }
});

test('automatic calibration measures between tick centers in either orientation', () => {
  const width = 140, height = 140;
  for (const vertical of [false, true]) {
    const data = new Uint8ClampedArray(4 * width * height);
    for (let along = 20; along <= 122; along++) {
      const cap = along < 23 || along > 119;
      for (let across = cap ? 42 : 48; across <= (cap ? 58 : 52); across++) {
        const pixel = vertical ? along * width + across : across * width + along;
        data.set([245, 240, 12, 255], 4 * pixel);
      }
    }
    const frame = {data, width, height};
    const point = vertical ? [50, 70] : [70, 50];
    assert.deepEqual(detectScaleBar(frame, point), vertical ? [[50, 21], [50, 121]] : [[21, 50], [121, 50]]);
    assert.equal(detectScaleBar(frame, [1, 1]), null);
    assert.equal(measureCalibration(detectScaleBar(frame, point), '').distance, 100);
  }
});

test('monochrome scale bars require a straight shaft and contrast on both sides',()=>{
  for(const [ink,bg,vertical] of [[255,80,false],[0,190,true],[255,210,true],[0,50,false]]){
    const width=120,data=new Uint8ClampedArray(width*width*4).fill(bg);
    for(let i=20;i<=90;i++)for(let j=48;j<=52;j++){
      const p=4*(vertical?i*width+j:j*width+i);data.fill(ink,p,p+3);
    }
    const points=detectScaleBar({width,height:width,data},[50,50]);
    assert.deepEqual(points,Math.abs(ink-bg)<65?null:vertical?[[50,20],[50,90]]:[[20,50],[90,50]]);
  }
  const check=annotationReadiness({...fixture,scale:2,objectiveMissing:true});
  assert.equal(check.ready,false);assert.match(check.blockers[0].title,/显微镜拍摄倍率/);
});

test('chamber submissions require a reviewed mask and ROI in every slot', () => {
    const worm = {area:100, confirmed:true, roi:[0,0,50,50]};
    const inputs = {pixelMode:true, method:'body_sequence', worms:[worm,{...worm,roi:[50,0,100,50]}]};
    assert.equal(annotationReadiness(inputs).ready, false);
    assert.equal(annotationReadiness({...inputs,chamberMode:true}).ready, true);
    for (const change of [{roi:null},{confirmed:false}]) {
        assert.equal(annotationReadiness({...inputs,chamberMode:true,worms:[worm,{...worm,...change}]}).ready,false);
    }
});
