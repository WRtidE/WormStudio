import json
from pathlib import Path
import tempfile
import unittest

from result_metrics import phenotype_results


class PhenotypeResultTests(unittest.TestCase):
    def test_damaged_optional_review_plan_preserves_summary_and_recovers_saved_intervals(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path/'summary.json').write_text('{"worms":[]}', encoding='utf-8')
            plan = path/'review-intervals.json'
            plan.write_text('{', encoding='utf-8')
            self.assertEqual(phenotype_results(path)['worms'], [])
            (path/'per_frame_metrics.csv').write_text('worm_id,frame,source_valid\n1,4,0\n', encoding='utf-8')
            for damaged in ('{', '{"intervals":[null]}'):
                plan.write_text(damaged, encoding='utf-8')
                task, = phenotype_results(path)['review_plan']['intervals']
                self.assertEqual((task['worm_id'], task['kind'], task['target']), (1, 'source', 4))
                self.assertEqual(plan.read_text(encoding='utf-8'), damaged)

    def test_twardis_candidate_is_visible_with_unknown_coverage(self):
        row=dict(worm_id=1,frames=120,valid_frames=100,mask_valid_frames=120,
            head_status='unconfirmed_twardis_motion_candidate',head_known_frames=80,
            head_confirmed_frames=0,head_candidate_frames=80,head_unknown_frames=40,
            head_candidate_amplitude_deg=25,directional_bends_per_min=30,
            movement_state_counts={'forward_candidate':50,'moving_head_unconfirmed':40})
        result=self.present(row)
        self.assertIn('TWARDIS',result['head']['label'])
        self.assertIn('无法判断 40 帧',result['head']['note'])
        metric=next(m for m in result['metrics'] if m['key']=='head_candidate_amplitude_deg')
        self.assertEqual(metric['status'],'candidate')
        self.assertEqual(metric['value'],25)
        self.assertEqual(result['movement'][0]['count'],50)

    def present(self, row, fps=12):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)
            report=dict(fps=fps,scale_um_per_px=1.07,config=dict(circling_window_s=5),worms=[row])
            (path/'summary.json').write_text(json.dumps(report),encoding='utf-8')
            return phenotype_results(path)['worms'][0]

    def test_unconfirmed_head_and_short_video_are_unavailable_not_zero(self):
        row=dict(worm_id=2,frames=12,valid_frames=12,mask_valid_frames=12,
                 median_length_um=666,mean_width_um=37,median_area_um2=24812,median_volume_estimate_um3=694773,
                 mean_speed_um_s=41,head_status='unconfirmed_A_B_endpoints',
                 head_candidate_amplitude_deg=None,directional_bends_per_min=None,
                 activity_class_provisional='B',movement_state_counts={'moving_head_unconfirmed':12})
        result=self.present(row)
        metrics={r['key']:r for r in result['metrics']}
        self.assertEqual(len(metrics),22)
        self.assertEqual(metrics['mean_width_um']['value'],37)
        self.assertIsNone(metrics['median_midbody_width_um']['value'])
        self.assertIsNone(metrics['median_width_um']['value'])
        self.assertIsNone(metrics['median_width_um']['valid_frames'])
        self.assertEqual(metrics['median_area_um2']['unit'],'μm²')
        self.assertEqual(metrics['median_volume_estimate_um3']['status'],'estimate')
        self.assertIsNone(metrics['directional_bends_per_min']['value'])
        self.assertIn('头尾未确认',metrics['directional_bends_per_min']['note'])
        self.assertTrue(result['activity']['provisional'])
        self.assertEqual([m['count'] for m in result['movement']],[None,None,None])
        self.assertIn('不足 5 s',result['movement'][2]['note'])

    def test_export_coverage_follows_each_measurement_and_marks_absent_fields(self):
        row = dict(worm_id=1, frames=10, valid_frames=9, mask_valid_frames=10,
                   mean_speed_method='path_over_observed_time', mean_speed_um_s=0, speed_valid_frames=3,
                   path_valid_frames=8, path_valid_duration_s=.7, median_length_um=598, length_valid_frames=9,
                   median_body_extension=None, extension_valid_frames=0, direction_observed_s=0)
        metrics = {m['key']: m for m in self.present(row)['metrics']}
        speed = metrics['mean_speed_um_s']
        self.assertEqual(speed['coverage_fields'], ['valid_frames', 'valid_duration_s'])
        self.assertEqual((speed['valid_frames'], speed['valid_duration_s']), (8, .7))
        self.assertEqual((speed['value'], speed['status']), (0, 'measured'))
        self.assertEqual(metrics['median_length_um']['valid_frames'], 9)
        self.assertEqual(metrics['forward_duration_s']['coverage_fields'], ['valid_duration_s'])
        extension = metrics['median_body_extension']
        self.assertTrue(extension['recorded'])
        self.assertEqual((extension['status'], extension['valid_frames']), ('missing', 0))
        width = metrics['median_midbody_width_um']
        self.assertFalse(width['recorded'])
        self.assertIsNone(width['valid_frames'])
        self.assertEqual(width['coverage_fields'], ['valid_frames'])

    def test_confirmed_zero_frequency_is_a_measured_zero(self):
        row=dict(worm_id=1,frames=120,valid_frames=120,mask_valid_frames=120,
                 head_status='confirmed_by_user_point',directional_bends_per_min=0,
                 directional_bend_count=0,observed_valid_duration_s=10,
                 head_candidate_amplitude_deg=8,head_candidate_half_excursion_deg=6,
                 movement_state_counts={'forward':48,'stationary':72},activity_class_provisional='B')
        result=self.present(row)
        frequency=next(m for m in result['metrics'] if m['key']=='directional_bends_per_min')
        self.assertEqual(frequency['value'],0)
        self.assertEqual(frequency['status'],'measured')
        self.assertEqual(frequency['unit'],'次/min')
        self.assertEqual(result['movement'][0]['count'],48)
        self.assertEqual(result['movement'][0]['ratio'],.4)
        self.assertEqual(result['movement'][2]['count'],0)

    def test_new_cycle_metrics_and_circle_coverage_are_independent(self):
        from result_metrics import present_report
        row=dict(worm_id=1,frames=121,valid_frames=0,circling_observed_frames=92,circling_candidate_frames=60,
                 head_status='unconfirmed_A_B_endpoints',head_cycle_amplitude_deg=45,head_cycle_frequency_hz=1,
                 movement_state_counts={'moving_posture_uncertain':121})
        report=dict(quality_schema_version='wormstudio-quality-v2')
        worm=present_report(report,[row])['worms'][0]
        metrics={m['key']:m for m in worm['metrics']}
        self.assertTrue(worm['head']['confirmation_needed'])
        self.assertIsNone(metrics['head_cycle_amplitude_deg']['value'])
        self.assertIsNone(metrics['head_cycle_frequency_hz']['value'])
        self.assertEqual([m['count'] for m in worm['movement']],[None,None,60])
        self.assertEqual(metrics['circling_candidate_frames']['valid_frames'],92)
        row.update(circling_observed_frames=0,circling_candidate_frames=0)
        worm=present_report(report,[row])['worms'][0]
        self.assertIsNone(worm['movement'][2]['count'])
        self.assertIsNone(next(m['value'] for m in worm['metrics'] if m['key']=='circling_candidate_frames'))

    def test_csv_fallback_nan_and_candidate_labels(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)
            (path/'worm_summary.csv').write_text('worm_id,frames,valid_frames,head_status,head_candidate_amplitude_deg,mean_speed_um_s\n1,12,12,unconfirmed_taper_candidate,45,nan\n',encoding='utf-8')
            result=phenotype_results(path)['worms'][0]
            amplitude=next(m for m in result['metrics'] if m['key']=='head_candidate_amplitude_deg')
            speed=next(m for m in result['metrics'] if m['key']=='mean_speed_um_s')
            self.assertEqual(amplitude['status'],'candidate')
            self.assertEqual(amplitude['value'],45)
            self.assertIsNone(speed['value'])
            self.assertIsNone(result['movement'][0]['count'])


if __name__=='__main__':unittest.main()
