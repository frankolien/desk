"""Draws Desk's tab bar glyphs into App/Desk/Assets.xcassets.

Each glyph is plain filled geometry on a 28-unit grid, in two states: an outline for a resting
tab and a solid for the selected one. Needs shapely:  pip install shapely && python tools/tab-icons.py
"""
import json
import math
import os

from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union

Q = 24
ASSETS = os.path.join(os.path.dirname(__file__), "..", "App", "Desk", "Assets.xcassets")
LINE = 2.3


def stroke(points, w):
    return LineString(points).buffer(w / 2, quad_segs=Q, cap_style="round", join_style="round")


def rrect(x0, y0, x1, y1, r):
    return box(x0 + r, y0 + r, x1 - r, y1 - r).buffer(r, quad_segs=Q)


def circle(cx, cy, r):
    return Point(cx, cy).buffer(r, quad_segs=Q * 2)


def ring(shape, w):
    return shape.difference(shape.buffer(-w, quad_segs=Q, join_style="round"))


def soften(shape, r):
    return shape.buffer(-r, quad_segs=Q).buffer(2 * r, quad_segs=Q).buffer(-r, quad_segs=Q)


def home():
    """The Desk mark: a D with the rising line cut through it."""
    d = unary_union([rrect(4.5, 3.5, 20, 24.5, 2.8).intersection(box(0, 0, 13.6, 28)),
                     circle(13.5, 14, 10.5).intersection(box(13.5, 0, 28, 28))])
    rise = [(9.8, 18.2), (13.8, 13.0), (16.2, 15.8), (26.5, 4.6)]
    return unary_union([ring(d, LINE), stroke(rise, 2.2).intersection(d)]), d.difference(stroke(rise, 2.3))


def markets():
    """Three candles: hollow at rest, solid when selected."""
    candles = [  # x0, x1, body top, body bottom, wick top, wick bottom
        (2.0, 9.0, 12.2, 21.6, 8.4, 25.4),
        (10.5, 17.5, 5.8, 16.6, 2.6, 20.2),
        (19.0, 26.0, 9.6, 19.0, 6.0, 22.8),
    ]
    outline, filled = [], []
    for x0, x1, top, bottom, wick_top, wick_bottom in candles:
        cx = (x0 + x1) / 2
        body = rrect(x0, top, x1, bottom, 2.2)
        wick = stroke([(cx, wick_top + 1.2), (cx, wick_bottom - 1.2)], 2.4)
        filled += [body, wick]
        outline += [ring(body, 2.0), wick.difference(body)]
    return unary_union(outline), unary_union(filled)


def signals():
    """A speech bubble carrying a live pulse: people, and what they are doing right now."""
    bubble = soften(unary_union([rrect(3, 3.5, 25, 20.8, 6.6), Polygon([(7.4, 17.5), (7.4, 25.4), (14.6, 19.6)])]), 0.9)
    pulse = [(8.4, 12.2), (11.2, 12.2), (13.0, 8.6), (15.6, 16.0), (17.2, 12.2), (19.8, 12.2)]
    return unary_union([ring(bubble, LINE), stroke(pulse, 2.0)]), bubble.difference(stroke(pulse, 2.2))


def search():
    """A heavy lens; solid, it keeps a glint on the glass."""
    lens = circle(12.2, 12.2, 8.9)
    handle = stroke([(19.2, 19.2), (24.2, 24.2)], 3.3)
    arc = [(12.2 + 4.7 * math.cos(math.radians(a)), 12.2 + 4.7 * math.sin(math.radians(a))) for a in range(184, 262, 4)]
    return unary_union([ring(lens, 2.6), handle]), unary_union([lens.difference(stroke(arc, 2.0)), handle])


def person():
    """Stands in on the Profile tab until there is a wallet, whose own face then takes its place."""
    head = circle(14, 9.0, 5.0)
    bust = soften(rrect(4.4, 16.6, 23.6, 34, 8.6).intersection(box(0, 0, 28, 25.2)), 1.2)
    return unary_union([ring(head, LINE), ring(bust, LINE)]), unary_union([head, bust])


def path(shape):
    polygons = [shape] if shape.geom_type == "Polygon" else list(shape.geoms)
    out = []
    for polygon in polygons:
        polygon = polygon.simplify(0.004)
        for line in [polygon.exterior, *polygon.interiors]:
            out.append("M" + "L".join(f"{x:.2f} {y:.2f}" for x, y in list(line.coords)[:-1]) + "Z")
    return "".join(out)


def write(name, shape):
    folder = os.path.join(ASSETS, f"{name}.imageset")
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, f"{name}.svg"), "w") as file:
        file.write('<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">'
                   f'<path fill="#000" fill-rule="evenodd" d="{path(shape)}"/></svg>\n')
    with open(os.path.join(folder, "Contents.json"), "w") as file:
        json.dump({"images": [{"filename": f"{name}.svg", "idiom": "universal"}],
                   "info": {"author": "xcode", "version": 1},
                   "properties": {"preserves-vector-representation": True, "template-rendering-intent": "template"}},
                  file, indent=2)
        file.write("\n")


GLYPHS = {"TabHome": home, "TabMarkets": markets, "TabSignals": signals, "TabSearch": search, "TabPerson": person}

if __name__ == "__main__":
    for name, draw in GLYPHS.items():
        outline, filled = draw()
        write(name, outline)
        write(name + "Fill", filled)
