/*
 * Landing detector for one landing zone, seen by a fixed camera below the course.
 *
 * Pure logic, no DOM: the page and the offline Node checker both feed it
 * grayscale frames of the same region of interest (ROI), already rotated
 * upright (downhill = image bottom) and scaled to the working size.
 *
 * Idea (see README.md):
 *  - background = slowly updated average of the ROI; "moving" = differs from it
 *  - moving pixels are grouped into blobs; blobs are linked into tracks
 *  - a skier track that is seen above the lip line (in the air) and then
 *    goes down onto the landing slope gives one landing
 *  - touchdown = the moment the downward image speed of the feet drops:
 *    in flight the feet fall towards the slope (fast in the image), after
 *    touchdown they only slide along it (slower). We fit "curve, then line"
 *    to the foot height over time and take the break.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LandingDetector = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULTS = {
    bgTau: 3.0,          // s, background follows the scene (light, fog)
    bgTauFg: 40.0,       // s, a person standing still is absorbed this slowly
    minThr: 14,          // gray levels, minimum "moved" difference
    noiseK: 4.0,         // threshold = max(minThr, noiseK * robust noise)
    minArea: 12,         // px (working size), smaller blobs are ignored
    maxArea: 0.25,       // fraction of the ROI, larger = light change, ignored
    gateBodies: 2.0,     // a track may jump at most this many body heights per frame
    lostSec: 0.35,       // a track that is not seen this long is closed
    minTrackSec: 0.4,
    minFitPts: 4,
    minAirBodies: 0.65,   // feet must rise at least this many body heights above the lip
    ankleFrac: 0.15,     // ankle = lowest moving pixel minus this fraction of the blob height (skis, shadow)
    maxTrackSec: 15,
    stillSec: 1.5,       // s without moving after which a track is dropped     // a track longer than this (worker, flag, snow) is closed and restarted
    analyseSec: 8,       // only the last seconds of a track are analysed (a skier crosses in < 4 s)
    shadowRatio: 0.7,    // darker pixels count as moving only below this fraction of the background
    castShadows: true,   // floodlights: ignore shadows and spray (false = daylight without shadows: white suits work better)
    coreTopPx: 10,       // the depth (how much darker than the snow) of this many darkest pixels = depth of the blob
    coreSeed: 0.85,      // pixels at least this fraction of that depth are surely the skier
    coreKeep: 0.65,      // pixels at least this fraction, in the same columns, also count (a cast shadow is paler)
    coreSide: 0.35,      // columns allowed beside the sure pixels, as a fraction of their larger extent
    coreLegs: 0.35,      // pale legs or boots right under the dark part: look this fraction of its height further down
    paleBlob: 0.7,       // a blob paler than this fraction of the darkest blob may be a shadow ...
    shadowWide: 1.1,     // ... if it is also a streak: wider than this many heights (a skier in a pale suit is taller)
    sprayNear: 1.0,      // a blob with no dark pixels this many heights or less from a dark one is its spray
    kinkKey: 'cy',       // fit the body centre (smooth in flight even when rotating), not the lowest pixel
    minKinkGain: 2.0,    // the touchdown fit must be this much better than one smooth curve
    apexSearchSec: 1.2,  // s before leaving the lip line to look for the flight apex
    mergeGap: 0.6,       // blobs closer than this many blob heights are one skier
    minStartArea: 20,    // px (working size) to start a new track
    minDropBelowLip: 6,
    preSec: 0.3,         // s of flight used for the touchdown fit
    postSec: 0.25,       // s of sliding used (perspective bends the path later)
    minSpeedRatio: 0.1,  // a skier slides on after touchdown; someone stepping off the deck stops
    maxSpeedRatio: 0.85, // image speed after / before touchdown must be below this  // px (working size) the feet must reach below the lip line
    warmupSec: 1.0       // no detections until the background has settled
  };

  function LandingDetector(opts) {
    this.o = Object.assign({}, DEFAULTS, opts || {});
    if (!(this.o.width > 0 && this.o.height > 0)) throw new Error('width/height required');
    if (!(this.o.lipY >= 0)) throw new Error('lipY (row of the lip line, working coords) required');
    this.w = this.o.width; this.h = this.o.height;
    this.n = this.w * this.h;
    this.bg = null;
    this.mask = new Uint8Array(this.n);
    this.labels = new Int32Array(this.n);
    this.depth = new Uint8Array(this.n); // % darker than the background, 0 = not darker
    this.laneTracks = null;
    this.nextId = 1;
    this.lastT = null;
    this.t0 = null;
    this.frames = 0;
  }

  // Returns an array of finished landing events (usually empty).
  LandingDetector.prototype.push = function (gray, t) {
    var o = this.o, n = this.n, i;
    if (gray.length !== n) throw new Error('frame size mismatch');
    if (this.bg === null) {
      this.bg = new Float32Array(n);
      for (i = 0; i < n; i++) this.bg[i] = gray[i];
      this.lastT = t; this.t0 = t; this.frames = 1;
      return [];
    }
    var dt = Math.min(Math.max(t - this.lastT, 1e-3), 0.5);
    this.lastT = t; this.frames++;

    // Global brightness shift (auto exposure, fog) and noise level, from a sample.
    var step = Math.max(1, Math.floor(n / 4000));
    var diffs = [];
    for (i = 0; i < n; i += step) diffs.push(gray[i] - this.bg[i]);
    diffs.sort(function (a, b) { return a - b; });
    var shift = diffs[diffs.length >> 1];
    var absd = diffs.map(function (d) { return Math.abs(d - shift); }).sort(function (a, b) { return a - b; });
    var noise = 1.4826 * absd[absd.length >> 1];
    var thr = Math.max(o.minThr, o.noiseK * noise);

    var mask = this.mask, bg = this.bg, depth = this.depth;
    var aBg = 1 - Math.exp(-dt / o.bgTau), aFg = 1 - Math.exp(-dt / o.bgTauFg);
    for (i = 0; i < n; i++) {
      var d = gray[i] - bg[i] - shift;
      // darker but not much darker = a shadow on the snow (floodlights, sun), not a person
      var fg = d > thr || (d < -thr && gray[i] < o.shadowRatio * (bg[i] + shift));
      mask[i] = fg ? 1 : 0;
      depth[i] = fg && d < 0 ? Math.max(0, Math.min(100, Math.round(-100 * d / (bg[i] + shift)))) : 0;
      bg[i] += (fg ? aFg : aBg) * (gray[i] - bg[i]);
    }
    if (t - this.t0 < o.warmupSec) return [];

    var blobs = this._blobs();
    return this._track(blobs, t);
  };

  // Connected components (8-neighbour) on the mask, after closing 1-px gaps
  // horizontally/vertically so a skier split into head/body/skis stays one blob.
  LandingDetector.prototype._blobs = function () {
    var w = this.w, h = this.h, m = this.mask, lab = this.labels, o = this.o;
    var parent = [0];
    function find(a) { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; }
    function union(a, b) { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); }
    var x, y, i;
    // close small gaps: a pixel is on if on, or if both neighbours 2 apart are on
    var w2 = 2 * w;
    for (y = 0; y < h; y++) {
      var yOk1 = y >= 1 && y < h - 1, yOk2 = y >= 2 && y < h - 2;
      for (x = 0; x < w; x++) {
        i = y * w + x;
        var v = m[i] === 1;
        if (!v) {
          var xOk1 = x >= 1 && x < w - 1, xOk2 = x >= 2 && x < w - 2;
          v = (xOk1 && m[i - 1] === 1 && m[i + 1] === 1) || (yOk1 && m[i - w] === 1 && m[i + w] === 1) ||
              (xOk2 && m[i - 2] === 1 && m[i + 2] === 1) || (yOk2 && m[i - w2] === 1 && m[i + w2] === 1);
        }
        if (!v) { lab[i] = 0; continue; }
        var best = 0, nb;
        if (x > 0) { nb = lab[i - 1]; if (nb) best = nb; }
        if (y > 0) {
          nb = lab[i - w]; if (nb) { if (!best) best = nb; else if (nb !== best) union(best, nb); }
          if (x > 0) { nb = lab[i - w - 1]; if (nb) { if (!best) best = nb; else if (nb !== best) union(best, nb); } }
          if (x < w - 1) { nb = lab[i - w + 1]; if (nb) { if (!best) best = nb; else if (nb !== best) union(best, nb); } }
        }
        if (!best) { best = parent.length; parent.push(best); }
        lab[i] = best;
      }
    }
    var stats = {};
    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        i = y * w + x;
        if (!lab[i] || m[i] !== 1) continue; // count only truly moving pixels
        var r = find(lab[i]);
        var s = stats[r];
        if (!s) s = stats[r] = { area: 0, sx: 0, sy: 0, minX: x, maxX: x, minY: y, maxY: y };
        s.area++; s.sx += x; s.sy += y;
        if (x < s.minX) s.minX = x; if (x > s.maxX) s.maxX = x;
        if (y < s.minY) s.minY = y; if (y > s.maxY) s.maxY = y;
      }
    }
    var maxArea = o.maxArea * this.n;
    var out = [];
    Object.keys(stats).forEach(function (k) {
      var s = stats[k];
      if (s.area < o.minArea || s.area > maxArea) return;
      out.push(s);
    });
    // foot point = mean x of the moving pixels in the lowest 15% of the blob
    var self = this;
    out.forEach(function (s) {
      var band = Math.max(1, Math.round((s.maxY - s.minY + 1) * 0.15));
      var fx = 0, fn = 0;
      for (var yy = s.maxY - band + 1; yy <= s.maxY; yy++) {
        for (var xx = s.minX; xx <= s.maxX; xx++) {
          if (m[yy * w + xx] === 1) { fx += xx; fn++; }
        }
      }
      s.cx = s.sx / s.area; s.cy = s.sy / s.area;
      s.footX = fn ? fx / fn : s.cx;
      s.footY = s.maxY + 0.5;
      s.hgt = s.maxY - s.minY + 1;
      s.wid = s.maxX - s.minX + 1;
    });
    return out;
  };

  // Merge blobs that are close compared with their size: a skier near the
  // camera splits into head, jacket, trousers and skis.
  LandingDetector.prototype._clusters = function (blobs) {
    var w = this.w, m = this.mask, dep = this.depth, o = this.o, self = this;
    var cl = blobs.map(function (b) {
      return { minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY, area: b.area, sx: b.sx, sy: b.sy };
    });
    var merged = true;
    while (merged) {
      merged = false;
      for (var i = 0; i < cl.length && !merged; i++) {
        for (var j = i + 1; j < cl.length; j++) {
          var A = cl[i], B = cl[j];
          var gx = Math.max(0, Math.max(A.minX, B.minX) - Math.min(A.maxX, B.maxX));
          var gy = Math.max(0, Math.max(A.minY, B.minY) - Math.min(A.maxY, B.maxY));
          var size = Math.max(A.maxY - A.minY, B.maxY - B.minY, 4);
          if (gx <= size * o.mergeGap && gy <= size * o.mergeGap) {
            A.minX = Math.min(A.minX, B.minX); A.maxX = Math.max(A.maxX, B.maxX);
            A.minY = Math.min(A.minY, B.minY); A.maxY = Math.max(A.maxY, B.maxY);
            A.area += B.area; A.sx += B.sx; A.sy += B.sy;
            cl.splice(j, 1); merged = true; break;
          }
        }
      }
    }
    var deepest = 0;
    if (o.castShadows) {
      cl.forEach(function (s) {
        s.area0 = s.area; s.streak = s.maxX - s.minX + 1 > o.shadowWide * (s.maxY - s.minY + 1);
        self._core(s);
        if (s.depth > deepest) deepest = s.depth;
      });
      cl = cl.filter(function (s) {
        if (s.depth >= o.paleBlob * deepest) return true;
        if (s.depth) return !s.streak;
        return !cl.some(function (q) {
          var gx = Math.max(q.minX - s.maxX, s.minX - q.maxX, 0), gy = Math.max(q.minY - s.maxY, s.minY - q.maxY, 0);
          return q.depth && Math.max(gx, gy) <= o.sprayNear * (q.maxY - q.minY + 1);
        });
      });
    } else cl.forEach(function (s) { s.keep = 0; });
    cl.forEach(function (s) {
      var band = Math.max(1, Math.round((s.maxY - s.minY + 1) * 0.12));
      var fx = 0, fn = 0;
      for (var yy = s.maxY - band + 1; yy <= s.maxY; yy++) {
        for (var xx = s.minX; xx <= s.maxX; xx++) if (m[yy * w + xx] === 1 && dep[yy * w + xx] >= s.keep) { fx += xx; fn++; }
      }
      s.cx = s.sx / s.area; s.cy = s.sy / s.area;
      s.footX = fn ? fx / fn : s.cx;
      s.hgt = s.maxY - s.minY + 1;
      var bottom = s.keep ? self._legs(s, band) : s.maxY;
      s.footY = bottom + 0.5 - o.ankleFrac * (bottom - s.minY + 1);
      s.wid = s.maxX - s.minX + 1;
    });
    return cl;
  };

  // Under floodlights a skier drags long shadows that touch the boots, and
  // throws up bright spray. Both are paler than the skier: shrink the cluster
  // to its darkest part. Relative to the cluster itself, so fog still works.
  LandingDetector.prototype._core = function (s) {
    var w = this.w, dep = this.depth, o = this.o, x, y, v;
    var hist = new Int32Array(101);
    for (y = s.minY; y <= s.maxY; y++) for (x = s.minX; x <= s.maxX; x++) hist[dep[y * w + x]]++;
    var left = o.coreTopPx;
    s.depth = 0; s.keep = 0;
    for (v = 100; v > 0; v--) { left -= hist[v]; if (left <= 0) { s.depth = v; break; } }
    if (!s.depth) return; // too few dark pixels (white suit, spray): keep the cluster as it is
    var seed = o.coreSeed * s.depth, x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
    for (y = s.minY; y <= s.maxY; y++) for (x = s.minX; x <= s.maxX; x++) {
      if (dep[y * w + x] < seed) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    var side = o.coreSide * Math.max(x1 - x0 + 1, y1 - y0 + 1);
    x0 = Math.max(s.minX, Math.floor(x0 - side)); x1 = Math.min(s.maxX, Math.ceil(x1 + side));
    s.keep = o.coreKeep * s.depth;
    var c = { area: 0, sx: 0, sy: 0, minX: Infinity, maxX: -1, minY: Infinity, maxY: -1 };
    for (y = s.minY; y <= s.maxY; y++) for (x = x0; x <= x1; x++) {
      if (dep[y * w + x] < s.keep) continue;
      c.area++; c.sx += x; c.sy += y;
      if (x < c.minX) c.minX = x; if (x > c.maxX) c.maxX = x;
      if (y < c.minY) c.minY = y; if (y > c.maxY) c.maxY = y;
    }
    Object.assign(s, c);
  };

  // Lowest row of the skier: pale boots below dark knee pads count too, but
  // only straight below the dark part (a cast shadow leaves sideways). Used for
  // the foot height only, not for the movement.
  LandingDetector.prototype._legs = function (s, band) {
    var w = this.w, dep = this.depth, o = this.o, x, y, x0 = Infinity, x1 = -1;
    for (y = s.maxY - band + 1; y <= s.maxY; y++) for (x = s.minX; x <= s.maxX; x++) {
      if (dep[y * w + x] < s.keep) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
    }
    var last = s.maxY, yEnd = Math.min(this.h - 1, Math.round(s.maxY + o.coreLegs * s.hgt));
    for (y = s.maxY + 1; y <= yEnd && y - last <= 3; y++) for (x = x0; x <= x1; x++) if (dep[y * w + x]) { last = y; break; }
    return last;
  };

  // A track that has hardly moved for stillSec (someone standing, a flag) is
  // dropped so that it does not hold the lane when a skier comes.
  function isStill(tr, t, sec) {
    if (t - tr.pts[0].t < sec) return false;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = tr.pts.length - 1; i >= 0 && t - tr.pts[i].t <= sec; i--) {
      var p = tr.pts[i];
      if (p.cx < minX) minX = p.cx; if (p.cx > maxX) maxX = p.cx;
      if (p.cy < minY) minY = p.cy; if (p.cy > maxY) maxY = p.cy;
    }
    return Math.max(maxX - minX, maxY - minY) < 0.5 * Math.max(tr.body, 6);
  }

  // One skier at a time per lane (dual course: one lane per line).
  LandingDetector.prototype._track = function (blobs, t) {
    var o = this.o, self = this;
    var clusters = this._clusters(blobs);
    var events = [];
    var lanes = o.lanes || [{ id: 0, x0: 0, x1: this.w }];
    if (!this.laneTracks) this.laneTracks = lanes.map(function () { return null; });
    lanes.forEach(function (lane, li) {
      var cand = clusters.filter(function (c) { return c.cx >= lane.x0 && c.cx < lane.x1; });
      var tr = self.laneTracks[li];
      var pick = null;
      if (tr) {
        var last = tr.pts[tr.pts.length - 1];
        var prev = tr.pts.length > 2 ? tr.pts[tr.pts.length - 3] : null;
        var px = last.cx, py = last.cy;
        if (prev && last.t > prev.t) {
          var k = (t - last.t) / (last.t - prev.t);
          px += (last.cx - prev.cx) * k; py += (last.cy - prev.cy) * k;
        }
        var body = Math.max(tr.body, 6);
        var gate = body * o.gateBodies * Math.max(1, (t - last.t) * 30);
        var bd = Infinity;
        cand.forEach(function (c) {
          if (c.hgt > body * 2.5 || c.hgt * 2.5 < body) return;
          var d = Math.hypot(c.cx - px, c.cy - py);
          if (d < gate && d < bd) { bd = d; pick = c; }
        });
        if (tr.pts.length && (t - tr.pts[0].t > o.maxTrackSec || isStill(tr, t, o.stillSec))) {
          var evL = self._analyse(tr);
          if (evL) { evL.lane = lane.id; events.push(evL); }
          tr = self.laneTracks[li] = null; pick = null;
        } else if (!pick && t - last.t > o.lostSec) {
          var ev = self._analyse(tr);
          if (ev) { ev.lane = lane.id; events.push(ev); }
          tr = self.laneTracks[li] = null;
        }
      }
      if (!tr) {
        // start on the biggest moving thing in the lane
        cand.forEach(function (c) { if ((c.area0 || c.area) >= o.minStartArea && (!pick || c.area > pick.area)) pick = c; });
        if (pick) tr = self.laneTracks[li] = { id: self.nextId++, body: pick.hgt, pts: [] };
      }
      if (tr && pick) {
        tr.pts.push({ t: t, cx: pick.cx, cy: pick.cy, fx: pick.footX, fy: pick.footY, by: pick.maxY, h: pick.hgt, w: pick.wid, a: pick.area });
        tr.body = 0.8 * tr.body + 0.2 * pick.hgt;
      }
    });
    return events;
  };

  // Close all open tracks (end of a file / stop button).
  LandingDetector.prototype.flush = function () {
    var self = this, events = [];
    var lanes = this.o.lanes || [{ id: 0 }];
    (this.laneTracks || []).forEach(function (tr, li) {
      if (!tr) return;
      var ev = self._analyse(tr);
      if (ev) { ev.lane = lanes[li].id; events.push(ev); }
    });
    this.laneTracks = null;
    return events;
  };

  // Solve the normal equations of a small least squares problem (rows x k).
  function lsq(rows, ys, k) {
    var A = [], i, j, r;
    for (i = 0; i < k; i++) A.push(new Array(k + 1).fill(0));
    for (r = 0; r < rows.length; r++) {
      for (i = 0; i < k; i++) {
        for (j = 0; j < k; j++) A[i][j] += rows[r][i] * rows[r][j];
        A[i][k] += rows[r][i] * ys[r];
      }
    }
    for (i = 0; i < k; i++) {
      var piv = i;
      for (j = i + 1; j < k; j++) if (Math.abs(A[j][i]) > Math.abs(A[piv][i])) piv = j;
      var tmp = A[i]; A[i] = A[piv]; A[piv] = tmp;
      if (Math.abs(A[i][i]) < 1e-9) return null;
      for (j = i + 1; j < k; j++) {
        var f = A[j][i] / A[i][i];
        for (var c = i; c <= k; c++) A[j][c] -= f * A[i][c];
      }
    }
    var x = new Array(k).fill(0);
    for (i = k - 1; i >= 0; i--) {
      var s = A[i][k];
      for (j = i + 1; j < k; j++) s -= A[i][j] * x[j];
      x[i] = s / A[i][i];
    }
    return x;
  }

  // Continuous "curve, then line" fit of foot height around a candidate
  // touchdown time tb: before tb  y = y0 + v1 (t-tb) + a (t-tb)^2,
  // after tb  y = y0 + v2 (t-tb). One refit without points far off (spray,
  // blobs merging). Score = mean squared residual of the kept points.
  function kinkFit(pts, tb, preSec, postSec, minPts, key) {
    var sel = pts.filter(function (p) { return p.t >= tb - preSec && p.t <= tb + postSec; });
    var nPre = sel.filter(function (p) { return p.t < tb; }).length;
    var nPost = sel.length - nPre;
    if (nPre < minPts || nPost < minPts) return null;
    var keep = sel, x = null, res = null;
    for (var pass = 0; pass < 2; pass++) {
      var rows = keep.map(function (p) {
        var d = p.t - tb;
        return d < 0 ? [1, d, d * d, 0] : [1, 0, 0, d];
      });
      x = lsq(rows, keep.map(function (p) { return p[key]; }), 4);
      if (!x) return null;
      res = keep.map(function (p, i) { var r = rows[i]; return p[key] - (x[0] * r[0] + x[1] * r[1] + x[2] * r[2] + x[3] * r[3]); });
      if (pass === 0) {
        var ad = res.map(Math.abs).sort(function (a, b) { return a - b; });
        var lim = Math.max(3 * 1.4826 * ad[ad.length >> 1], 1.5);
        var kept = keep.filter(function (p, i) { return Math.abs(res[i]) <= lim; });
        if (kept.length === keep.length) break;
        keep = kept;
        if (keep.filter(function (p) { return p.t < tb; }).length < minPts - 1 ||
            keep.filter(function (p) { return p.t >= tb; }).length < minPts - 1) return null;
      }
    }
    var sse = res.reduce(function (s, r) { return s + r * r; }, 0);
    // the same points with one smooth curve (no touchdown): how much worse?
    var qrows = keep.map(function (p) { var d = p.t - tb; return [1, d, d * d]; });
    var q = lsq(qrows, keep.map(function (p) { return p[key]; }), 3);
    var sseQ = 0;
    if (q) keep.forEach(function (p, i) { var r = qrows[i]; var e = p[key] - (q[0] + q[1] * r[1] + q[2] * r[2]); sseQ += e * e; });
    var gain = (sseQ + 1e-6) / (sse + 1e-6 + 0.25 * keep.length); // 0.25 px^2 floor per point
    return { tb: tb, y0: x[0], vBefore: x[1], acc: x[2], vAfter: x[3], score: sse / keep.length, gain: gain, used: keep.length, of: sel.length };
  }

  // Decide whether a closed track is a landing and where it touched down.
  LandingDetector.prototype._analyse = function (tr) {
    var ev = this._analyse1(tr);
    if (this.o.debug && tr.pts.length >= 10) {
      this.rejected = this.rejected || [];
      if (this.rejected.length > 300) this.rejected.shift();
      if (typeof ev === 'string') this.rejected.push({ id: tr.id, reason: ev, n: tr.pts.length, t0: tr.pts[0].t, t1: tr.pts[tr.pts.length - 1].t,
        path: tr.pts.map(function (q) { return [Math.round(q.t * 1000) / 1000, Math.round(q.fx), Math.round(q.fy), Math.round(q.h), Math.round(q.cy)]; }) });
    }
    return typeof ev === 'string' ? null : ev;
  };

  // Returns an event, or a string saying why the track is not a landing.
  LandingDetector.prototype._analyse1 = function (tr) {
    var o = this.o, pts = tr.pts;
    var tEnd = pts.length ? pts[pts.length - 1].t : 0;
    if (pts.length && tEnd - pts[0].t > o.analyseSec) pts = pts.filter(function (q) { return q.t >= tEnd - o.analyseSec; });
    if (pts.length < 2 * o.minFitPts) return 'short';
    if (pts[pts.length - 1].t - pts[0].t < o.minTrackSec) return 'short-time';
    // must have been above the lip (in the air) and must end below it (on the slope)
    // flight apex = highest foot point shortly before the last time the feet
    // were above the lip (earlier points may be the approach on the course behind)
    var lastAbove = -1;
    for (var i = pts.length - 1; i >= 0; i--) if (pts[i].fy < o.lipY) { lastAbove = i; break; }
    if (lastAbove < 0) return 'never-above-lip';
    var topIdx = lastAbove;
    for (i = lastAbove; i >= 0 && pts[lastAbove].t - pts[i].t <= o.apexSearchSec; i--) if (pts[i].fy < pts[topIdx].fy) topIdx = i;
    var lowest = pts.reduce(function (m, p) { return Math.max(m, p.fy); }, -1);
    if (lowest < o.lipY + o.minDropBelowLip) return 'not-below-lip';
    // from the highest point on, foot height should go down (image y up)
    var seg = pts.slice(topIdx);
    // stop where the feet reach the bottom edge of the region (clipped there)
    var hh = this.h;
    var cut = seg.findIndex(function (q) { return q.by >= hh - 2; });
    if (cut >= 0) seg = seg.slice(0, cut);
    if (seg.length < 2 * o.minFitPts) return 'short-after-top';
    // a real air goes well above the lip; someone stepping or sliding off the deck does not
    // body size near the apex (the running size at the end of the track can be
    // much larger: close to the camera, merged with the shadow)
    var hs = pts.slice(Math.max(0, topIdx - 3), topIdx + 4).map(function (q) { return q.h; }).sort(function (a, b) { return a - b; });
    var bodyTop = hs[hs.length >> 1] || tr.body;
    if (o.lipY - pts[topIdx].fy < o.minAirBodies * bodyTop) return 'not-high-enough';
    var best = null;
    for (var b = 1; b < seg.length - 1; b++) {
      var tb = seg[b].t;
      var fit = kinkFit(seg, tb, o.preSec, o.postSec, o.minFitPts, o.kinkKey);
      if (!fit) continue;
      if (!(fit.vAfter < fit.vBefore * o.maxSpeedRatio)) continue; // image speed must drop
      if (!(fit.vBefore > 0)) continue;                               // feet must be going down
      if (!(fit.vAfter > 0)) continue;                                // and keep sliding down after
      if (seg[b].fy < o.lipY) continue;                               // touchdown is on the slope
      if (!best || fit.gain > best.gain) { best = fit; best.b = b; }
    }
    if (!best || best.gain < o.minKinkGain) return 'no-kink';
    if (best.vAfter < best.vBefore * o.minSpeedRatio) return 'stopped';
    // foot point at touchdown: median of the nearby samples (skis under the feet by then)
    var nearPts = seg.filter(function (q) { return Math.abs(q.t - best.tb) <= 0.04; });
    var med = function (arr) { arr.sort(function (a, c) { return a - c; }); return arr[arr.length >> 1]; };
    var tdY = med(nearPts.map(function (q) { return q.fy; }));
    // touchdown must be on the slope, below the lip
    if (tdY < o.lipY) return 'touchdown-above-lip';
    // foot x at touchdown: median of the nearby samples

    return {
      trackId: tr.id,
      t: best.tb,
      x: med(nearPts.map(function (q) { return q.fx; })), y: tdY, // working-size image coords of the foot point
      speedDrop: best.vAfter / best.vBefore, // < 1; closer to 0 = clearer break
      fitRms: Math.sqrt(best.score),
      kinkGain: best.gain,
      rise: o.lipY - pts[topIdx].fy, bodyTop: bodyTop, vBefore: best.vBefore, // for checking the rules
      body: tr.body,
      tStart: pts[0].t, tEnd: pts[pts.length - 1].t,
      topY: pts[topIdx].fy,
      path: pts.map(function (q) { return [Math.round(q.t * 1000) / 1000, Math.round(q.fx * 10) / 10, Math.round(q.fy * 10) / 10]; })
    };
  };

  LandingDetector.DEFAULTS = DEFAULTS;
  LandingDetector._kinkFit = kinkFit;
  return LandingDetector;
}));
