"""Persistent run catalogue and reversible workspace operations."""
import json
from pathlib import Path
import secrets
import time
import hashlib
import shutil
from resource_paths import motion_constraints_path
from run_storage import annotated_video_path, result_video_files, saved_videos
from datetime import datetime,timezone


def catalog(root):
    runs=[]
    for config_path in (root/'outputs').glob('*/pipeline-config.json'):
        try:
            config=json.loads(config_path.read_text(encoding='utf-8'))
            state_path=config_path.parent/'pipeline-state.json'
            state=json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {}
            runs.append(dict(sample=config_path.parent.name, video=config['video'],
                method=config.get('centerline_method','topology'),
                complete=state.get('completed_through')=='export',
                has_metrics=state.get('stages',{}).get('metrics',{}).get('status')=='complete',
                updated=config_path.stat().st_mtime))
        except (OSError,ValueError,KeyError): continue
    targets_path=root/'config/target_videos.json'
    targets=json.loads(targets_path.read_text(encoding='utf-8')) if targets_path.exists() else []
    from workspace_library import load_index, register_many
    index = load_index(root)
    hidden = set(index[0].get('hidden_history', []))
    files = register_many(root, (run['video'] for run in runs), index=index)
    for run in runs:
        if run['video'] in files:
            run['file'] = files[run['video']]
    runs.sort(key=lambda r:r['updated'], reverse=True)
    history = [dict(sample=r['sample'], complete=r['complete'], has_metrics=r['has_metrics'])
               for r in runs if r['sample'] not in hidden][:100]
    return dict(runs=runs, history=history, targets=targets)


def remove_history_entry(root, sample):
    from workspace_library import read, write
    if not isinstance(sample, str) or not sample or Path(sample).name != sample or sample in ('.', '..') or '\\' in sample:
        raise ValueError('无效的任务名称')
    state = read(root)
    hidden = state.setdefault('hidden_history', [])
    if sample in hidden:
        return
    if not (root/'outputs'/sample/'pipeline-config.json').is_file():
        raise ValueError('历史任务不存在，请刷新列表')
    hidden.append(sample)
    write(root, state)


def load_config(root, sample):
    if not isinstance(sample,str) or Path(sample).name!=sample or '/' in sample or '\\' in sample:
        raise ValueError('无效的任务名称')
    base=(root/'outputs'/sample).resolve()
    if not base.is_relative_to((root/'outputs').resolve()): raise ValueError('任务路径超出结果目录')
    config=json.loads((base/'pipeline-config.json').read_text(encoding='utf-8'))
    if config['sample']!=sample: raise ValueError('任务配置名称不匹配')
    config.setdefault('sam2_model','large')
    return base,config


def apply_head_reviews(root, sample, worm, add, remove_ids):
    return apply_head_review_groups(root, sample, [dict(worm_id=worm, add=add, remove_ids=remove_ids)])


def apply_head_review_groups(root, sample, reviews):
    """Validate all selected worms against one snapshot before deriving one new result."""
    from head_evidence import normalize_anchors

    if not isinstance(reviews, list) or not reviews:
        raise ValueError('请至少暂存一项修正')
    base, config = load_config(root, sample)
    annotations = config.setdefault('head_annotations', {})
    choices, seen = {}, set()
    for review in reviews:
        if not isinstance(review, dict):
            raise ValueError('头端修正格式无效')
        worm, add, remove_ids = (review.get(k) for k in ('worm_id', 'add', 'remove_ids'))
        if type(worm) is not int or worm in seen:
            raise ValueError('线虫编号无效或重复')
        seen.add(worm)
        if not isinstance(add, list) or not isinstance(remove_ids, list) or not (add or remove_ids):
            raise ValueError('请选择线虫并至少暂存一项修正')
        for item in add:
            if not isinstance(item, dict):
                raise ValueError('头端修正格式无效')
            frame, endpoint = item.get('frame'), item.get('endpoint')
            if type(frame) is not int or frame < 0 or (worm, frame) in choices or type(endpoint) is not int or endpoint not in (0, 1):
                raise ValueError('每帧只能选择一个有效的 A/B 端点')
            choices[worm, frame] = endpoint
        if any(not isinstance(key, str) for key in remove_ids) or len(set(remove_ids)) != len(remove_ids):
            raise ValueError('撤销锚点的标识无效或重复')
        anchors = normalize_anchors(annotations.get(str(worm)))
        removed = set(remove_ids)
        if not removed.issubset(a['id'] for a in anchors):
            raise ValueError('锚点不存在，请重新加载')
        annotations[str(worm)] = [a for a in anchors if a['id'] not in removed]
    if choices:
        import numpy as np
        from centerline_methods import method_source
        from quality_schema import flag
        from review_intervals import head_reviewable
        result = base / ('phenotypes-' + method_source(config['centerline_method']))
        rows = json.loads((result/'per_frame_metrics.json').read_text(encoding='utf-8'))
        allowed = {(r['worm_id'], r['frame']) for r in rows if (r['worm_id'], r['frame']) in choices
                   and flag(r,'centerline_valid') and flag(r,'identity_valid') and head_reviewable(r)}
        if choices.keys() != allowed:
            raise ValueError('所选帧没有可人工确认的可靠端点，请选择清晰的有效姿态帧')
        crop = config['crop_xyxy']
        summary = result/'summary.json'
        if summary.is_file():
            crop = json.loads(summary.read_text(encoding='utf-8-sig')).get('crop_xyxy') or crop
        with np.load(result/'centerlines.npz', allow_pickle=False) as lines:
            for (worm, frame), endpoint in choices.items():
                line = lines.get(f'w{worm}_f{frame}')
                if line is None or line.ndim != 2 or line.shape[1] != 2 or len(line) < 2:
                    raise ValueError('所选帧缺少可复核的中线')
                point = line[0 if endpoint == 0 else -1]
                if not np.isfinite(point).all():
                    raise ValueError('所选帧缺少有效端点坐标')
                anchor = dict(id=secrets.token_hex(8), frame=frame, source='interactive_user_endpoint_confirmation',
                              confirmed_at=datetime.now(timezone.utc).isoformat())
                if crop != config['crop_xyxy']:
                    point = point + crop[:2]
                    anchor['point_space'] = 'source'
                annotations[str(worm)].append(dict(anchor, point=point.tolist()))
    return derive_geometry_run(root, sample, config)


def confirm_head(root, sample, worm, frame, endpoint):
    return apply_head_reviews(root, sample, worm, [dict(frame=frame, endpoint=endpoint)], [])


def remove_head(root, sample, worm, anchor_id):
    return apply_head_reviews(root, sample, worm, [], [anchor_id])


def identity_links(root,sample):
    base,config=load_config(root,sample)
    from centerline_methods import method_source
    path=base/('phenotypes-'+method_source(config['centerline_method']))/'identity-links.json'
    if not path.is_file():return dict(version=None,edges=[],notice='旧结果尚未计算片段关联')
    return json.loads(path.read_text(encoding='utf-8'))


def local_reviewer():
    """Reviewer recorded automatically when the form no longer asks for a name."""
    try:
        import getpass
        return getpass.getuser().strip() or '本机用户'
    except (ImportError, OSError, KeyError):
        return '本机用户'


def review_identity(root,sample,link_id,decision,reviewer=None,evidence=None):
    _,config=load_config(root,sample)
    edge=next((e for e in identity_links(root,sample)['edges'] if e['id']==link_id),None)
    if not edge or edge['reference_end_frame'] is None:raise ValueError('该片段没有可复核的前序关联')
    if decision not in ('same','different','unknown'):raise ValueError('请选择关联意见')
    if reviewer is not None and not isinstance(reviewer,str):raise ValueError('复核人格式无效')
    if evidence is not None and not isinstance(evidence,str):raise ValueError('判断依据格式无效')
    reviewer=(reviewer or '').strip() or local_reviewer()
    evidence=(evidence or '').strip()
    items=config.setdefault('identity_reviews',[])
    items[:]=[r for r in items if (r['worm_id'],r['start_frame'],r['end_frame'])!=(edge['worm_id'],edge['start_frame'],edge['end_frame'])]
    items.append(dict(id=secrets.token_hex(8),worm_id=edge['worm_id'],start_frame=edge['start_frame'],end_frame=edge['end_frame'],
        reference_start_frame=edge['reference_start_frame'],reference_end_frame=edge['reference_end_frame'],
        decision=decision,reviewer=reviewer.strip(),evidence=evidence.strip(),confirmed_at=datetime.now(timezone.utc).isoformat()))
    return derive_geometry_run(root,sample,config)


def remove_identity_review(root,sample,review_id):
    _,config=load_config(root,sample);items=config.get('identity_reviews',[])
    remaining=[r for r in items if r['id']!=review_id]
    if len(items)==len(remaining):raise ValueError('身份复核记录不存在')
    config['identity_reviews']=remaining
    return derive_geometry_run(root,sample,config)


def identity_frame(root,sample,worm,frame):
    import cv2
    import numpy as np
    base,config=load_config(root,sample)
    from tracking_data import load_sample
    _,source,ids,get_mask,_=load_sample(sample,apply_guards=False,root=root)
    if type(worm) is not int or worm not in ids or type(frame) is not int or not 0<=frame<source['frames']:raise ValueError('复核画面帧号或虫编号无效')
    cap=cv2.VideoCapture(source['video']);cap.set(cv2.CAP_PROP_POS_FRAMES,frame);ok,image=cap.read();cap.release()
    if not ok:raise ValueError('原始帧无法读取')
    x0,y0,x1,y1=source['crop_xyxy'];image=image[y0:y1,x0:x1].copy();mask=get_mask(worm,frame)
    contours,_=cv2.findContours(mask.astype(np.uint8),cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)
    cv2.drawContours(image,contours,-1,(50,220,90),2)
    from centerline_methods import method_source
    path=base/('phenotypes-'+method_source(config['centerline_method']))/'diagnostic-centerlines.npz'
    if path.is_file():
        with np.load(path,allow_pickle=False) as lines:
            key=f'w{worm}_f{frame}'
            if key in lines:cv2.polylines(image,[np.rint(lines[key]).astype(np.int32)],False,(255,255,255),2)
    yy,xx=np.nonzero(mask)
    if len(xx):image=image[max(0,yy.min()-70):min(len(image),yy.max()+71),max(0,xx.min()-70):min(image.shape[1],xx.max()+71)]
    image=cv2.resize(image,(600,max(1,round(image.shape[0]*600/image.shape[1]))))
    cv2.putText(image,f'Frame {frame} | W{worm} | source + mask + candidate pose',(10,25),cv2.FONT_HERSHEY_SIMPLEX,.5,(30,60,230),1,cv2.LINE_AA)
    ok,encoded=cv2.imencode('.jpg',image)
    if not ok:raise ValueError('复核图像编码失败')
    return encoded.tobytes()


def derive_geometry_run(root,sample,config=None):
    """Recompute metrics in a new run, provided all geometric inputs are identical."""
    from run_storage import fresh_sample,input_identity,copy_tracking_snapshot
    from worm_pipeline import complete,build_stages,validate_config
    old,original=load_config(root,sample)
    config=config if config is not None else original
    def geometry_inputs(c):
        return {k:v for k,v in c.items() if k not in ('head_annotations','head_detection','identity_reviews','previous_sample')}
    if geometry_inputs(config)!=geometry_inputs(original):
        raise ValueError('几何输入发生变化，不能复用分割与姿态')
    checked,info=validate_config(config)
    stages=build_stages(checked,info,old/'pipeline-config.json',root/'config/phenotype_config.json')
    reusable=[s for s in stages if s['phase'] not in ('metrics','export')]
    if original.get('centerline_method') != checked['centerline_method']:
        reusable = [s for s in reusable if s['phase'] != 'fit']
    if checked['centerline_method']=='body_sequence' and any(
            original.get(key)!=config.get(key) for key in ('head_annotations','head_detection')):
        reusable=[s for s in reusable if s['phase']!='fit']
    if not all(complete(s,checked,info) for s in reusable):
        raise ValueError('原运行的算法版本或产物不再匹配，请先继续原任务完成重算')
    from cache_integrity import matches,snapshot
    state_path=old/'pipeline-state.json'
    old_state=json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {}
    for stage in reusable:
        if not matches(stage,old,old_state.get('stages',{}).get(stage['name'],{})):
            raise ValueError('缓存内容与保存的校验值不同，不能复用；请从原输入新建任务重算')
    config=checked;config['sample']=fresh_sample(sample,root/'outputs')
    config['previous_sample']=sample
    base=root/'outputs'/config['sample'];base.mkdir(parents=True)
    copy_tracking_snapshot(old/'sam2-tracking',base/'sam2-tracking')
    # Retain every available pose/evidence folder used by this method.
    folders={Path(s['outputs'][0]).resolve().relative_to(old).parts[0] for s in reusable if s['phase']=='fit'}
    for folder in folders:
        shutil.copytree(old/folder,base/folder)
        mask_source=base/folder/'mask-source.json'
        if mask_source.exists():mask_source.write_text(json.dumps(dict(mask_source=str((base/'sam2-tracking').resolve()))),encoding='utf-8')
    (base/'pipeline-config.json').write_text(json.dumps(config,ensure_ascii=False,indent=2),encoding='utf-8')
    state=dict(sample=config['sample'],completed_through=reusable[-1]['phase'],
        identity=input_identity(config,root/'config/phenotype_config.json',motion_constraints_path(root)),
        stages={s['name']:dict(status='complete',reused_from=sample) for s in reusable})
    for stage in build_stages(config,info,base/'pipeline-config.json',root/'config/phenotype_config.json'):
        if stage['name'] in state['stages']:
            verified=bool(old_state.get('stages',{}).get(stage['name'],{}).get('output_sha256'))
            state['stages'][stage['name']].update(output_sha256=snapshot(stage,base),
                integrity_origin='verified_source_snapshot' if verified else 'legacy_structural_check_then_snapshot')
    (base/'pipeline-state.json').write_text(json.dumps(state,ensure_ascii=False,indent=2),encoding='utf-8')
    return config


def saved_timing(base,sample):
    # Historical durations must come from the completed record, never the active
    # session's clock (which may belong to a different video).
    import math
    saved = {}
    try:
        record = json.loads((base/'pipeline-progress.json').read_text(encoding='utf-8'))
        if isinstance(record, dict) and record.get('sample') == sample and record.get('status') == 'complete':
            saved = record
    except (OSError, ValueError):
        pass
    def recorded_number(key):
        value = saved.get(key)
        return value if type(value) in (int, float) and math.isfinite(value) and value >= 0 else None
    return dict(history_reopened=True, saved_elapsed_seconds=recorded_number('elapsed_seconds'),
                         saved_finished_at=recorded_number('finished_at'), device=saved.get('device') or '')


def chamber_summaries(root, items):
    from centerline_methods import method_source
    from result_metrics import phenotype_results
    reports = {}
    for item in items:
        if item['status'] != 'complete':
            continue
        sample = item['sample']
        try:
            base, config = load_config(root, sample)
            folder = base / ('phenotypes-' + method_source(config['centerline_method']))
            data = phenotype_results(folder)
            if not data['worms']:
                raise ValueError('缺少线虫指标')
            data.update(chamber_id=item.get('chamber_id'), video_name=item['video_name'])
            reports[sample] = data
            try:
                data['videos'] = [dict(key=key, label=label, filename=path.name) for key, (label, path) in saved_videos(base, config).items()]
            except (OSError, ValueError):
                data['videos'] = []
        except (OSError, ValueError, KeyError, TypeError, IndexError):
            reports[sample] = {'error': '指标文件缺失或无法读取'}
    return reports


def saved_timeline(root, sample, *, trend_only=True):
    from centerline_methods import method_source
    from frame_metrics import load_frame_metrics
    base, config = load_config(root, sample)
    folder = base / ('phenotypes-' + method_source(config['centerline_method']))
    summary = json.loads((folder/'summary.json').read_text(encoding='utf-8'))
    return dict(load_frame_metrics(folder/'per_frame_metrics.csv', summary['fps'],
                                   summary['worms'][0]['frames'], trend_only=trend_only), sample=sample,
                crop_xyxy=summary.get('crop_xyxy') or config.get('crop_xyxy'))


def archived_run(root, sample):
    base, config = load_config(root, sample)
    state = json.loads((base/'pipeline-state.json').read_text(encoding='utf-8'))
    finished = {name for name, stage in state['stages'].items() if stage.get('status') in ('complete', 'reused')}
    if 'metrics' not in finished:
        raise ValueError('指标阶段尚未完成')
    return base, config, finished


def archived_result(base, config, finished):
    from centerline_methods import method_source
    from result_metrics import phenotype_results
    from run_storage import result_artifacts
    report = phenotype_results(base / ('phenotypes-' + method_source(config['centerline_method'])))
    report['chamber_id'] = config.get('chamber_id')
    artifacts = result_artifacts(base, config, finished)
    return dict(status='complete', read_only=True, sample=config['sample'], video_path=config['video'],
                video_name=Path(config['video']).name, phenotypes=report,
                artifacts=[dict(key=k, label=label, filename=path.name) for k, (label, path) in artifacts.items()])


def reopen(progress,root,sample,*,expected_run=None):
    from pipeline_progress import PHASE_LABELS
    base,config=load_config(root,sample)
    from centerline_methods import display_method, method_source
    report=base/('phenotypes-'+method_source(config['centerline_method']))/'summary.json'
    if not report.is_file(): raise ValueError('尚无完整指标，请选择继续任务')
    summary=json.loads(report.read_text(encoding='utf-8'))
    state=json.loads((base/'pipeline-state.json').read_text(encoding='utf-8'))
    completed=[(k,v) for k,v in state.get('stages',{}).items() if v.get('status')=='complete']
    if not any(k=='metrics' for k,_ in completed): raise ValueError('指标阶段尚未完成')
    saved = saved_timing(base, sample)
    saved.update(frames=summary['worms'][0]['frames'],fps=summary['fps'],worm_count=len(summary['worms']),
        method=display_method(config['centerline_method'])['label'],output_dir=str(base),
        notice='已重新打开保存结果，未重新计算或改写历史文件。')
    saved['stages']=[dict(name=k,phase=k,label=PHASE_LABELS[k],status='complete',fraction=1,seconds=v.get('seconds',0))
        for k,v in completed if k in ('metrics','export')]
    from result_overlay import OVERLAY_VERSION
    exported = any(k=='export' for k,_ in completed)
    video = next(path for key, _, path, _ in result_video_files(base,config) if key=='video')
    saved['legacy_video'] = (exported and video.is_file() and summary.get('overlay_version') != OVERLAY_VERSION
                                     and video != annotated_video_path(report.parent,sample, clean=True))
    progress.finish(base,config,'export' if exported else 'metrics', saved=saved, expected_run=expected_run)


def refresh_saved_video(progress, root, sample):
    import sys
    import tempfile
    from centerline_methods import method_source
    from worm_pipeline import run_stage
    base,config=load_config(root,sample)
    source=method_source(config['centerline_method'])
    report=json.loads((base/('phenotypes-'+source)/'summary.json').read_text(encoding='utf-8'))
    stage=dict(name='export',phase='export',command=[sys.executable,'-u',str(root/'src/review_configured_video.py'),
        '--sample',sample,'--centerline-source',source,'--refresh-saved-video'])
    info=dict(frames=report['worms'][0]['frames'],fps=report['fps'],ids=[w['worm_id'] for w in report['worms']])
    with tempfile.TemporaryDirectory(prefix='worm-video-progress-') as temporary:
        work=Path(temporary)
        progress.configure(config,info,[stage],work)
        log=work/'export.log'
        try:
            progress.begin(0,log)
            run_stage(stage,log,progress)
        finally:
            with progress.lock:
                progress.path=progress.preview_dir=progress.log_path=progress.event_path=None
    reopen(progress,root,sample)


def save_draft(annotation,body):
    folder=draft_folder(annotation);folder.mkdir(parents=True,exist_ok=True)
    # One atomic latest snapshot; old manually saved revisions remain untouched.
    record=dict(identity=annotation.identity,body=body,saved_at=time.time())
    path=folder/'latest.json'
    temp=folder/f'.{secrets.token_hex(8)}.tmp'
    try:
        temp.write_text(json.dumps(record,ensure_ascii=False),encoding='utf-8')
        temp.replace(path)
    finally: temp.unlink(missing_ok=True)
    return dict(saved=True,revision=path.name)


def remember_calibration(annotation):
    """Remember the mode, never reuse another video's measured scale or coordinates."""
    if hasattr(annotation, 'correction_source'):
        return
    from run_storage import replace_bytes
    config = annotation.result
    preference = dict(mode=config['measurement_mode'])
    objective = config.get('objective_calibration')
    if objective:
        preference = dict(mode='objective', profile=objective['profile'], magnification=objective['magnification'])
    path = annotation.root/'config/calibration.local.json'
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        replace_bytes(path, json.dumps(preference).encode('utf-8'))
    except OSError:
        pass  # A preference write cannot undo a successful annotation.


def last_calibration(annotation):
    if not getattr(annotation, 'opened_new_video', False) or annotation.path.exists():
        return None
    from measurement_units import OBJECTIVE_PROFILE, OBJECTIVE_PX_PER_M
    try:
        pref = json.loads((annotation.root/'config/calibration.local.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    if not isinstance(pref, dict):
        return None
    mode = pref.get('mode')
    if mode == 'objective':
        mag = pref.get('magnification')
        if pref.get('profile') != OBJECTIVE_PROFILE or not isinstance(mag, str) or mag not in OBJECTIVE_PX_PER_M:
            return None
    elif mode not in ('pixels', 'physical'):
        return None
    # Opening the same video from the library can give it a fresh sample name.
    video = Path(annotation.video)
    for run in (annotation.root/'outputs').glob('*/'):
        config = run/'pipeline-config.json'
        try:
            if config.is_file():
                saved = json.loads(config.read_text(encoding='utf-8'))
            else:
                record = run/'manual-initialization/annotation.json'
                if not record.is_file():
                    continue
                saved = json.loads(record.read_text(encoding='utf-8'))['config']
            if Path(saved['video']) == video:
                return None
        except (OSError, ValueError, TypeError, KeyError):
            continue
    return pref


def get_draft(annotation):
    for path in sorted(draft_folder(annotation).glob('*.json'),key=lambda p:p.stat().st_mtime_ns,reverse=True):
        try: record=json.loads(path.read_text(encoding='utf-8'))
        except (ValueError,OSError): continue
        if record.get('identity')==annotation.identity:
            if record.get('body',{}).get('submitted'): return dict(body=None)
            return record
    pref = last_calibration(annotation)
    return dict(body=None, calibration_preference=pref) if pref else dict(body=None)


def draft_folder(annotation):
    signature=hashlib.sha256(json.dumps(annotation.identity,sort_keys=True).encode()).hexdigest()
    if getattr(annotation, 'chamber_mode', False):
        signature += '-chambers'
    return annotation.output.parent.parent/'annotation-drafts'/signature
