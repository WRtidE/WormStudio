'use strict';

// Freeze the exact scope of the requested CSV, including the original run IDs.
const ReviewExport = (() => {
  function collect(staged, samples, wormId) {
    const groups = new Map();
    for (const [key, entries] of staged) {
      const [sample, worm] = JSON.parse(key);
      if (!samples.has(sample) || (wormId != null && worm !== wormId)) continue;
      if (!groups.has(sample)) groups.set(sample, {sample, edits:[], count:0});
      const group = groups.get(sample);
      group.edits.push({key, worm, entries});
      group.count += entries.size;
    }
    return [...groups.values()];
  }

  function changes(worm, entries) {
    const add = [], remove_ids = [];
    for (const item of entries.values()) {
      if (item.id) remove_ids.push(item.id);
      else {
        add.push({frame:item.frame, endpoint:item.endpoint});
        remove_ids.push(...item.replaces);
      }
    }
    return {worm_id:worm, add, remove_ids};
  }

  // The workspace runs one analysis at a time. Never mix in a different run's progress.
  async function recompute(groups, state, request, signal, notify) {
    const results = new Map();
    const post = (path, body) => request(path, {
      method:'POST', headers:{'Content-Type':'application/json', 'X-Annotation-Token':state.token},
      body:JSON.stringify(body)
    });
    for (const {sample, edits} of groups) {
      signal.throwIfAborted();
      notify(sample, results.size, '准备重算');
      if (state.sample !== sample || state.status !== 'complete') {
        await post('/api/open-run', {sample});
        signal.throwIfAborted();
        state = await request('/api/progress');
      }
      if (state.sample !== sample || state.status !== 'complete' || state.read_only || state.batch?.running)
        throw Error('当前任务已改变或只读，请重新打开原结果。');
      signal.throwIfAborted();
      const reviews = edits.map(edit => changes(edit.worm, edit.entries));
      const job = await post('/api/apply-head-reviews', {sample, reviews});
      if (!job.sample || job.sample === sample) throw Error('未取得新任务编号。');
      let revision;
      for (;;) {
        signal.throwIfAborted();
        const data = await request('/api/progress', {
          headers:revision ? {'X-Progress-Revision':revision} : {}, signal
        });
        if (!data.unchanged) {
          if (data.sample !== job.sample) throw Error('重算任务已切换。');
          state = data;
          if (data.status === 'complete') break;
          if (!['preparing','running'].includes(data.status)) throw Error(data.error || '重算已中断。');
          notify(sample, results.size, data.detail || '正在重算');
          revision = data.revision;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      const worms = state.phenotypes?.worms;
      if (!worms?.length || edits.some(e => !worms.some(w => w.worm_id === e.worm)))
        throw Error('新结果缺少所选线虫的指标。');
      results.set(sample, {...state.phenotypes, sample:state.sample, video_path:state.video_path,
                           video_name:state.video_name || state.phenotypes.video_name});
    }
    signal.throwIfAborted();
    return results;
  }

  function revisedBatch(items, reports, results) {
    const updated = {...reports};
    const rows = items.map(item => {
      const report = results.get(item.sample);
      if (!report) return item;
      updated[report.sample] = report;
      return {...item, sample:report.sample};
    });
    return [rows, updated];
  }
  return {collect, changes, recompute, revisedBatch};
})();
if (typeof module !== 'undefined') module.exports = ReviewExport;
