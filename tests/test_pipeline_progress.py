"""Real subprocess events, lifecycle, and local progress API regression tests."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

from manual_worm_annotation import create_server
from pipeline_progress import PipelineProgress
from worm_pipeline import check_memory_pressure, run_stage


class ProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='worm-progress-')
        self.base = Path(self.temp.name)
        self.progress = PipelineProgress()
        self.config = dict(sample='test-progress', video='input.mp4', centerline_method='niu')
        self.stages = [dict(name='tracking', phase='tracking'), dict(name='niu-worm-7', phase='fit')]
        self.progress.configure(self.config, dict(ids=[7], frames=12), self.stages, self.base, 'Test GPU')

    def tearDown(self):
        self.progress.close()
        self.temp.cleanup()

    def test_next_chamber_prepares_without_the_previous_preview_or_measurements(self):
        from batch_queue import BatchQueue
        progress = self.progress
        queue = progress.batch = BatchQueue(self.base/'batch.json')
        queue.add_many([dict(self.config, sample='chamber-24', chamber_id=24)], start_samples=['chamber-24'])
        old_run = progress.snapshot()['preview_run']
        progress.data.update(status='complete', quality={'needs_review': 1}, phenotypes={'worms': [{}]})
        progress.bind_server(create_server(progress=progress))
        self.assertEqual(progress.wait()['chamber_id'], 24)
        snap = progress.snapshot()
        self.assertTrue(snap['batch']['running'])
        self.assertEqual((snap['sample'], snap['status'], snap['elapsed_seconds']), ('chamber-24', 'preparing', 0))
        for key in ('preview_run', 'quality', 'phenotypes'):
            self.assertIsNone(snap[key])
        self.assertFalse(snap['can_edit_preview_masks'])
        with self.assertRaises(ValueError):
            progress.preview(old_run)

    def test_idle_revision_skips_snapshot_and_tracks_queue_and_exports(self):
        from batch_queue import BatchQueue
        p = self.progress
        p.batch = BatchQueue(self.base/'batch.json')
        initial = p.progress_response(None, [])
        with patch.object(p, 'snapshot', side_effect=AssertionError('unexpected full snapshot')):
            self.assertTrue(p.progress_response(initial['revision'], [])['unchanged'])
        p.batch.add(self.config)
        queued = p.progress_response(initial['revision'], [])
        self.assertEqual(len(queued['batch']['items']), 1)
        jobs = [dict(group='a', status='complete')]
        self.assertEqual(p.progress_response(queued['revision'], jobs)['chamber_videos'], jobs)
        p.fail('stopped')
        self.assertEqual(p.progress_response(queued['revision'], [])['status'], 'failed')

    def test_completing_chamber_publishes_its_batch_result_in_the_same_snapshot(self):
        from batch_queue import BatchQueue
        p = self.progress
        p.batch = BatchQueue(self.base/'batch.json')
        config = dict(self.config, chamber_id=24)
        p.batch.add_many([config], start_samples=[config['sample']])
        p.batch.take()
        p.configure(config, dict(ids=[7], frames=12), self.stages, self.base)
        group, sample, members = p.finish(self.base, config, 'fit')
        saved = json.loads((self.base/'pipeline-progress.json').read_text(encoding='utf-8'))
        self.assertEqual((saved['status'], saved['batch']['items'][0]['status']), ('complete', 'complete'))
        self.assertEqual((group, sample, members[0]['chamber_id']), (saved['batch']['group_id'], config['sample'], 24))
        self.assertIsNotNone(p.idle_run())

    def test_observed_rate_waits_for_frames_resets_between_passes_and_expires_on_stall(self):
        p = self.progress
        p.begin(0, self.base/'rate.log')
        def observe(now, count, label='tracking'):
            p.event_path.write_text(json.dumps(dict(current=count,total=100,detail=label)), encoding='utf-8')
            with patch('pipeline_progress.time.monotonic', return_value=now), patch('pipeline_progress.time.time', return_value=p.active_started+now):
                p.poll()
            return p.snapshot()['stages'][0]
        self.assertNotIn('remaining_seconds', observe(1, 3))
        self.assertNotIn('remaining_seconds', observe(2, 6))
        row = observe(4, 15)
        self.assertEqual(row['frames_per_second'], 4)
        self.assertGreaterEqual(row['remaining_seconds'], 22)
        self.assertNotIn('frames_per_second', observe(20, 15))
        self.assertEqual(p.snapshot()['percent'], 8.4)
        self.assertNotIn('remaining_seconds', observe(21, 1, 'reverse'))
        from pipeline_progress import overall_percent
        rows = [dict(phase='fit', fraction=v) for v in (1, 0)] + [dict(phase='tracking', fraction=1)]
        self.assertEqual(overall_percent(rows), 78.1)

    def test_actual_child_events_and_logs_reach_saved_status(self):
        log = self.base/'child.log'
        self.progress.begin(0, log)
        command = [sys.executable, '-c', "from pipeline_progress import report_progress; print('real child output'); report_progress(4,12,'forward tracking',force=True)"]
        run_stage(dict(name='tracking', command=command), log, self.progress)
        state = self.progress.snapshot()
        self.assertEqual(state['stages'][0]['current'], 4)
        self.assertAlmostEqual(state['percent'], 18.8)
        self.assertIn('real child output', state['logs'])
        persisted = json.loads((self.base/'pipeline-progress.json').read_text(encoding='utf-8'))
        self.assertNotIn('token', persisted)
        self.progress.done(0)
        self.progress.done(1, reused=True)
        self.assertEqual(self.progress.snapshot()['completed_stages'], 2)
        self.assertEqual(self.progress.snapshot()['stages'][1]['status'], 'reused')

    def test_nonzero_exit_remains_failed_and_does_not_claim_completion(self):
        log = self.base/'failure.log'
        self.progress.begin(0, log)
        with self.assertRaises(RuntimeError) as error:
            run_stage(dict(name='tracking', command=[sys.executable,'-c',"print('expected test failure'); raise SystemExit(3)"]), log, self.progress)
        self.progress.fail(error.exception)
        state = self.progress.snapshot()
        self.assertEqual(state['status'], 'failed')
        self.assertEqual(state['stages'][0]['status'], 'failed')
        self.assertEqual(state['completed_stages'], 0)
        self.assertIn('expected test failure', state['error'])
        self.assertEqual(state['artifacts'], [])

    def test_memory_pressure_stops_running_stage(self):
        log = self.base/'pressure.log'
        self.progress.begin(0, log)
        command = [sys.executable, '-c', "print('started', flush=True); import time; time.sleep(60)"]
        with patch('worm_pipeline.check_memory_pressure', side_effect=[None, RuntimeError('内存压力')]):
            with self.assertRaisesRegex(RuntimeError, '内存压力'):
                run_stage(dict(name='tracking', command=command), log, self.progress)
        self.assertIn('started', log.read_text())

    def test_mac_pressure_levels(self):
        def set_level(name, result, *unused):
            result._obj.value = level
            return 0

        with patch('worm_pipeline.sys.platform', 'darwin'), patch('ctypes.CDLL') as library:
            library.return_value.sysctlbyname.side_effect = set_level
            for level, warning in [(1, False), (2, True)]:
                self.assertEqual(check_memory_pressure(), warning)
            level = 4
            with self.assertRaisesRegex(RuntimeError, '严重'):
                check_memory_pressure()

    def test_warning_allows_stage_to_finish(self):
        log = self.base/'warning.log'
        self.progress.begin(0, log)
        command = [sys.executable, '-c', "import time; time.sleep(1.5); print('finished')"]
        with patch('worm_pipeline.check_memory_pressure', return_value=True):
            run_stage(dict(name='tracking', command=command), log, self.progress)
        contents = log.read_text(encoding='utf-8')
        self.assertEqual(contents.count('警告级别'), 1)
        self.assertIn('finished', contents)

    def test_stale_or_incomplete_event_does_not_break_tracking(self):
        self.progress.begin(0, self.base/'one.log')
        old = self.progress.event_path
        old.write_text('{', encoding='utf-8')
        self.progress.poll()
        self.progress.done(0)
        self.progress.begin(1, self.base/'two.log')
        self.assertNotEqual(old, self.progress.event_path)
        self.progress.poll()
        self.assertIsNone(self.progress.snapshot()['stages'][1]['current'])

    def test_api_cannot_close_running_job_and_downloads_only_current_outputs(self):
        self.progress.bind_server(create_server(progress=self.progress))
        url = self.progress.url.removesuffix('/progress')
        with urllib.request.urlopen(url+'/api/progress') as response:
            self.assertEqual(json.load(response)['frames'], 12)
        request = urllib.request.Request(url+'/close', b'')
        with self.assertRaises(urllib.error.HTTPError) as error: urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 403)
        request.add_header('X-Annotation-Token', self.progress.token)
        with self.assertRaises(urllib.error.HTTPError) as error: urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 409)
        with self.assertRaises(urllib.error.HTTPError): urllib.request.urlopen(url+'/artifact?key=../../worm_pipeline.py')
        # Even a stale video on disk must not be exposed after an early stop.
        folder=self.base/'phenotypes-centerlines-niu';folder.mkdir()
        (folder/'test-progress_annotated_full-frame.mp4').write_bytes(b'stale video')
        self.progress.done(0); self.progress.done(1)
        self.progress.finish(self.base,self.config,'fit')
        self.assertEqual(self.progress.snapshot()['artifacts'], [])
        with urllib.request.urlopen(request) as response: self.assertTrue(json.load(response)['closed'])
        self.assertTrue(self.progress.closed.is_set())


if __name__=='__main__': unittest.main()
