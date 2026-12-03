"""Turn a displayed source frame into a new, non-destructive correction run."""
import base64
import copy
import json
from pathlib import Path

import cv2
import numpy as np


def prepare_recovered_edit(source, summary, seed_folder):
    """Rebase original prompts into the larger ROI so a repaired mask can be edited."""
    from crop_recovery import place
    from head_evidence import anchors_in_crop
    info = summary.get('crop_recovery', {})
    restored = [e for e in info.get('events', []) if e['decision']=='recovered']
    if not restored:
        return
    for group in source['groups']:
        ids = {w['id'] for w in group['worms']}
        old = group['crop_xyxy']
        boxes = [old]+[e['crop_xyxy'] for e in restored if e['worm_id'] in ids]
        box = [min(b[0] for b in boxes),min(b[1] for b in boxes),
               max(b[2] for b in boxes),max(b[3] for b in boxes)]
        if old==box:
            continue
        shift=np.array(old[:2])-box[:2]
        for a in [dict(frame=group['anchor_frame'],worms=group['worms']),*group.get('additional_anchors',[])]:
            for w in a['worms']:
                if 'mask_path' in w:
                    original=cv2.imdecode(np.frombuffer(Path(w['mask_path']).read_bytes(),np.uint8),0)
                    seed_folder.mkdir(parents=True,exist_ok=True)
                    path=seed_folder/f"seed-w{w['id']}-f{a['frame']}.png"
                    path.write_bytes(cv2.imencode('.png',place(original,old,box))[1].tobytes())
                    w['mask_path']=str(path.resolve())
                else:
                    for key in ('points','guide_path'):
                        if key in w:
                            w[key]=(np.asarray(w[key])+shift).tolist()
                    w['box']=(np.asarray(w['box'])+np.tile(shift,2)).tolist()
        group['crop_xyxy']=box
    result_crop=summary['crop_xyxy']
    source['head_annotations']={w:anchors_in_crop(a,source['crop_xyxy'],result_crop)
                                for w,a in source.get('head_annotations',{}).items()}
    source['crop_xyxy']=result_crop


def request_edit(progress, root, run, sequence, *, annotation_factory):
    from image_io import png
    from live_preview import latest_sequence
    from run_storage import fresh_sample
    from head_evidence import anchors_in_crop

    with progress.lock:
        current = getattr(progress.server, 'annotation', None)
        # A retry after a lost response must reopen the same editor, not stop a new run.
        if (current and not current.done.is_set() and
                getattr(current, 'correction_request', None) == (run, sequence) and
                progress.data['status'] == 'preparing'):
            return dict(annotation_url='/', frame=current.frame)
        if progress.data.get('read_only') or not progress.config:
            raise ValueError('当前会话不能修改掩膜')
        if not progress.preview_dir or run != progress.run_id:
            raise ValueError('预览任务已切换，请重新暂停后选择画面')
        if type(sequence) is not int or not 1 <= sequence <= latest_sequence(progress.preview_dir):
            raise ValueError('请先暂停在已显示的处理帧')
        item = json.loads((progress.preview_dir / f'{sequence:09d}.json').read_text(encoding='utf-8'))
        frame = item['frame']
        if type(frame) is not int or not 0 <= frame < progress.data['frames']:
            raise ValueError('预览源帧无效')
        if progress.next_ready.is_set() or progress.data['status'] not in ('running', 'complete', 'failed', 'cancelled'):
            raise ValueError('当前任务正在切换，请稍后重试')
        source = copy.deepcopy(progress.config)
        from tracking_data import tracking_directory
        tracking = tracking_directory(root/'outputs'/source['sample'],source)
        paths = {worm['id']: tracking / 'masks' /
                 f"worm-{worm['id']}" / f'{frame:06d}.png'
                 for group in source['groups'] for worm in group['worms']}
        paths = {worm: path for worm, path in paths.items() if path.is_file()}
        if not paths:
            raise ValueError('这一帧还没有已保存的掩膜，请选择已完成跟踪的帧')
        if progress.data['status'] == 'running':
            # The runner marks a terminal status only after the child process exits.
            # Never read masks while the writer is still running or load a second GPU model.
            progress.cancel_requested.set()
            return dict(waiting=True, frame=frame)

        sample = fresh_sample(source['sample'], root/'outputs')
        if (tracking/'summary.json').is_file():
            summary=json.loads((tracking/'summary.json').read_text(encoding='utf-8-sig'))
            prepare_recovered_edit(source,summary,root/'outputs'/sample/'manual-initialization')
        settings = dict(source, sample=sample, sam2_model=source.get('sam2_model','large'),
                        previous_sample=source['sample'])
        settings.pop('identity_confirmations', None)
        candidate = annotation_factory(settings, frame=frame)
        h, w = candidate.image.shape[:2]
        worms = []
        for worm, path in paths.items():
            mask = cv2.imdecode(np.frombuffer(path.read_bytes(), np.uint8), cv2.IMREAD_GRAYSCALE)
            if mask is None or mask.shape != (h, w):
                raise ValueError(f'线虫 {worm} 的掩膜文件不完整，请选择其他帧')
            rgba = np.full((h, w, 4), 255, np.uint8)
            rgba[:, :, 3] = (mask > 127).astype(np.uint8) * 255
            heads = [a for a in anchors_in_crop(source.get('head_annotations', {}).get(str(worm)),source['crop_xyxy'],source['crop_xyxy']) if a['frame'] == frame]
            worms.append(dict(id=worm, mask='data:image/png;base64,' + base64.b64encode(png(rgba)).decode('ascii'),
                              area_px=int((mask > 127).sum()), confirmed=False,
                              head_point=heads[0]['point'] if len(heads) == 1 else None))
        candidate.correction_request = (run, sequence)
        candidate.identity['mask_correction'] = dict(source_sample=source['sample'], run=run, sequence=sequence)
        candidate.correction_source = source
        candidate.correction_previous = dict(worms=worms, roi=[0, 0, w, h],
            measurement_mode=source.get('measurement_mode', 'physical'), scale_um_per_px=source['scale_um_per_px'],
            calibration=source.get('objective_calibration'), centerline_method=candidate.settings['centerline_method'], head_detection=source.get('head_detection', 'twardis'))
        progress.cancel_requested.clear()
        progress.queue_video(candidate)
        return dict(annotation_url='/', frame=frame)


def validate_edit(annotation, absolute, masks):
    source = annotation.correction_source
    if absolute != source['crop_xyxy']:
        raise ValueError('修正掩膜时请保持原分析区域')
    expected = {w['id'] for w in annotation.correction_previous['worms']}
    if set(masks) != expected:
        raise ValueError('修正时请保留已有线虫编号；新增或删除线虫请重新标注视频')
    cx, cy, _, _ = absolute
    for group in source['groups']:
        x, y, x1, y1 = group['crop_xyxy']
        for worm in group['worms']:
            mask = masks.get(worm['id'])
            if mask is not None and mask[y-cy:y1-cy, x-cx:x1-cx].sum() != mask.sum():
                raise ValueError(f"线虫 {worm['id']} 的修正超出了原跟踪区域")


def merge_edit(annotation, config, masks):
    """Keep other groups and anchors; add/replace only this frame's reviewed masks."""
    from image_io import png
    from head_evidence import normalize_anchors
    source = annotation.correction_source
    groups = copy.deepcopy(source['groups'])
    cx, cy, _, _ = source['crop_xyxy']
    for group in groups:
        x, y, x1, y1 = group['crop_xyxy']
        for worm in group['worms']:
            worm_id = worm['id']
            if worm_id not in masks:
                continue
            path = annotation.output / f'correction-worm-{worm_id}.png'
            path.write_bytes(png(masks[worm_id][y-cy:y1-cy, x-cx:x1-cx].astype(np.uint8) * 255))
            replacement = dict(id=worm_id, mask_path=str(path.resolve()))
            if group['anchor_frame'] == annotation.frame:
                worm.clear(); worm.update(replacement)
            else:
                anchors = group.setdefault('additional_anchors', [])
                target = next((a for a in anchors if a['frame'] == annotation.frame), None)
                if target is None:
                    target = dict(frame=annotation.frame, worms=[]); anchors.append(target)
                target['worms'] = [w for w in target['worms'] if w['id'] != worm_id] + [replacement]
    heads = copy.deepcopy(source.get('head_annotations', {}))
    for worm_id in masks:
        key = str(worm_id)
        values = [a for a in normalize_anchors(heads.get(key)) if a['frame'] != annotation.frame]
        values.extend(normalize_anchors(config['head_annotations'].get(key)))
        if values:
            heads[key] = values
        else:
            heads.pop(key, None)
    config.update(groups=groups, head_annotations=heads,
        mask_correction=dict(source_sample=source['sample'], frame=annotation.frame, worm_ids=sorted(masks)))
    config.pop('identity_confirmations', None)
