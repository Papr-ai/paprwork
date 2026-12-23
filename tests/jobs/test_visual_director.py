"""Offline checks. Neither login nor a renderer is needed."""
from pathlib import Path
from unittest.mock import patch
import json, sys, tempfile, unittest
from PIL import Image
sys.path.insert(0, str(Path(__file__).resolve().parents[2]/'src/resources/job-sdk'))
from papr_animation import cinema, studio
from papr_animation.cinema import director, dailies

BASE = (Path(__file__).parent/'fixtures/light.cinema').read_text()
REV = BASE + '\nvariable=2'


class Director(unittest.TestCase):
    def drive(self, change, answer='B', cancel=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            def draw(folder, text):
                if cancel:
                    (root/'CANCEL').touch()
                return [(i, Image.new('RGB',(64,36))) for i in (0,12,23)]
            def reply(text):
                return (text, dict(sheetSha256='a'*64,costUsd=.1))
            with patch.object(director,'inspect',side_effect=[reply('Frame 0 too flat.\n'+change),reply(answer+'\nFrame 12 reads better.')]) as mock:
                chosen, r = director.feedback(root,BASE,'Direction','high',draw,cinema.parse)
                self.assertEqual(mock.call_count, 1 if change=='KEEP' else 2)
                self.assertEqual(r['chosen'], dailies.digest(chosen.encode()))
                if change!='KEEP':
                    self.assertEqual([i for i,_ in mock.call_args.args[0]], [0,0,12,12,23,23])
                return chosen

    def test_recheck_and_rollback(self):
        self.assertEqual(self.drive(REV), REV)
        self.assertEqual(self.drive(REV, 'A'), BASE)
        self.assertEqual(self.drive('KEEP'), BASE)
        for c,a in [(REV,'HOLD'), ('import os','B'), (REV,'maybe')]:
            with self.assertRaises(ValueError): self.drive(c,a)
        with self.assertRaises(InterruptedError): self.drive(REV,cancel=True)

    def test_conflicting_options(self):
        for bad in [dict(footage='local'),dict(route='api-key'),dict(level='persistent'),dict(renderer='solid')]:
            with self.assertRaises(ValueError):
                studio.generate('.', 'A', count=24, **{**dict(renderer='cinema', visual='stills'), **bad})

    def test_missing_image_evidence(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(studio,'_send') as send:
            args=([(0, Image.new('RGB',(64,36)))], 'Contract', 'Direction', 'high', Path(tmp))
            with self.assertRaises(ValueError): dailies.inspect(*args,consent='')
            send.assert_not_called()
            def wrong(*a,**kw):
                import base64
                return dict(sheetSha256=dailies.digest(base64.b64decode(kw['sheet'])),sentSha256='b'*64,text='000000\nKEEP')
            send.side_effect=wrong
            with self.assertRaisesRegex(ValueError,'did not confirm'):
                dailies.inspect(*args,consent=director.CONSENT)
            self.assertFalse((Path(tmp)/'review.json').exists())

if __name__ == '__main__': unittest.main()
