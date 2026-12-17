"""Turing-pattern artwork for the Eternal Code app (carved-ink style)."""
import sys, os
sys.path.insert(0, os.path.expanduser("~/.claude/skills/carved-ink-style/scripts"))
from inkcarve import *
HERE = os.path.dirname(os.path.abspath(__file__))

# 1. An organic mass filled with flowing lines: the home screen's centrepiece.
c = Canvas(1024, 1024, res=1)
mass = union([c.circle(500, 520, 300), c.circle(330, 420, 170), c.circle(690, 400, 180), c.circle(620, 690, 170),
              c.circle(360, 680, 150), c.circle(520, 300, 170)], 40)
guides = [[(220, 520), (380, 470), (560, 600), (800, 520)], [(470, 210), (430, 360), (560, 420), (520, 560)]]
orb = c.labyrinth(mass, spacing=64, guides=guides, wiggle=1.0, seed=7, outline=9)
orb = c.ink(c.fit(c.clean(orb, 300), (112, 112, 912, 912)), 3)
c.save_svg(orb, os.path.join(HERE, "orb.svg"), ink="#ffffff", responsive=True)
c.preview(orb, os.path.join(HERE, "orb_check.png"))

# 2. A wide field that runs off every edge: backgrounds for empty states and the "subtle" and "bold" levels.
w = Canvas(2400, 800, res=1)
field = w.labyrinth(w.rect(-50, -50, 2450, 850), spacing=56, wiggle=1.2, seed=21, bleed=True)
field = w.ink(w.clean(field, 200), 3)
w.save_svg(field, os.path.join(HERE, "field.svg"), ink="#ffffff", responsive=True)
w.save_png(field, os.path.join(HERE, "field_check.png"), ink=(240, 240, 242), paper=(0, 0, 0))
print("ok")
