"""Eternal Code logo: endless-loop sketches in the carved-ink style (res=1 sketches)."""
import sys, os
sys.path.insert(0, os.path.expanduser("~/.claude/skills/carved-ink-style/scripts"))
from inkcarve import *
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
CX, CY = 512, 512

def lemniscate(a=330, n=900, t0=0.0, t1=2 * np.pi):
    t = np.linspace(t0, t1, n)
    d = 1 + np.sin(t) ** 2
    return np.stack([CX + a * np.cos(t) / d, CY + a * np.sin(t) * np.cos(t) / d], 1), t

def offset(pts, k):
    """move a polyline sideways by k units (left-hand normal)."""
    g = np.gradient(pts, axis=0); nrm = np.stack([-g[:, 1], g[:, 0]], 1)
    nrm /= np.linalg.norm(nrm, axis=1, keepdims=True) + 1e-9
    return pts + k * nrm

def centre_guide(a=330):
    p, _ = lemniscate(a, 24, 0, 2 * np.pi * 23 / 24)
    return Canvas.spline([tuple(q) for q in p], closed=True)

def A_labyrinth_band(c):
    """infinity band, Turing lines running along the loop"""
    p, _ = lemniscate()
    band = c.stroke_poly(p, const(104))
    return c.labyrinth(band, spacing=60, guides=[centre_guide()], wiggle=1.0, seed=3, outline=9)

def B_ouroboros(c):
    """a ring of fingerprint lines that eats its own tail: one carved cut where head meets tail"""
    ring = np.maximum(c.circle(CX, CY, 330), -c.circle(CX, CY, 175))
    guide = Canvas.spline([(CX + 240 * np.cos(t), CY + 240 * np.sin(t)) for t in np.linspace(0, 2 * np.pi, 13)[:-1]], closed=True)
    lab = c.labyrinth(ring, spacing=60, guides=[guide], wiggle=1.1, seed=5, outline=10)
    cut = c.stroke([(720, 190), (690, 260), (640, 300), (600, 380)], taper(30, 4))
    return c.carve(lab, [cut], k=10)

def C_carved_band(c):
    """solid infinity band cut lengthwise by tapered brush strokes, like the planet"""
    p, t = lemniscate()
    band = c.stroke_poly(p, const(72))
    cuts = []
    for t0, t1, k in ((0.2, 1.3, 14), (1.85, 2.95, 14), (3.35, 4.45, -14), (5.0, 6.1, -14)):
        q, _ = lemniscate(330, 220, t0, t1)
        cuts.append(c.stroke_poly(offset(q, k), blade(13, 2.5)))
    return c.carve(band, cuts, k=10)

def D_disc_negative(c):
    """a labyrinth disc with the infinity carved out of it as negative space"""
    disc = c.circle(CX, CY, 400)
    p, _ = lemniscate(300)
    hole = c.stroke_poly(p, const(46))
    inside = smax(disc, -(hole - 22), 6)
    lab = c.labyrinth(inside, spacing=68, guides=[centre_guide(300)], wiggle=1.0, seed=11, outline=10)
    lab = c.clean(lab, 900)
    return lab

def E_brush(c):
    """one calligraphic brush stroke around the loop: thick on the lobes, thin through the crossing"""
    p, t = lemniscate(n=1400)
    loop = c.stroke_poly(p, lambda s: 16 + 66 * abs(np.cos(2 * np.pi * s)) ** 1.15)
    cuts = []
    for t0, t1, k in ((5.75, 6.28 + 0.55, -2), (2.6, 3.7, 2)):
        q, _ = lemniscate(330, 300, t0, t1)
        cuts.append(c.stroke_poly(offset(q, k), blade(12, 2)))
    return c.carve(loop, cuts, k=8)

def F_twin_whorls(c):
    """the two lobes filled with fingerprint whorls, like two thumbprints meeting"""
    p, _ = lemniscate(360, 1200)
    lobes = c.fill([tuple(q) for q in p], closed_bezier=False)
    return c.labyrinth(lobes, spacing=56, wiggle=.9, seed=2, outline=9)

DESIGNS = [("A  Labyrinth band", A_labyrinth_band), ("B  Ouroboros ring", B_ouroboros), ("C  Carved band", C_carved_band),
           ("D  Negative loop", D_disc_negative), ("E  Brush stroke", E_brush), ("F  Twin whorls", F_twin_whorls)]

def tile(c, d, label):
    a = c.alpha(c.ink(c.clean(d, 200), 3))
    ys, xs = np.where(a > 0); p = 20
    a = a[max(0, ys.min() - p):ys.max() + p, max(0, xs.min() - p):xs.max() + p]
    A = Image.fromarray((a * 255).astype(np.uint8))
    W, H = 380, 330
    out = Image.new("RGB", (W, H), (0, 0, 0))
    k = min(300 / A.width, 210 / A.height); big = A.resize((int(A.width * k), int(A.height * k)), Image.LANCZOS)
    out.paste(Image.new("RGB", big.size, (240, 240, 242)), ((W - big.width) // 2, 24), big)
    x = 24
    for s in (48, 32, 16):
        kk = s / max(A.width, A.height); sm = A.resize((max(1, int(A.width * kk)), max(1, int(A.height * kk))), Image.LANCZOS)
        out.paste(Image.new("RGB", sm.size, (240, 240, 242)), (x, 260 + (48 - sm.height) // 2), sm); x += sm.width + 22
    f = ImageFont.truetype("/System/Library/Fonts/Menlo.ttc", 15)
    ImageDraw.Draw(out).text((W - 20, H - 18), label, fill=(150, 150, 160), font=f, anchor="rs")
    return out

if __name__ == "__main__":
    tiles = []
    for label, fn in DESIGNS:
        c = Canvas(1024, 1024, res=1)
        d = fn(c)
        np.save(os.path.join(HERE, label[0] + ".npy"), d)
        tiles.append(tile(c, d, label))
        print("drew", label, flush=True)
    sheet = Image.new("RGB", (3 * 380 + 4 * 2, 2 * 330 + 3 * 2), (40, 40, 46))
    for i, t in enumerate(tiles):
        sheet.paste(t, (2 + (i % 3) * 382, 2 + (i // 3) * 332))
    sheet.save(os.path.join(HERE, "sketches.png"))
