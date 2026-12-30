"""Draw the app's code-native navigation icons as local PNG assets."""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1] / 'miniprogram' / 'assets'
ROOT.mkdir(parents=True, exist_ok=True)
S = 4

for name in ('store', 'bag', 'orders'):
    for selected, color in ((False, '#788074'), (True, '#215b3d')):
        image = Image.new('RGBA', (48*S, 48*S), (0, 0, 0, 0))
        draw = ImageDraw.Draw(image)
        def line(points):
            draw.line([(int(x*S), int(y*S)) for x, y in points], fill=color, width=2*S, joint='curve')
        def rectangle(box, radius=3):
            draw.rounded_rectangle(tuple(int(v*S) for v in box), radius=radius*S, outline=color, width=2*S)
        if name == 'store':
            line([(8,20),(12,9),(36,9),(40,20)])
            line([(8,20),(40,20)])
            rectangle((11,20,37,40), 1)
            rectangle((21,28,29,40), 1)
            line([(19,10),(17,20)])
            line([(29,10),(31,20)])
        elif name == 'bag':
            rectangle((10,16,38,41), 4)
            draw.arc((17*S,6*S,31*S,26*S), 180, 360, fill=color, width=2*S)
            line([(17,16),(17,21)])
            line([(31,16),(31,21)])
            line([(19,29),(23,33),(30,26)])
        else:
            rectangle((12,7,36,41), 3)
            rectangle((19,5,29,12), 2)
            line([(18,21),(30,21)])
            line([(18,28),(30,28)])
            line([(18,35),(26,35)])
        suffix = '-active' if selected else ''
        image.resize((48,48), Image.Resampling.LANCZOS).save(ROOT / f'tab-{name}{suffix}.png')
