'use strict';
// Workspace presentation only: all measurement gates come from /api/frame-metrics.
window.StudioResults = (() => {
  const el = id => document.getElementById(id);
  const video = el('studio-result-video');
  const showEvents = window.createResultEventTrack(el('result-event-track'), el('result-event-legend'), el('result-event-picker'), frame => {
    seek(frame);
    el('result-canvas').focus({preventScroll:true});
  });
  const dimensions = {source:'源帧', mask:'掩膜', pose:'姿态', identity:'个体身份', head:'头尾', scale:'尺度'};
  const statuses = {not_excluded:'未标记异常', excluded:'已排除', passed:'通过', rejected:'未通过',
    provisional_continuous:'暂定连续', reviewed_continuous:'复核后连续', contact_ambiguous:'虫间接触',
    post_contact_or_jump_unverified:'身份待复核', jump_review:'跳变待复核', source_frame_excluded:'本帧不作判断',
    confirmed:'人工确认', candidate:'自动候选', unknown:'未确认', supplied:'已提供标定',
    pixels:'未标定 · 像素模式', unverified_estimate:'估计待确认', legacy_unassessed:'旧结果未评估', missing:'未记录'};
  statuses.auto_reassociated='源图匹配后自动关联';statuses.fragment_review_required='片段关联待复核';
  const reasons = {identity_unverified:'接触或跳变后，尚未独立确认个体身份', inter_worm_contact:'虫间接触',
    invalid_decoded_source_frame:'源帧已排除', fragmented_mask:'掩膜碎裂', image_boundary_truncation:'虫体越过画面边界',
    centroid_jump:'质心异常跳变', missing_mask:'缺少掩膜', sam2_tracking_quality:'跟踪质量未通过',
    physical_scale_not_supplied:'已选择像素单位，不输出物理尺寸', scale_not_verified:'尺度估计尚未确认', continuity_is_provisional:'初始标注后暂定连续，不等同于独立身份确认',
    not_recorded:'此项没有独立记录', centerline_missing:'缺少可靠中线', centerline_geometry_review:'中线几何需复核',
    length_outlier:'体长异常', centerline_temporal_jump:'中线不连续', tracking_contact_or_area_outlier:'接触或面积异常',
    crossing_without_two_reliable_anchors:'缺少自交前后的可靠姿态', ambiguous_branch_pairing:'自交走向无法唯一确定',
    unresolved_self_contact_or_missing_tips:'自接触或端点不可见'};
  const metrics = [['length_um','体长','μm'],['area_um2','面积','μm²'],['volume_um3','体积估算','μm³'],
    ['midbody_width_um','中部体宽','μm'],['mean_width_um','平均体宽','μm'],['body_extension','身体伸展度',''],
    ['length_width_ratio','长宽比',''],['speed_bl_s','体长归一化速度','体长/s'],
    ['midbody_abs_curvature_per_um','中段绝对曲率','μm⁻¹'],['speed_um_s','质心速度','μm/s'],['head_angle_deg','头部弯曲角','°']];
  let latest = null, key = '', timeline = null, worm = null, position = 0, pending = null;
  let submittingHead=false;
  const chamberClips = new Map(), preparingClips = new Set();
  let controller = null, revision = 0, ranges = [], visible = false, headAnchors = null;
  let identityReport={edges:[]},identityEdge=null,identityTimer=null;
  const controls = ['result-frame','result-frame-number','result-prev','result-next','result-worm','result-issue-filter','result-prev-issue','result-next-issue'];
  function text(id, value) { el(id).textContent = AnalysisPresentation.text(value); }
  const rowAt = frame => timeline?.frames[frame]?.find(row => row.worm_id === worm);
  const translate = value => String(value || '').split(';').map(reason => reasons[reason] || reason).filter(Boolean).join('；');
  function needsReview(row, dimension) {
    if (!row) return true;
    if (dimension==='all') return Object.keys(dimensions).some(name=>needsReview(row,name));
    if (dimension==='scale' && row.measurement_mode==='pixels') return false;
    if (dimension==='head' && (!row.head_confirmed || row.head_anchor_conflict ||
        row.head_reason==='candidate_motion_conflict' || row.head_angle_method==='review_geometry')) return true;
    if (dimension==='pose' && (row.contact_bridge || (row.posture_valid && !row.head_review_allowed) ||
        row.head_section_status==='body_sequence_estimate' || (row.display_source && !['formal','legacy'].includes(row.display_source)))) return true;
    const quality=row.quality?.dimensions[dimension];
    return !quality?.valid || ['legacy_unassessed','missing','candidate','unknown'].includes(quality.status);
  }

  const pendingHead=row=>row?.head_review_allowed && !row.head_confirmed;

  function includeFrame(intervals,frame) {
    const last=intervals.at(-1);
    if (last && last.end===frame-1) last.end=frame;
    else intervals.push({start:frame,end:frame});
  }
  let firstIssue=null, headTarget=null;

  function issueRanges() {
    const filter = el('result-issue-filter').value;
    const all=[];
    ranges=filter==='all'?all:[];
    let count=0;
    headTarget=null;
    for (let frame=0; frame<timeline.frame_count; frame++) {
      const row=rowAt(frame);
      if (!needsReview(row,'all')) continue;
      includeFrame(all,frame);
      if (pendingHead(row)) headTarget??=frame;
      if (ranges===all) count++;
      else if (needsReview(row,filter)) { includeFrame(ranges,frame); count++; }
    }
    firstIssue=all[0]?.start ?? null;
    const recommended=timeline.review_plan?.intervals.find(t=>t.worm_id===worm && t.action==='confirm_head' && pendingHead(rowAt(t.target)));
    if (recommended) headTarget=recommended.target;
    text('result-issue-count', `${count} / ${timeline.frame_count} 帧`);
    text('result-issue-note', ranges.length ? `${ranges.length} 个连续问题段 · ${filter === 'all' ? '需复核或未评估' : dimensions[filter]}` : '当前筛选未发现问题帧。');
    const track = el('result-quality-track'); track.replaceChildren();
    showEvents(timeline, worm, ranges);
    renderReviewPlan(filter);
    const lastFrame=timeline.frame_count-1;
    for (const {start,end} of all) {
      const span=document.createElement('span');
      // The slider thumb is centred on integer frames, including both ends.
      const left=start ? (start-0.5)/lastFrame*100 : 0;
      const right=end===lastFrame ? 100 : (end+0.5)/lastFrame*100;
      span.style.left=`min(${left}%, calc(100% - 2px))`;
      span.style.width=(right-left)+'%';
      track.append(span);
    }
  }

  function showTimelineReview(row) {
    el('timeline-review').hidden=firstIssue===null;
    if (firstIssue===null) return;
    const flagged=needsReview(row,'all');
    const incomplete=!row || ['source','mask','pose','identity'].some(name=>needsReview(row,name));
    const headPending=row && !row.head_confirmed;
    const note=!flagged?'':!row?'本帧缺少识别记录':row.quality?.legacy?'本帧为旧版记录，质量待复核':
      [incomplete?'本帧识别不完整':'',headPending?'头尾待确认':''].filter(Boolean).join('，') || '本帧质量待复核';
    const readOnlyHint=latest.read_only && headPending?'。可在当前分析结束后打开历史任务标注头端。':'';
    text('timeline-review-note','黄色区间待复核'+(note?' · '+note:'')+readOnlyHint);
    const button=el('timeline-review-go');
    const mark=latest.read_only || (flagged && !headPending) ? null : pendingHead(row) ? position : headTarget;
    button.dataset.action=mark===null?'inspect':'head';
    button.value=String(mark ?? (flagged?position:firstIssue));
    button.textContent=mark===null?'查看问题帧':mark===position?'标注本帧头端':`去第 ${mark} 帧标注头端`;
  }
  el('timeline-review-go').onclick=async event=>{
    const button=event.currentTarget, target=Number(button.value), mark=button.dataset.action==='head';
    const sample=latest.sample, id=worm;
    if (document.fullscreenElement) await document.exitFullscreen();
    if (mark && latest.summaryOnly) {
      try {
        await window.StudioWorkspace.openSavedResult(sample);
        if (latest.sample===sample) openFrame(id,target,true);
      } catch (error) { text('timeline-review-note',error.message); }
      return;
    }
    video.pause();
    const filter=el('result-issue-filter');
    if (filter.value!=='all') { filter.value='all'; issueRanges(); }
    el('result-review').open=true;
    if (mark) {
      const original=el('result-original');
      if (original.checked) { original.checked=false; original.onchange(); }
      el('head-correction').open=true;
    }
    const task=reviewTasks.findIndex(t=>t.start<=target && target<=t.end);
    if (task>=0) { el('result-review-picker').value=task; updateReviewSelection(); }
    seek(target);
    const panel=el(mark?'head-correction':'result-review');
    (mark?panel.querySelector('summary'):filter).focus({preventScroll:true});
    panel.scrollIntoView({block:'nearest'});
  };
  let reviewTasks = [], requestedFrame = null;
  function updateReviewAction(){
    updateExportBadges();
    const selected=renderPhenotypes.selected();
    const report=latest?.phenotypes, subject=report?.worms.find(w=>w.worm_id===selected);
    const tasks=(timeline?.review_plan || report?.review_plan)?.intervals.filter(t=>t.worm_id===selected) || [];
    const missing=subject?.head?.confirmation_needed;
    const bar=el('review-action-bar');
    bar.hidden=!tasks.length && !missing;
    if(bar.hidden)return;
    const clear=tasks.filter(t=>t.action==='confirm_head');
    const first=clear[0] || tasks[0];
    const editable=!latest.read_only && !latest.summaryOnly;
    text('review-action-text',clear.length && editable
      ?`有 ${clear.length} 个片段推荐确认头端。可暂存各帧的选择，再一并重算正式摆头指标。`
      : tasks.length?`有 ${tasks.length} 个片段需要复核，可从推荐帧查看画面和证据。`
      :'头端尚未人工确认，正式摆头指标缺失。请查看清晰帧核对头端。');
    el('review-action-go').onclick=async()=>{
      const sample=latest.sample;
      if(latest.summaryOnly){
        try{await window.StudioWorkspace.openSavedResult(sample);}
        catch(error){text('review-action-text',error.message);return;}
      }
      if(latest.sample===sample)openFrame(selected,first?.target ?? null,true);
    };
  }
  function openFrame(id,frame,review=false){
    requestedFrame={sample:latest.sample,id,frame,review};
    el('result-video-details').open=true;
    if(fullDetails && timeline)visitRequestedFrame();
    el('result-video-details').scrollIntoView({block:'start'});
  }
  function visitRequestedFrame(){
    if(!requestedFrame || requestedFrame.sample!==latest.sample)return;
    const {id,frame,review}=requestedFrame;requestedFrame=null;
    if(worm!==id){el('result-worm').value=id;el('result-worm').onchange({target:el('result-worm')});}
    if(review){
      el('result-review').open=true;
      el('head-correction').open=!el('head-correction').hidden;
      const task=reviewTasks.findIndex(t=>t.target===frame);
      if(task>=0){el('result-review-picker').value=task;updateReviewSelection();}
    }
    const target=frame ?? timeline.frames.findIndex(rows=>rows.some(r=>r.worm_id===id && r.head_review_allowed));
    seek(Math.max(0,target));
  }

  function renderReviewPlan(filter) {
    const plan=timeline.review_plan;
    const section=el('result-review-plan'),picker=el('result-review-picker');

    reviewTasks=(plan?.intervals || []).filter(item=>item.worm_id===worm &&
      (filter==='all'||item.kind===filter||(filter==='head'&&['head_conflict','head_geometry','head_motion_conflict'].includes(item.kind))));
    picker.replaceChildren();
    const labels={...dimensions,head_motion_conflict:'前后追踪方向冲突',head_conflict:'头端标注冲突',head_geometry:'头颈轮廓与中线不一致'};
    reviewTasks.forEach((task,index)=>{
      const option=document.createElement('option');option.value=index;
      option.textContent=`${labels[task.kind]} · ${task.start}–${task.end} 帧`;
      picker.append(option);
    });
    section.hidden=!reviewTasks.length;
    el('result-range-details').open=!reviewTasks.length;
    el('result-review').hidden=false;
    text('result-review-summary',plan ? `中线恢复 ${plan.automatic_recovered_frames} 帧。${plan.head_recovered_from_mark_frames == null ? '' : `头尾恢复 ${plan.head_recovered_from_mark_frames} 帧。`}` : '');
    updateReviewSelection();
  }
  function updateReviewSelection() {
    const task=reviewTasks[Number(el('result-review-picker').value)];
    for(const side of ['before','target','after']) {
      el('result-review-'+side).disabled=!task||task[side]==null;
    }
    text('result-review-action',!task?'当前筛选没有待复核区间。':task.action==='confirm_head'
      ?`推荐第 ${task.target} 帧：确认头端后可继续复核其他帧，再一起应用修正。`
      :task.action==='inspect_anchors'?'请核对下方头部锚点并撤销错误标注；不会自动选择相信哪次标注。'
      :task.kind==='head_geometry'?'请对照前后帧检查头颈轮廓和中线。这段的摆角和摆幅暂缺。'
      :'此区间暂不能直接确认头端，可对照前后清晰帧检查原因。');
  }
  function visitReviewTask() {
    const task=reviewTasks[Number(el('result-review-picker').value)];
    const frame=task ? (task.target ?? task.start) : ranges[0]?.start;
    if(frame==null)return;
    el('result-video-details').open=true;
    seek(frame,true);
  }
  el('result-review').ontoggle=()=>{
    if(el('result-review').open && timeline && document.activeElement===el('result-review').querySelector('summary')){
      visitReviewTask();
      el('result-video-details').scrollIntoView({block:'start'});
    }
  };
  el('result-review-picker').onchange=()=>{updateReviewSelection();visitReviewTask();};
  for(const side of ['before','target','after']) el('result-review-'+side).onclick=()=>{
    const task=reviewTasks[Number(el('result-review-picker').value)];
    if(!task||task[side]==null)return;
    el('result-video-details').open=true;
    el('result-original').checked=false;el('result-original').dispatchEvent(new Event('change'));
    seek(task[side],true);
    if(task.action==='confirm_head'||task.action==='inspect_anchors')el('head-correction').open=true;
  };
  const headReasons={tracked_endpoint_order:'沿同一条虫的中线匹配传递定向',endpoint_order_unanchored:'当前片段无法接回已知头端，可在清晰帧重新点选',endpoint_anchor_conflict:'头部锚点与几何对应有冲突，需复核',taper_seed_initialization:'起始清晰帧按尖锐程度初始化，此后保持骨架点序',initial_taper_insufficient:'起始清晰帧的尖锐程度差异不足',initial_taper_conflict:'起始清晰帧的形状判断不一致',manual_seed_propagated:'沿短缺口骨架关联继承人工种子方向，仍为未确认候选',temporal_orientation_conflict:'局部方向与连续块分歧，按骨架关联保留端点身份',temporal_orientation_reference:'短缺口两侧骨架匹配，沿连续块方向跟踪',relative_endpoint_bending:'端部相对中体的摆动差异',appearance_and_seed_evidence:'灰度外观与片段初始定向一致',appearance_temporal_reference:'同身份段的灰度外观时序匹配',appearance_motion_conflict:'外观与初始定向冲突',endpoint_taper:'两端渐细程度的连续帧投票',taper_and_motion_agree:'两端形状与运动投票一致',twardis_endpoint_motion:'两端运动差异',shape_motion_conflict:'形状与运动证据冲突',conflicting_shape_votes:'形状投票不一致',insufficient_window:'连续可靠帧不足',insufficient_motion_evidence:'两端差异不足',conflicting_motion_votes:'运动投票不一致',posture_unreliable:'当前姿态不可靠',endpoints_too_close:'两端过近',manual_anchor:'当前连续片段已有人工锚点',manual_anchor_conflict:'同一片段锚点冲突',manual_point_not_near_endpoint:'锚点未匹配可靠端点',automatic_detection_disabled:'自动检测已关闭',manual_anchor_unreliable:'锚点所在帧姿态不可靠'};
  headReasons.candidate_motion_conflict='前后追踪支持不同方向，当前显示前向候选';
  const decisions={seed_continuous:'初始标注后暂定连续',auto_reassociated:'源图多帧匹配通过，自动关联',ambiguous:'图像证据存在歧义',unresolved:'尚未关联',human_same:'人工确认同一条虫',human_different:'人工确认不同目标',human_unknown:'人工记录无法判断',stale_review:'前序关联已变化，此复核需重新核对'};
  const linkReasons={initial_provisional_continuity:'沿初始标注暂定连续',insufficient_evidence:'关联证据不足',reference_fragment_changed:'前序参照片段已改变',explicit_fragment_review:'已记录人工复核',short_fragment:'片段过短',previous_human_split_or_unknown:'前一片段的人工复核为不同目标或无法判断',no_accepted_reference:'缺少可用的前序参照',automatic_multiobject_association_disabled:'多目标场景须人工复核片段关联',gap_too_long:'两段间隔过长',image_evidence_passed:'源图匹配检查通过',image_evidence_conflict:'源图匹配检查存在冲突'};
  const evidenceLabels={...decisions,simple:'无分支中线',clear_observation:'清晰观测',short_observation:'短段观测',native_observation_recovery:'原分辨率恢复',confirmed_by_user_point:'人工标记头端',unconfirmed_A_B_endpoints:'A/B 端点待定',unconfirmed_taper_candidate:'端部形状候选',
    unconfirmed_appearance_candidate:'外观候选',unconfirmed_relative_motion_candidate:'端部相对运动候选',unconfirmed_temporal_candidate:'连续帧候选',unconfirmed_twardis_motion_candidate:'端部运动候选',
    'decoded tracking input; no automatic corruption detector':'来自已解码的跟踪输入，未执行独立损坏检测',
    'legacy CSV; dimensions not independently assessed':'旧结果未独立评估此项',
    'Initial seed + provisional SAM2 continuity':'依据初始标注与跟踪连续性暂定',
    'SAM2 seed + continuity guards; not independent biological truth':'依据初始标注与连续性检查暂定',
    'No guard sidecar; single-object continuity only':'缺少独立质量记录，仅有单目标连续性信息',
    'Legacy multi-object identity not assessed':'旧多目标结果未评估个体身份',
    'User selected pixel units; no physical calibration':'用户选择像素单位',
    'Click-detected scale bar':'单击识别视频标尺','User-selected two-point scale bar':'手动选取标尺两端',
    'User-entered scale':'用户填写比例','User override':'用户指定比例','user-config':'任务配置提供比例',
    'PPT pillar diameter 80 um / median equivalent diameter of cached AMG circles':'按假定的 80 μm 柱径估算'};
  const readable=value=>evidenceLabels[value] || (typeof value==='string' && /[\u3400-\u9fff]/.test(value)?value:null);
  const numeric=(value,unit='')=>Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumSignificantDigits:5})+unit:null;
  function fact(list,label,value){
    if(value==null || value==='')return;
    const key=document.createElement('dt'),entry=document.createElement('dd');
    key.textContent=label;entry.textContent=value;list.append(key,entry);
  }
  function reviewFacts(list,review){
    fact(list,'复核人',review?.reviewer);fact(list,'复核说明',review?.evidence);
  }
  function dimensionFacts(list,data){
    if(typeof data==='string'){fact(list,'记录依据',readable(data));return;}
    if(!data)return;
    fact(list,'记录来源',readable(data.source));
    fact(list,'事件帧',numeric(data.event_frame));fact(list,'记录帧',numeric(data.frame));
    fact(list,'轮廓面积',numeric(data.area_px,' px²'));
    if(Array.isArray(data.contact_ids))fact(list,'接触个体',data.contact_ids.join('、')||'无');
    for(const [field,label] of [['fragmented','掩膜碎裂'],['boundary_truncated','边界截断']])
      if(typeof data[field]==='boolean')fact(list,label,data[field]?'是':'否');
    fact(list,'中线形态',readable(data.topology));fact(list,'选用的候选',readable(data.candidate));
    if(Number.isFinite(data.inside_fraction))fact(list,'中线位于掩膜内的比例',numeric(data.inside_fraction*100,'%'));
    fact(list,'头端判断',readable(data.method));fact(list,'证据评分',numeric(data.score));
    fact(list,'片段编号',data.link_id ?? data.segment);fact(list,'质心移动速率',numeric(data.centroid_step_speed_px_s,' px/s'));
    fact(list,'像素比例',numeric(data.um_per_px,' μm/px'));fact(list,'参考柱数',numeric(data.pillar_count));
    fact(list,'参考柱中位直径',numeric(data.median_diameter_px,' px'));
    reviewFacts(list,data.review || data);
  }
  function renderQuality(row){
    const cards=el('result-dimensions');cards.replaceChildren();
    text('quality-context',`线虫 ${worm} · 第 ${position} 帧`);
    for(const [name,label] of Object.entries(dimensions)){
      const q=row.quality?.dimensions[name],card=document.createElement('section');
      card.className='evidence-card';
      const heading=document.createElement('h3');heading.textContent=label+' · '+(statuses[q?.status]||'未评估');
      const list=document.createElement('dl');list.className='evidence-facts';
      const why=(q?.reason||'').split(';').filter(Boolean).map(code=>reasons[code]||headReasons[code]||readable(code)||'其他判断依据见原始记录');
      fact(list,'判断依据',why.join('；'));
      let data=q?.evidence;
      if(typeof data==='string' && data.trimStart().startsWith('{')){
        try{data=JSON.parse(data);}catch{/* Keep the original historical record available below. */}
      }
      dimensionFacts(list,data);
      if(!list.childElementCount)fact(list,'证据',data?'详见原始诊断数据':'未记录');
      card.append(heading,list);
      if(q?.evidence!=null && q.evidence!==''){
        const raw=document.createElement('details'),summary=document.createElement('summary'),pre=document.createElement('pre');
        raw.className='raw-diagnostics';summary.textContent='原始诊断数据';
        pre.textContent=typeof data==='object'?JSON.stringify(data,null,2):String(data);
        raw.append(summary,pre);card.append(raw);
      }
      cards.append(card);
    }
  }
  el('quality-open').onclick=()=>{video.pause();renderQuality(rowAt(position));el('quality-dialog').showModal();};
  el('quality-close').onclick=()=>el('quality-dialog').close();
  function draw(frame, force = false) {
    if (!timeline) return false;
    frame = Math.max(0, Math.min(timeline.frame_count - 1, frame));
    if (frame === position && !force) return false;
    position = frame;
    el('result-frame-error').hidden=true;el('result-frame-number').removeAttribute('aria-invalid');
    el('result-frame').value = el('result-frame-number').value = frame;
    text('result-frame-label', `第 ${frame} / ${timeline.frame_count - 1} 帧 · ${(frame / timeline.fps).toFixed(3)} s`);
    el('result-prev').disabled = frame === 0;
    el('result-next').disabled = frame === timeline.frame_count - 1;
    el('result-prev-issue').disabled = !ranges.some(range => range.start < frame);
    el('result-next-issue').disabled = !ranges.some(range => range.start > frame);
    const row = rowAt(frame);
    showTimelineReview(row);
    updateHeadButtons(row);
    window.ResultPlayer.frame(row,frame);
    el('quality-open').disabled=!row;
    if (!row){el('result-dimensions').replaceChildren();text('quality-context',`线虫 ${worm} · 第 ${position} 帧无质量记录`);return true;}
    const contactDirection=row.head_reason==='two_sided_contact_orientation';
    const labels=row.endpoint_labels || ['A','B'];
    const neutral = labels[0] === 'A';
    const colors = neutral ? ['灰色','灰色'] : row.self_contact_state ? ['红色','蓝色'] : ['蓝色','橙色'];
    const palette = neutral ? ['#aaa','#aaa'] : row.self_contact_state ? ['#f64c2a','#00a1e1'] : [];
    for (const [i,id] of ['head-a','head-b'].entries()) el(id).style.setProperty('--endpoint-color',palette[i] || '');
    el('head-a').textContent=row.head_confirmed?'保持 H 端为头':`选择 ${labels[0]} 端为头`;
    el('head-b').textContent=row.head_confirmed?'纠正：T 端才是头':`选择 ${labels[1]} 端为头`;
    const angleNote={section_fit:' · 头颈角经当帧轮廓与邻帧核验',review_geometry:' · 头颈角待复核'};
    text('result-head-status',row.head_status+(angleNote[row.head_angle_method]||''));
    headReasons.bidirectional_tip_candidate='前后追踪支持同一端点顺序';
    headReasons.local_taper_consensus='本片段多帧端部形态一致，已独立恢复候选头尾';
    headReasons.trajectory_block_orientation='用相邻片段的端部轨迹接回头尾顺序';
    headReasons.visible_end_track_candidate='沿可见端部接回轨迹，断点前后的清晰帧共同支持这个候选方向';
    headReasons.trajectory_frame_orientation='用邻近清晰帧的端部轨迹推定这一帧的方向';
    headReasons.bracketed_trajectory_and_appearance_candidate='快速转弯中，两端的前后轨迹和原标记片段的外观支持这一候选方向';
    headReasons.centerline_overlap_orientation='根据两帧重合虫身的位置和切线方向接回头尾';
    headReasons.endpoint_continuity_conflict='前后轨迹给出的头端与虫身对应关系冲突，头尾待复核';
    text('result-head-explanation',row.head_confirmed?'H 为已确认头，T 为尾。此连续片段无需重复确认；发现错误时可展开纠正或撤销锚点。':row.head_candidate?'H? / T? 为候选头尾。':'A / B 表示当前片段内的两个端点，头尾方向待确认。');
    Object.assign(headReasons,{initial_mark:'结合前后帧身体运动和绕柱顺序保持初始标记端',auto_taper_seed:'端部外形初始化后持续跟踪，仍为候选',short_gap_body_candidate:'短缺口后多个身体对应支持接回同一端',multi_frame_appearance_candidate:'多帧端部外观支持认回初始端',unresolved:'身体运动和外观证据不足',no_supported_body_path:'没有通过检查的完整身体路径'});
    text('result-head-evidence',`依据：${headReasons[row.head_reason]||row.head_reason||'旧结果未记录'}${row.head_candidate&&Number.isFinite(row.head_evidence_score)?` · 规则分 ${row.head_evidence_score.toFixed(2)}（非准确率）`:''}。正式头摆指标使用人工确认的可靠片段。`);
    if(row.head_candidate&&Number.isFinite(row.head_shape_votes))el('result-head-evidence').textContent+=` 本片段形状有效票 ${row.head_shape_votes}，运动窗口票 ${row.head_motion_votes}。`;
    if(row.head_trajectory_frames?.length)el('result-head-evidence').textContent+=` 轨迹参考帧 ${row.head_trajectory_frames.join('、')}。`;
    if(Number.isFinite(row.head_temporal_seed_frame)) el('result-head-evidence').textContent+=` 连续方向块 ${row.head_temporal_block}，固定种子第 ${row.head_temporal_seed_frame} 帧${row.head_temporal_conflict?'；局部证据有分歧，保留候选待复核':''}。`;
    if(Number.isFinite(row.head_appearance_votes)) el('result-head-evidence').textContent+=` 外观有效票 ${row.head_appearance_votes}，其他片段参考帧 ${row.head_appearance_reference_frames}；模板来源 ${row.head_appearance_reference==='auto_seeded'?'自动候选，仍待验证':row.head_appearance_reference==='manual_and_auto'?'含人工锚点':'无'}。`;
    const displayLabels={formal:'可靠姿态',geometry_review:'待复核 · 身份待复核的几何',diagnostic_candidate:'待复核 · 诊断候选',mask_refit:'待复核 · 当前掩膜重新拟合',temporal_mask_review:'待复核 · 由相邻姿态和本帧掩膜拟合',unavailable:'没有可显示的可靠几何'};
    if(row.contact_bridge||contactDirection){
      text('result-head-explanation',row.head_candidate?'H? / T? 表示从清晰帧继承的候选头尾方向。':'A / B 表示尚未定向的两个端点。');
      const b=row.contact_bridge;
      const notes=b?[`接触前后参照帧 ${b.anchors.join('、')}`,
        b.measured?'两端可见，双向路径与原求解器吻合':b.path_supported?'双向路径吻合，保留为重建候选':'前后两侧对中线路径仍有分歧']:[];
      if(contactDirection)notes.push(`头尾方向来自第 ${row.head_temporal_seed_frame} 帧`);
      text('result-head-evidence',notes.join('。')+'。');
    }
    if(row.endpoints_unlinked)text('result-head-explanation','当前帧无法关联端点。灰色圆点表示两端位置，头尾顺序待定。');
    if(row.display_tips){
      text('result-head-explanation','H? 表示候选头端，T? 表示候选尾端。仅标出本帧能定位的端点。');
      const refs=row.display_tip_reference_frames;
      text('result-head-evidence',refs ? `以第 ${refs.split(',').join('、')} 帧为参照，在本帧轮廓中分别寻找头端和尾端。` : '沿已定向的身体跟踪结果，保留本帧可见的端点。');
      el('head-a').textContent='确认头端';
      el('head-b').textContent='纠正头尾';
    }
    if(row.display_source!=='legacy')el('result-head-explanation').textContent+=` 骨架：${displayLabels[row.display_source]||row.display_source}。`;
    if(row.blur_midpoints)el('result-head-explanation').textContent+=' '+Object.keys(row.blur_midpoints).map(side=>side==='head'?'头端':'尾端').join('和')+'的 ~ 标记位于两条可见拖影的中点。';
    if(row.blur_darker_tips?.tail)el('result-head-explanation').textContent+=' 尾端标记的蓝色外圈位于较深拖影的影尖。';
    const marked=headAnchors?.[worm]?.some(anchor=>anchor.frame===frame);
    const instruction=marked?'本帧已标记。重新选择头端并应用后，将替换本帧标记并另存新结果。':'请选择头端，应用后另存新结果。';
    text('head-choice-note',!headAnchors?'人工标记尚未读出，暂不能修改头尾。':
      row.head_review_allowed?`${colors[0]} ${labels[0]} / ${colors[1]} ${labels[1]}。${instruction}`:'本帧端点或身份不可靠，请切换至清晰、可靠的姿态帧。');
    el('head-choice-note').textContent+=el('result-original').checked?' 当前为原始画面，请先取消“原始画面”查看端点标记。':'';
    if(row.head_anchor_conflict) text('head-review-message','本片段头部锚点冲突，正式头摆已暂停。请在锚点列表核对并撤销错误记录。');
    else text('head-review-message',row.head_reason==='manual_point_not_near_endpoint'?'锚点远离可靠端点，请核对原记录。':'');
    const audit=timeline.quality_audit?.worms?.[String(worm)];
    text('result-gate-audit',audit?`共 ${audit.frames} 帧；掩膜 ${audit.mask_valid}；几何姿态 ${audit.geometric_pose_valid}；正式姿态 ${audit.formal_posture_valid}。其中 ${audit.identity_blocked_geometry} 帧几何可用但身份待复核。此处是规则接受数，不是准确率。`:'旧结果缺少分项记录。');
    el('result-gate-triggers').replaceChildren();
    for(const trigger of audit?.triggers||[]){const b=document.createElement('button');b.className='small-button';b.textContent=`定位第 ${trigger.frame} 帧：${statuses[trigger.status]||trigger.status}`;b.onclick=()=>seek(trigger.frame);el('result-gate-triggers').append(b);}
    el('identity-open').disabled=!(identityReport.edges||[]).some(e=>e.worm_id===worm&&e.reference_end_frame!==null);
    el('identity-open').hidden=el('identity-open').disabled;
    if(audit?.tracklet_pose_valid!==undefined) el('result-gate-audit').textContent+=` 连续跟踪片段中有 ${audit.tracklet_pose_valid} 帧可测量姿态，其中 ${audit.tracklet_additional_pose} 帧仅提供片段内的测量值。`;
    if(audit?.identity_auto_reassociated!==undefined) el('result-gate-audit').textContent+=` 自动关联 ${audit.identity_auto_reassociated} 帧；人工确认 ${audit.identity_human_confirmed} 帧。`;
    const legacy = row.quality?.legacy;
    const identity = row.quality?.dimensions.identity;
    const unverified = !row.identity_valid || legacy;
    const excluded = row.quality?.dimensions.source?.valid === false;
    text('result-quality-badge', legacy ? '旧版结果' : needsReview(row, 'all') ? '有待复核项' : '通过当前筛选');
    el('result-identity').classList.toggle('needs-review', unverified);
    text('result-identity-title', legacy ? '身份尚未评估' : excluded ? '源帧无效，身份不作判断' : unverified ? (row.tracklet_status==='stable_anonymous'?'局部片段可用 · 跨段身份未确认':'身份待复核') : statuses[identity?.status] || '身份状态已记录');
    text('result-identity-note', legacy ? '此结果未按新质量规则评估。请重新运行后再作质量判断。' : excluded ? '本帧不用于测量；已有的身份复核状态继续保留。' : row.identity_note);
    text('result-metric-note', legacy ? '旧版指标 · 质量尚未重新评估' : unverified ? '个体身份待复核，面积仅供本帧参考' : '仅显示通过质量规则的测量值');
    el('studio-metric-cards').replaceChildren();el('studio-extra-metrics').replaceChildren();
    for (const [metric, label, unit] of metrics) {
      const pixel = row.measurement_mode === 'pixels';
      const value = row[pixel ? metric.replace('_um','_px') : metric], available = typeof value === 'number' && Number.isFinite(value);
      const card = document.createElement('article'); card.className = 'studio-metric' + (available ? '' : ' missing');
      const name = document.createElement('span');
      name.textContent = metric === 'area_um2' && unverified && !legacy ? '本帧轮廓面积' : label;
      const number = document.createElement('strong'); number.textContent = available ? value.toLocaleString('zh-CN', {maximumFractionDigits:metric==='midbody_abs_curvature_per_um'?6:2}) : '—';
      card.append(name, number);
      if (available && unit) {
        const suffix = document.createElement('small'); suffix.textContent = pixel ? unit.replace('μm','px') : unit;
        card.append(suffix);
      }
      el(['volume_um3','mean_width_um','body_extension','midbody_abs_curvature_per_um','length_width_ratio','speed_bl_s'].includes(metric)?'studio-extra-metrics':'studio-metric-cards').append(card);
    }
    el('tracklet-metrics').hidden = row.tracklet_status !== 'stable_anonymous';
    text('tracklet-length', Number.isFinite(row.tracklet_length_px) ? row.tracklet_length_px.toFixed(2) : '—');
    text('tracklet-speed', Number.isFinite(row.tracklet_speed_px_s) ? row.tracklet_speed_px_s.toFixed(2) : '—');
    if(el('quality-dialog').open)renderQuality(row);
    return true;
  }
  function artifactUrl(data, key, inline=false) {
    if(key==='video' && data.chamberJob)return '/artifact?chamber_video='+encodeURIComponent(data.chamberJob)+(inline?'&inline=1':'');
    const query = new URLSearchParams({key, run:data.sample});
    const filename = key==='video' && data.artifacts?.find(item=>item.key===key)?.filename;
    if (filename) query.set('file',filename);
    if (inline) query.set('inline', '1');
    if (data.read_only) query.set('history','1');
    else if (data.summaryOnly) query.set('group', data.group || '');
    return '/artifact?' + query;
  }
  el('refresh-video').onclick = async () => {
    const button = el('refresh-video');
    button.disabled = true;
    try {
      const response = await fetch('/api/refresh-video', {method:'POST',
        headers:{'Content-Type':'application/json','X-Annotation-Token':latest.token},
        body:JSON.stringify({sample:latest.sample})});
      const result = await response.json();
      if (!response.ok) throw Error(result.error);
      document.querySelector('[data-view="progress"]').click();
    } catch (error) {
      text('legacy-video-note',error.message);
      button.disabled = false;
    }
  };
  el('result-original').onchange=()=>{if(!latest||!timeline)return;const artifact=latest.artifacts.find(a=>a.key===(el('result-original').checked?'source-video':'video'));if(!artifact){el('result-original').checked=false;return;}video.pause();pending=position;window.ResultPlayer.source();video.src=artifactUrl(latest,artifact.key,true);video.load();draw(position,true);};
  function canEditHead(){
    return !!headAnchors && !submittingHead && !latest.read_only && !latest.summaryOnly && timeline?.sample===latest.sample;
  }
  function updateHeadButtons(row=rowAt(position)){
    const disabled=!canEditHead() || !row?.head_review_allowed || video.readyState<2 || video.seeking || el('result-original').checked;
    el('head-a').disabled=el('head-b').disabled=disabled;
  }
  const stagedReviews = new Map();
  let pendingApplication = null;
  const reviewKey = () => JSON.stringify([latest?.sample, worm]);
  function stageReview(key, entry){
    if(!canEditHead())return;
    const scope=reviewKey();
    if(!stagedReviews.has(scope))stagedReviews.set(scope,new Map());
    const entries=stagedReviews.get(scope);
    if(!entry.id){
      // One reversible choice replaces all old marks for this worm and frame only.
      entry.replaces=(headAnchors[worm]||[]).filter(a=>a.frame===entry.frame).map(a=>a.id);
      for(const id of entry.replaces)entries.delete('remove:'+id);
    }
    entries.set(key,entry);
    renderStaged();
  }
  function renderStaged(){
    updateExportBadges();
    const scope=reviewKey(), entries=stagedReviews.get(scope);
    renderAnchors(entries);
    const list=el('head-staged-list');list.replaceChildren();
    el('head-staged').hidden=!entries?.size;
    if(!entries?.size)return;
    for(const [key,item] of entries){
      const li=document.createElement('li'),cancel=document.createElement('button');
      li.textContent=item.id?`撤销第 ${item.frame} 帧的锚点 `:
        `第 ${item.frame} 帧 · ${item.replaces.length?'替换原有 '+item.replaces.length+' 个标记，':''}选择 ${item.label} 端为头 `;
      cancel.textContent='取消';cancel.className='small-button';cancel.disabled=submittingHead;
      cancel.onclick=()=>{entries.delete(key);if(!entries.size)stagedReviews.delete(scope);renderStaged();};
      li.append(cancel);list.append(li);
    }
    el('head-apply').textContent=`应用全部头尾修正并重算（${entries.size} 项）`;
    el('head-apply').disabled=!canEditHead();
    el('head-clear').disabled=submittingHead;
  }
  el('head-clear').onclick=()=>{stagedReviews.delete(reviewKey());renderStaged();};
  for(const [id,endpoint] of [['head-a',0],['head-b',1]]) el(id).onclick=()=>{
    if(el(id).disabled || video.seeking)return;
    const label=rowAt(position)?.endpoint_labels?.[endpoint] || (endpoint?'B':'A');
    video.pause();stageReview('frame:'+position,{frame:position,endpoint,label});
  };
  el('head-apply').onclick=async()=>{
    const scope=reviewKey(),entries=stagedReviews.get(scope);
    if(!entries?.size || !canEditHead())return;
    const body={sample:latest.sample,...ReviewExport.changes(worm,entries)};
    submittingHead=true;renderStaged();updateHeadButtons();
    try{
      const response=await fetch('/api/apply-head-reviews',{method:'POST',
        headers:{'Content-Type':'application/json','X-Annotation-Token':latest.token},body:JSON.stringify(body)});
      const result=await response.json();if(!response.ok)throw Error(result.error);
      if(!result.sample)throw Error('未取得新任务编号，请检查处理进度。');
      pendingApplication={scope,sample:result.sample};
      await window.StudioWorkspace.refreshSession(result);
    }catch(error){text('head-review-message',error.message);}
    finally{submittingHead=false;renderStaged();updateHeadButtons();}
  };
  function remindReviews(){
    if(stagedReviews.has(reviewKey()) && !submittingHead && pendingApplication?.scope!==reviewKey())window.alert('当前线虫还有待应用的头尾修正。返回这个结果后可继续；关闭工作台会丢失暂存项。');
  }
  window.addEventListener('beforeunload',event=>{
    if(stagedReviews.size){event.preventDefault();event.returnValue='';}
  });
  el('head-first').onclick=()=>{el('result-video-details').open=true;el('result-video-details').scrollIntoView({block:'start',behavior:'smooth'});el('result-original').checked=false;el('result-original').dispatchEvent(new Event('change'));seek(0,true);el('head-correction').open=true;};
  function trackApplication(data) {
    if(!pendingApplication || data.sample!==pendingApplication.sample)return;
    if(data.status==='complete')stagedReviews.delete(pendingApplication.scope);
    if(['complete','failed','cancelled'].includes(data.status))pendingApplication=null;
  }
  function updateExportBadges(){
    const selected=renderPhenotypes.selected();
    const counts={'summary-export':0,'summary-export-all':0,'export-video':0,'export-group':0};
    if(stagedReviews.size){
      const sets=window.StudioWorkspace.exportSamples();
      for(const [scope,entries] of stagedReviews){
        const [sample,id]=JSON.parse(scope);
        if(sample===latest?.sample){
          counts['summary-export-all']+=entries.size;
          if(id===selected)counts['summary-export']+=entries.size;
        }
        if(sets.video.has(sample))counts['export-video']+=entries.size;
        if(sets.group.has(sample))counts['export-group']+=entries.size;
      }
    }
    for(const [id,count] of Object.entries(counts)){
      const button=el(id);
      if(count)button.dataset.reviewCount=count+' 项修正未应用';
      else delete button.dataset.reviewCount;
    }
  }
  function exportMetrics({samples,wormId,label,download}){
    if(submittingHead)return;
    const groups=ReviewExport.collect(stagedReviews,samples,wormId);
    if(!groups.length){download(new Map());return;}
    const dialog=el('review-export-dialog'), old=el('review-export-old'), apply=el('review-export-new'), cancel=el('review-export-cancel');
    const list=el('review-export-versions'), count=groups.reduce((sum,g)=>sum+g.count,0);
    text('review-export-title',label+' · '+count+' 项修正未应用');
    text('review-export-note','重算会另存新任务，完成后导出更新的指标。导出上次结果会使用以下原任务，不包含暂存的修正。');
    list.replaceChildren();
    for(const group of groups){
      const item=document.createElement('li');
      item.textContent=group.sample+' · '+group.edits.map(e=>'线虫 '+e.worm+'（'+e.entries.size+' 项）').join('、');
      list.append(item);
    }
    const available=window.StudioWorkspace.canStart();
    text('review-export-status',available?'':'当前任务结束后可重新计算。');
    let controller=null;
    function controls(){
      old.disabled=!!controller;
      apply.disabled=!!controller || !window.StudioWorkspace.canStart();
      cancel.textContent=controller?'停止等待':'取消';
      cancel.disabled=false;
    }
    controls();
    cancel.onclick=()=>{
      if(!controller){dialog.close();return;}
      cancel.disabled=true;
      controller.abort();
    };
    dialog.oncancel=event=>{event.preventDefault();cancel.click();};
    old.onclick=()=>{download(new Map());dialog.close();};
    apply.onclick=async()=>{
      if(controller || submittingHead)return;
      controller=new AbortController();
      submittingHead=true;controls();
      try{
        const report=(sample,index,detail)=>text('review-export-status',
          `任务 ${index+1}/${groups.length} · ${sample} · ${detail}。停止等待将取消导出，已提交的任务仍会运行。`);
        const results=await window.StudioWorkspace.recomputeExport(groups,controller.signal,report);
        controller.signal.throwIfAborted();
        download(results);
        for(const group of groups)for(const edit of group.edits)stagedReviews.delete(edit.key);
        dialog.close();
      }catch(error){
        if(controller.signal.aborted)dialog.close();
        else text('review-export-status','未导出，原任务的暂存修正已保留。'+error.message);
      }finally{
        controller=null;submittingHead=false;controls();renderStaged();updateHeadButtons();
      }
    };
    dialog.showModal();
  }
  el('head-auto').onclick=async()=>{
    el('head-auto').disabled=true;text('head-auto-message','正在另存结果并计算候选…');
    try{const state=await(await fetch('/api/progress')).json();const response=await fetch('/api/auto-head',{method:'POST',headers:{'Content-Type':'application/json','X-Annotation-Token':state.token},body:JSON.stringify({sample:latest.sample,head_mode:'taper_seed'})});const data=await response.json();if(!response.ok)throw Error(data.error);await window.StudioWorkspace.refreshSession(data);}
    catch(e){text('head-auto-message',e.message);el('head-auto').disabled=false;}
  };
  function renderAnchors(entries){
    const target=el('head-anchor-list');target.replaceChildren();
    if(!headAnchors)return;
    const anchors=headAnchors[String(worm)]||[];
    if(!anchors.length){target.textContent='尚无人工头部锚点。';return;}
    for(const anchor of anchors){
      const row=document.createElement('div'),jump=document.createElement('button'),remove=document.createElement('button'),note=document.createElement('p');
      jump.className=remove.className='small-button';jump.textContent=`第 ${anchor.frame} 帧`;jump.onclick=()=>seek(anchor.frame);
      note.textContent=`${anchor.id} · ${anchor.source||'旧版人工点'} · ${anchor.confirmed_at||'历史记录未提供时间'}`;
      const replacing=entries?.has('frame:'+anchor.frame), removing=entries?.has('remove:'+anchor.id);
      remove.textContent=replacing?'待替换':removing?'待撤销':'撤销此锚点';
      remove.disabled=replacing || removing || !canEditHead();
      remove.onclick=()=>stageReview('remove:'+anchor.id,{id:anchor.id,frame:anchor.frame});
      row.append(jump,remove,note);target.append(row);
    }
  }
  function identityPair(){
    if(!identityEdge)return;
    const offset=Number(el('identity-offset').value),e=identityEdge;
    const before=Math.min(e.reference_end_frame,Math.max(e.reference_start_frame,e.reference_end_frame-3)+offset);
    const after=Math.min(e.end_frame,e.start_frame+offset);
    for(const [side,f] of [['before',before],['after',after]]) {
      text(`identity-${side}-label`,`${side==='before'?'关联前':'关联后'} · 第 ${f} 帧`);
      el(`identity-${side}-image`).src=`/api/identity-frame?run=${encodeURIComponent(latest.sample)}&worm=${e.worm_id}&frame=${f}`;
    }
  }
  function identitySelect(){
    identityEdge=identityReport.edges.find(e=>e.id===el('identity-edge').value);if(!identityEdge)return;
    const e=identityEdge,list=el('identity-facts');list.replaceChildren();
    el('identity-evidence').parentElement.open=false;
    text('identity-edge-state',`${decisions[e.decision]||'关联状态未评估'} · 第 ${e.start_frame}–${e.end_frame} 帧`);
    fact(list,'参照片段',`第 ${e.reference_start_frame}–${e.reference_end_frame} 帧`);
    if(e.human_confirmed)fact(list,'身份复核','人工已确认连续');
    fact(list,'判断依据',linkReasons[e.reason]||readable(e.reason)||'详见原始诊断数据');
    const checks={area_match:'面积',width_match:'体宽',appearance_match:'外观',position_match:'位置',unique_redetection:'唯一目标',background_consistent:'背景一致性'};
    for(const [passed,label] of [[false,'未通过检查'],[true,'已通过检查']]){
      const names=Object.keys(checks).filter(key=>e.evidence?.checks?.[key]===passed);
      fact(list,label,names.map(key=>checks[key]).join('、'));
    }
    for(const [key,label,unit] of [['area_ratio','面积比',''],['width_ratio','体宽比',''],['appearance_distance','外观距离',''],['centroid_step_px','质心位移',' px'],['unique_frames','唯一检出帧数',' 帧'],['background_shift_px','背景位移',' px']])
      fact(list,label,numeric(e.evidence?.[key],unit));
    reviewFacts(list,e.review);
    el('identity-evidence').textContent=JSON.stringify({...e,rules:identityReport.rules},null,2);
    updateIdentityControls();el('identity-offset').value=0;
    text('identity-message','');identityPair();
  }
  el('identity-open').onclick=()=>{
    el('identity-edge').replaceChildren();
    for(const e of identityReport.edges.filter(e=>e.worm_id===worm&&e.reference_end_frame!==null)) {
      const option=document.createElement('option');option.value=e.id;option.textContent=`第 ${e.start_frame}–${e.end_frame} 帧 · ${decisions[e.decision]||'待复核'}`;el('identity-edge').append(option);
    }
    const current=identityReport.edges.find(e=>e.worm_id===worm&&e.start_frame<=position&&e.end_frame>=position&&e.reference_end_frame!==null);
    if(current)el('identity-edge').value=current.id;identitySelect();el('identity-dialog').showModal();
  };
  el('identity-edge').onchange=identitySelect;el('identity-offset').oninput=identityPair;
  const stopIdentity=()=>{clearInterval(identityTimer);identityTimer=null;text('identity-play','同步播放');};
  el('identity-close').onclick=()=>el('identity-dialog').close();el('identity-dialog').onclose=stopIdentity;
  el('identity-play').onclick=()=>{if(identityTimer){stopIdentity();return;}text('identity-play','暂停');identityTimer=setInterval(()=>{el('identity-offset').value=(Number(el('identity-offset').value)+1)%4;identityPair();},450);};
  let submittingIdentity=false;
  const identityDecisions=['same','different','unknown','undo'];
  function updateIdentityControls(){
    el('identity-edge').disabled=submittingIdentity;
    for(const decision of identityDecisions)
      el('identity-'+decision).disabled=submittingIdentity || (decision==='undo' && !identityEdge?.review);
  }
  async function identitySubmit(decision){
    if(submittingIdentity || !identityEdge || latest.read_only || latest.summaryOnly || timeline?.sample!==latest.sample)return;
    const edge=identityEdge,{sample,token}=latest,undo=decision==='undo';
    if(undo && !edge.review)return;
    const body=undo?{sample,review_id:edge.review.id}:{sample,link_id:edge.id,decision};
    submittingIdentity=true;stopIdentity();updateIdentityControls();
    text('identity-message','正在保存复核并准备新结果…');
    try {
      const response=await fetch(undo?'/api/remove-identity-review':'/api/review-identity',{method:'POST',
        headers:{'Content-Type':'application/json','X-Annotation-Token':token},body:JSON.stringify(body)});
      const result=await response.json();if(!response.ok)throw Error(result.error);
      if(latest.sample!==sample || identityEdge!==edge)return;
      el('identity-dialog').close();await window.StudioWorkspace.refreshSession(result);
    }catch(error){
      if(latest.sample===sample && identityEdge===edge)text('identity-message',error.message);
    }finally{
      submittingIdentity=false;updateIdentityControls();
    }
  }
  for(const decision of identityDecisions)el('identity-'+decision).onclick=()=>identitySubmit(decision);
  function seek(frame, pause = true) {
    if (!timeline || !Number.isInteger(frame) || frame < 0 || frame >= timeline.frame_count) return;
    if (pause) video.pause();
    pending = frame;
    if (video.hasAttribute('src') && video.readyState >= 1) video.currentTime = (frame + .25) / timeline.fps;
    draw(frame, true);
  }
  function sync(time,seeked){
    const target=pending;
    if(seeked)pending=null;
    if(!timeline || (!seeked && target!==null))return false;
    return draw(target ?? Math.floor(time*timeline.fps+1e-4),seeked);
  }
  document.addEventListener('keydown', event => {
    const panel = el('result-video-details'), target = event.target;
    if (!visible || !panel.open || !video.hasAttribute('src') || video.error || event.defaultPrevented ||
        event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.isComposing ||
        document.querySelector('dialog[open]')) return;
    if (target !== document.body && !panel.contains(target)) return;
    if (target.isContentEditable || (target.closest('input,textarea,select,button,a,summary') &&
        target !== el('result-frame') && target !== el('result-play'))) return;
    if (event.key === ' ') {
      event.preventDefault();
      if (!event.repeat) el('result-play').click();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      if (event.repeat) return;
      const fps = timeline?.fps || latest?.fps || latest?.phenotypes?.fps;
      if (!Number.isFinite(fps) || fps <= 0) return;
      const count = timeline?.frame_count ?? Math.round(video.duration * fps);
      if (!Number.isInteger(count) || count < 1) return;
      const from = pending ?? Math.min(count - 1, Math.floor(video.currentTime * fps + 1e-4));
      const step = event.key === 'ArrowLeft' ? -1 : 1;
      const frame = Math.max(0, Math.min(count - 1, from + step));
      if (timeline) seek(frame, false);
      else video.currentTime = (frame + .25) / fps;
    }
  });
  video.addEventListener('play', () => { pending = null; });
  video.addEventListener('loadedmetadata', () => { if (pending !== null && timeline) video.currentTime = (pending + .25) / timeline.fps; });
  video.addEventListener('error', () => {
    el('result-video-message').hidden = false;
    text('result-video-message', '视频暂时无法播放。仍可用下方帧控件查看质量和指标，或导出视频到本机播放。');
  });
  el('result-frame').oninput = event => seek(Number(event.target.value));
  el('result-frame-number').oninput = event => {
    const value=event.target.value, frame=Number(value), max=timeline?.frame_count-1;
    const invalid=value==='' || !Number.isInteger(frame) || frame<0 || frame>max;
    el('result-frame-error').hidden=!invalid;event.target.setAttribute('aria-invalid',String(invalid));
    text('result-frame-error',invalid?`请输入 0–${max} 之间的整数帧号。`:'');
    if(!invalid)seek(frame);
  };
  el('result-prev').onclick = () => seek(position - 1);
  el('result-next').onclick = () => seek(position + 1);
  el('result-prev-issue').onclick = () => { const range = ranges.filter(range => range.start < position).at(-1); if (range) seek(range.start); };
  el('result-next-issue').onclick = () => { const range = ranges.find(range => range.start > position); if (range) seek(range.start); };
  el('result-worm').onchange = event => { if(worm!==Number(event.target.value))remindReviews(); worm = Number(event.target.value); renderPhenotypes.select(worm); renderStaged(); updateReviewAction(); issueRanges(); draw(position, true); };
  el('result-issue-filter').onchange = () => { if (timeline) { issueRanges(); draw(position, true); } };

  let detailsStarted=false, fullDetails=false;
  async function prepareClip(data) {
    if(preparingClips.has(data.sample))return;
    preparingClips.add(data.sample);
    text('result-video-message','正在生成本槽回放…');
    try {
      const clip=await window.prepareChamberVideo({group:data.group || '',sample:data.sample,single:true});
      chamberClips.set(data.sample,clip);
      if(latest?.sample===data.sample)update(latest);
    } catch(error) {
      if(latest?.sample===data.sample)text('result-video-message',error.message+'。重新展开视频可重试。');
    } finally { preparingClips.delete(data.sample); }
  }
  function attachVideo(data) {
    if(!data.read_only && el('result-video-details').open && data.phenotypes?.chamber_id!=null && !data.artifacts?.some(item=>item.key==='video')){
      prepareClip(data);return;
    }
    if(el('result-video-details').open && data.artifacts?.some(item=>item.key==='video') && !video.hasAttribute('src'))
      video.src=artifactUrl(data,'video',true);
  }
  async function load(data) {
    const version = ++revision; controller?.abort(); controller = new AbortController();
    const activeController = controller;
    if(el('quality-dialog').open)el('quality-dialog').close();
    if(el('identity-dialog').open)el('identity-dialog').close();
    el('quality-open').disabled=true;
    el('timeline-review').hidden=true;
    timeline = null; pending = null; position = 0; ranges = [];headAnchors=null;
    renderStaged();updateHeadButtons();
    showEvents(null);
    stopIdentity();identityReport={edges:[]};identityEdge=null;el('identity-open').disabled=true;el('identity-open').hidden=true;
    el('result-original').checked=false;
    const legacy = data.history_reopened && data.legacy_video && !data.summaryOnly;
    const sourceAvailable = data.artifacts?.some(item=>item.key==='source-video');
    el('legacy-video-tools').hidden = !legacy;
    el('refresh-video').hidden = !sourceAvailable || data.read_only;
    el('refresh-video').disabled = false;
    if (legacy) text('legacy-video-note', sourceAvailable
      ? '此视频含旧版指标条。可用已保存的识别结果生成新版视频。'
      : '此视频含旧版指标条。请将原视频放回原位置，再打开此任务生成副本。');
    window.ResultPlayer.reset();
    renderPhenotypes(data.phenotypes && {...data.phenotypes,sample:data.sample,video_path:data.video_path,video_name:data.video_name||data.phenotypes.video_name},data.sample);
    updateReviewAction();
    el('result-summary').disabled=!data.phenotypes?.worms?.length;
    text('head-review-message','');el('result-frame-error').hidden=true;el('result-frame-number').removeAttribute('aria-invalid');
    el('result-review').open=false;el('result-review').hidden=true;reviewTasks=[];
    el('head-correction').open=false;el('head-correction').hidden=!!data.read_only || !!data.summaryOnly;
    video.pause(); video.removeAttribute('src'); video.load();
    controls.forEach(id => el(id).disabled = true);
    ['studio-metric-cards','studio-extra-metrics','studio-extra-artifacts','result-dimensions','result-quality-track','result-worm','studio-artifacts'].forEach(id => el(id).replaceChildren());
    text('result-frame-label', '正在读取结果…'); text('result-identity-title', '正在读取质量记录');
    el('tracklet-metrics').hidden = true;
    text('result-identity-note', '逐帧指标与质量状态使用同一份记录。');
    text('result-quality-badge', '逐帧检查'); text('result-issue-count', '—');
    text('result-worm-count', ''); el('result-identity').classList.remove('needs-review');
    text('result-metric-note', '不可用的指标显示为 —');
    text('result-issue-note', '按连续帧归为问题段，点击即可定位。');
    el('result-frame').value = el('result-frame-number').value = 0;
    el('results-load-state').hidden = false; el('results-retry').hidden = true;
    text('results-load-message', '正在读取逐帧指标…');
    text('results-notice', data.notice || ''); el('results-notice').hidden = !data.notice || !!data.history_reopened;
    el('result-reannotate').hidden = !data.can_reannotate;
    el('result-more').hidden = !data.can_reannotate;
    el('result-export-empty').hidden = !!data.artifacts?.length;
    el('result-worm-picker').hidden = true;
    text('result-review-hint', data.can_reannotate ? '重新标注会创建新结果，保留已有记录。身份确认需要独立复核证据。' : '个体身份待复核时，面积仅供本帧参考。');
    for (const artifact of data.artifacts || []) {
      const link = document.createElement('a');
      link.href = artifactUrl(data,artifact.key);
      link.textContent = '↓ ' + artifact.label; el(['video','metrics','summary'].includes(artifact.key)?'studio-artifacts':'studio-extra-artifacts').append(link);
    }
    el('result-video-message').hidden = true;
    if (data.artifacts?.some(item => item.key === 'video')) {
      video.hidden = false; attachVideo(data);
    } else {
      video.hidden = true; el('result-video-message').hidden = false;
      text('result-video-message', '本次未生成标注视频。已生成的逐帧指标仍可查看。');
      if(data.phenotypes?.chamber_id!=null)attachVideo(data);
    }
    fullDetails=el('result-video-details').open || (!data.summaryOnly && el('result-analysis-details').open);
    detailsStarted=fullDetails || el('summary-trends').open;
    if(!detailsStarted){el('results-load-state').hidden=true;return;}
    if (fullDetails && !data.summaryOnly && !data.artifacts?.some(item => item.key === 'metrics')) {
      text('results-load-message', '本次任务尚未生成逐帧指标。请在“处理进度”查看已完成的阶段。');
      text('result-identity-title', '尚无逐帧质量记录'); return;
    }
    const timeout = setTimeout(() => activeController.abort(), 15000);
    try {
      const endpoint=data.read_only || data.summaryOnly || !fullDetails?'/api/saved-timeline?'+(data.read_only?'history=1':'group='+encodeURIComponent(data.group||''))+(fullDetails?'&detail=1':'')+'&run=':'/api/frame-metrics?run=';
      const response = await fetch(endpoint + encodeURIComponent(data.sample), {cache:'no-store', signal:activeController.signal});
      const result = await response.json();
      if (!response.ok) throw Error(result.error || '逐帧指标不可用');
      if (version !== revision) return;
      if (result.sample !== data.sample || !result.worm_ids?.length || result.frames?.length !== result.frame_count) throw Error('结果会话或逐帧记录不完整，请重新读取。');
      timeline = result; worm = result.worm_ids.includes(renderPhenotypes.selected()) ? renderPhenotypes.selected() : result.worm_ids[0];
      renderPhenotypes.setTimeline(result);updateReviewAction();
      if(!fullDetails){el("results-load-state").hidden=true;timeline=null;return;}
      el('head-auto').hidden=!!data.read_only||result.head_detection_mode==='taper_seed';el('head-auto').disabled=false;text('head-auto-message','');
      window.ResultPlayer.configure(result,sync);
      if (!data.read_only && !data.summaryOnly) {
        const anchorsResponse=await fetch('/api/head-anchors?run='+encodeURIComponent(data.sample),{cache:'no-store',signal:activeController.signal});
        const anchorsResult=await anchorsResponse.json();if(!anchorsResponse.ok)throw Error(anchorsResult.error||'锚点读取失败');
        if(version!==revision)return;
        if(anchorsResult.sample!==data.sample || !anchorsResult.anchors || typeof anchorsResult.anchors!=='object' || Array.isArray(anchorsResult.anchors))
          throw Error('人工标记未能完整读取，请重新读取后再修改头尾。');
        const identityResponse=await fetch('/api/identity-links?run='+encodeURIComponent(data.sample),{cache:'no-store',signal:activeController.signal});
        const identityResult=await identityResponse.json();if(!identityResponse.ok)throw Error(identityResult.error||'身份关联读取失败');
        if(version!==revision)return;
        headAnchors=anchorsResult.anchors;identityReport=identityResult;
      }
      for (const id of result.worm_ids) {
        const option = document.createElement('option'); option.value = id; option.textContent = '线虫 ' + String(id).padStart(2, '0');
        el('result-worm').append(option);
      }
      text('result-worm-count', result.worm_ids.length + ' 条');
      el('result-worm-picker').hidden=result.worm_ids.length<2;
      el('result-worm').value=worm;
      controls.forEach(id => el(id).disabled = false);
      el('result-frame').max = el('result-frame-number').max = result.frame_count - 1;
      el('result-issue-filter').value = 'all';
      renderStaged(); issueRanges(); draw(0, true);visitRequestedFrame(); el('results-load-state').hidden = true;
    } catch (error) {
      if (version !== revision) return;
      text('result-identity-title', '质量记录未加载');
      text('results-load-message', error.name === 'AbortError' ? '读取超时，请重试。视频和文件导出仍可使用。' : error.message);
      el('results-retry').hidden = false;
    } finally { clearTimeout(timeout); }
  }
  function update(data) {
    const clip=chamberClips.get(data.sample);
    if(clip && !data.artifacts?.some(item=>item.key==='video')){
      data={...data,chamberJob:clip.job,artifacts:[...(data.artifacts||[]),{key:'video',label:'单槽标注视频',filename:clip.filename}]};
    }
    if(visible && latest && latest.sample!==data.sample)remindReviews();
    if(latest?.sample!==data.sample)requestedFrame=null;
    latest = data;
    if (data.status !== 'complete') {
      if (key) {
        key=''; revision++; controller?.abort(); timeline=null;
        el('timeline-review').hidden=true; el('result-quality-track').replaceChildren();
        updateHeadButtons(); showEvents(null); video.pause();
      }
      return;
    }
    const nextKey = JSON.stringify([data.sample, data.artifacts, !!data.summaryOnly, !!data.read_only, data.group]);
    if (visible && key !== nextKey) { key = nextKey; load(data); }
  }
  for(const id of ['result-analysis-details','result-video-details','summary-trends']){
    el(id).addEventListener('toggle',()=>{
      if(id==='result-video-details'){
        window.ResultPlayer.setVisible(visible && el(id).open);
        if(!el(id).open)video.pause();
        else if (document.activeElement === el(id).querySelector('summary')) el('result-canvas').focus({preventScroll:true});
      }
      if(!visible || latest?.status!=='complete' || !el(id).open)return;
      if(!detailsStarted || (id!=='summary-trends' && !fullDetails))load(latest);
      else if(id==='result-video-details')attachVideo(latest);
    });
  }
  el('results-retry').onclick = () => { if (latest?.status === 'complete') load(latest); };
  return {update, openFrame, updateReviewAction, updateExportBadges, exportMetrics, trackApplication, setVisible(value) { if(visible && !value)remindReviews(); visible = value; window.ResultPlayer.setVisible(value && el('result-video-details').open); if (!value) video.pause(); else if (latest) update(latest); }};
})();
