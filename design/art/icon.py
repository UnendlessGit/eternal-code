"""App icon (placeholder until the logo is chosen): the Turing-pattern piece, white on a black macOS tile."""
import os, subprocess, sys, tempfile
sys.path.insert(0, os.path.expanduser("~/.claude/skills/carved-ink-style/scripts"))
from inkcarve import *
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "..", "packages", "desktop", "build")

c = Canvas(1024, 1024, res=2)
mass = union([c.circle(500, 520, 300), c.circle(330, 420, 170), c.circle(690, 400, 180), c.circle(620, 690, 170),
              c.circle(360, 680, 150), c.circle(520, 300, 170)], 40)
guides = [[(220, 520), (380, 470), (560, 600), (800, 520)], [(470, 210), (430, 360), (560, 420), (520, 560)]]
orb = c.labyrinth(mass, spacing=64, guides=guides, wiggle=1.0, seed=7, outline=9)
orb = c.ink(c.fit(c.clean(orb, 300), (262, 262, 762, 762)), 3)
art = Image.fromarray((c.alpha(orb) * 255).astype(np.uint8)).resize((1024, 1024), Image.LANCZOS)

tile = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
mask = Image.new("L", (1024, 1024), 0)
ImageDraw.Draw(mask).rounded_rectangle((100, 100, 924, 924), radius=185, fill=255)
tile.paste((0, 0, 0, 255), (0, 0), mask)
rim = Image.new("L", (1024, 1024), 0)
ImageDraw.Draw(rim).rounded_rectangle((100, 100, 924, 924), radius=185, outline=60, width=3)
tile.paste((255, 255, 255, 255), (0, 0), rim)
tile.paste((244, 244, 246, 255), (0, 0), art)
os.makedirs(OUT, exist_ok=True)
tile.save(os.path.join(OUT, "icon.png"))

iconset = tempfile.mkdtemp(suffix=".iconset")
for size in (16, 32, 128, 256, 512):
    for scale in (1, 2):
        px = size * scale
        tile.resize((px, px), Image.LANCZOS).save(os.path.join(iconset, f"icon_{size}x{size}{'@2x' if scale == 2 else ''}.png"))
subprocess.run(["iconutil", "-c", "icns", iconset, "-o", os.path.join(OUT, "icon.icns")], check=True)
print("icon written")
