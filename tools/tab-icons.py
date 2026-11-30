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


def curve(p0, p1, p2, n=24):
    """Points along a quadratic curve from p0 to p2, pulled toward p1."""
    return [((1 - t) ** 2 * p0[0] + 2 * t * (1 - t) * p1[0] + t * t * p2[0],
             (1 - t) ** 2 * p0[1] + 2 * t * (1 - t) * p1[1] + t * t * p2[1]) for t in (i / n for i in range(n + 1))]


def arc(cx, cy, rx, ry, start, end, tilt=0.0, step=3):
    """Points along an ellipse between two angles in degrees, the whole ellipse turned by tilt."""
    cos, sin = math.cos(math.radians(tilt)), math.sin(math.radians(tilt))
    out = []
    for a in range(start, end + 1, step):
        x, y = rx * math.cos(math.radians(a)), ry * math.sin(math.radians(a))
        out.append((cx + x * cos - y * sin, cy + x * sin + y * cos))
    return out


def horn(side):
    """One horn, sweeping out from the brow and up to a point. side is -1 for the left, 1 for the right."""
    outer = curve((-5.6, 14.6), (-14.2, 14.0), (-9.6, 2.6))
    inner = curve((-9.6, 2.6), (-8.6, 9.6), (-4.2, 9.6))
    return Polygon([(14 + side * x, y) for x, y in outer + inner])


def bull():
    """A bull's head, the market's own animal. Selected, it looks back at you."""
    horns = unary_union([horn(-1), horn(1)])
    face = soften(unary_union([Polygon([(7.8, 9.4), (20.2, 9.4), (17.6, 25.4), (10.4, 25.4)]),
                               rrect(9.6, 19.0, 18.4, 25.6, 3.0)]), 1.6)
    head = soften(unary_union([horns, face]), 0.45)
    eyes = unary_union([stroke([(10.0, 14.2), (12.1, 15.5)], 1.7), stroke([(18.0, 14.2), (15.9, 15.5)], 1.7)])
    nose = unary_union([circle(12.4, 22.3, 0.95), circle(15.6, 22.3, 0.95)])
    return unary_union([ring(head, LINE), horns.intersection(head)]), head.difference(unary_union([eyes, nose]))


def planet():
    """A ringed planet: a whole world of markets."""
    body = circle(14, 14, 7.4)
    front = stroke(arc(14, 14, 12.6, 4.0, 0, 180, tilt=-24), 2.2)
    back = stroke(arc(14, 14, 12.6, 4.0, 180, 360, tilt=-24), 2.2).difference(body.buffer(1.0))
    gap = front.buffer(1.1)
    return (unary_union([ring(body, LINE).difference(gap), front, back]),
            unary_union([body.difference(gap), front, back]))


def stall():
    """A market stall under a scalloped awning."""
    scallops = [circle(x, 11.2, 2.75) for x in (5.75, 11.25, 16.75, 22.25)]
    awning = soften(unary_union([Polygon([(6.0, 3.6), (22.0, 3.6), (25.0, 11.2), (3.0, 11.2)]), *scallops]), 0.5)
    shop = rrect(5.2, 9.0, 22.8, 25.2, 1.6)
    door = rrect(11.2, 17.6, 16.8, 30, 1.4)
    stripes = unary_union([stroke([(11.25, 5.0), (11.25, 12.0)], 1.5), stroke([(16.75, 5.0), (16.75, 12.0)], 1.5)])
    outline = unary_union([ring(awning, 2.0), ring(shop, LINE).difference(awning),
                           stroke([(11.25, 5.4), (11.25, 11.6)], 1.6), stroke([(16.75, 5.4), (16.75, 11.6)], 1.6)])
    filled = unary_union([awning.difference(stripes), shop.difference(awning.buffer(1.1)).difference(door)])
    return outline, filled


def bolt():
    """A bolt going out on the air: a move, live."""
    shape = soften(Polygon([(13.4, 3.0), (18.6, 3.0), (15.9, 11.4), (19.4, 11.4), (11.4, 25.0), (12.9, 16.0), (8.6, 16.0)]), 0.7)
    waves = unary_union([stroke(arc(14, 14, radius, radius, 180 - reach, 180 + reach, step=2), 1.8).union(
                         stroke(arc(14, 14, radius, radius, -reach, reach, step=2), 1.8)) for radius, reach in ((9.0, 22), (12.6, 30))])
    return unary_union([ring(shape, 1.8), waves]), unary_union([shape, waves])


def radar():
    """A radar scope: a bright wedge behind the sweep, and one blip."""
    scope = circle(14, 14, 11.2)
    wedge = Polygon([(14, 14), *arc(14, 14, 11.0, 11.0, -100, -40)])
    core = ring(circle(14, 14, 6.6), 1.5).difference(wedge.buffer(0.9))
    blip = circle(8.6, 18.6, 1.6)
    edges = unary_union([stroke([(14, 14), p], 1.3) for p in (arc(14, 14, 10.0, 10.0, -100, -100)[0], arc(14, 14, 10.0, 10.0, -40, -40)[0])])
    return (unary_union([ring(scope, LINE), core, wedge, blip]),
            scope.difference(unary_union([core, edges, blip.buffer(0.2)])))


def eye():
    """An eye with a spark for a pupil: watching the smart money."""
    lid = soften(circle(14, 22.5, 14.6).intersection(circle(14, 5.5, 14.6)), 0.9)
    spark = Polygon(curve((14, 8.9), (14.9, 13.1), (19.1, 14)) + curve((19.1, 14), (14.9, 14.9), (14, 19.1))
                    + curve((14, 19.1), (13.1, 14.9), (8.9, 14)) + curve((8.9, 14), (13.1, 13.1), (14, 8.9)))
    return unary_union([ring(lid, LINE), spark]), lid.difference(spark.buffer(0.15))


def search():
    """A heavy lens; solid, it keeps a glint on the glass."""
    lens = circle(12.2, 12.2, 8.9)
    handle = stroke([(19.2, 19.2), (24.2, 24.2)], 3.3)
    glint = [(12.2 + 4.7 * math.cos(math.radians(a)), 12.2 + 4.7 * math.sin(math.radians(a))) for a in range(184, 262, 4)]
    return unary_union([ring(lens, 2.6), handle]), unary_union([lens.difference(stroke(glint, 2.0)), handle])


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


# Every drawing that was tried for these two tabs. To swap one in, change the name below and run this file.
MARKETS = {"bull": bull, "planet": planet, "stall": stall}
SIGNALS = {"bolt": bolt, "radar": radar, "eye": eye}

GLYPHS = {"TabHome": home, "TabMarkets": MARKETS["bull"], "TabSignals": SIGNALS["bolt"],
          "TabSearch": search, "TabPerson": person}

if __name__ == "__main__":
    for name, draw in GLYPHS.items():
        outline, filled = draw()
        write(name, outline)
        write(name + "Fill", filled)
