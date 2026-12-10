/*
 * Course counter: counts skiers coming down the middle section, per lane.
 *
 * Pure logic, no DOM: the page and the offline Node check both feed it
 * grayscale frames of the box around the course quad, rotated upright
 * (downhill = image bottom) and scaled to the working size.
 *
 * Idea (our own version of the idea in the course analysis app used by the
 * team; no code of that app is used):
 *  - the middle section is a quad that is narrow at the top (far away) and
 *    wide at the bottom; it is split into lanes by lines from top to bottom
 *  - background = slowly updated average; "moving" = differs from it
 *  - moving pixels are grouped into blobs; blobs are linked into tracks
 *  - a track that crosses the bottom line counts once, in the lane where it
 *    crosses
 *  - pass speed = depth covered (quad height = 1) / time. A run is about
 *    0.06-0.12 per second; side-slipping and course inspection are slower.
 *    Slow passes are reported as "slow", not dropped, so a person can check.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CourseCounter = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULTS = {
    bgTau: 3.0,        // s, background follows the scene (light, fog)
    bgTauFg: 40.0,     // s, a person standing still is absorbed this slowly
    minThr: 12,        // gray levels, minimum "moved" difference
    noiseK: 4.0,       // threshold = max(minThr, noiseK * robust noise)
    castShadows: true, // floodlights: a pixel only a bit darker is a shadow on the snow, not a person ...
    shadowRatio: 0.7,  // ... darker pixels count only below this fraction of the background (as in detector.js)
    minArea: 6,        // px (working size), smaller blobs are ignored ...
    minAreaK: 0.1,     // ... and blobs smaller than (this x lane width)^2 there (a skier is about half a lane tall)
    gap: 3,            // px, moving pixels this close belong to one blob (a skier splits on the bumps)
    maxFg: 0.3,        // more of the quad moving than this = light change / camera bumped
    below: 0.12,       // the quad is watched this much (of its height) below the bottom line
    maxMiss: 1.5,      // s, a track not seen this long is dropped ...
    revive: 3.0,       // s, ... but a new blob just below where it went continues it
    minSeen: 4,        // observations before a track may count
    minSpan: 0.05,     // depth covered before a crossing counts at all
    runMin: 0.05,      // pass speed (quad heights per second) of a run ...
    runMax: 0.6,
    sureSpan: 0.3,     // ... over at least this much of the depth; less = "unsure"
    mergeSec: 1.5,     // s, crossings this close in time and place are one skier (split blob, shadow) ...
    mergeX: 0.9,       // ... within this much of a lane width at the bottom line (12/9: best match; two skiers a lane apart stay two)
    laneBy: 'path'     // 'path' = the lane the skier was in most of the way down, 'cross' = where the bottom line was crossed
  };

  // top: { y, xs: [left, inner..., right] }, bottom: same, working px
  function CourseCounter(o) {
    var c = {}, k;
    for (k in DEFAULTS) c[k] = DEFAULTS[k];
    for (k in o) c[k] = o[k];
    if (!o.top || !o.bottom || o.top.xs.length !== o.bottom.xs.length || o.top.xs.length < 2) throw new Error('course: top and bottom need the same number of lines');
    if (!(o.bottom.y > o.top.y + 4)) throw new Error('course: the bottom line must be below the top line');
    this.c = c; this.W = o.width; this.H = o.height;
    this.lanes = o.top.xs.length - 1;
    this.y0 = o.top.y; this.y1 = o.bottom.y; this.depthPx = this.y1 - this.y0;
    this.topXs = o.top.xs.slice(); this.botXs = o.bottom.xs.slice();
    var yEnd = Math.min(this.H - 1, Math.round(this.y1 + c.below * this.depthPx));
    // per row: inside range [xl, xr)
    var xl = new Int16Array(this.H), xr = new Int16Array(this.H), area = 0;
    for (var y = 0; y < this.H; y++) {
      if (y < Math.round(this.y0) || y > yEnd) continue;
      var a = Math.max(0, Math.round(this.xAt(0, y))), b = Math.min(this.W, Math.round(this.xAt(this.lanes, y)));
      if (b > a) { xl[y] = a; xr[y] = b; area += b - a; }
    }
    this.xl = xl; this.xr = xr; this.area = area;
    this.bg = null; this.vr = null; this.lastT = null; this.tracks = []; this.nextId = 1;
    this.fg = new Uint8Array(this.W * this.H); this.lab = new Int32Array(this.W * this.H);
    this.stack = new Int32Array(this.W * this.H);
    this.events = []; this.pending = [];
  }

  // x of boundary line i at row y (lines are straight from top to bottom; extended below)
  CourseCounter.prototype.xAt = function (i, y) {
    var d = (y - this.y0) / this.depthPx;
    return this.topXs[i] + (this.botXs[i] - this.topXs[i]) * d;
  };
  CourseCounter.prototype.depth = function (y) { return (y - this.y0) / this.depthPx; };
  CourseCounter.prototype.laneAt = function (x, y) {
    for (var i = 0; i < this.lanes; i++) if (x < this.xAt(i + 1, y)) return i;
    return this.lanes - 1;
  };

  CourseCounter.prototype.reset = function () { this.bg = null; this.vr = null; this.tracks = []; this.lost = []; this.lastT = null; }; // held passes stay; the next push gives them out

  // gray: Uint8Array W*H, t: seconds. Returns the passes counted in this frame.
  CourseCounter.prototype.push = function (gray, t) {
    var c = this.c, W = this.W, H = this.H, out = [];
    if (!this.bg || this.lastT === null || t <= this.lastT || t - this.lastT > 5) {
      if (this.pending.length) this.release(Infinity, out);
      this.bg = new Float32Array(gray.length); this.vr = new Float32Array(gray.length).fill(4);
      for (var i0 = 0; i0 < gray.length; i0++) this.bg[i0] = gray[i0];
      this.tracks = []; this.lost = []; this.lastT = t;
      return out;
    }
    var dt = t - this.lastT; this.lastT = t;
    var bg = this.bg, vr = this.vr, fg = this.fg, xl = this.xl, xr = this.xr, y, x, i;
    // each pixel has its own noise level (flickering spots need a bigger difference)
    var aBg = 1 - Math.exp(-dt / c.bgTau), aFg = 1 - Math.exp(-dt / c.bgTauFg), nFg = 0;
    var k2 = c.noiseK * c.noiseK, m2 = c.minThr * c.minThr, sh = c.castShadows;
    fg.fill(0);
    for (y = 0; y < H; y++) for (x = xl[y]; x < xr[y]; x++) {
      i = y * W + x;
      var d = gray[i] - bg[i], d2 = d * d;
      if (d2 > m2 && d2 > k2 * vr[i] && (d > 0 || !sh || gray[i] < c.shadowRatio * bg[i])) { fg[i] = 1; nFg++; bg[i] += aFg * d; }
      else { bg[i] += aBg * d; vr[i] += aBg * (d2 - vr[i]); }
    }
    if (nFg > c.maxFg * this.area) { // light changed or camera bumped: start again
      for (i = 0; i < gray.length; i++) bg[i] = gray[i];
      this.tracks = []; this.lost = [];
      return this.release(t, out);
    }
    var blobs = this.blobs();
    this.link(blobs, t, dt, out);
    return this.release(t, out);
  };

  // connected groups of moving pixels; 8-neighbours plus a 1 px gap, so one skier stays one blob
  CourseCounter.prototype.blobs = function () {
    var W = this.W, H = this.H, fg = this.fg, lab = this.lab, st = this.stack, res = [], G = this.c.gap;
    lab.fill(0);
    var id = 0;
    for (var y = 0; y < H; y++) for (var x = this.xl[y]; x < this.xr[y]; x++) {
      var s = y * W + x;
      if (!fg[s] || lab[s]) continue;
      id++; var sp = 0; st[sp++] = s; lab[s] = id;
      var n = 0, sx = 0, x0 = x, x1 = x, y0 = y, y1 = y;
      while (sp) {
        var p = st[--sp], py = (p / W) | 0, px = p - py * W;
        n++; sx += px;
        if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (var dy = -G; dy <= G; dy++) {
          var qy = py + dy; if (qy < 0 || qy >= H) continue;
          for (var dx = -G; dx <= G; dx++) {
            var qx = px + dx; if (qx < 0 || qx >= W) continue;
            var q = qy * W + qx;
            if (fg[q] && !lab[q]) { lab[q] = id; st[sp++] = q; }
          }
        }
      }
      var lw = (this.xAt(this.lanes, y1) - this.xAt(0, y1)) / this.lanes, need = Math.max(this.c.minArea, this.c.minAreaK * this.c.minAreaK * lw * lw);
      if (n >= need) res.push({ x: sx / n, y: y1, top: y0, h: y1 - y0 + 1, w: x1 - x0 + 1, n: n });
    }
    return res;
  };

  // link blobs to tracks (nearest to the predicted place), count bottom-line crossings
  CourseCounter.prototype.link = function (blobs, t, dt, out) {
    var c = this.c, tr = this.tracks, used = new Array(blobs.length), self = this;
    var pairs = [];
    tr.forEach(function (k, ti) {
      var px = k.x + k.vx * (t - k.t), py = k.y + k.vy * (t - k.t);
      blobs.forEach(function (b, bi) {
        var gate = Math.max(5, 0.8 * Math.max(b.h, k.h)) + 0.5 * Math.hypot(k.vx, k.vy) * (t - k.t);
        var d = Math.hypot(b.x - px, (b.y - py) * (b.y < py ? 2 : 1)); // going back up is unlikely
        if (d < gate) pairs.push({ d: d, ti: ti, bi: bi });
      });
    });
    pairs.sort(function (a, b) { return a.d - b.d; });
    var tUsed = new Array(tr.length);
    pairs.forEach(function (p) {
      if (tUsed[p.ti] || used[p.bi]) return;
      tUsed[p.ti] = used[p.bi] = true;
      var k = tr[p.ti], b = blobs[p.bi], kdt = t - k.t;
      if (kdt > 0) {
        var a = Math.min(1, kdt / 0.5); // velocity smoothed over about half a second
        k.vx += a * ((b.x - k.x) / kdt - k.vx); k.vy += a * ((b.y - k.y) / kdt - k.vy);
      }
      var before = k.y;
      k.x = b.x; k.y = b.y; k.h = b.h; k.t = t; k.seen++; self.vote(k);
      if (!k.counted && before < self.y1 && b.y >= self.y1) self.cross(k, t, out);
    });
    var lost = this.lost;
    blobs.forEach(function (b, bi) {
      if (used[bi]) return;
      // a skier hidden behind a bump for a moment: continue the track that went there
      var best = -1, bd = Infinity;
      lost.forEach(function (k, li) {
        var g = t - k.t, px = k.x + k.vx * g, py = k.y + Math.max(0, k.vy) * g;
        var d = Math.hypot(b.x - px, b.y - py);
        if (b.y > k.y - 0.5 * k.h && d < Math.max(8, 1.5 * Math.max(b.h, k.h)) && d < bd) { bd = d; best = li; }
      });
      if (best >= 0) {
        var k = lost.splice(best, 1)[0], before = k.y;
        k.x = b.x; k.y = b.y; k.h = b.h; k.t = t; k.seen++; self.vote(k); tr.push(k);
        if (!k.counted && before < self.y1 && b.y >= self.y1) self.cross(k, t, out);
        return;
      }
      var nk = { id: self.nextId++, x: b.x, y: b.y, h: b.h, vx: 0, vy: 0, t: t, t0: t, d0: Math.max(0, self.depth(b.y)), seen: 1, counted: false, votes: [] };
      self.vote(nk); tr.push(nk);
    });
    this.tracks = tr.filter(function (k) {
      if (t - k.t <= c.maxMiss) return true;
      if (k.seen >= c.minSeen && !k.counted) lost.push(k);
      return false;
    });
    this.lost = lost.filter(function (k) { return t - k.t <= c.maxMiss + c.revive; });
  };

  // which lane the skier is in, counted along the way (time-weighted would favour slow parts; per frame is enough)
  CourseCounter.prototype.vote = function (k) {
    var d = this.depth(k.y);
    if (d < 0 || d > 1) return;
    var l = this.laneAt(k.x, k.y);
    k.votes[l] = (k.votes[l] || 0) + 1;
  };
  CourseCounter.prototype.cross = function (k, t, out) {
    var c = this.c;
    k.counted = true;
    if (k.seen < c.minSeen) return;
    var span = 1 - Math.min(1, k.d0), dur = t - k.t0;
    if (span < c.minSpan || dur <= 0) return;
    var speed = span / dur, kind;
    if (speed >= c.runMin && speed <= c.runMax) kind = span >= c.sureSpan ? 'run' : 'unsure';
    else kind = 'slow';
    var crossLane = this.laneAt(k.x, this.y1), lane = crossLane;
    if (c.laneBy === 'path') { var best = -1; k.votes.forEach(function (v, i) { if (v > best) { best = v; lane = i; } }); }
    var ev = { t: t, lane: lane, crossLane: crossLane, kind: kind, span: span, dur: dur, speed: speed, x: k.x, h: k.h, track: k.id };
    var laneW = (this.botXs[this.lanes] - this.botXs[0]) / this.lanes, rank = { run: 2, unsure: 1, slow: 0 };
    for (var i = 0; i < this.pending.length; i++) {
      var p = this.pending[i];
      if (t - p.t <= c.mergeSec && Math.abs(p.x - ev.x) < c.mergeX * laneW) {
        // one skier seen twice: keep the better view (a run over a partial one, then the longer one)
        if (rank[ev.kind] > rank[p.kind] || (rank[ev.kind] === rank[p.kind] && ev.span > p.span)) this.pending[i] = ev;
        return;
      }
    }
    this.pending.push(ev);
  };
  // crossings are given out mergeSec later, after the chance to merge them
  CourseCounter.prototype.release = function (t, out) {
    var c = this.c, keep = [], self = this;
    this.pending.forEach(function (p) { if (t === Infinity || t - p.t > c.mergeSec) { out.push(p); self.events.push(p); } else keep.push(p); });
    this.pending = keep;
    return out;
  };
  // the end of a recording: give out what is still held
  CourseCounter.prototype.flush = function () { return this.release(Infinity, []); };

  // tracks drawn on the live picture: [{x, y, counted}]
  CourseCounter.prototype.live = function () {
    return this.tracks.map(function (k) { return { x: k.x, y: k.y, counted: k.counted }; });
  };

  // Where to cut the working picture from the upright frame (U = {w, h}, full size):
  // the box around the quad, the part watched below the bottom line included,
  // scaled to at most maxW x maxH. Returns the box, the scale and the lines in working px.
  CourseCounter.layout = function (top, bottom, U, maxW, maxH) {
    maxW = maxW || 320; maxH = maxH || 480;
    var n = top.xs.length - 1, dpx = bottom.y - top.y;
    var yEnd = Math.min(U.h, bottom.y + DEFAULTS.below * dpx + 4);
    var ext = function (i) { return top.xs[i] + (bottom.xs[i] - top.xs[i]) * (yEnd - top.y) / dpx; };
    var xs = top.xs.concat(bottom.xs, [ext(0), ext(n)]);
    var x0 = Math.max(0, Math.floor(Math.min.apply(null, xs) - 4)), x1 = Math.min(U.w, Math.ceil(Math.max.apply(null, xs) + 4));
    var y0 = Math.max(0, Math.floor(top.y - 4)), y1 = Math.ceil(yEnd);
    var s = Math.min(1, maxW / (x1 - x0), maxH / (y1 - y0));
    var W = Math.max(8, Math.round((x1 - x0) * s)) & ~1, H = Math.max(8, Math.round((y1 - y0) * s)) & ~1;
    var tx = function (x) { return (x - x0) * s; }, ty = function (y) { return (y - y0) * s; };
    return { box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, s: s, W: W, H: H,
      top: { y: ty(top.y), xs: top.xs.map(tx) }, bottom: { y: ty(bottom.y), xs: bottom.xs.map(tx) } };
  };

  CourseCounter.DEFAULTS = DEFAULTS;
  return CourseCounter;
}));
