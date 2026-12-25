"""Offline RGB compositing, short/long stream rejection and SDK transport checks."""
import base64, hashlib, json, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'src/resources/job-sdk'))
from papr_animation import MODEL, plate, solid, studio, render
from papr_animation.solid_light import image


class Plate(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.program=solid.parse((Path(__file__).with_name('fixtures')/'solid.json').read_text())
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'clip.mp4'
            subprocess.run(['ffmpeg','-nostdin','-v','error','-f','lavfi','-i',
                'testsrc2=s=320x180:r=24:d=0.5','-c:v','libx264',str(path)],check=True)
            cls.data=path.read_bytes()

    def test_composite(self):
        rgb=np.full((108,192,3),[45,210,61],dtype='uint8')
        original=rgb.copy()
        picture=image(self.program,192,108,.4,plate=rgb)
        self.assertTrue(np.array_equal(original,rgb))
        self.assertTrue(np.array_equal(picture[0,0],rgb[0,0]))
        self.assertGreater(np.count_nonzero(np.all(picture==[30,139,40],axis=2)),10)
        self.assertGreater(np.count_nonzero(picture[:,:,0]>150),30)
        self.assertFalse(np.array_equal(picture,image(self.program,192,108,.8,plate=rgb)))

    def test_transport(self):
        with patch.object(studio,'_send') as send,patch.object(studio,'render') as output:
            for option in [dict(footage='guided'),dict(footage='local',renderer='motion'),
                           dict(footage='file'),dict(footage='guided',route='api-key',level='persistent')]:
                with self.assertRaises(ValueError):studio.generate('.', 'Test', count=24, **option)
            send.assert_not_called()
            for bad in [None,'a'*4200000,base64.b64encode(b'non-video'*6).decode()]:
                with self.assertRaises(ValueError):plate.unpack(bad)
            for coverage in [[],[{'frames':[0,.25]}]]:
                send.return_value=dict(text=json.dumps(self.program),model=MODEL,route='api-key',level='high',
                    usage={},costUsd=.01,provider='openai',coverage=coverage,plate=base64.b64encode(self.data).decode())
                if not coverage:
                    with self.assertRaises(ValueError):studio.generate('.', 'Test', count=12, route='api-key', footage='guided')
                    output.assert_not_called()
                else:
                    studio.generate('.', 'Test', count=12, route='api-key', footage='guided')
                    self.assertEqual(output.call_args.kwargs['background'],self.data)
                    self.assertEqual(output.call_args.kwargs['source']['samples'],2)
                    self.assertEqual(send.call_args.kwargs['plate'],{'frames':12,'ratio':'16:9','mode':'guided'})
            send.return_value['plate']=base64.b64encode(self.data).decode()
            with self.assertRaisesRegex(ValueError,'sample coverage'):
                studio.generate('.', 'Test', count=12, route='api-key', footage='local')
            output.assert_called_once()

    def test_timing(self):
        for n in (11,13):
            with self.assertRaises(ValueError):
                list(solid.frames(self.program,(128,72),n,background=self.data))
        seq=list(solid.frames(self.program,(128,72),12,background=self.data))
        self.assertEqual(len(seq),12)
        self.assertFalse(np.array_equal(np.asarray(seq[0])[:14],np.asarray(seq[-1])[:14]))

    def test_private_delivery(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=render(tmp,self.program,count=12,background=self.data)
            receipt=json.loads((path/'receipt.json').read_text())
            self.assertEqual(receipt['background_sha256'],hashlib.sha256(self.data).hexdigest())
            self.assertEqual(receipt['frames'],12)
            self.assertEqual(sorted(f.name for f in path.iterdir()),['animation.mp4','poster.jpg','program.json','receipt.json','review.jpg'])
            self.assertNotIn(base64.b64encode(self.data).decode(),str(receipt))


if __name__=='__main__': unittest.main()
