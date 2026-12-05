'use strict';
// Public wording for current and historical progress. Raw diagnostics stay on disk.
(() => {
  function text(value) {
    return String(value??'')
      .replace(/SAM2\s*\+\s*TAPNext\+\+(?:（单虫）)?/gi,'自动分析')
      .replace(/NIU\s*\/\s*WormTracer|WormTracer\s*\+\s*NIU/gi,'姿态分析')
      .replace(/TAPNext(?:\+\+)?(?:\s*双向点跟踪与时序融合)?/gi,'姿态分析')
      .replace(/SAM2(?:\s*(?:Large|Tiny))?/gi,'虫体识别')
      .replace(/WormTracer|\bNIU\b/gi,'姿态分析')
      .replace(/twardis|taper_seed/gi,'头尾识别');
  }
  function stage(row) {
    if(row?.name?.startsWith('body_sequence-worm-'))return '多帧身体中线与头尾跟踪 · 线虫 '+row.name.split('-').pop();
    if (row?.name === 'crop-recovery') return '触边扩框与重跟踪';
    const phases={tracking:'虫体识别与跟踪',cleanup:'轮廓检查与清理',quality:'身份与接触检查',fit:'姿态分析',repair:'姿态检查与修正',temporal:'连续性检查',metrics:'表型指标计算',export:'视频导出与校验'};
    const worm=/-worm-(\d+)$/.exec(row?.name||'');
    return phases[row?.phase] ? phases[row.phase]+(worm?' · 线虫 '+worm[1]:'') : text(row?.label||'正在分析');
  }
  function error(value) {
    const message=text(value);
    if(/CUDA.*out of memory|torch\.OutOfMemoryError|CUDA_ERROR_OUT_OF_MEMORY|显存不足/i.test(message))
      return '显卡内存不足。请关闭占用显存的程序，或缩小分析区域后重新标注。';
    if(/PermissionError|Permission denied|Operation not permitted|Access is denied|WinError (5|32)\b|Errno (1|13)\]/i.test(message))
      return '没有读写权限，或文件正被占用。请关闭占用视频或结果文件的程序，并检查目录权限后重试。';
    if(/WinError (123|206)\b|ENAMETOOLONG|Invalid (?:path|argument)|NotADirectoryError|Errno (20|22)\]/i.test(message))
      return '文件路径无效或过长。请选择较短的有效目录，并检查文件名后重试。';
    if (/^export 失败/.test(message)) {
      const dest=message.match(/FileNotFoundError:[^\n]*?'([A-Za-z]:[^'\n]+\.mp4)'/);
      const longPath=/WinError 206/.test(message) || (dest && dest[1].replace(/\\\\/g,'\\').length>=260);
      return (longPath?'标注视频的保存路径过长。':'标注视频导出失败。')+
        '已保存跟踪和测量结果。可从历史任务选择「继续此任务」，重试视频导出。';
    }
    if(/FileNotFoundError|No such file|ENOENT|WinError [23]\b|Errno 2\]/i.test(message))
      return '找不到任务所需的文件。请检查原视频、模型和结果文件的位置，恢复缺失文件后重试。';
    return /\[(?:Errno|WinError) |Traceback|CalledProcessError|Command\s*\[|File ".+", line/.test(message)
      ? '处理未完成，请检查视频文件、可用内存和结果目录权限。详细记录已保存在本次任务目录。' : message;
  }
  function totalsReady(data) {
    return data?.status==='complete' && !!data.sample && !!data.phenotypes?.worms?.length
      && !data.history_reopened && !data.batch?.running && !awaitingDispatch(data);
  }
  function awaitingDispatch(data) {
    return !!data?.batch?.dispatch_error && ['ready','complete','failed','cancelled'].includes(data.status);
  }
  function sessionView(data) {
    if(data?.batch?.running||awaitingDispatch(data))return 'progress';
    if(!data||data.status==='ready')return 'preview';
    if(data.status==='preparing')return data.annotation_active?'annotation':'progress';
    return data.status==='complete'?'results':'progress';
  }
  function stageRate(row){
    if(row?.status!=='running' || !(row.frames_per_second>0) || !Number.isFinite(row.remaining_seconds))return '';
    const seconds=row.remaining_seconds;
    const eta=[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
    return `${row.frames_per_second.toFixed(1)} ${row.unit}/秒 · 本步约剩余 ${eta}`;
  }
  function notifyCompletion(previous,data,page){
    if(!previous || data.history_reopened || data.batch?.running || page.parent!==page || !page.document?.hidden)return;
    const batch=previous.batch?.running;
    const dispatch=!!data.batch?.dispatch_error;
    if(!batch && (dispatch || (previous.status===data.status && previous.sample===data.sample && previous.finished_at===data.finished_at)))return;
    if(!dispatch && !['complete','failed'].includes(data.status))return;
    const failed=dispatch || data.status==='failed' || (batch && data.batch.result_items?.some(item=>item.status==='failed'));
    try{
      if(page.Notification?.permission==='granted')
        new page.Notification((batch?'批量分析':'视频分析')+(failed?'需要检查':'已完成'),{body:batch?'打开工作台查看队列结果。':data.video_name});
    }catch{ /* Notifications are optional on the current desktop. */ }
  }
  const presentation={text,stage,error,totalsReady,sessionView,awaitingDispatch,stageRate,notifyCompletion};
  if(typeof window!=='undefined')window.AnalysisPresentation=presentation;
  if(typeof module!=='undefined'&&module.exports)module.exports=presentation;
})();
