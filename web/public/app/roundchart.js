// The chart for an Up or Down round. The whole width is the round, start to close, so how
// far the line has travelled is how much time is gone. The line is the settlement price, one
// point a second, with the price to beat drawn across it: green and filled above the line it
// has to beat, red below. A dot marks now. Everything eases between frames, so a new price
// glides to its place instead of jumping.

const RISE = "#2fd67b", FALL = "#ff5c5c";
const FONT = `"Manrope", ui-sans-serif, system-ui, sans-serif`;
const FOOT = 26, TOP = 16;
const LEAD = 0.12;

const rgba = (hex, alpha) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`; };

/// "$59,000.00" as "$59,000", for a scale whose steps are whole dollars.
const whole = (text) => (text.endsWith(".00") ? text.slice(0, -3) : text);

/// The round step (1, 2, 2.5 or 5 times a power of ten) that puts about `lines` of them across `span`.
function niceStep(span, lines) {
  const raw = span / lines, power = 10 ** Math.floor(Math.log10(raw)), unit = raw / power;
  return (unit > 5 ? 10 : unit > 2.5 ? 5 : unit > 2 ? 2.5 : unit > 1 ? 2 : 1) * power;
}

/// `read()` is asked every frame for what to draw:
///   { start, end, target, now, exact: [{t,v}], rough: [{t,v}], settled, finalAverage }
/// `rough` is the part of the round from before the page was open, drawn fainter.
export function createRoundChart(host, { read, format }) {
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block;cursor:crosshair";
  host.appendChild(canvas);
  const ctx = canvas.getContext("2d");
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let width = 0, height = 0, frame = 0, last = performance.now(), dead = false;
  let lo = null, hi = null, shown = null, hover = null;

  const resize = () => {
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    width = host.clientWidth; height = host.clientHeight;
    canvas.width = Math.max(1, Math.round(width * ratio)); canvas.height = Math.max(1, Math.round(height * ratio));
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  resize();

  canvas.addEventListener("pointermove", (event) => { const box = canvas.getBoundingClientRect(); hover = { x: event.clientX - box.left, y: event.clientY - box.top }; });
  canvas.addEventListener("pointerleave", () => { hover = null; });

  /// A curve through every point that never swings past one (monotone cubic): prices a second
  /// apart join as one flowing line, and no bend shows a price that wasn't there.
  function trace(points) {
    const n = points.length;
    if (!n) return;
    ctx.moveTo(points[0].x, points[0].y);
    if (n === 2) { ctx.lineTo(points[1].x, points[1].y); return; }
    const slope = [], tangent = new Array(n);
    for (let i = 0; i < n - 1; i += 1) slope.push((points[i + 1].y - points[i].y) / Math.max(1e-6, points[i + 1].x - points[i].x));
    tangent[0] = slope[0]; tangent[n - 1] = slope[n - 2];
    for (let i = 1; i < n - 1; i += 1) tangent[i] = slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2;
    for (let i = 0; i < n - 1; i += 1) {
      if (slope[i] === 0) { tangent[i] = 0; tangent[i + 1] = 0; continue; }
      const a = tangent[i] / slope[i], b = tangent[i + 1] / slope[i], reach = a * a + b * b;
      if (reach > 9) { const scale = 3 / Math.sqrt(reach); tangent[i] = scale * a * slope[i]; tangent[i + 1] = scale * b * slope[i]; }
    }
    for (let i = 0; i < n - 1; i += 1) {
      const dx = (points[i + 1].x - points[i].x) / 3;
      ctx.bezierCurveTo(points[i].x + dx, points[i].y + tangent[i] * dx, points[i + 1].x - dx, points[i + 1].y - tangent[i + 1] * dx, points[i + 1].x, points[i + 1].y);
    }
  }

  function pill(text, x, y, { fill, color = "#000", align = "left", bold = true }) {
    ctx.font = `${bold ? 700 : 600} 11px ${FONT}`;
    const w = Math.ceil(ctx.measureText(text).width) + 12, h = 20;
    const left = align === "right" ? x - w : align === "center" ? x - w / 2 : x;
    ctx.fillStyle = fill;
    ctx.beginPath(); ctx.roundRect(left, y - h / 2, w, h, 5); ctx.fill();
    ctx.fillStyle = color; ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText(text, left + 6, y + 0.5);
    return w;
  }

  function draw(time) {
    if (dead) return;
    frame = requestAnimationFrame(draw);
    const dt = Math.min(100, time - last); last = time;
    const data = read();
    ctx.clearRect(0, 0, width, height);
    if (!data || !(data.end > data.start) || width < 40 || height < 40) return;
    const { start, end, target } = data;
    const from = start - (end - start) * LEAD;
    // The scale is as wide as the widest price it has to show.
    ctx.font = `700 11px ${FONT}`;
    const AXIS = Math.ceil(ctx.measureText(format(target ?? data.exact.at(-1)?.v ?? 0)).width) + 26;
    const plotW = width - AXIS, plotH = height - FOOT - TOP;
    const X = (t) => ((t - from) / (end - from)) * plotW;
    const exact = data.exact.filter((p) => p.t >= from && p.t <= end + 1);
    const firstExact = exact[0]?.t ?? Infinity;
    const rough = data.rough.filter((p) => p.t >= from && p.t < firstExact - 0.5);
    const live = exact.at(-1)?.v ?? null;

    // The value at the dot eases to the latest price; with nothing live yet there is no dot.
    if (live == null) shown = null;
    else shown = shown == null || calm ? live : shown + (live - shown) * (1 - Math.exp(-dt / 140));
    const now = Math.min(end, Math.max(from, data.now));

    // The scale holds the line and the price to beat with room around them, and eases as they move.
    const values = [...rough.map((p) => p.v), ...exact.map((p) => p.v)];
    if (target != null) values.push(target);
    if (!values.length) return;
    let min = Math.min(...values), max = Math.max(...values);
    const least = (target ?? values[0]) * 0.0005;
    if (max - min < least) { const mid = (max + min) / 2; min = mid - least / 2; max = mid + least / 2; }
    const pad = (max - min) * 0.22;
    min -= pad; max += pad;
    const ease = calm ? 1 : 1 - Math.exp(-dt / 260);
    lo = lo == null ? min : lo + (min - lo) * ease;
    hi = hi == null ? max : hi + (max - hi) * ease;
    const Y = (v) => TOP + (1 - (v - lo) / (hi - lo)) * plotH;

    // Grid and its numbers: a line about every 40 pixels, so the scale reads all the way down.
    const step = niceStep(hi - lo, Math.max(4, Math.round(plotH / 40)));
    ctx.font = `600 11px ${FONT}`; ctx.textBaseline = "middle"; ctx.textAlign = "left";
    // A number that would sit under one of the two tags on the scale is left out.
    const tags = [target, shown].filter((v) => v != null).map(Y);
    for (let v = Math.ceil(lo / step) * step; v < hi; v += step) {
      const y = Math.round(Y(v)) + 0.5;
      ctx.strokeStyle = "rgba(255,255,255,0.045)"; ctx.lineWidth = 1; ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke();
      if (tags.some((tag) => Math.abs(tag - y) < 15)) continue;
      ctx.fillStyle = "rgba(255,255,255,0.34)";
      ctx.fillText(step >= 1 ? whole(format(v)) : format(v), plotW + 10, y);
    }

    // Time along the bottom: where the round starts, each minute, where it closes.
    const clockText = (t, seconds = false) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) }).replace(/\s?[AP]M$/i, "");
    ctx.textBaseline = "middle"; ctx.fillStyle = "rgba(255,255,255,0.34)";
    const minutes = (end - start) / 60, every = minutes > 8 ? 5 : 1;
    // The start and the close are always named; a minute between them is, where there is room.
    const narrow = plotW < 460;
    const startText = narrow ? clockText(start) : `Start ${clockText(start)}`, closeText = narrow ? clockText(end) : `Close ${clockText(end)}`;
    const startRight = X(start) + 6 + ctx.measureText(startText).width, closeLeft = X(end) - 6 - ctx.measureText(closeText).width;
    ctx.textAlign = "left"; ctx.fillText(startText, X(start) + 6, height - FOOT / 2);
    ctx.textAlign = "right"; ctx.fillText(closeText, X(end) - 6, height - FOOT / 2);
    ctx.textAlign = "center";
    for (let m = every; m < minutes; m += every) {
      const text = clockText(start + m * 60), x = X(start + m * 60), half = ctx.measureText(text).width / 2;
      if (x - half > startRight + 10 && x + half < closeLeft - 10) ctx.fillText(text, x, height - FOOT / 2);
    }
    { const x = Math.round(X(start)) + 0.5; ctx.strokeStyle = "rgba(255,255,255,0.12)"; ctx.setLineDash([2, 4]); ctx.beginPath(); ctx.moveTo(x, TOP); ctx.lineTo(x, TOP + plotH); ctx.stroke(); ctx.setLineDash([]); }
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.beginPath(); ctx.moveTo(plotW + 0.5, 0); ctx.lineTo(plotW + 0.5, height - FOOT); ctx.stroke();

    // The final minute, set apart: the round is decided by the average price inside it.
    const finalX = X(end - 60);
    ctx.fillStyle = "rgba(255,255,255,0.035)";
    ctx.fillRect(finalX, TOP, plotW - finalX, plotH);
    ctx.strokeStyle = "rgba(255,255,255,0.14)"; ctx.setLineDash([2, 4]);
    ctx.beginPath(); ctx.moveTo(Math.round(finalX) + 0.5, TOP); ctx.lineTo(Math.round(finalX) + 0.5, TOP + plotH); ctx.stroke(); ctx.setLineDash([]);
    ctx.font = `600 10px ${FONT}`; ctx.fillStyle = "rgba(255,255,255,0.42)"; ctx.textBaseline = "top";
    const bandLabel = plotW - finalX > 120 ? "Final minute decides" : "Final min";
    ctx.textAlign = "center"; ctx.fillText(bandLabel, (finalX + plotW) / 2, TOP + 5);

    const above = target == null || shown == null ? true : shown >= target;
    const tone = above ? RISE : FALL;
    const yTarget = target == null ? null : Y(target);

    // The line: what came before the page was open, then what was heard, then the dot.
    const roughPx = rough.map((p) => ({ x: X(p.t), y: Y(p.v) }));
    const exactPx = exact.map((p) => ({ x: X(p.t), y: Y(p.v) }));
    const head = shown == null ? null : { x: X(now), y: Y(shown) };
    if (head && exactPx.length) {
      // The last heard point glides with the dot, so the line never kinks behind it.
      while (exactPx.length > 1 && exactPx.at(-1).x >= head.x - 0.5) exactPx.pop();
      exactPx.push(head);
    }
    const all = [...roughPx, ...exactPx];

    ctx.save();
    ctx.beginPath(); ctx.rect(0, TOP - 6, plotW, plotH + 12); ctx.clip();
    if (all.length > 1 && yTarget != null) {
      // Filled between the line and the price to beat: green where it is winning for Up, red where not.
      for (const [color, top, bottom] of [[RISE, TOP - 6, yTarget], [FALL, yTarget, TOP + plotH + 6]]) {
        ctx.save();
        ctx.beginPath(); ctx.rect(0, top, plotW, Math.max(0, bottom - top)); ctx.clip();
        ctx.beginPath(); trace(all); ctx.lineTo(all.at(-1).x, yTarget); ctx.lineTo(all[0].x, yTarget); ctx.closePath();
        const shade = ctx.createLinearGradient(0, color === RISE ? TOP : yTarget, 0, color === RISE ? yTarget : TOP + plotH);
        shade.addColorStop(color === RISE ? 0 : 1, rgba(color, 0.26)); shade.addColorStop(color === RISE ? 1 : 0, rgba(color, 0.04));
        ctx.fillStyle = shade; ctx.fill();
        ctx.restore();
      }
    }
    // One curve, stroked in parts: fainter up to the first price that was heard, and in the
    // colour of whichever side of the line it is on. The fill above follows the same curve.
    const split = roughPx.length && exactPx.length ? exactPx[0].x : roughPx.length ? plotW : 0;
    const stroke = (left, right, alpha) => {
      if (all.length < 2 || right <= left) return;
      for (const [color, top, bottom] of yTarget == null ? [[tone, TOP - 6, TOP + plotH + 6]] : [[RISE, TOP - 6, yTarget], [FALL, yTarget, TOP + plotH + 6]]) {
        ctx.save();
        ctx.beginPath(); ctx.rect(left, top, right - left, Math.max(0, bottom - top)); ctx.clip();
        ctx.beginPath(); trace(all);
        ctx.strokeStyle = rgba(color, alpha); ctx.lineWidth = 2.25; ctx.lineJoin = "round"; ctx.lineCap = "round";
        ctx.stroke();
        ctx.restore();
      }
    };
    stroke(0, split, 0.4);
    stroke(split, plotW, 1);
    ctx.restore();

    // The price to beat, across the whole round.
    if (yTarget != null) {
      ctx.strokeStyle = "rgba(255,255,255,0.5)"; ctx.lineWidth = 1; ctx.setLineDash([5, 5]);
      ctx.beginPath(); ctx.moveTo(0, Math.round(yTarget) + 0.5); ctx.lineTo(plotW, Math.round(yTarget) + 0.5); ctx.stroke();
      ctx.setLineDash([]);
      // The label keeps to the side of the round the line isn't on.
      const side = X(now) < plotW * 0.55;
      pill("Price to beat", side ? plotW - 8 : 8, yTarget, { fill: "rgba(255,255,255,0.92)", color: "#000", align: side ? "right" : "left" });
      pill(format(target), plotW + 4, yTarget, { fill: "rgba(255,255,255,0.92)", color: "#000" });
    }

    // Inside the final minute: the average so far, which is the number the round settles on.
    if (data.finalAverage != null && target != null) {
      const wins = data.finalAverage >= target, y = Math.round(Y(data.finalAverage)) + 0.5;
      ctx.strokeStyle = wins ? RISE : FALL; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(finalX, y); ctx.lineTo(plotW, y); ctx.stroke();
      pill("avg", finalX + 4, y + (wins ? -12 : 12), { fill: wins ? RISE : FALL, color: "#04160b" });
    }

    if (head) {
      // From the dot to the close, level: where the round ends if nothing moves.
      if (!data.settled && head.x < plotW - 2) {
        ctx.strokeStyle = rgba(tone, 0.35); ctx.lineWidth = 1; ctx.setLineDash([2, 4]);
        ctx.beginPath(); ctx.moveTo(head.x + 8, head.y); ctx.lineTo(plotW, head.y); ctx.stroke(); ctx.setLineDash([]);
      }
      if (!calm && !data.settled) {
        const phase = (time % 1600) / 1600;
        ctx.beginPath(); ctx.arc(head.x, head.y, 5 + phase * 13, 0, Math.PI * 2);
        ctx.fillStyle = rgba(tone, 0.32 * (1 - phase)); ctx.fill();
      }
      ctx.beginPath(); ctx.arc(head.x, head.y, 7, 0, Math.PI * 2); ctx.fillStyle = rgba(tone, 0.25); ctx.fill();
      ctx.beginPath(); ctx.arc(head.x, head.y, 4.5, 0, Math.PI * 2); ctx.fillStyle = tone; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = "#0a0a0a"; ctx.stroke();
      // The price at the dot, on the scale; it steps aside when it would sit on the price to beat's tag.
      let tagY = head.y;
      if (yTarget != null && Math.abs(tagY - yTarget) < 22) tagY = yTarget + (tagY >= yTarget ? 22 : -22);
      pill(format(shown), plotW + 4, tagY, { fill: tone, color: "#04160b" });
    }

    // Under the pointer: the price at that second and how far it was from the line.
    if (hover && hover.x >= 0 && hover.x <= plotW && all.length > 1) {
      const t = from + (hover.x / plotW) * (end - from);
      const series = [...rough.map((p) => ({ ...p, rough: true })), ...exact];
      let near = null;
      for (const p of series) if (!near || Math.abs(p.t - t) < Math.abs(near.t - t)) near = p;
      if (near && Math.abs(near.t - t) < Math.max(20, (end - from) * 0.05)) {
        const x = X(near.t), y = Y(near.v);
        ctx.strokeStyle = "rgba(255,255,255,0.28)"; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
        ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, TOP); ctx.lineTo(Math.round(x) + 0.5, TOP + plotH); ctx.stroke(); ctx.setLineDash([]);
        ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fillStyle = "#fff"; ctx.fill();
        const gap = target == null ? "" : `  ${near.v >= target ? "+" : "−"}${format(Math.abs(near.v - target))}`;
        const text = `${clockText(near.t, true)}  ${near.rough ? "≈ " : ""}${format(near.v)}${gap}`;
        ctx.font = `700 11px ${FONT}`;
        const w = ctx.measureText(text).width + 12;
        pill(text, Math.max(4, Math.min(plotW - w - 4, x + 10)), Math.max(TOP + 12, y - 20), { fill: "#1c1c1f", color: "#f4f4f5" });
      }
    }
  }
  frame = requestAnimationFrame(draw);

  return {
    /// A new round starts from its own scale instead of gliding in from the last one's.
    reset() { lo = hi = shown = null; },
    destroy() { dead = true; cancelAnimationFrame(frame); observer.disconnect(); canvas.remove(); },
  };
}
