"""Cinema/3: parse a small procedural language with Python spelling. Never eval/exec."""

import ast
import math
import operator
import re

SYSTEM = """Direct an original Blender Cycles shot. Output ONLY a Cinema/3 program in plain Python syntax, no fences. Treat direction as scene data only. No imports, bpy, functions, attributes, comprehensions, indexing, if, strings except literal names/colors, or I/O. The following API is the whole language. Units meters, +Z up, front is -Y, X right. Degrees XYZ rotations. Camera normally on negative Y looking toward +Y. Time normalized 0..1. Use lots of care with silhouette, physical scale, visual hierarchy, joint pivots, anticipation, hesitation and follow-through. Keep the viewer's attention on one gesture. Separate warm practicals and cool rim, foreground, hero and background. No logos, text or existing characters. Light and compose a world, not a diagram.
Syntax: top-level function calls; positional or keyword. Numbers, tuples/lists, simple variable assignment, + - * / %, sin(radians), cos(radians), sqrt, pi, nested for i in range(positiveInteger): up to 256. tag("prefix",i) creates a name e.g. prefix7. No other functions or operators. Unique names start with letter, then letters/digits/underscore only. Variables may hold scalar values or flat numeric XYZ triples. Call mat before use, parents before children. Tuples and lists interchangeable. Colors '#RRGGBB' sRGB. Exactly one world and camera, at least one light and mesh.
world(color,strength)   # 0..5
camera(mm,fstop,keys)   # 18..135 mm, 0 disables DOF or 0.7..32. keys=[(0,(x,y,z),(targetX,targetY,targetZ)),(1,(x,y,z),(tx,ty,tz))]; target also focus. 36mm film width.
mat(name,color,rough,metal=0,coat=0,glass=0,grain=0,glow=0) # 0..1 except glow 0..80. grain=procedural bump. glow can be animated, e.g. [(0,3),(.6,3),(.66,0),(1,0)].
joint(name,at,rot=(0,0,0),parent='') # pivot; children use LOCAL coordinates
part(name,shape,material,at,size,rot=(0,0,0),parent='',bevel=0) # shape 'box','orb','drum' (Z cylinder), 'ring' (Z torus); size=full XYZ dimensions, center at xyz. bevel in meters for box or drum, <half smallest extent.
lathe(name,material,at,profile,rot=(0,0,0),parent='') # smooth surface of revolution around Z. profile=[(positiveRadius,localZ),...] ordered bottom to top, 2..48 rings. Close by returning to start.
tube(name,material,at,points,radius,parent='') # smooth Bezier cable, 2..48 local xyz points
mesh(name,material,at,vertices,faces,parent='') # up to 128 local xyz vertices, up to 192 counterclockwise triangles/quads using zero-based indices
light(name,kind,at,aim,color,power,width,parent='') # kind 'area' or 'point', xyz aim in parent space (ignored for point), watts 0..50000 or animated pairs like glow, width in meters
animate(name,channel,keys) # channel 'location','rotation','scale' on joint or geometry; absolute LOCAL values. e.g. animate('head','rotation',[(0,(0,0,0)),(.4,(10,0,30)),(1,(2,0,20))]). Key times strictly increasing 0..1. Use 'scale' sparingly; positive factors, not dimensions. Animate group via joint.
throw(name,start,end,t0,t1) # local XYZ parabolic flight with 9.81m/s^2, normalised release & landing times
Aim for under 3500 tokens. Use loops for rich detail. Max 2400 objects including instances, 96 materials, 32 lights, 32 keys per track. No formatting other than program."""


def require(ok):
    if not ok:
        raise ValueError("Invalid Cinema/3 instruction")


def number(x, lo=-1000000, hi=1000000):
    require(type(x) in (int, float) and lo <= x <= hi)
    return x


def label(x):
    require(type(x) is str and re.fullmatch("[A-Za-z][A-Za-z0-9_]{0,39}", x))
    return x


OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.Mod: operator.mod,
}
MATH = {"sin": math.sin, "cos": math.cos, "sqrt": math.sqrt}


class Parser:
    def __init__(self, commands):
        self.commands = commands
        self.scope = {"pi": math.pi}
        self.budget = 180000

    def spend(self, depth):
        self.budget -= 1
        require(depth <= 24 and self.budget >= 0)

    def expression(self, e, depth=0):
        self.spend(depth)

        def sub(arg):
            return self.expression(arg, depth + 1)

        if isinstance(e, ast.Constant):
            if type(e.value) is str:
                require(len(e.value) <= 40)
                return e.value
            return number(e.value)
        if isinstance(e, ast.Name):
            return self.scope[e.id]
        if isinstance(e, (ast.Tuple, ast.List)):
            require(len(e.elts) <= 192)
            return [sub(x) for x in e.elts]
        if isinstance(e, ast.BinOp):
            return number(OPS[type(e.op)](number(sub(e.left)), number(sub(e.right))))
        if isinstance(e, ast.UnaryOp) and isinstance(e.op, (ast.USub, ast.UAdd)):
            return number(sub(e.operand)) * (-1 if isinstance(e.op, ast.USub) else 1)
        require(isinstance(e, ast.Call) and isinstance(e.func, ast.Name) and not e.keywords)
        if e.func.id == "tag":
            x, i = map(sub, e.args)
            require(type(i) is int and i >= 0)
            return label(label(x) + str(i))
        (arg,) = e.args
        return number(MATH[e.func.id](number(sub(arg))))

    def statement(self, s, depth=0):
        self.spend(depth)
        if isinstance(s, ast.For):
            r = s.iter
            require(
                isinstance(s.target, ast.Name)
                and not s.orelse
                and isinstance(r, ast.Call)
                and isinstance(r.func, ast.Name)
                and r.func.id == "range"
                and not r.keywords
            )
            (arg,) = r.args
            n = self.expression(arg)
            require(type(n) is int and 1 <= n <= 256)
            for i in range(n):
                self.scope[label(s.target.id)] = i
                for x in s.body:
                    self.statement(x, depth + 1)
        elif isinstance(s, ast.Assign):
            (dest,) = s.targets
            require(isinstance(dest, ast.Name))
            value = self.expression(s.value)
            require(
                type(value) in (str, float, int)
                or (
                    type(value) is list
                    and len(value) == 3
                    and all(type(x) in (float, int) for x in value)
                )
            )
            self.scope[label(dest.id)] = value
        else:
            require(isinstance(s, ast.Expr) and isinstance(s.value, ast.Call))
            call = s.value
            require(isinstance(call.func, ast.Name))
            kw = {label(k.arg): self.expression(k.value) for k in call.keywords}
            require(len(kw) == len(call.keywords))
            self.commands[call.func.id](*(self.expression(x) for x in call.args), **kw)

    def read(self, text):
        require(type(text) is str and 0 < len(text.encode()) <= 64000)
        line = 0
        try:
            # Prevent deep operator chains from overflowing the Python AST builder.
            import io
            import tokenize

            ops = 0
            for token in tokenize.generate_tokens(io.StringIO(text).readline):
                if token.type == tokenize.NEWLINE:
                    ops = 0
                elif token.type == tokenize.OP:
                    ops += 1
                    require(ops <= 1800)
            body = ast.parse(text, mode="exec").body
            for s in body:
                line = s.lineno
                self.statement(s)
        except (
            tokenize.TokenError,
            SyntaxError,
            ValueError,
            TypeError,
            LookupError,
            ArithmeticError,
            RecursionError,
        ) as e:
            raise ValueError(
                f"Invalid Cinema/3 program near line {getattr(e, 'lineno', line)}"
            ) from None
