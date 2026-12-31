"""Responses strict schema for Motion/1. Null means the existing renderer default."""
import json
from . import drawing


def obj(props):
    return dict(type='object',properties=props,additionalProperties=False,required=list(props))


def vec(n):
    return dict(type='array',items={'type':'number'},minItems=n,maxItems=n)


def nullable(s):
    return {'anyOf':[s,{'type':'null'}]}


color={'type':'string','pattern':'^#[0-9a-fA-F]{6}$'}
layer=obj(dict(op={'type':'string','enum':['rect','oval','glow','poly','grid','dust']},color=color,box=vec(4),
               depth=nullable({'type':'number'}),move=nullable(vec(2)),time=nullable(vec(2)),alpha=nullable(vec(2)),
               blur=nullable({'type':'number'}),points=nullable(dict(type='array',items=vec(2),minItems=3,maxItems=24)),
               cells=nullable(dict(type='array',items={'type':'integer'},minItems=2,maxItems=2)),
               fill=nullable(vec(2)),density=nullable({'type':'number'}),sweep=nullable({'type':'number'}),
               count=nullable({'type':'integer'}),size=nullable({'type':'number'})))
SCHEMA=obj(dict(v={'type':'integer','enum':[1]}, sky=dict(type='array',items=color,minItems=2,maxItems=2),
                camera=vec(3),layers=dict(type='array',items=layer,minItems=1,maxItems=80)))
SYSTEM=drawing.SYSTEM+'\nSupply all fields. Use null for optional and inapplicable layer fields. Keep it to 30 layers.'


def parse(text):
    data=json.loads(text,object_pairs_hook=drawing._unique)
    if set(data)!=set(SCHEMA['required']):
        raise ValueError('Scene keys')
    for row in data['layers']:
        if set(row)!=set(layer['required']):
            raise ValueError('Layer keys')
    data['layers']=[{k:v for k,v in row.items() if v is not None} for row in data['layers']]
    return drawing.parse(json.dumps(data,allow_nan=False))
