"""Offline: python3 -IB tests/jobs/test_papr_animation.py (Pillow and FFmpeg)."""
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'src/resources/job-sdk'))
import papr_animation as motion
import papr_llm
from papr_animation.drawing import parse


def example():
    return dict(v=1, sky=['#04213C','#862256'], layers=[
        dict(op='poly', box=[0,0,100,50], points=[[0,0],[50,60],[100,0]], color='#ff9281'),
        dict(op='rect', box=[20,300,900,600], color='#200f18'),
        dict(op='grid', box=[25,320,830,540], cells=[15,8], color='#EECA86', sweep=.6, alpha=[1,0]),
        dict(op='glow', box=[200,200,400,400], color='#e89b52', alpha=[.3,.8]),
        dict(op='dust', box=[0,0,1000,1000], count=50, size=4, move=[70,80], color='#FFFFFF', blur=1),
        dict(op='oval', box=[150,30,100,180], move=[400,0], color='#7489cd')])


class Animation(unittest.TestCase):
    def test_quote_and_reject(self):
        with patch.object(papr_llm, 'astra_program') as model:
            self.assertEqual(motion.quote(2)['estimated_api_equivalent_usd'], .304)
            for count in (1, True, 23.3, 300):
                with self.assertRaises(ValueError):
                    motion.author('lights', count=count)
            model.assert_not_called()

    def test_bounded_drawing_language(self):
        for bad in [dict(op='script'), dict(path='a'), dict(box=[0,0,1e9,2]), dict(op='grid',cells=[65,80]),
                    dict(color='red'), dict(alpha=[0,float('nan')]), dict(time=[.7,.3]), dict(op='dust',count=True)]:
            p = example()
            p['layers'][1].update(bad)
            with self.assertRaises(ValueError):
                parse(json.dumps(p))
        for text in ['{"a":0,"a":1}', '```json\n{}\n```', '['*2000, '[]', 'null', json.dumps(dict(example(), layers=example()['layers']*20))]:
            with self.assertRaises(ValueError):
                parse(text)

    def test_camera_depth(self):
        from papr_animation.drawing import frames
        prog = example()
        prog.update(camera=[80,0,.1], layers=[dict(op='rect', depth=d, color='#00ff00',
                    box=[500,y,50,30]) for d, y in ((1,200),(4,800))])
        a, b = list(frames(parse(json.dumps(prog)), (1000,1000), 2))
        self.assertEqual(a.getpixel((500,200)), a.getpixel((500,800)))
        self.assertEqual(b.getpixel((420,180)), (0,255,0))
        self.assertNotEqual(b.getpixel((420,820)), (0,255,0))
        self.assertEqual(b.getpixel((490,820)), (0,255,0))
        with self.assertRaises(ValueError):
            parse(json.dumps(dict(prog, camera=[0,0,.6])))

    def test_gateway_pin(self):
        with patch.dict(os.environ, PAPR_GATEWAY_URL='http://localhost:18789', PAPR_LLM_PROXY_URL=''), \
             patch('urllib.request.build_opener') as opener:
            for override in [{'model':'other'}, {'route':'api-key'}, {'retries':['other']}, {'protocol':0}, {'provider':'google'}]:
                out = dict(model=motion.MODEL, protocol=1, route='sign-in', text='{}', provider='openai',authType='oauth')
                out.update(override)
                opener.return_value.open.return_value = io.BytesIO(json.dumps(out).encode())
                with self.assertRaises(papr_llm.LLMError):
                    papr_llm.astra_program('x', system='y')
            self.assertEqual(opener.return_value.open.call_count, 5)
            self.assertTrue(opener.return_value.open.call_args.args[0].full_url.endswith('/api/llm/astra-program'))
            with patch.dict(os.environ, PAPR_GATEWAY_URL='https://example.com'):
                with self.assertRaises(papr_llm.LLMError):
                    papr_llm.astra_program(probe=True)
            self.assertEqual(opener.return_value.open.call_count, 5)

    def test_desktop_db_proxy_is_not_cloud(self):
        with patch.dict(os.environ, PAPR_DB_PROXY_URL='http://127.0.0.1:19000/internal/backend-db',
                        PAPR_LLM_PROXY_URL='', PAPR_FILES_PROXY_URL=''), \
                patch.object(motion,'author', return_value={'program':example()}) as author, \
                patch.object(motion,'render') as render:
            motion.generate('.', 'kite', count=30)
            author.assert_called_once()
            render.assert_called_once()
            with patch.dict(os.environ, PAPR_FILES_PROXY_URL='https://example.com'):
                with self.assertRaises(RuntimeError):
                    motion.generate('.', 'kite', count=30)
            author.assert_called_once()

    def test_real_export_from_fixture_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(papr_llm,'astra_program') as model:
            first = motion.render(folder, example(), count=24)
            second = motion.render(folder, example(), count=24)
            self.assertNotEqual(first, second)
            self.assertEqual(first.stat().st_mode & 0o077, 0)
            self.assertTrue((first/'review.jpg').is_file())
            meta = json.loads((first/'receipt.json').read_text())
            self.assertEqual(meta['review']['sample_frames'], [0,6,12,17,23])
            self.assertEqual(meta['size'], [1920,1080])
            self.assertEqual(meta['video_sha256'], motion.file_digest(second/'animation.mp4'))
            self.assertIsNone(meta['source']['model'])
            model.assert_not_called()

    def test_bad_delivery_is_removed(self):
        with tempfile.TemporaryDirectory() as folder:
            program = example()
            program['layers'] = [program['layers'][1]]
            with self.assertRaisesRegex(ValueError, 'static'):
                motion.render(folder, program, count=12, ratio='9:16')
            self.assertEqual(list(Path(folder).iterdir()), [])


if __name__ == '__main__':
    unittest.main()
