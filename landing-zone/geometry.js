/*
 * Geometry helpers shared by the page and the offline checks.
 *  - upright <-> video coordinates for a camera mounted sideways
 *  - homography (image -> landing slope plane in cm) from 4+ points
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LZGeom = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // rot: clockwise quarter turns applied to the video to make it upright
  // (1 = same as ffmpeg transpose=1). Returns the affine map video -> upright
  // as [a, b, c, d, e, f] for (x, y) -> (a x + c y + e, b x + d y + f),
  // plus the upright size.
  function uprightAffine(rot, vw, vh) {
    switch (((rot % 4) + 4) % 4) {
      case 0: return { m: [1, 0, 0, 1, 0, 0], w: vw, h: vh };
      case 1: return { m: [0, 1, -1, 0, vh, 0], w: vh, h: vw };      // u = vh - y, v = x
      case 2: return { m: [-1, 0, 0, -1, vw, vh], w: vw, h: vh };
      default: return { m: [0, -1, 1, 0, 0, vw], w: vh, h: vw };     // u = y, v = vw - x
    }
  }

  // Canvas transform that draws the upright region roi = {x, y, w, h}
  // at scale s into a canvas of size (w*s, h*s).
  function roiTransform(rot, vw, vh, roi, s) {
    var A = uprightAffine(rot, vw, vh).m;
    return [s * A[0], s * A[1], s * A[2], s * A[3], s * (A[4] - roi.x), s * (A[5] - roi.y)];
  }

  // Solve n x n linear system (Gaussian elimination, partial pivot).
  function solve(M, b) {
    var n = b.length, A = M.map(function (r, i) { return r.slice().concat([b[i]]); }), i, j, k;
    for (i = 0; i < n; i++) {
      var p = i;
      for (j = i + 1; j < n; j++) if (Math.abs(A[j][i]) > Math.abs(A[p][i])) p = j;
      var t = A[i]; A[i] = A[p]; A[p] = t;
      if (Math.abs(A[i][i]) < 1e-12) return null;
      for (j = i + 1; j < n; j++) {
        var f = A[j][i] / A[i][i];
        for (k = i; k <= n; k++) A[j][k] -= f * A[i][k];
      }
    }
    var x = new Array(n).fill(0);
    for (i = n - 1; i >= 0; i--) {
      var s = A[i][n];
      for (j = i + 1; j < n; j++) s -= A[i][j] * x[j];
      x[i] = s / A[i][i];
    }
    return x;
  }

  // Homography H (3x3, h33 = 1) with H * [x, y, 1] ~ [X, Y, 1], least squares
  // over all pairs. src/dst: arrays of [x, y]. Points are normalised first.
  function homography(src, dst) {
    if (src.length < 4 || src.length !== dst.length) return null;
    function norm(pts) {
      var mx = 0, my = 0;
      pts.forEach(function (p) { mx += p[0]; my += p[1]; });
      mx /= pts.length; my /= pts.length;
      var d = 0;
      pts.forEach(function (p) { d += Math.hypot(p[0] - mx, p[1] - my); });
      d = d / pts.length || 1;
      var s = Math.SQRT2 / d;
      return { T: [[s, 0, -s * mx], [0, s, -s * my], [0, 0, 1]], p: pts.map(function (q) { return [s * (q[0] - mx), s * (q[1] - my)]; }) };
    }
    var ns = norm(src), nd = norm(dst);
    var M = [], b = [];
    for (var i = 0; i < src.length; i++) {
      var x = ns.p[i][0], y = ns.p[i][1], X = nd.p[i][0], Y = nd.p[i][1];
      M.push([x, y, 1, 0, 0, 0, -X * x, -X * y]); b.push(X);
      M.push([0, 0, 0, x, y, 1, -Y * x, -Y * y]); b.push(Y);
    }
    // normal equations
    var N = [], v = [];
    for (var r = 0; r < 8; r++) {
      N.push(new Array(8).fill(0)); v.push(0);
      for (var k = 0; k < M.length; k++) {
        for (var c = 0; c < 8; c++) N[r][c] += M[k][r] * M[k][c];
        v[r] += M[k][r] * b[k];
      }
    }
    var h = solve(N, v);
    if (!h) return null;
    var Hn = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]];
    // H = Td^-1 * Hn * Ts
    var H = mul(inv3(nd.T), mul(Hn, ns.T));
    var s = H[2][2];
    return H.map(function (row) { return row.map(function (q) { return q / s; }); });
  }

  function mul(A, B) {
    var C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (var i = 0; i < 3; i++) for (var j = 0; j < 3; j++) for (var k = 0; k < 3; k++) C[i][j] += A[i][k] * B[k][j];
    return C;
  }
  function inv3(m) {
    var a = m[0][0], b = m[0][1], c = m[0][2], d = m[1][0], e = m[1][1], f = m[1][2], g = m[2][0], h = m[2][1], i = m[2][2];
    var A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    var det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-15) return null;
    return [[A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
            [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
            [C / det, -(a * h - b * g) / det, (a * e - b * d) / det]];
  }
  function apply(H, x, y) {
    var w = H[2][0] * x + H[2][1] * y + H[2][2];
    return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w];
  }

  // Are 4+ points spread enough (not nearly on one line)? Returns the ratio of
  // the smaller to larger spread; below ~0.05 the fit is not trustworthy.
  function spread(pts) {
    var mx = 0, my = 0, n = pts.length;
    pts.forEach(function (p) { mx += p[0]; my += p[1]; });
    mx /= n; my /= n;
    var sxx = 0, syy = 0, sxy = 0;
    pts.forEach(function (p) { var dx = p[0] - mx, dy = p[1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; });
    var tr = sxx + syy, det = sxx * syy - sxy * sxy;
    var disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    var l1 = tr / 2 + disc, l2 = tr / 2 - disc;
    return l1 > 0 ? Math.sqrt(Math.max(0, l2) / l1) : 0;
  }

  // ---- camera drift: how far a fixed part of the scene (the kicker edge)
  // has moved since the reference frame. Compared on gradients so that a
  // change of light or fog matters less than the position of the edges.
  function gradient(gray, w, h) {
    var g = new Float32Array(w * h);
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var i = y * w + x;
        g[i] = Math.abs(gray[i + 1] - gray[i - 1]) + Math.abs(gray[i + w] - gray[i - w]);
      }
    }
    return g;
  }
  // ref: gray template (tw x th). cur: gray search image ((tw+2m) x (th+2m)),
  // centred on where the template was. Returns {dx, dy, score} in pixels of
  // these images; score = normalised correlation of the best match (0..1).
  function matchShift(ref, tw, th, cur, m) {
    var cw = tw + 2 * m, ch = th + 2 * m;
    var gr = gradient(ref, tw, th), gc = gradient(cur, cw, ch);
    var n = 0, mr = 0, i, x, y;
    for (y = 1; y < th - 1; y++) for (x = 1; x < tw - 1; x++) { mr += gr[y * tw + x]; n++; }
    mr /= n;
    var vr = 0;
    for (y = 1; y < th - 1; y++) for (x = 1; x < tw - 1; x++) { var d = gr[y * tw + x] - mr; vr += d * d; }
    if (vr < 1e-6) return null;
    var best = { dx: 0, dy: 0, score: -1 };
    for (var oy = 0; oy <= 2 * m; oy++) {
      for (var ox = 0; ox <= 2 * m; ox++) {
        var mc = 0;
        for (y = 1; y < th - 1; y++) { i = (y + oy) * cw + ox; for (x = 1; x < tw - 1; x++) mc += gc[i + x]; }
        mc /= n;
        var cov = 0, vc = 0;
        for (y = 1; y < th - 1; y++) {
          i = (y + oy) * cw + ox;
          var ri = y * tw;
          for (x = 1; x < tw - 1; x++) {
            var a = gr[ri + x] - mr, b = gc[i + x] - mc;
            cov += a * b; vc += b * b;
          }
        }
        var sc = vc > 1e-6 ? cov / Math.sqrt(vr * vc) : -1;
        if (sc > best.score) best = { dx: ox - m, dy: oy - m, score: sc };
      }
    }
    return best;
  }

  return { matchShift: matchShift, uprightAffine: uprightAffine, roiTransform: roiTransform, homography: homography, apply: apply, inv3: inv3, spread: spread };
}));
