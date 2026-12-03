"""End-to-end single-worm contract: quality gates, metrics, HTTP and head review."""
import csv
import json
import shutil
import tempfile
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
from image_io import write_png
import analyze_phenotypes as metrics
import extract_body_sequence as body_sequence
import manual_worm_annotation as manual
import quality_stage
import worm_pipeline
from frame_metrics import present_frame
from pipeline_progress import PipelineProgress
from quality_fixture import make_fixture
from quality_schema import VERSION
from review_configured_video import verify
from workspace_sessions import confirm_head

SOURCE = 'centerlines-body-sequence'


def single_worm_fixture(root):
    """Narrow the shared synthetic fixture to the one worm the current method accepts."""
    config, source, masks = make_fixture(root)
    config['groups'][0]['worms'] = [w for w in config['groups'][0]['worms'] if w['id'] == 1]
    config.update(centerline_method='body_sequence', head_detection='taper_seed', identity_confirmations=[])
    source.update(worm_ids=[1], model='SAM2 Hiera Large', sam2_model='large')
    base = root / 'outputs' / config['sample']
    (base / 'pipeline-config.json').write_text(json.dumps(config), encoding='utf-8')
    (base / 'sam2-tracking' / 'summary.json').write_text(json.dumps(source), encoding='utf-8')
    (base / 'sam2-tracking' / 'component-cleanup.json').write_text(json.dumps(dict(changes=[])))
    (root / 'config').mkdir()
    for name in ('phenotype_config.json', 'motion_constraints.json'):
        shutil.copy2(Path(__file__).resolve().parents[1] / 'config' / name, root / 'config' / name)
    return config, source, masks


class CurrentPipelineTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.config, self.source, _ = single_worm_fixture(self.root)
        self.settings = json.loads((self.root / 'config/phenotype_config.json').read_text(encoding='utf-8'))

    def tearDown(self):
        self.temp.cleanup()

    def analyze(self, sample):
        with patch.object(metrics, 'render'), patch.object(metrics, 'write_report'), \
                patch('head_appearance.extract_profiles', side_effect=AssertionError('Unexpected legacy video pass')):
            return metrics.analyze(sample, self.settings, 'body_sequence', SOURCE)

    def run_pipeline(self, sample):
        with patch.object(metrics, 'ROOT', self.root), patch.object(body_sequence, 'ROOT', self.root), \
                patch.object(worm_pipeline, 'ROOT', self.root):
            quality_stage.run(sample, root=self.root)
            body_sequence.run(sample, 1)
            return self.analyze(sample)

    def test_csv_json_overlay_and_http_share_one_quality_contract(self):
        report = self.run_pipeline(self.config['sample'])
        output = self.root / 'outputs' / self.config['sample'] / f'phenotypes-{SOURCE}'
        rows = list(csv.DictReader((output / 'per_frame_metrics.csv').open(encoding='utf-8-sig')))
        as_json = json.loads((output / 'per_frame_metrics.json').read_text(encoding='utf-8'))
        quality = json.loads((output / 'quality.json').read_text(encoding='utf-8'))
        self.assertEqual(len(rows), self.source['frames'])
        for row, item, gate in zip(rows, as_json, quality):
            self.assertEqual(present_frame(row), present_frame(item))
            self.assertEqual(present_frame(row)['quality']['permissions'], gate['permissions'])
        self.assertTrue(any(present_frame(r)['length_um'] is None for r in as_json))
        self.assertGreater(report['worms'][0]['valid_frames'], 0)
        progress = PipelineProgress()
        progress.data.update(sample=self.config['sample'], fps=10., frames=self.source['frames'])
        progress.config = self.config
        progress.artifacts['metrics'] = output / 'per_frame_metrics.csv'
        progress.bind_server(manual.create_server(progress=progress))
        try:
            url = progress.url.removesuffix('/progress') + '/api/frame-metrics?run=' + self.config['sample']
            with urllib.request.urlopen(url) as response:
                payload = json.load(response)
            self.assertEqual(payload['frames'][0][0], present_frame(as_json[0]))
        finally:
            progress.close()

    def test_head_confirmation_recomputes_in_a_new_run_and_keeps_the_old_one(self):
        sample = self.config['sample']
        self.run_pipeline(sample)
        folder = self.root / 'outputs' / sample / f'phenotypes-{SOURCE}'
        before = (folder / 'per_frame_metrics.json').read_bytes()
        before_tasks=json.loads((folder/'review-intervals.json').read_text(encoding='utf-8'))
        with patch.object(metrics, 'ROOT', self.root), patch.object(body_sequence, 'ROOT', self.root), \
                patch.object(worm_pipeline, 'ROOT', self.root):
            revised = confirm_head(self.root, sample, 1, 0, 1)
            self.assertNotEqual(revised['sample'], sample)
            self.assertEqual((folder / 'per_frame_metrics.json').read_bytes(), before)
            body_sequence.run(revised['sample'], 1)
            reviewed = self.analyze(revised['sample'])
        self.assertGreater(reviewed['worms'][0]['head_confirmed_frames'], 0)
        after_folder=self.root/'outputs'/revised['sample']/f'phenotypes-{SOURCE}'
        after_tasks=json.loads((after_folder/'review-intervals.json').read_text(encoding='utf-8'))
        self.assertLess(after_tasks['head_confirmation_intervals'],before_tasks['head_confirmation_intervals'])
        self.assertNotEqual((folder / 'per_frame_metrics.json').read_bytes(),
                            (self.root / 'outputs' / revised['sample'] / f'phenotypes-{SOURCE}' /
                             'per_frame_metrics.json').read_bytes())

    def test_saved_overlay_preserves_image_top_and_measurements(self):
        sample = self.config['sample']
        self.run_pipeline(sample)
        folder = self.root / 'outputs' / sample / f'phenotypes-{SOURCE}'
        before = (folder/'per_frame_metrics.csv').read_bytes()
        work = self.root/'new-video'
        work.mkdir()
        with patch.object(metrics,'ROOT',self.root):
            metrics.render_saved(sample,'body_sequence',SOURCE,work)
        raw = cv2.VideoCapture(self.source['video'])
        overlay = cv2.VideoCapture(str(work/'phenotypes-overlay.mp4'))
        try:
            for frame in range(self.source['frames']):
                ok, original = raw.read()
                ready, annotated = overlay.read()
                self.assertTrue(ok and ready)
                self.assertEqual(annotated.shape,original.shape)
                # The previously covered region contains only source pixels in this fixture.
                self.assertLess(np.abs(original[:60].astype(float)-annotated[:60]).mean(),8)
                if frame == 0:
                    green = annotated[:,:,1].astype(float) - annotated[:,:,2]
                    self.assertGreater(np.count_nonzero(green>55),100)
        finally:
            raw.release()
            overlay.release()
        self.assertEqual((folder/'per_frame_metrics.csv').read_bytes(),before)

    def test_quality_schema_version_is_written_for_every_row(self):
        report = self.run_pipeline(self.config['sample'])
        output = self.root / 'outputs' / self.config['sample'] / f'phenotypes-{SOURCE}'
        rows = json.loads((output / 'per_frame_metrics.json').read_text(encoding='utf-8'))
        self.assertEqual(report['quality_schema_version'], VERSION)
        self.assertEqual(len(rows), self.source['frames'])
        self.assertTrue(all(row['quality_schema_version'] == VERSION for row in rows))

    def test_translating_ellipsoid_has_calibrated_geometry_and_speed(self):
        sample = self.config['sample']
        base = self.root / 'outputs' / sample
        self.config.update(source_invalid_frames=[], head_annotations={'1': {'frame': 0, 'point': [359, 180]}})
        (base/'pipeline-config.json').write_text(json.dumps(self.config), encoding='utf-8')
        a, b, shift = 110, 8, 3
        y, x = np.mgrid[:360, :640]
        writer = cv2.VideoWriter(self.source['video'], cv2.VideoWriter_fourcc(*'mp4v'), self.source['fps'], (640,360))
        try:
            for frame in range(self.source['frames']):
                mask = ((x-250-shift*frame)/a)**2 + ((y-180)/b)**2 <= 1
                write_png(base/'sam2-tracking'/'masks'/'worm-1'/f'{frame:06d}.png', mask.astype('uint8')*255)
                writer.write(cv2.cvtColor(np.where(mask,60,220).astype('uint8'), cv2.COLOR_GRAY2BGR))
        finally:
            writer.release()
        row = self.run_pipeline(sample)['worms'][0]
        scale = self.source['scale_um_per_px']
        self.assertEqual(row['length_valid_frames'], self.source['frames'])
        self.assertAlmostEqual(row['median_length_um']/(2*a*scale), 1, delta=.01)
        self.assertAlmostEqual(row['median_area_um2'], mask.sum()*scale**2)
        self.assertEqual(row['midbody_width_valid_frames'], self.source['frames'])
        self.assertAlmostEqual(row['median_midbody_width_um'], 2*b*scale, delta=1.1*scale)
        self.assertAlmostEqual(row['median_width_um']/(np.pi*b/2*scale), 1, delta=.035)
        frames = json.loads((base / f'phenotypes-{SOURCE}' / 'per_frame_metrics.json').read_text())
        expected_volumes = [np.pi * frame['area_um2']**2 / (4 * frame['length_um']) for frame in frames]
        np.testing.assert_allclose([frame['volume_estimate_um3'] for frame in frames], expected_volumes)
        self.assertAlmostEqual(row['median_volume_estimate_um3'], np.median(expected_volumes))
        self.assertAlmostEqual(row['mean_speed_um_s'], shift*scale*self.source['fps'], places=5)
        self.assertEqual(row['movement_state_counts'], {'forward': self.source['frames']})
        self.assertEqual(row['directional_bend_count'], 0)

        # The same observed translation is backward if the other end is the
        # annotated head. Its speed and growth measurements must agree.
        self.config['head_annotations']['1']['point'] = [141, 180]
        (base/'pipeline-config.json').write_text(json.dumps(self.config), encoding='utf-8')
        backward = self.run_pipeline(sample)['worms'][0]
        self.assertEqual(backward['movement_state_counts'], {'backward': self.source['frames']})
        self.assertAlmostEqual(backward['mean_speed_um_s'], row['mean_speed_um_s'])

    def test_missing_prefix_does_not_classify_a_stationary_worm_as_slow_crawling(self):
        sample = self.config['sample']
        self.config['source_invalid_frames'] = [0]
        (self.root/'outputs'/sample/'pipeline-config.json').write_text(json.dumps(self.config), encoding='utf-8')
        row = self.run_pipeline(sample)['worms'][0]
        self.assertEqual(row['movement_state_counts'], {'unknown': 1, 'stationary': 9})
        self.assertEqual(row['activity_class_provisional'], 'stationary_head_unconfirmed')

    def test_hidden_endpoint_length_stays_an_estimate_and_contact_width_is_missing(self):
        sample=self.config['sample'];base=self.root/'outputs'/sample
        self.config['source_invalid_frames']=[]
        (base/'pipeline-config.json').write_text(json.dumps(self.config),encoding='utf-8')
        writer=cv2.VideoWriter(self.source['video'],cv2.VideoWriter_fourcc(*'mp4v'),self.source['fps'],(640,360))
        for frame in range(self.source['frames']):
            mask=np.zeros((360,640),np.uint8)
            if frame==5:
                cv2.circle(mask,(250,180),50,1,13);cv2.line(mask,(80,180),(200,180),1,13)
            else:
                cv2.line(mask,(40,180),(430,180),1,13)
            write_png(base/'sam2-tracking'/'masks'/'worm-1'/f'{frame:06d}.png',mask*255)
            image=np.repeat(np.where(mask,60,220).astype('uint8')[:,:,None],3,axis=2)
            writer.write(image)
        writer.release()
        self.run_pipeline(sample)
        records=json.loads((base/f'phenotypes-{SOURCE}'/'per_frame_metrics.json').read_text(encoding='utf-8'))
        hidden=records[5]
        self.assertTrue(hidden['endpoint_a_inferred'] or hidden['endpoint_b_inferred'])
        self.assertGreater(hidden['length_estimate_um'],0)
        for field in ('length_um','mean_width_um','midbody_width_um','volume_estimate_um3'):
            self.assertIsNone(hidden[field])
        self.assertTrue(hidden['display_valid'])
        self.assertNotIn('length_outlier',hidden['quality_reason'])
        verification = verify(base/f'phenotypes-{SOURCE}', None, self.source, [1], (640, 360))
        self.assertEqual(verification['available_centerlines'], sum(r['valid_for_summary'] for r in records))

    def test_unsupported_body_jump_does_not_create_a_speed_spike(self):
        sample=self.config['sample'];base=self.root/'outputs'/sample
        self.config['source_invalid_frames']=[]
        (base/'pipeline-config.json').write_text(json.dumps(self.config),encoding='utf-8')
        writer=cv2.VideoWriter(self.source['video'],cv2.VideoWriter_fourcc(*'mp4v'),self.source['fps'],(640,360))
        for frame in range(self.source['frames']):
            mask=np.zeros((360,640),np.uint8)
            shift=0 if frame<5 else 260
            cv2.line(mask,(40+shift,180),(240+shift,180),1,13)
            write_png(base/'sam2-tracking'/'masks'/'worm-1'/f'{frame:06d}.png',mask*255)
            writer.write(np.repeat(np.where(mask,60,220).astype('uint8')[:,:,None],3,axis=2))
        writer.release()
        self.run_pipeline(sample)
        records=json.loads((base/f'phenotypes-{SOURCE}'/'per_frame_metrics.json').read_text(encoding='utf-8'))
        self.assertTrue(records[5]['body_sequence_break_before'])
        speeds=[r['speed_um_s'] for r in records if r['speed_um_s'] is not None]
        self.assertTrue(speeds)
        self.assertLess(max(speeds),1e-6)


if __name__ == '__main__':
    unittest.main()
