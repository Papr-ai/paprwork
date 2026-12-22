"""Explicit, pinned Studio v2. Legacy callers still use papr_animation.generate()."""
import base64, hashlib, json, os, urllib.request
from urllib.parse import urlsplit
import papr_llm
from . import drawing, encoder, render, _validate, MODEL


def _send(kind, prompt, route, level, **extra):
    url = urlsplit(papr_llm._gateway())
    if (url.scheme != 'http' or url.hostname not in ('localhost', '::1', '127.0.0.1') or
            url.path or url.username or url.password or url.query or url.fragment or
            os.getenv('PAPR_LLM_PROXY_URL') or os.getenv('PAPR_FILES_PROXY_URL')):
        raise ValueError('Studio is desktop only')
    if (route not in ('sign-in', 'api-key') or level not in ('low','medium','high','xhigh','max','persistent')
            or (route == 'sign-in' and (level == 'persistent' or kind != 'scene'))):
        raise ValueError('Unsupported Astra request')
    body = dict(protocol=2, model=MODEL, kind=kind, route=route, prompt=prompt, level=level, **extra)
    request = urllib.request.Request(url.geturl()+'/api/llm/astra-studio', json.dumps(body,allow_nan=False).encode(),
                                     {'Content-Type':'application/json','X-Papr-Program':'2'})

    class Direct(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), Direct())
        with opener.open(request, timeout=890 if route=='api-key' else 255) as r:
            out = json.loads(r.read(512000))
    except (OSError, ValueError) as exc:
        raise papr_llm.LLMError('Studio cancelled, unavailable or not authorized',getattr(exc,'code',None)) from None
    expected = dict(protocol=2,model=MODEL,route=route,level=level,provider='openai',retries=[],
                    authType='oauth' if route=='sign-in' else 'apiKey')
    if not isinstance(out,dict) or any(out.get(k)!=v for k,v in expected.items()) or not out.get('text'):
        raise ValueError('Unexpected model, route or incomplete response')
    return out


def generate(root, direction, *, count, ratio='16:9', renderer='solid', route='sign-in', level='high'):
    """Confirm one test shot first. No media attached and no code execution."""
    _validate(ratio,count)
    if renderer not in ('solid','motion') or not isinstance(direction,str) or not 0<len(direction.strip())<=2400:
        raise ValueError('Bad scene')
    if renderer == 'solid':
        from . import solid as engine
    else:
        from . import layers as engine
    encoder.tools()
    strict = route=='api-key'
    prompt = f'{ratio}, {count} frames at 24 fps, {count/24:.4f} seconds. Director: {direction.strip()}'
    system = engine.SYSTEM if renderer=='solid' or strict else drawing.SYSTEM
    result = _send('scene',prompt,route,level,system=system,**({'schema':engine.SCHEMA} if strict else {}))
    program = engine.parse(result['text']) if strict or renderer=='solid' else drawing.parse(result['text'])
    source = {k: result[k] for k in ('model','provider','route','level','usage','costUsd')}
    source.update(renderer=renderer,strict=strict,direction_sha256=hashlib.sha256(prompt.encode()).hexdigest())
    return render(root,program,count=count,ratio=ratio,source=source)


def review(clip, prompt, *, soundtrack=False, level='high'):
    """A new Platform charge with separate Mac approval; optional WAV via native chooser."""
    if type(clip) is not bytes or not 16<=len(clip)<=3*1024*1024 or type(soundtrack) is not bool:
        raise ValueError('Expected a short MP4 screening copy, up to 3 MiB')
    result = _send('review',prompt,'api-key',level,clip=base64.b64encode(clip).decode(),soundtrack=soundtrack)
    if not any(x.get('frames') for x in result.get('coverage', [])):
        raise ValueError('No video frames reviewed')
    return result


def task(prompt, *, level, schema=None):
    """Standalone Platform task, optionally with a strict Responses schema; no job tools."""
    return _send('task',prompt,'api-key',level,**({'schema':schema} if schema else {}))
