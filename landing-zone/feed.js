/*
 * The live feed, shared by index.html and camtest.html:
 *  - camera():   opens one camera and, when it is lost, opens the SAME one again
 *                with nobody touching the screen
 *  - picture():  is there a real picture, or a blank / frozen one from a
 *                converter that has no signal?
 *  - outages():  list of the times with no usable picture
 * Nothing is sent anywhere. Thresholds are provisional until seen on the iPad.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LZFeed = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var RETRY_MS = 5000;         // between tries while the camera is missing
  var RETRY_DENIED_MS = 60000; // after a refusal: do not keep asking
  var PLUG_MS = 700;           // devices come and go a few times when plugged: wait for quiet

  function stopStream(s) { s.getTracks().forEach(function (t) { t.stop(); }); }

  /*
   * cb.onStream(stream, track, again)  a stream was opened (again = by itself)
   * cb.onLost(why)                     it ended
   * cb.onChange()                      state or error text changed
   * Only one getUserMedia runs at a time, and a retry always names one device
   * ({exact}), so the iPad's own camera is never opened instead.
   */
  function camera(cb) {
    var want = null;   // {id, label} of the camera to keep open; {id:''} = the standard camera, first open only
    var stream = null, gen = 0, opening = false, openingSince = 0, nextTry = 0, everUp = false, missing = false;
    var self = { tries: 0, error: '' };

    function changed() { if (cb.onChange) cb.onChange(); }
    function drop() { var s = stream; stream = null; if (s) stopStream(s); }

    // the device to open: {id} or {why}
    async function target(want) {
      var devs = (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === 'videoinput'; });
      if (devs.some(function (d) { return d.deviceId && d.deviceId === want.id; })) return { id: want.id };
      var same = devs.filter(function (d) { return want.label && d.label === want.label && d.deviceId; });
      if (same.length === 1) return { id: same[0].deviceId };
      if (same.length > 1) return { why: '同じ名前の機器が ' + same.length + ' 台あり、選べません' };
      // the browser hides the names until the camera is allowed: ask for the known id only
      if (want.id && !devs.some(function (d) { return d.label; })) return { id: want.id };
      return { why: '「' + (want.label || '選んだカメラ') + '」が見つかりません（ケーブル・変換器の電源）' };
    }

    function ask(id) {
      return navigator.mediaDevices.getUserMedia({ audio: false, video: {
        deviceId: id ? { exact: id } : undefined, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } } });
    }

    // Safari forgets the permission when the camera has been away for a minute,
    // unless the call follows a touch. A devicechange event counts as one, but
    // only if getUserMedia is called at once: plugged = ask for the known id first.
    async function tryOpen(plugged) {
      if (!want || stream || opening || document.visibilityState === 'hidden') return;
      opening = true; openingSince = Date.now(); self.tries++;
      var my = gen, s = null, wait = RETRY_MS;
      changed();
      try {
        var dev = { id: want.id };
        if (plugged === true && want.id) {
          try { s = await ask(want.id); }
          catch (e) { if (e.name !== 'OverconstrainedError' && e.name !== 'NotFoundError') throw e; } // not there, or under a new id
          if (my !== gen) return;
        }
        if (!s) {
          if (want.id || want.label) dev = await target(want);
          if (my !== gen) return;
          if (dev.why) { self.error = dev.why; missing = true; return; }
          if (missing && plugged !== true) { missing = false; wait = 2500; return; } // just came back: let the devicechange go first
          s = await ask(dev.id);
        }
        missing = false;
        if (my !== gen) return; // stopped or restarted meanwhile: closed in finally
        var tr = s.getVideoTracks()[0], gotId = tr.getSettings().deviceId || '';
        if (dev.id && gotId !== dev.id && !(want.label && tr.label === want.label)) { self.error = '別の機器が開いたので閉じました：' + tr.label; return; }
        if (tr.readyState === 'ended') { self.error = '開いた直後に切れました'; return; }
        stream = s; s = null;
        var again = everUp;
        everUp = true; want = { id: gotId || dev.id, label: tr.label }; self.error = ''; self.tries = 0;
        var mine = stream;
        tr.addEventListener('ended', function () { if (stream === mine) lost('映像が切れた'); });
        cb.onStream(stream, tr, again);
      } catch (e) {
        if (my !== gen) return;
        self.error = e.name + (e.message ? ' ' + e.message : '');
        if (e.name === 'OverconstrainedError') self.error = '選んだカメラが見つかりません。「カメラを許可して一覧」から選び直してください';
        if (e.name === 'NotAllowedError') {
          wait = RETRY_DENIED_MS;
          self.error = 'カメラの許可が出ません（' + e.name + '）。開始のボタンを押し直してください';
        }
        // refused, or "any camera", on the very first open: do not try again by itself
        if (!everUp && (e.name === 'NotAllowedError' || !(want.id || want.label))) want = null;
      } finally {
        if (s) stopStream(s);
        opening = false;
        nextTry = my === gen ? Date.now() + wait : 0; // a newer start() waiting: go at once
        changed();
        if (my !== gen) tryOpen();
      }
    }

    function lost(why) {
      drop(); nextTry = Date.now() + 1000; self.tries = 0; // the timer below tries again
      if (cb.onLost) cb.onLost(why);
      changed();
    }

    self.start = function (dev, resume) { // dev: {id, label}; from a button press, or going on after a page reload
      gen++; drop(); want = { id: dev.id || '', label: dev.label || '' };
      everUp = !!resume; missing = false; self.tries = 0; self.error = ''; nextTry = 0;
      return tryOpen();
    };
    self.stop = function () { gen++; want = null; drop(); self.error = ''; self.tries = 0; changed(); };
    self.reopen = function (why) { if (want && stream) lost(why); }; // frames stopped although the track is "live"
    self.wanted = function () { return want; };
    self.live = function () { return !!stream; };
    self.busy = function () { return opening; };
    // cameras with their names; asks for permission unless a camera is already open
    self.list = async function () {
      if (opening) throw new Error('カメラを開いている途中です。少し待ってください');
      if (!stream) {
        opening = true; openingSince = Date.now();
        try { stopStream(await navigator.mediaDevices.getUserMedia({ video: true, audio: false })); }
        finally { opening = false; }
      }
      if (!want) self.error = '';
      return (await navigator.mediaDevices.enumerateDevices()).filter(function (d) { return d.kind === 'videoinput'; });
    };
    self.describe = function () {
      if (opening && Date.now() - openingSince > 10000) return 'カメラの返事を待っています。許可の確認が出ていたら「許可」を。出ていなければページを開き直してください';
      return (!self.tries ? '' : !everUp ? 'カメラを開いています（' + self.tries + ' 回目）' : 'つなぎ直し ' + self.tries + ' 回目') + (self.error ? '：' + self.error : '');
    };

    setInterval(function () { if (want && !stream && Date.now() >= nextTry) tryOpen(); }, 1000);
    var plug = 0;
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', function () { clearTimeout(plug); plug = setTimeout(function () { tryOpen(true); }, PLUG_MS); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') tryOpen(); });
    return self;
  }

  // ---------- is it a real picture? ----------
  // A real camera always has noise, also at night and in fog. A converter with
  // no signal sends a plain colour, or the same still picture again and again.
  var PW = 240, PH = 135;
  var FLAT_RANGE = 8, FLAT_CHANGED = 0.01; // plain: gray levels between the 0.5% ends; pixels that changed at all
  var SAME_CHANGED = 0.0002;               // same still picture: pixels that changed at all
  var FLAT_MS = 2000, SAME_MS = 10000;     // how long before it counts as "no picture"

  var BLANK_MS = 120000; // no picture this long: open the camera again, in case the converter hangs

  // rgba a (now) and b (earlier): plain / same still picture, with the numbers
  function comparePictures(a, b) {
    var n = a.length / 4, any = 0, range = 0, c, i, v;
    for (i = 0; i < a.length; i += 4) {
      var d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d >= 1) any++;
    }
    for (c = 0; c < 3; c++) {
      var hist = new Uint32Array(256), cut = n * 0.005, lo = 0, hi = 255, sum = 0;
      for (i = c; i < a.length; i += 4) hist[a[i]]++;
      for (v = 0; v < 256; v++) { sum += hist[v]; if (sum > cut) { lo = v; break; } }
      for (v = 255, sum = 0; v >= 0; v--) { sum += hist[v]; if (sum > cut) { hi = v; break; } }
      range = Math.max(range, hi - lo);
    }
    return { range: range, changed: any / n, flat: range <= FLAT_RANGE && any / n < FLAT_CHANGED, same: any / n <= SAME_CHANGED };
  }

  function picture() {
    var cv = null, ctx = null, prev = null, lastAt = 0, since = 0, kind = '', moving = 0;
    var self = { state: 'unknown', why: '', last: null }; // state: unknown, ok, suspect, none
    self.reset = function () { prev = null; lastAt = 0; since = 0; kind = ''; moving = 0; self.state = 'unknown'; self.why = ''; };
    self.check = function (vid, now) { // call it on every frame; it looks twice a second
      if (lastAt && now - lastAt < 500) return self.state;
      lastAt = now;
      if (!cv) { cv = document.createElement('canvas'); cv.width = PW; cv.height = PH; ctx = cv.getContext('2d', { willReadFrequently: true }); }
      ctx.imageSmoothingEnabled = false; // single pixels, so that the camera noise stays visible
      ctx.drawImage(vid, 0, 0, PW, PH);
      var px = ctx.getImageData(0, 0, PW, PH).data, r = prev && comparePictures(px, prev);
      prev = px;
      if (!r) return self.state;
      self.last = r;
      var k = r.flat ? 'flat' : r.same ? 'same' : '';
      moving = k ? 0 : moving + 1;
      // one change is not a picture yet: a "no signal" card may blink or alternate
      if (!k && self.state !== 'ok' && moving < 3) return self.state;
      if (!k) { kind = ''; self.state = 'ok'; self.why = ''; return 'ok'; }
      if (!kind) since = now;
      kind = k;
      self.why = k === 'flat' ? '映像なし（単色の絵だけ）' : '映像なし（同じ絵のまま動かない）';
      self.state = now - since >= (k === 'flat' ? FLAT_MS : SAME_MS) ? 'none' : 'suspect';
      return self.state;
    };
    return self;
  }

  // ---------- times with no usable picture ----------
  // list: [{from, to (null = still out), why, stopped?, unknown?}], times in ms
  var OUT_MS = 3000, MAX_LIST = 1000;
  function outages(list, onChange) {
    var lastGood = 0, self = { list: list };
    // The page was closed at t (last sign of life) without pressing stop.
    // resume: recording goes on now, so the outage lasts until the picture is back.
    // Otherwise nobody knows how long recording was missed.
    self.pageGone = function (t, resume) {
      var g = self.open();
      if (!g) { g = { from: t, to: null, why: 'ページが閉じた' }; add(g); }
      if (!resume) { g.to = Math.max(g.from, t); g.unknown = true; }
    };
    function add(g) { self.list.push(g); if (self.list.length > MAX_LIST) self.list.shift(); }
    self.open = function () { var g = self.list[self.list.length - 1]; return g && g.to === null ? g : null; };
    self.good = function (t) {
      var g = self.open();
      if (!g && lastGood && t - lastGood > OUT_MS) { g = { from: lastGood, to: null, why: 'コマが来なかった' }; add(g); }
      lastGood = t;
      if (g) { g.to = t; onChange('back', g); }
    };
    self.bad = function (t, why) { // nothing to miss before the first good picture
      if (self.open() || !lastGood) return;
      var g = { from: lastGood, to: null, why: why };
      add(g); onChange('out', g);
    };
    self.idle = function (t) { return lastGood ? t - lastGood : 0; };
    self.stop = function (t) { // recording ended on purpose
      var g = self.open(); lastGood = 0;
      if (g) { g.to = t; g.stopped = true; onChange('stop', g); }
    };
    self.clear = function (t) { // forget the past; an outage going on now stays
      var g = self.open();
      self.list = g ? [Object.assign({}, g, { from: t })] : [];
    };
    return self;
  }
  // {n, ms, items, open, unknown} of the outages after `from`
  function summary(list, from, now) {
    var r = { n: 0, ms: 0, items: [], open: false, unknown: false };
    list.forEach(function (g) {
      var to = g.to === null ? now : g.to;
      if (g.unknown ? g.from < from : to <= from) return;
      r.n++; r.items.push(g); r.ms += Math.max(0, to - Math.max(g.from, from));
      if (g.to === null) r.open = true;
      if (g.unknown) r.unknown = true;
    });
    return r;
  }
  function fmtDur(ms) {
    var s = Math.round(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
    return h ? h + ' 時間 ' + (m % 60) + ' 分' : m ? m + ' 分 ' + (s % 60) + ' 秒' : s + ' 秒';
  }

  return { camera: camera, picture: picture, outages: outages, summary: summary, fmtDur: fmtDur, comparePictures: comparePictures, OUT_MS: OUT_MS, BLANK_MS: BLANK_MS };
}));
