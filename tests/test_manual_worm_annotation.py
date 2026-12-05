import base64
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock, patch

import cv2
import numpy as np
import manual_worm_annotation as manual
from worm_pipeline import validate_config


class ManualAnnotationTests(unittest.TestCase):
    def test_installed_single_worm_preference_reaches_annotation_and_saved_task(self):
        from sam2_models import WORM21, input_model
        (self.root/'config').mkdir(exist_ok=True)
        (self.root/'config/single_worm_model.local.json').write_text(json.dumps(dict(sam2_model=WORM21)))
        annotation = manual.Annotation.from_video(Path(self.settings['video']),root=self.root)
        state = annotation.initial_state()
        self.assertEqual((state['sam2_model'],state['sam2_model_size']),(WORM21,'large'))
        annotation = manual.Annotation(self.settings)
        annotation.save(self.body)
        self.assertEqual(annotation.previous()['sam2_model'],WORM21)
        old = manual.Annotation(dict(self.settings,sam2_model='large'))
        self.assertIsNone(old.previous())
        self.assertEqual(input_model(dict(_resume_saved=True),root=self.root),'large')
        self.assertEqual(input_model({'groups':[{'worms':[{},{}]}]},root=self.root),'large')
    def test_preview_timestamp_selects_the_displayed_variable_duration_frame(self):
        from annotation_session import preview_frame_at
        capture = MagicMock()
        times = [0, 100, 500, 600, 650, 700, 750, 800]
        capture.get.side_effect = lambda prop: times[capture.set.call_args.args[1]]
        for seconds, expected in ((.49,1), (.5,2), (.65,4), (.79,6), (2.,7)):
            with self.subTest(seconds=seconds):
                self.assertEqual(preview_frame_at(capture,seconds,len(times),10), expected)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='manual-worm-test-')
        self.root = Path(self.temp.name)
        self.patch = patch.object(manual, 'ROOT', self.root); self.patch.start()
        video = self.root / 'input.mp4'
        writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*'mp4v'), 12, (128, 80))
        if not writer.isOpened(): raise RuntimeError('Test encoder unavailable')
        for _ in range(5): writer.write(np.zeros((80, 128, 3), np.uint8))
        writer.release()
        self.settings = dict(sample='manual-test', video=str(video), crop_xyxy=[10, 10, 110, 70],
                             scale_um_per_px=None, wormtracer={})
        self.mask = np.zeros((60, 100), np.uint8); self.mask[15:30, 20:65] = 255
        self.body = dict(worms=[dict(id=9, mask='data:image/png;base64,' + base64.b64encode(manual.png(self.mask)).decode())],
                         roi=[5, 5, 95, 55], scale_um_per_px=2,
                         calibration=dict(points=[[5, 5], [55, 5]], length_um=100))

    def tearDown(self):
        self.patch.stop(); self.temp.cleanup()

    def test_only_new_videos_inherit_verified_objective_preference(self):
        from measurement_units import OBJECTIVE_PROFILE, objective_scale
        from workspace_sessions import get_draft, remember_calibration, save_draft
        from shutil import copyfile
        old = manual.Annotation(self.settings)
        objective=dict(method='objective',profile=OBJECTIVE_PROFILE,magnification='10')
        old.save(dict(self.body, calibration=objective, scale_um_per_px=objective_scale('10')))
        remember_calibration(old)
        source=Path(old.video)
        reopened=manual.Annotation.from_video(source, root=self.root)
        self.assertNotIn('calibration_preference', get_draft(reopened))
        new=source.with_name('new.mp4')
        copyfile(source,new)
        fresh=manual.Annotation.from_video(new, root=self.root)
        self.assertEqual(get_draft(fresh)['calibration_preference'], dict(mode='objective',profile=OBJECTIVE_PROFILE,magnification='10'))
        save_draft(fresh, dict(scale='1.2'))
        self.assertEqual(get_draft(fresh)['body']['scale'], '1.2')
        save_draft(fresh, dict(submitted=True))
        self.assertNotIn('calibration_preference', get_draft(fresh))
        old.result.pop('objective_calibration')
        remember_calibration(old)
        pref=json.loads((self.root/'config/calibration.local.json').read_text())
        self.assertEqual(pref, dict(mode='physical'))

    def test_changing_tracking_contrast_preserves_prior_run_and_confirmed_seed(self):
        old = manual.Annotation(self.settings)
        old.save(self.body)
        (old.output.parent/'sam2-tracking').mkdir()
        edited = manual.Annotation(self.settings)
        edited.save(dict(self.body, sam2_input_contrast='static_background'))
        self.assertNotEqual(old.result['sample'], edited.result['sample'])
        self.assertNotIn('sam2_input_contrast', old.result)
        restored = manual.Annotation(edited.settings).initial_state()['previous']
        self.assertEqual(restored['sam2_input_contrast'], 'static_background')
        old_seed, new_seed = (Path(run.result['groups'][0]['worms'][0]['mask_path']) for run in (old, edited))
        self.assertEqual(old_seed.read_bytes(), new_seed.read_bytes())

    def test_current_profile_overrides_legacy_choices_without_changing_masks(self):
        annotation=manual.Annotation(dict(self.settings,analysis_profile='current'))
        self.assertEqual(annotation.initial_state()['analysis_method'],'body_sequence')
        annotation.save(dict(self.body,centerline_method='niu',head_detection='twardis'))
        self.assertEqual(annotation.result['centerline_method'],'body_sequence')
        self.assertEqual(annotation.result['head_detection'],'taper_seed')
        saved=cv2.imdecode(np.fromfile(annotation.result['groups'][0]['worms'][0]['mask_path'],np.uint8),0)
        np.testing.assert_array_equal(saved,self.mask[5:55,5:95])

    def test_current_profile_cannot_submit_multiple_worms_from_legacy_draft(self):
        annotation=manual.Annotation(self.settings)
        body=dict(self.body,analysis_profile='current',centerline_method='niu',
                  worms=[self.body['worms'][0],dict(self.body['worms'][0],id=10)])
        with self.assertRaisesRegex(ValueError,'每次分析一条线虫'):annotation.save(body)
        self.assertFalse(annotation.output.exists())

    def test_corrupt_video_is_not_reported_as_an_out_of_range_frame(self):
        bad=self.root/'broken.mp4';bad.write_bytes(b'not a video')
        with self.assertRaisesRegex(ValueError,'无法打开此视频'):
            manual.Annotation(dict(self.settings,video=str(bad)))

    def test_short_video_and_invalid_frame_have_separate_recovery_messages(self):
        with self.assertRaisesRegex(ValueError,'0–4'):
            manual.Annotation(self.settings,frame=9)
        short=self.root/'short.mp4'
        writer=cv2.VideoWriter(str(short),cv2.VideoWriter_fourcc(*'mp4v'),12,(128,80))
        writer.write(np.zeros((80,128,3),np.uint8));writer.release()
        with self.assertRaisesRegex(ValueError,'至少需要 5 帧'):
            manual.Annotation(dict(self.settings,video=str(short)))

    def test_saved_mask_geometry_scale_and_reuse(self):
        annotation = manual.Annotation(self.settings)
        result = annotation.save(self.body)
        self.assertEqual(result['worm_count'], 1)
        config = annotation.result
        self.assertEqual(config['crop_xyxy'], [15, 15, 105, 65])
        self.assertEqual(config['scale_um_per_px'], 2)
        saved = cv2.imdecode(np.frombuffer(Path(config['groups'][0]['worms'][0]['mask_path']).read_bytes(), np.uint8), 0)
        np.testing.assert_array_equal(saved, self.mask[5:55, 5:95])
        checked, info = validate_config(config)
        self.assertEqual(info['ids'], [9])
        self.assertEqual(manual.Annotation(self.settings).previous()['groups'], checked['groups'])
        measured = json.loads(Path(result['frame_metrics_path']).read_text(encoding='utf-8'))
        self.assertEqual(measured['scope'], 'annotation_frame')
        self.assertEqual(measured['frame'], 0)
        self.assertEqual(measured['worms'][0]['worm_id'], 9)
        area = next(m for m in measured['worms'][0]['metrics'] if m['key'] == 'area')
        self.assertEqual(area['value'], np.count_nonzero(self.mask)*4)

    def test_objective_scale_uses_saved_resolution_and_restores_provenance(self):
        annotation = manual.Annotation(self.settings)
        profile = annotation.initial_state()['objective_profile']
        self.assertEqual(list(profile['scales']), ['2', '4', '10', '20', '40'])
        preset = dict(method='objective', profile=profile['id'], magnification='4')
        with self.assertRaises(ValueError):
            annotation.save(dict(self.body, calibration=dict(preset, magnification='60')))
        annotation.save(dict(self.body, calibration=preset))
        scale = 1_000_000 / 903003.1893631383
        self.assertEqual(annotation.result['scale_um_per_px'], scale)
        self.assertIn('4×', annotation.result['scale_source'])
        previous = manual.Annotation(self.settings).initial_state()['previous']
        self.assertEqual(previous['calibration']['pixels_per_metre'], 903003.1893631383)
        self.assertEqual(previous['scale_um_per_px'], scale)

    def test_frame_metrics_endpoint_is_read_only_and_session_scoped(self):
        annotation = manual.Annotation(self.settings)
        server = manual.create_server(annotation)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        body = dict(self.body, frame=0, worm_id=9, confirmed=True,
                    mask=self.body['worms'][0]['mask'])
        url = f'http://127.0.0.1:{server.server_port}/api/annotation-metrics'
        try:
            request = urllib.request.Request(url, data=json.dumps(body).encode(), headers={'Content-Type':'application/json'})
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(request)
            self.assertEqual(error.exception.code, 403)
            request.add_header('X-Annotation-Token', annotation.token)
            with urllib.request.urlopen(request) as response:
                result = json.load(response)
            self.assertEqual(result['frame'], 0)
            self.assertTrue(result['pose_available'])
            self.assertFalse(annotation.output.exists())
            self.assertFalse(annotation.done.is_set())
            body['frame'] = 1
            stale = urllib.request.Request(url, data=json.dumps(body).encode(), headers={'Content-Type':'application/json','X-Annotation-Token':annotation.token})
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(stale)
            self.assertEqual(error.exception.code, 400)
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_drag_previews_keep_frame_and_crop_on_cache_hits_and_misses(self):
        video = self.root / 'colored.avi'
        writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*'MJPG'), 12, (1024, 160))
        for frame in range(6):
            image = np.zeros((160, 1024, 3), np.uint8)
            image[:, 64:960] = (40 * frame, 140, 60)
            writer.write(image)
        writer.release()
        annotation = manual.Annotation(dict(self.settings, video=str(video), crop_xyxy=[64, 16, 960, 144]))
        server = manual.create_server(annotation)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        url = f'http://127.0.0.1:{server.server_port}'

        def preview(route, frame, mime):
            request = urllib.request.Request(f'{url}/api/{route}?frame={frame}',
                                             headers={'X-Annotation-Token': annotation.token})
            with urllib.request.urlopen(request) as response:
                self.assertEqual(response.headers.get_content_type(), mime)
                return cv2.imdecode(np.frombuffer(response.read(), np.uint8), cv2.IMREAD_COLOR)

        try:
            with patch.object(server.scrub_previews, 'lookup', return_value=None):
                cold = preview('scrub-preview', 4, 'image/jpeg')
            with urllib.request.urlopen(url + '/state') as response:
                self.assertEqual(json.load(response)['frame'], 0)
            server.scrub_previews.job.result(timeout=10)
            with patch.object(server.preview_reader, 'read', side_effect=AssertionError('unexpected seek')):
                np.testing.assert_array_equal(cold, preview('scrub-preview', 4, 'image/jpeg'))
                earlier = preview('scrub-preview', 1, 'image/jpeg')
            self.assertEqual(cold.shape[:2], (103, 720))
            np.testing.assert_allclose(cold[0, 0], (160, 140, 60), atol=5)
            np.testing.assert_allclose(earlier[-1, -1], (40, 140, 60), atol=5)
            original = preview('head-preview', 4, 'image/png')
            self.assertEqual(original.shape[:2], (128, 896))
            self.assertEqual(annotation.frame, 0)

            cache = server.scrub_previews
            stamp = (annotation.identity['size'], annotation.identity['mtime_ns'])
            with patch.object(cache, 'WINDOW', 3):
                other_crop = (0, 0, 64, 160)
                self.assertIsNone(cache.lookup(str(video), stamp, other_crop, 6, 5))
                cache.job.result(timeout=10)
                self.assertEqual(set(cache.frames), {3, 4, 5})
                edge = cv2.imdecode(np.frombuffer(cache.frames[4], np.uint8), cv2.IMREAD_COLOR)
                self.assertEqual(edge.shape[:2], (160, 64))
                self.assertLess(edge[:, :48].max(), 5)
                self.assertIsNone(cache.lookup(str(video), stamp, other_crop, 6, 0))
                cache.job.result(timeout=10)
                self.assertEqual(set(cache.frames), {0, 1, 2})
                replaced = (stamp[0], stamp[1] + 1)
                self.assertIsNone(cache.lookup(str(video), replaced, other_crop, 6, 0))
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_slow_preview_allows_progress_poll_and_rejects_stale_frame(self):
        from concurrent.futures import ThreadPoolExecutor
        from pipeline_progress import PipelineProgress
        annotation = manual.Annotation(self.settings)
        progress = PipelineProgress()
        server = manual.create_server(annotation, progress)
        progress.bind_server(server)
        url = progress.url.removesuffix('/progress')
        entered, resume = threading.Event(), threading.Event()

        def slow_read(video, frame):
            entered.set()
            if not resume.wait(5):
                raise RuntimeError('progress poll blocked by decoder')
            return annotation.image

        request = urllib.request.Request(url+'/api/head-preview?frame=0',
                                         headers={'X-Annotation-Token': annotation.token})
        try:
            with patch.object(server.preview_reader, 'read', slow_read), ThreadPoolExecutor(1) as pool:
                future = pool.submit(urllib.request.urlopen, request)
                self.assertTrue(entered.wait(3))
                try:
                    with urllib.request.urlopen(url+'/api/progress', timeout=2) as response:
                        self.assertEqual(json.load(response)['token'], progress.token)
                    with server.control:
                        annotation.token = 'next-frame'
                finally:
                    resume.set()
                with self.assertRaises(urllib.error.HTTPError) as stale:
                    future.result()
                self.assertEqual(stale.exception.code, 409)
            for method in ('GET', 'POST', 'HEAD'):
                request = urllib.request.Request(url+'/state', method=method, headers={'Host': 'other.invalid'})
                with self.assertRaises(urllib.error.HTTPError) as rejected:
                    urllib.request.urlopen(request)
                self.assertEqual(rejected.exception.code, 403)
        finally:
            resume.set()
            progress.close()

    def test_empty_mask_and_wrong_crop_are_rejected(self):
        annotation = manual.Annotation(self.settings)
        body = json.loads(json.dumps(self.body))
        body['roi'] = [30, 20, 90, 50]
        with self.assertRaises(ValueError): annotation.save(body)
        body['worms'][0]['mask'] = 'data:image/png;base64,' + base64.b64encode(manual.png(np.zeros_like(self.mask))).decode()
        with self.assertRaises(ValueError): annotation.save(body)

    def test_retired_method_runs_current_solver_and_preserves_historical_result_path(self):
        from centerline_methods import method_source
        from worm_pipeline import build_stages
        annotation = manual.Annotation(dict(self.settings, centerline_method='tapnext'))
        annotation.save(dict(self.body, centerline_method='tapnext'))
        self.assertEqual(annotation.result['centerline_method'], 'body_sequence')

        historical = dict(annotation.result, centerline_method='tapnext')
        config, info = validate_config(historical)
        stages = build_stages(config, info, self.root/'pipeline-config.json', self.root/'phenotypes.json')
        fit = next(stage for stage in stages if stage['phase'] == 'fit')
        self.assertEqual(Path(fit['command'][2]).name, 'extract_body_sequence.py')
        self.assertIn('centerlines-body-sequence', stages[-1]['command'])
        self.assertEqual(method_source(historical['centerline_method']), 'centerlines-tapnext')
        self.assertEqual(historical['centerline_method'], 'tapnext')

    def test_retired_method_migrates_and_multiworm_is_rejected_before_saving_masks(self):
        annotation = manual.Annotation(self.settings)
        body = json.loads(json.dumps(self.body))
        body['centerline_method'] = 'tapnext'
        body['worms'].append(dict(body['worms'][0], id=10))
        with self.assertRaisesRegex(ValueError, '每次分析一条线虫'):
            annotation.save(body)
        self.assertFalse(annotation.path.exists())
        self.assertFalse(annotation.done.is_set())

    def test_head_point_crop_coordinates_and_later_anchor_restore(self):
        annotation=manual.Annotation(self.settings,frame=3)
        body=json.loads(json.dumps(self.body));body['worms'][0]['head_point']=[21,22]
        annotation.save(body)
        self.assertEqual(annotation.result['head_annotations'],{'9':dict(frame=3,point=[16,17])})
        validate_config(annotation.result)
        restored=manual.Annotation(self.settings,frame=3).initial_state()
        self.assertEqual(restored['previous']['worms'][0]['head_point'],[21,22])
        invalid=json.loads(json.dumps(annotation.result));invalid['head_annotations']['9']['frame']=20
        with self.assertRaises(ValueError):validate_config(invalid)
        for point in ([200,22],[float('nan'),22],[90,48]):
            bad=json.loads(json.dumps(body));bad['worms'][0]['head_point']=point
            with self.assertRaises(ValueError):manual.Annotation(self.settings).save(bad)

    def test_sampled_heads_without_first_frame_label_roundtrip(self):
        annotation = manual.Annotation(self.settings)
        points = [dict(frame=1, point=[21,22]), dict(frame=4, point=[28,34])]
        self.body['worms'][0]['head_points'] = points
        annotation.save(self.body)
        validate_config(annotation.result)
        self.assertEqual(annotation.result['head_annotations']['9'],
                         [dict(frame=1,point=[16,17]),dict(frame=4,point=[23,29])])
        worm = manual.Annotation(self.settings).initial_state()['previous']['worms'][0]
        self.assertIsNone(worm['head_point'])
        self.assertEqual(worm['head_points'], points)

    def test_resaving_changed_mask_preserves_original_annotation_and_seeds(self):
        annotation=manual.Annotation(self.settings);annotation.save(self.body)
        original_path=annotation.path
        original_seed=Path(annotation.result['groups'][0]['worms'][0]['mask_path'])
        old_record=original_path.read_bytes();old_seed=original_seed.read_bytes()
        (original_path.parent.parent/'pipeline-state.json').write_text('{}')
        body=json.loads(json.dumps(self.body));changed=self.mask.copy();changed[16,19]=255
        body['worms'][0]['mask']='data:image/png;base64,'+base64.b64encode(manual.png(changed)).decode()
        next_annotation=manual.Annotation(self.settings);next_annotation.save(body)
        self.assertNotEqual(next_annotation.result['sample'],self.settings['sample'])
        self.assertEqual(original_path.read_bytes(),old_record)
        self.assertEqual(original_seed.read_bytes(),old_seed)
        new_seed=Path(next_annotation.result['groups'][0]['worms'][0]['mask_path'])
        self.assertNotEqual(new_seed.read_bytes(),old_seed)
        self.assertEqual(next_annotation.result['previous_sample'],self.settings['sample'])

    def test_identical_resave_keeps_original_bytes_and_rejects_archived_method(self):
        annotation=manual.Annotation(self.settings);annotation.save(self.body)
        old_record=annotation.path.read_bytes()
        (annotation.output.parent/'pipeline-state.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'已归档'):
            manual.Annotation(self.settings).save(dict(self.body,centerline_method='niu'))
        self.assertEqual(annotation.path.read_bytes(),old_record)
        self.assertEqual(manual.Annotation(self.settings).previous()['centerline_method'],'body_sequence')
        self.assertEqual(manual.Annotation(self.settings).initial_state()['previous']['centerline_method'],'body_sequence')

    def test_save_api_requires_session_and_returns_readable_configuration(self):
        annotation = manual.Annotation(self.settings)
        server = manual.create_server(annotation)
        worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
        url = f'http://127.0.0.1:{server.server_port}'
        try:
            with urllib.request.urlopen(url + '/state') as response: state = json.load(response)
            data = json.dumps(self.body).encode()
            request = urllib.request.Request(url + '/save', data, headers={'Content-Type': 'application/json'})
            with self.assertRaises(urllib.error.HTTPError) as error: urllib.request.urlopen(request)
            self.assertEqual(error.exception.code, 403)
            request.add_header('X-Annotation-Token', state['token'])
            with urllib.request.urlopen(request) as response: result = json.load(response)
            self.assertTrue(result['saved'])
            self.assertTrue(annotation.done.is_set())
        finally:
            server.shutdown(); server.server_close(); worker.join()

    def test_sam2_prediction_maps_roi_mask_to_full_annotation(self):
        annotation = manual.Annotation(self.settings)
        predictor = MagicMock()
        candidates = np.zeros((3, 30, 40), dtype=bool)
        candidates[1, 5:20, 8:25] = True
        predictor.predict.return_value = (candidates, np.array([0.2, 0.9, 0.3]), None)
        annotation = manual.MaskPredictor(annotation.image, annotation.model_size)
        annotation.predictor = predictor
        with patch.dict(os.environ, WORMSTUDIO_DEVICE='cpu'):
            result = annotation.predict(dict(roi=[20, 10, 60, 40],
                points=[dict(x=30, y=20, label=1)], box=[22, 12, 58, 38]))
        self.assertEqual(result['candidate'], 1)
        self.assertEqual(result['area_px'], 15 * 17)
        encoded = base64.b64decode(result['mask'].split(',', 1)[1])
        rgba = cv2.imdecode(np.frombuffer(encoded, np.uint8), cv2.IMREAD_UNCHANGED)
        self.assertEqual(rgba.shape, (60, 100, 4))
        self.assertEqual(rgba[15, 28, 3], 255)
        self.assertEqual(rgba[15, 27, 3], 0)
        self.assertEqual(rgba[9, 28, 3], 0)
        self.assertEqual(predictor.set_image.call_args.args[0].shape, (30, 40, 3))
        np.testing.assert_array_equal(predictor.predict.call_args.kwargs['point_coords'], [[10, 10]])
        with self.assertRaisesRegex(ValueError, '分析区域外'):
            annotation.predict(dict(roi=[20, 10, 60, 40], points=[dict(x=2, y=20, label=1)]))

    def test_background_prediction_uses_source_roi_and_discards_raw_logits(self):
        session = manual.Annotation(self.settings)
        annotation = manual.MaskPredictor(session.image, 'large', session.video, session.crop[:2])
        model = annotation.predictor = MagicMock()
        model.predict.return_value = (np.ones((3, 30, 40), bool), np.array([.8,.1,.1]), np.ones((3, 8, 8)))
        prompt = dict(roi=[20,10,60,40], points=[dict(x=30,y=20,label=1)])
        first = annotation.predict(prompt)
        extra = prompt['points'] + [dict(x=35,y=23,label=1)]
        with patch('sam2_frames.sam2_input_transform', return_value=lambda image: image) as transform:
            updated = annotation.predict(dict(prompt, points=extra, prediction_token=first['prediction_token'],
                                              sam2_input_contrast='static_background'))
            self.assertFalse(updated['refined'])
            self.assertEqual(transform.call_args.args[2], [30,20,70,50])
            annotation.predict(dict(prompt, sam2_input_contrast='static_background'))
            self.assertEqual(transform.call_count, 1)

    def test_enhanced_preview_uses_predictor_roi_and_preserves_original(self):
        from sam2_mask_predictor import annotation_input
        annotation = manual.Annotation(self.settings)
        rng = np.random.default_rng(21)
        annotation.image = rng.integers(35,95,annotation.image.shape,dtype=np.uint8)
        original = annotation.image.copy()
        server = manual.create_server(annotation)
        thread = threading.Thread(target=server.serve_forever); thread.start()
        url = f'http://127.0.0.1:{server.server_port}/api/enhanced-preview'
        def request(body,token):
            return urllib.request.urlopen(urllib.request.Request(url,json.dumps(body).encode(),headers={'X-Annotation-Token':token}))
        try:
            rect=[3,7,61,42]
            for mode in ('clahe','static_background'):
                with request(dict(mode=mode,roi=rect),annotation.token) as response:
                    image=cv2.imdecode(np.frombuffer(response.read(),np.uint8),cv2.IMREAD_COLOR)
                np.testing.assert_array_equal(image,annotation_input(original,rect,mode,annotation.video,annotation.crop[:2]))
            np.testing.assert_array_equal(annotation.image,original)
            for body,token,status in [(dict(mode='clahe'), 'old',403),(dict(mode='clahe',roi=[-1,0,50,40]),annotation.token,400)]:
                with self.assertRaises(urllib.error.HTTPError) as err:request(body,token)
                self.assertEqual(err.exception.code,status)
        finally:
            server.shutdown();server.server_close();thread.join()

    def test_model_preference_rechecks_weight_before_write_and_preserves_open_session(self):
        import hashlib
        from sam2_models import WORM21, model_preference, model_spec
        (self.root/'config').mkdir(exist_ok=True)
        checkpoint=self.root/'adapter.pt'
        spec=dict(model_spec(WORM21),sha256=hashlib.sha256(b'verified').hexdigest())
        active=manual.Annotation.from_video(Path(self.settings['video']),root=self.root)
        with patch.dict(os.environ,{'WORMSTUDIO_SAM21_WORM_CHECKPOINT':str(checkpoint)}), \
                patch('sam2_models.model_spec',side_effect=lambda name:spec if name==WORM21 else model_spec(name)):
            self.assertEqual(model_preference(root=self.root)['adapter'],'missing')
            checkpoint.write_bytes(b'verified')
            self.assertEqual(model_preference(WORM21,root=self.root)['selected'],WORM21)
            self.assertEqual(active.model_size,'large')
            self.assertEqual(manual.Annotation.from_video(Path(self.settings['video']),root=self.root).model_size,WORM21)
            model_preference('large',root=self.root)
            checkpoint.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError,'SHA-256'):model_preference(WORM21,root=self.root)
            state=model_preference(root=self.root)
            self.assertEqual((state['selected'],state['adapter']),('large','mismatch'))

    def test_predict_api_requires_token(self):
        annotation = manual.Annotation(self.settings)
        server = manual.create_server(annotation)
        worker = threading.Thread(target=server.serve_forever, daemon=True); worker.start()
        url = f'http://127.0.0.1:{server.server_port}/predict'
        request = urllib.request.Request(url, json.dumps(dict(points=[dict(x=30, y=20, label=1)])).encode(),
            headers={'Content-Type': 'application/json'})
        try:
            with self.assertRaises(urllib.error.HTTPError) as error: urllib.request.urlopen(request)
            self.assertEqual(error.exception.code, 403)
            request.add_header('X-Annotation-Token', annotation.token)
            with patch.object(annotation, 'predict', return_value=dict(mask='image', score=0.9, area_px=250, candidate=0)):
                with urllib.request.urlopen(request) as response:
                    self.assertEqual(json.load(response)['area_px'], 250)
        finally:
            server.shutdown(); server.server_close(); worker.join()

    def test_background_prediction_is_scoped_to_the_frame_and_leaves_http_responsive(self):
        annotation = manual.Annotation(self.settings)
        server = manual.create_server(annotation)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        base = f'http://127.0.0.1:{server.server_port}'
        headers = {'X-Annotation-Token': annotation.token}
        started, finish = threading.Event(), threading.Event()

        def infer(body, *, token):
            self.assertEqual(token, annotation.token)
            started.set()
            if not finish.wait(5):
                raise RuntimeError('test inference timed out')
            return {'mask': 'complete', 'candidate': 2}

        def request(path, data=None, auth=headers):
            req = urllib.request.Request(base + path, data=data, headers=auth)
            with urllib.request.urlopen(req, timeout=3) as response:
                return response.status, json.load(response)

        try:
            with patch.object(annotation, 'predict', side_effect=infer):
                code, accepted = request('/api/prediction', b'{}')
                self.assertEqual(code, 202)
                self.assertTrue(started.wait(3))
                status_url = '/api/prediction?job=' + accepted['job']
                self.assertEqual(request(status_url), (202, dict(job=accepted['job'],model_ready=False)))
                annotation.model_ready.set()
                self.assertTrue(request(status_url)[1]['model_ready'])
                self.assertEqual(request('/state')[1]['frame'], 0)
                with self.assertRaises(urllib.error.HTTPError) as error:
                    request(status_url, auth={})
                self.assertEqual(error.exception.code, 403)
                with self.assertRaises(urllib.error.HTTPError) as error:
                    request('/api/prediction', b'{}')
                self.assertEqual(error.exception.code, 409)
                _, replacement = request('/api/prediction', json.dumps(dict(replace_job=accepted['job'])).encode())
                with self.assertRaises(urllib.error.HTTPError) as stale: request(status_url)
                self.assertEqual(stale.exception.code,409)
                status_url='/api/prediction?job='+replacement['job']
                finish.set()
                deadline = time.monotonic() + 3
                while True:
                    code, result = request(status_url)
                    if code == 200:
                        break
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(.01)
                self.assertEqual(result, {'mask': 'complete', 'candidate': 2})
                request('/api/annotation-frame', b'{"frame":1}')
                new_headers = {'X-Annotation-Token': request('/state')[1]['token']}
                with self.assertRaises(urllib.error.HTTPError) as error:
                    request(status_url, auth=new_headers)
                self.assertEqual(error.exception.code, 409)
        finally:
            finish.set()
            server.shutdown()
            server.server_close()
            thread.join()

    @unittest.skipUnless(manual.is_darwin(), 'Mac annotation worker')
    def test_annotation_worker_is_reused_and_releases_on_frame_change(self):
        annotation = manual.Annotation(self.settings)
        try:
            with self.assertRaisesRegex(ValueError, '正点'):
                annotation.predict({})
            pid = annotation.worker.pid
            with self.assertRaisesRegex(ValueError, '正点'):
                annotation.predict({})
            self.assertEqual(annotation.worker.pid, pid)
        finally:
            annotation.release_predictor()
        self.assertIsNone(annotation.worker)
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)

    def test_click_refinement_is_isolated_per_worm_and_revision(self):
        annotation=manual.Annotation(self.settings)
        predictor=MagicMock()
        masks=np.ones((3,60,100),dtype=bool)
        logits=np.stack([np.full((256,256),i,dtype=np.float32) for i in range(3)])
        predictor.predict.return_value=(masks,np.array([.3,.9,.5]),logits)
        annotation = manual.MaskPredictor(annotation.image, annotation.model_size)
        annotation.predictor=predictor
        p1=[dict(x=30,y=20,label=1)]
        first=annotation.predict(dict(worm_id=9,points=p1))
        self.assertEqual(len(first['candidates']),3)
        self.assertIsNone(predictor.predict.call_args.kwargs['mask_input'])
        second=annotation.predict(dict(worm_id=9,points=p1+[dict(x=35,y=22,label=1)],
            prediction_token=first['prediction_token'],previous_candidate=2))
        np.testing.assert_array_equal(predictor.predict.call_args.kwargs['mask_input'],logits[2:3])
        self.assertFalse(predictor.predict.call_args.kwargs['multimask_output'])
        self.assertTrue(second['refined'])
        annotation.predict(dict(worm_id=10,points=p1,prediction_token=second['prediction_token']))
        self.assertIsNone(predictor.predict.call_args.kwargs['mask_input'])
        annotation.predict(dict(worm_id=9,points=p1,prediction_token=first['prediction_token']))
        self.assertIsNone(predictor.predict.call_args.kwargs['mask_input'])

    def test_current_method_saves_and_restores_full_mask_geometry(self):
        annotation=manual.Annotation(self.settings)
        annotation.save(self.body)
        fresh=manual.Annotation(self.settings)
        self.assertEqual(fresh.previous()['centerline_method'],'body_sequence')
        state=fresh.initial_state()['previous']
        self.assertEqual(state['centerline_method'],'body_sequence')
        self.assertEqual(state['roi'],[5,5,95,55])
        self.assertEqual(state['calibration'],self.body['calibration'])
        rgba=cv2.imdecode(np.frombuffer(base64.b64decode(state['worms'][0]['mask'].split(',')[1]),np.uint8),-1)
        np.testing.assert_array_equal(rgba[:,:,3]>0,self.mask>0)
        annotation=manual.Annotation(self.settings)
        with self.assertRaises(ValueError):annotation.save(dict(self.body,centerline_method='fake'))


if __name__ == '__main__':
    unittest.main()
