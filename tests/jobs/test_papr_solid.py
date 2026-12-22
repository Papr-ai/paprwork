"""Physical and transport checks; fake model, real geometry and encoder."""
import json, os, sys, tempfile, unittest
from unittest.mock import patch
from pathlib import Path
import numpy as np
sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'src/resources/job-sdk'))
from papr_animation import solid, studio, layers, MODEL
from papr_animation.solid_light import image,pose

FIXTURE=Path(__file__).with_name('fixtures')/'solid.json'


class Solid(unittest.TestCase):
    def setUp(self):
        self.p=solid.parse(FIXTURE.read_text())

    def test_visibility(self):
        a=image(self.p,240,135,.2); self.p['solids'].reverse()
        b=image(self.p,240,135,.2);self.assertTrue(np.array_equal(a,b))
        self.p['eye']=[0,2,6];self.p['target']=[0,2,0]
        ball=self.p['solids'][0];ball.update(start=[0,2,0],end=[0,2,0],color='#ff0000')
        self.p['solids']=[ball,dict(ball,start=[0,2,-2],color='#0000ff')]
        r,g,b=image(self.p,161,91,0)[45,80];self.assertGreater(r,b)
        self.p['solids']=self.p['solids'][1:];r,g,b=image(self.p,161,91,0)[45,80];self.assertGreater(b,r)

    def test_camera_shadows_rotation(self):
        a=image(self.p,192,108,.2)
        for key,value in [('eye',[7,2,8]),('sun',[4,6,3])]:
            self.assertGreater(np.count_nonzero(a!=image({**self.p,key:value},192,108,.2)),50)
        self.p['solids'][3]['yaw']=[84,95];self.assertGreater(np.count_nonzero(a!=image(self.p,192,108,.2)),50)
        ball=self.p['solids'][-1];mid=sum(ball['time'])/2
        self.assertAlmostEqual(pose(ball,mid)[0][1],ball['start'][1]+ball['arc'],places=5)

    def test_reject(self):
        o=self.p['solids'][0]
        for bad in [dict(v=True),dict(eye=[0,2,0]),dict(url='remote'),dict(sun=[0,0,0]),dict(solids=[o]*13),
                    *[dict(solids=[dict(o,**x)]) for x in [dict(file='asset'),dict(start=[0,-1,0]),dict(time=[1,0]),
                    dict(size=[True,1,1]),dict(yaw=[0,float('nan')]),dict(shape='script'),dict(color='#GGGGGG')]]]:
            with self.assertRaises(ValueError):solid.parse(json.dumps({**self.p,**bad}))
        with self.assertRaises(ValueError):solid.parse(FIXTURE.read_text().replace('"v":2','"v":2,"v":2'))

    def test_schema(self):
        def verify(d):
            if isinstance(d,dict):
                if d.get('type')=='object':
                    self.assertFalse(d['additionalProperties']);self.assertEqual(list(d['properties']),d['required'])
                for x in d.values():verify(x)
            if isinstance(d,list):
                for x in d:verify(x)
        for engine in (solid,layers):verify(engine.SCHEMA)

    def test_encode(self):
        reply=dict(text=FIXTURE.read_text(),provider='openai',route='api-key',level='max',model=MODEL,usage={},costUsd=.03)
        with tempfile.TemporaryDirectory() as root,patch.object(studio,'_send',return_value=reply) as send:
            take=studio.generate(root,'Spin the sculpture',count=12,route='api-key',level='max')
            self.assertEqual(send.call_args.kwargs['schema'],solid.SCHEMA)
            receipt=json.loads((take/'receipt.json').read_text());self.assertEqual(receipt['protocol'],2)
            self.assertEqual(receipt['source']['renderer'],'solid');self.assertEqual(receipt['frames'],12)

    def test_boundaries(self):
        with patch('urllib.request.build_opener') as http:
            with self.assertRaises(ValueError):studio._send('scene','a','sign-in','persistent')
            with self.assertRaises(ValueError):studio.review(b'a'*4000000,'q')
            with patch.dict(os.environ,PAPR_LLM_PROXY_URL='https://remote'):
                with self.assertRaises(ValueError):studio.task('a',level='max')
            http.assert_not_called()

if __name__=='__main__': unittest.main()
