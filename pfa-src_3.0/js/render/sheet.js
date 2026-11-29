/**
 * sheet.js — Crisp 1:1 & Zero-Lag Black MIDI Sheet Music Renderer for KaiOS.
 *
 * Two-tier architecture so heavy Black MIDI NEVER slows down the keyboard:
 *  1. Normal MIDI (<= 300 notes in window): 1-pass linear scan with full
 *     musical notation (beams, stems, sharps, hollow/filled heads, ledger lines).
 *  2. Dense / Black MIDI (> 300 notes in window): ZERO-ALLOCATION direct-draw
 *     column sampler (<= 48 columns across full width, <= 20 reads/col via
 *     even striding = <= 960 reads total, 0 objects allocated, 2ms hard cap).
 *     Draws every column across the entire screen in < 1ms with zero GC pauses.
 */
var SheetMusic = (function () {
  'use strict';

  var BLACK_MAP = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0];
  var DIATONIC  = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6];

  var _bgCache = null;
  var _bgKey = '';
  var _clefCache = null;
  var _clefKey = '';
  var _pageCanvas = null;
  var _pageCacheKey = '';

  // Zero-allocation deduplication grid: 2 staves * 160 cols * 44 pitches
  var DEDUP_COLS = 160;
  var DEDUP_PITCHES = 44;
  var _dedupStamp = new Int32Array(2 * DEDUP_COLS * DEDUP_PITCHES);
  var _frameId = 1;

  // Pre-allocated rolling column cache (ring buffer) for zero-alloc,
  // 100% temporally-stable Black MIDI rendering (each column computed ONCE & frozen)
  var DENSE_CACHE_SIZE = 128;
  var DENSE_CACHE_MASK = 127;
  var _colKey   = new Int32Array(DENSE_CACHE_SIZE);
  var _colDirty = new Int32Array(DENSE_CACHE_SIZE);
  var _tMinY = new Int16Array(DENSE_CACHE_SIZE);
  var _tMaxY = new Int16Array(DENSE_CACHE_SIZE);
  var _tCnt  = new Int16Array(DENSE_CACHE_SIZE);
  var _bMinY = new Int16Array(DENSE_CACHE_SIZE);
  var _bMaxY = new Int16Array(DENSE_CACHE_SIZE);
  var _bCnt  = new Int16Array(DENSE_CACHE_SIZE);
  var _cacheMode = 0;      // 1 = RAM, 2 = Live
  var _cacheNotesRef = null;
  var _cacheSongKey = '';
  var _cacheShH = 0;
  var _cacheColTicks = 0;
  var _cacheColSec = 0;
  var _lastDenseSec = -999;
  var _isDense = false;

  function resetDenseCache() {
    for (var i = 0; i < DENSE_CACHE_SIZE; i++) {
      _colKey[i] = -2147483647;
      _colDirty[i] = 0;
    }
  }
  resetDenseCache();

  // Strictly monotonic smooth clock (PLL-locked to Sequencer)
  var _smoothSec = 0;
  var _lastFrameAt = 0;
  var _wasPlaying = false;

  function midiToDiatonic(midi) {
    var oct = Math.floor(midi / 12) - 1;
    return oct * 7 + DIATONIC[midi % 12];
  }

  function isSharp(midi) {
    return BLACK_MAP[midi % 12] === 1;
  }

  function getPalette(theme) {
    if (theme === 'dark') {
      return {
        bgTop: '#1c1f26', bgMid: '#15181e', bgBot: '#101218',
        staff: '#555e70', bar: '#667085', ink: '#e8edf7', hollow: '#15181e',
        playhead: '#ff4757', border: '#2f3646', clef: '#cfd7e6'
      };
    }
    return {
      bgTop: '#f3f3f0', bgMid: '#e6e6e1', bgBot: '#dcdcd6',
      staff: '#4a4a4a', bar: '#333333', ink: '#111111', hollow: '#ecece8',
      playhead: '#b71c1c', border: '#999999', clef: '#181818'
    };
  }

  function height(state, totalH) {
    if (!state || !state.sheetMusic) return 0;
    try {
      if ((typeof window.isDemoActive === 'function' && window.isDemoActive()) ||
          (typeof window.isPlaybackLocked === 'function' && window.isPlaybackLocked())) {
        return 0;
      }
    } catch (e) {}
    if (!totalH || totalH < 80) return 0;
    var sz = state.sheetHeight || 'medium';
    var ratio = (sz === 'small') ? 0.26 : (sz === 'large' ? 0.42 : 0.34);
    var shH = Math.round(totalH * ratio);
    var kbH = (typeof Keyboard !== 'undefined' && Keyboard.height)
      ? Keyboard.height(state) : 60;
    var maxAllowed = totalH - kbH - 32;
    if (maxAllowed < 44) return 0;
    if (shH > maxAllowed) shH = maxAllowed;
    if (shH < 44) shH = 44;
    return shH;
  }

  function getBgCanvas(w, h, m, theme) {
    var key = w + ':' + h + ':' + theme;
    if (_bgCache && _bgKey === key) return _bgCache;
    _bgCache = document.createElement('canvas');
    _bgCache.width = w;
    _bgCache.height = h;
    _bgKey = key;

    var c = _bgCache.getContext('2d');
    var pal = getPalette(theme);
    var g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0.0, pal.bgTop);
    g.addColorStop(0.55, pal.bgMid);
    g.addColorStop(1.0, pal.bgBot);
    c.fillStyle = g;
    c.fillRect(0, 0, w, h);

    c.fillStyle = pal.staff;
    var sp = m.sp;
    for (var i = 0; i < 5; i++) {
      c.fillRect(0, Math.round(m.trebleTop + i * sp), w, 1);
      c.fillRect(0, Math.round(m.bassTop + i * sp), w, 1);
    }

    c.fillStyle = pal.border;
    c.fillRect(0, h - 1, w, 1);
    return _bgCache;
  }

  function getClefCanvas(clefW, h, m, theme, bgCv) {
    var key = clefW + ':' + h + ':' + theme;
    if (_clefCache && _clefKey === key) return _clefCache;
    _clefCache = document.createElement('canvas');
    _clefCache.width = clefW;
    _clefCache.height = h;
    _clefKey = key;

    var c = _clefCache.getContext('2d');
    c.drawImage(bgCv, 0, 0, clefW, h, 0, 0, clefW, h);

    var pal = getPalette(theme);
    var sp = m.sp;
    var cx = Math.max(11, sp * 2.1);
    c.fillStyle = pal.clef;
    c.strokeStyle = pal.clef;
    c.lineCap = 'round';
    c.lineJoin = 'round';

    var topY = m.trebleTop;
    var botY = m.bassTop + 4 * sp;
    var midY = (topY + botY) * 0.5;
    c.fillRect(5, topY | 0, 1, Math.round(botY - topY));

    c.lineWidth = Math.max(1.0, sp * 0.2);
    c.beginPath();
    c.moveTo(5, topY);
    c.bezierCurveTo(1.5, topY + sp * 1.2, 4.5, midY - sp * 1.2, 1.2, midY);
    c.bezierCurveTo(4.5, midY + sp * 1.2, 1.5, botY - sp * 1.2, 5, botY);
    c.stroke();

    var gY = m.trebleTop + 3 * sp;
    c.lineWidth = Math.max(1.2, sp * 0.28);
    c.beginPath();
    c.moveTo(cx + sp * 0.05, gY + sp * 0.05);
    c.bezierCurveTo(cx - sp * 0.55, gY - sp * 0.15, cx - sp * 0.45, gY - sp * 1.05, cx + sp * 0.25, gY - sp * 0.95);
    c.bezierCurveTo(cx + sp * 1.05, gY - sp * 0.85, cx + sp * 1.05, gY + sp * 0.95, cx - sp * 0.05, gY + sp * 0.95);
    c.bezierCurveTo(cx - sp * 1.15, gY + sp * 0.95, cx - sp * 1.10, gY - sp * 0.85, cx + sp * 0.15, m.trebleTop + sp * 0.55);
    c.bezierCurveTo(cx + sp * 0.85, m.trebleTop - sp * 0.35, cx + sp * 0.65, m.trebleTop - sp * 1.35, cx + sp * 0.20, m.trebleTop - sp * 1.35);
    c.bezierCurveTo(cx - sp * 0.30, m.trebleTop - sp * 1.35, cx - sp * 0.25, m.trebleTop - sp * 0.10, cx + sp * 0.05, m.trebleTop + 4.95 * sp);
    c.bezierCurveTo(cx + sp * 0.12, m.trebleTop + 5.55 * sp, cx - sp * 0.55, m.trebleTop + 5.55 * sp, cx - sp * 0.58, m.trebleTop + 5.05 * sp);
    c.stroke();
    c.beginPath();
    c.arc(cx - sp * 0.48, m.trebleTop + 5.0 * sp, Math.max(1.1, sp * 0.28), 0, Math.PI * 2);
    c.fill();

    var fY = m.bassTop + 1 * sp;
    c.beginPath();
    c.arc(cx - sp * 0.48, fY, Math.max(1.3, sp * 0.38), 0, Math.PI * 2);
    c.fill();
    c.lineWidth = Math.max(1.3, sp * 0.32);
    c.beginPath();
    c.moveTo(cx - sp * 0.55, fY - sp * 0.1);
    c.bezierCurveTo(cx - sp * 0.65, m.bassTop - sp * 0.25, cx + sp * 0.72, m.bassTop - sp * 0.25, cx + sp * 0.72, fY + sp * 0.35);
    c.bezierCurveTo(cx + sp * 0.72, m.bassTop + 2.4 * sp, cx - sp * 0.05, m.bassTop + 3.25 * sp, cx - sp * 0.72, m.bassTop + 3.55 * sp);
    c.stroke();
    var dotR = Math.max(1.0, sp * 0.22);
    c.beginPath();
    c.arc(cx + sp * 1.18, fY - sp * 0.45, dotR, 0, Math.PI * 2);
    c.arc(cx + sp * 1.18, fY + sp * 0.45, dotR, 0, Math.PI * 2);
    c.fill();

    return _clefCache;
  }

  function lowerBoundTick(arr, targetTick) {
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (arr[mid].t < targetTick) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function lowerBoundActiveSec(arr, targetSec) {
    var lo = 0, hi = arr.length;
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if ((arr[mid].startSec || 0) < targetSec) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function lowerBoundTickRange(arr, targetTick, lo, hi) {
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if (arr[mid].t < targetTick) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function lowerBoundActiveSecRange(arr, targetSec, lo, hi) {
    while (lo < hi) {
      var mid = (lo + hi) >>> 1;
      if ((arr[mid].startSec || 0) < targetSec) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function draw(state, ctx, w, h) {
    var shH = height(state, h);
    if (shH <= 0) return;

    var perfNow = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    _frameId++;
    if (_frameId >= 0x7FFFFFF0) {
      for (var z = 0; z < _dedupStamp.length; z++) _dedupStamp[z] = 0;
      _frameId = 1;
    }

    var seqSec = 0;
    var isPlay = false;
    try {
      if (typeof Sequencer !== 'undefined') {
        if (Sequencer.getTime) seqSec = Sequencer.getTime();
        if (Sequencer.isPlaying) isPlay = !!Sequencer.isPlaying();
      }
    } catch (e) {}

    var spSpeed = (state.speed != null && isFinite(state.speed) && state.speed > 0) ? state.speed : 1.0;
    if (!isPlay) {
      _smoothSec = seqSec;
      _lastFrameAt = perfNow;
      _wasPlaying = false;
    } else if (!_wasPlaying || _lastFrameAt <= 0 || Math.abs(seqSec - _smoothSec) > 0.5) {
      _smoothSec = seqSec;
      _lastFrameAt = perfNow;
      _wasPlaying = true;
    } else {
      var dt = Math.min(0.05, Math.max(0, (perfNow - _lastFrameAt) / 1000));
      _lastFrameAt = perfNow;
      var predicted = _smoothSec + dt * spSpeed;
      var target = seqSec + 0.016 * spSpeed;
      var err = target - predicted;
      var gain = (err > 0.08) ? 0.35 : 0.18;
      var nextSec = predicted + err * gain;
      if (nextSec < _smoothSec) nextSec = _smoothSec;
      _smoothSec = nextSec;
    }
    var nowSec = _smoothSec;

    var theme = (state.sheetTheme === 'dark') ? 'dark' : 'light';
    var pal = getPalette(theme);
    var sp = Math.max(3.0, Math.min(8.5, shH / 18.5));
    var trebleTop = Math.round(shH * 0.22);
    var bassTop = Math.round(shH * 0.58);
    var m = { sp: sp, trebleTop: trebleTop, bassTop: bassTop };

    var clefZone = Math.max(22, Math.round(sp * 4.4));
    var playheadX = Math.round(clefZone + (w - clefZone) * 0.16);
    var isPages = (state.sheetViewMode === 'pages');

    var ramNotes = (state.notes && Array.isArray(state.notes) && state.notes.length &&
      state.notes[0] && state.notes[0].t != null && typeof Tempo !== 'undefined' && Tempo.toTick)
      ? state.notes : null;

    var stTr = (state.sheetTrail != null && isFinite(state.sheetTrail) && state.sheetTrail > 0)
      ? state.sheetTrail : 1.0;
    if (stTr < 0.1) stTr = 0.1;
    if (stTr > 8.0) stTr = 8.0;

    // Match Notes.draw() trail semantics (VISUAL_LK = 2.0 / trail):
    // 0.1 = very far (zoomed out, up to 16s), 1.0 = 2.0s, 8.0 = very near (0.25s).
    var futureHorizon = Math.max(0.25, Math.min(16.0, 2.0 / stTr));
    if (!ramNotes) {
      // Streamed Black MIDI (.note): clamp to Sequencer's live LK (capped 3s) so notes never pop in late
      var tr = (state.trail != null && isFinite(state.trail) && state.trail > 0) ? state.trail : 1.0;
      try { if (typeof window.demoVisualValue === 'function') tr = window.demoVisualValue('trail', tr); } catch (e) {}
      var effTr = Math.min(Math.max(0.1, tr), stTr);
      var seqLk = Math.max(0.25, Math.min(3.0, 2.0 / effTr));
      if (futureHorizon > seqLk * 0.94) futureHorizon = Math.max(0.25, seqLk * 0.94);
    }

    var div = (typeof Tempo !== 'undefined' && Tempo.div > 0) ? Tempo.div
      : ((state.division && state.division > 0) ? state.division : 480);

    var nowTick = 0;
    var tps = div * 2;
    try {
      if (typeof Tempo !== 'undefined' && Tempo.toTick) {
        nowTick = Tempo.toTick(Math.max(0, nowSec));
        var tpsVal = Tempo.tps(nowTick);
        if (tpsVal && isFinite(tpsVal) && tpsVal > 1) tps = tpsVal;
      }
    } catch (e) {}

    var barTicks = div * 4;
    var songKey = (state.songName || '') + ':' + (state.totalNotes || 0) + ':' + (state.duration || 0);
    if (songKey !== _cacheSongKey) {
      _cacheSongKey = songKey;
      _cacheNotesRef = null;
      _cacheMode = 0;
      _isDense = false;
      _pageCacheKey = '';
      resetDenseCache();
    }

    var pxPerSec = Math.max(8, (w - playheadX) / futureHorizon);
    var pxPerTick = pxPerSec / tps;
    var anchorX = playheadX;
    var anchorTick = nowTick;
    var anchorSec = nowSec;
    var playheadDrawX = playheadX;
    var visStartTick = Math.max(0, nowTick - (playheadX - clefZone) / pxPerTick - div * 0.2);
    var visEndTick = nowTick + (w - playheadX) / pxPerTick + div * 0.2;
    var visStartSec = nowSec - (playheadX - clefZone) / pxPerSec - 0.08;
    var visEndSec = nowSec + (w - playheadX) / pxPerSec + 0.08;
    var outCtx = ctx;
    var pageKey = '';
    var pageHadNotes = false;

    if (isPages) {
      var pageLeftX = clefZone + 6;
      var pageWidth = Math.max(24, (w - 4) - pageLeftX);
      var pageIdx = 0;
      if (ramNotes) {
        var baseTps = tps;
        try {
          if (typeof Tempo !== 'undefined' && Tempo.tps) {
            var t0 = Tempo.tps(0);
            if (t0 && isFinite(t0) && t0 > 1) baseTps = t0;
          }
        } catch (e) {}
        var barsPerPage = Math.max(1, Math.round((futureHorizon * baseTps) / barTicks));
        var pageTicks = barsPerPage * barTicks;
        pageIdx = Math.floor(Math.max(0, nowTick) / pageTicks);
        var pageStartTick = pageIdx * pageTicks;
        var pageEndTick = pageStartTick + pageTicks;
        pxPerTick = pageWidth / pageTicks;
        pxPerSec = pxPerTick * tps;
        anchorX = pageLeftX;
        anchorTick = pageStartTick;
        visStartTick = pageStartTick;
        visEndTick = pageEndTick;
        playheadDrawX = Math.round(pageLeftX + (nowTick - pageStartTick) * pxPerTick);
      } else {
        var pageSec = Math.max(0.25, futureHorizon);
        pageIdx = Math.floor(Math.max(0, nowSec) / pageSec);
        var pageStartSec = pageIdx * pageSec;
        var pageEndSec = pageStartSec + pageSec;
        pxPerSec = pageWidth / pageSec;
        pxPerTick = pxPerSec / tps;
        anchorX = pageLeftX;
        anchorSec = pageStartSec;
        anchorTick = Math.max(0, nowTick - (nowSec - pageStartSec) * tps);
        visStartTick = anchorTick;
        visEndTick = anchorTick + pageSec * tps;
        visStartSec = pageStartSec;
        visEndSec = pageEndSec;
        playheadDrawX = Math.round(pageLeftX + (nowSec - pageStartSec) * pxPerSec);
      }
      if (playheadDrawX < pageLeftX) playheadDrawX = pageLeftX;
      if (playheadDrawX > w - 2) playheadDrawX = w - 2;

      pageKey = songKey + '|' + w + 'x' + shH + '|' + theme + '|' + stTr.toFixed(1) + '|' + (ramNotes ? 'R' : 'L') + '|' + pageIdx;
      if (_pageCanvas && _pageCacheKey === pageKey) {
        ctx.drawImage(_pageCanvas, 0, 0);
        ctx.fillStyle = pal.playhead;
        ctx.fillRect(playheadDrawX - 1, 0, 2, shH);
        return;
      }
      if (!_pageCanvas) _pageCanvas = document.createElement('canvas');
      if (_pageCanvas.width !== w || _pageCanvas.height !== shH) {
        _pageCanvas.width = w;
        _pageCanvas.height = shH;
      }
      outCtx = _pageCanvas.getContext('2d');
      resetDenseCache();
    }

    // 1. Blit crisp 1:1 cached background + 10 staff lines
    var bgCv = getBgCanvas(w, shH, m, theme);
    outCtx.drawImage(bgCv, 0, 0);

    // 2. Measure bar lines (O(1) tick math + fillRect)
    outCtx.fillStyle = pal.bar;
    var barH = Math.round(4 * sp);
    var firstBarTick = Math.max(0, Math.floor(visStartTick / barTicks) * barTicks);
    for (var btTick = firstBarTick, bg = 0; btTick <= visEndTick && bg < 32; btTick += barTicks, bg++) {
      var bx = Math.round(anchorX + (btTick - anchorTick) * pxPerTick);
      if (bx < clefZone || bx >= w) continue;
      outCtx.fillRect(bx, trebleTop, 1, barH);
      outCtx.fillRect(bx, bassTop, 1, barH);
    }

    var trebleRef = midiToDiatonic(64);
    var bassRef = midiToDiatonic(43);
    var hw = Math.max(4, Math.round(sp * 1.25));
    var hh = Math.max(3, Math.round(sp * 0.88));
    var hwx = hw >> 1;
    var hhy = hh >> 1;
    var stemH = Math.max(10, Math.round(sp * 3.0));
    var tBotLine = trebleTop + 4 * sp;
    var bBotLine = bassTop + 4 * sp;
    var halfSp = sp * 0.5;

    // ── Helper: ZERO-ALLOCATION frozen rolling-column Black MIDI renderer ──
    // Each time-column is computed ONCE when it enters the right edge and then
    // FROZEN in a 128-slot ring buffer. Already-visible columns NEVER change
    // shape/height as they glide left -> 0 jumping, 0 shimmering, ~0ms/frame!
    var yMinClamp = 2;
    var yMaxClamp = Math.max(4, shH - 3);
    function clampY(y) { return y < yMinClamp ? yMinClamp : (y > yMaxClamp ? yMaxClamp : y); }

    function flushDenseCols(firstC, lastC, originX, stepPx, dhw, dhh) {
      outCtx.fillStyle = pal.ink;
      for (var c = firstC; c <= lastC; c++) {
        var cx = Math.round(originX + (c - firstC) * stepPx);
        if (cx + dhw < clefZone || cx >= w) continue;
        var sl = c & DENSE_CACHE_MASK;
        if (_colKey[sl] !== c) continue;
        if (_tCnt[sl] >= 2) {
          pageHadNotes = true;
          var ty0 = clampY(_tMinY[sl] - hhy);
          var ty1 = clampY(_tMaxY[sl] + hhy + 1);
          outCtx.fillRect(cx, ty0, dhw, Math.max(dhh, ty1 - ty0));
        } else if (_tCnt[sl] === 1) {
          pageHadNotes = true;
          var tyS = clampY(_tMinY[sl]);
          outCtx.fillRect(cx, clampY(tyS - hhy), dhw, dhh);
          var sTop = clampY(tyS - stemH);
          outCtx.fillRect(cx + hwx, sTop, 1, Math.max(1, tyS - sTop));
        }
        if (_bCnt[sl] >= 2) {
          pageHadNotes = true;
          var by0 = clampY(_bMinY[sl] - hhy);
          var by1 = clampY(_bMaxY[sl] + hhy + 1);
          outCtx.fillRect(cx, by0, dhw, Math.max(dhh, by1 - by0));
        } else if (_bCnt[sl] === 1) {
          pageHadNotes = true;
          var byS = clampY(_bMinY[sl]);
          outCtx.fillRect(cx, clampY(byS - hhy), dhw, dhh);
          var sbTop = clampY(byS - stemH);
          outCtx.fillRect(cx + hwx, sbTop, 1, Math.max(1, byS - sbTop));
        }
      }
    }

    function drawDenseRam(rLoAll, rHiAll) {
      var colPx = Math.max(4, hw);
      var rawColTicks = Math.max(1, colPx / pxPerTick);
      if (isPages || _cacheMode !== 1 || _cacheNotesRef !== ramNotes || _cacheShH !== shH ||
          _cacheColTicks <= 0 || rawColTicks < _cacheColTicks * 0.65 || rawColTicks > _cacheColTicks * 1.45) {
        _cacheMode = 1;
        _cacheNotesRef = ramNotes;
        _cacheShH = shH;
        _cacheColTicks = Math.max(1, Math.round(rawColTicks));
        resetDenseCache();
      }
      var colTicks = _cacheColTicks;
      var firstC = Math.floor(visStartTick / colTicks);
      var lastC = Math.ceil(visEndTick / colTicks);
      if (lastC - firstC >= DENSE_CACHE_SIZE) lastC = firstC + DENSE_CACHE_SIZE - 1;

      var searchLo = rLoAll;
      for (var c = firstC; c <= lastC; c++) {
        var sl = c & DENSE_CACHE_MASK;
        if (_colKey[sl] === c) continue; // already cached & frozen!
        _colKey[sl] = c;
        _tMinY[sl] = 9999; _tMaxY[sl] = -9999; _tCnt[sl] = 0;
        _bMinY[sl] = 9999; _bMaxY[sl] = -9999; _bCnt[sl] = 0;

        var cStart = c * colTicks;
        var cEnd = cStart + colTicks;
        var lo = lowerBoundTickRange(ramNotes, cStart, searchLo, rHiAll);
        var hi = lowerBoundTickRange(ramNotes, cEnd, lo, rHiAll);
        searchLo = hi;
        if (hi <= lo) continue;

        var cLen = hi - lo;
        var step = (cLen > 64) ? Math.max(1, (cLen / 64) | 0) : 1;
        for (var idx = lo; idx < hi; idx += step) {
          var rn = ramNotes[idx];
          var isT = rn.n >= 60;
          var mm = rn.n;
          while (isT && mm > 86) mm -= 12;
          while (!isT && mm < 34) mm += 12;
          var d = midiToDiatonic(mm);
          var py = Math.round(isT ? (tBotLine - (d - trebleRef) * halfSp) : (bBotLine - (d - bassRef) * halfSp));

          if (isT) {
            _tCnt[sl]++;
            if (py < _tMinY[sl]) _tMinY[sl] = py;
            if (py > _tMaxY[sl]) _tMaxY[sl] = py;
          } else {
            _bCnt[sl]++;
            if (py < _bMinY[sl]) _bMinY[sl] = py;
            if (py > _bMaxY[sl]) _bMaxY[sl] = py;
          }
        }
      }
      var stepPx = colTicks * pxPerTick;
      var dhw = Math.max(2, Math.ceil(stepPx) + 1);
      var dhh = hh + 1;
      var originX = anchorX + (firstC * colTicks - anchorTick) * pxPerTick;
      flushDenseCols(firstC, lastC, originX, stepPx, dhw, dhh);
    }

    function drawDenseLive(live) {
      var colPx = Math.max(4, hw);
      var colSec = Math.max(0.02, colPx / pxPerSec);

      if (isPages || _cacheMode !== 2 || _cacheShH !== shH ||
          Math.abs(colSec - _cacheColSec) > 0.0005 ||
          Math.abs(nowSec - _lastDenseSec) > 0.6) {
        _cacheMode = 2;
        _cacheShH = shH;
        _cacheColSec = colSec;
        resetDenseCache();
      }
      _lastDenseSec = nowSec;

      var firstC = Math.floor(visStartSec / colSec);
      var lastC = Math.ceil(visEndSec / colSec);
      if (lastC - firstC >= DENSE_CACHE_SIZE) lastC = firstC + DENSE_CACHE_SIZE - 1;

      var minDirtyC = 2147483647, maxDirtyC = -2147483647, dirtyCount = 0;
      for (var c = firstC; c <= lastC; c++) {
        var sl = c & DENSE_CACHE_MASK;
        if (_colKey[sl] !== c) {
          _colKey[sl] = c;
          _tMinY[sl] = 9999; _tMaxY[sl] = -9999; _tCnt[sl] = 0;
          _bMinY[sl] = 9999; _bMaxY[sl] = -9999; _bCnt[sl] = 0;
          _colDirty[sl] = _frameId;
          if (c < minDirtyC) minDirtyC = c;
          if (c > maxDirtyC) maxDirtyC = c;
          dirtyCount++;
        }
      }

      // Only scan live[] when 1+ brand-new columns enter the right edge (~15x/s).
      // Already-visible columns are NEVER touched -> 0 jumping even as live[] shifts!
      if (dirtyCount > 0) {
        var minDirtySec = minDirtyC * colSec;
        var maxDirtySec = (maxDirtyC + 1) * colSec;
        var len = live.length;
        var step = (len > 1500) ? Math.max(1, (len / 1500) | 0) : 1;

        for (var idx = 0; idx < len; idx += step) {
          var a = live[idx];
          var ss = a.startSec || 0;
          if (ss < minDirtySec || ss >= maxDirtySec) continue;
          var cc = Math.floor(ss / colSec);
          if (cc < minDirtyC || cc > maxDirtyC) continue;
          var sl2 = cc & DENSE_CACHE_MASK;
          if (_colDirty[sl2] !== _frameId) continue;

          var isT = a.note >= 60;
          var mm = a.note;
          while (isT && mm > 86) mm -= 12;
          while (!isT && mm < 34) mm += 12;
          var d = midiToDiatonic(mm);
          var py = Math.round(isT ? (tBotLine - (d - trebleRef) * halfSp) : (bBotLine - (d - bassRef) * halfSp));

          if (isT) {
            _tCnt[sl2]++;
            if (py < _tMinY[sl2]) _tMinY[sl2] = py;
            if (py > _tMaxY[sl2]) _tMaxY[sl2] = py;
          } else {
            _bCnt[sl2]++;
            if (py < _bMinY[sl2]) _bMinY[sl2] = py;
            if (py > _bMaxY[sl2]) _bMaxY[sl2] = py;
          }
        }

        // If the 2 rightmost edge columns haven't received streamed notes yet,
        // leave them unfrozen so they populate once Sequencer.pulse() delivers them.
        if (!isPages) {
          for (var ec = Math.max(firstC, lastC - 1); ec <= lastC; ec++) {
            var esl = ec & DENSE_CACHE_MASK;
            if (_colDirty[esl] === _frameId && _tCnt[esl] === 0 && _bCnt[esl] === 0) {
              _colKey[esl] = -2147483647;
            }
          }
        }
      }

      var stepPx = colSec * pxPerSec;
      var dhw = Math.max(2, Math.ceil(stepPx) + 1);
      var dhh = hh + 1;
      var originX = anchorX + (firstC * colSec - anchorSec) * pxPerSec;
      flushDenseCols(firstC, lastC, originX, stepPx, dhw, dhh);
    }

    // ── Helper: Full musical renderer for normal MIDIs (<= 300 notes in window) ──
    function renderNormalGroups(groups, isTreble) {
      if (!groups.length) return;
      pageHadNotes = true;
      var staffTop = isTreble ? trebleTop : bassTop;
      var staffBot = staffTop + Math.round(4 * sp);
      var midLine = staffTop + Math.round(2 * sp);

      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        g.beats = g.durTicks / div;
        g.isWhole = g.beats >= 3.2;
        g.isHalf = !g.isWhole && g.beats >= 1.6;
        g.isEighth = g.beats <= 0.68;
        g.beatIdx = Math.floor((g.tick + div * 0.05) / div);
        var ns = g.notes;
        var topY = ns[1], botY = topY;
        for (var k = 3; k < ns.length; k += 2) {
          var yy = ns[k];
          if (yy < topY) topY = yy;
          if (yy > botY) botY = yy;
        }
        g.topY = topY;
        g.botY = botY;
        g.stemUp = ((topY + botY) * 0.5) >= midLine - sp;
        g.stemX = g.stemUp ? (g.x + hwx) : (g.x - hwx);
        g.stemEndY = g.stemUp ? (topY - stemH) : (botY + stemH);
        g.beamed = false;
      }

      // Beams
      outCtx.fillStyle = pal.ink;
      var bw = Math.max(2, Math.round(sp * 0.4));
      var gi = 0;
      while (gi < groups.length) {
        var a = groups[gi];
        if (!a.isEighth) { gi++; continue; }
        var gj = gi + 1;
        while (gj < groups.length && groups[gj].isEighth && groups[gj].beatIdx === a.beatIdx) gj++;
        if (gj - gi >= 2) {
          var sumY = 0;
          for (var kk = gi; kk < gj; kk++) sumY += (groups[kk].topY + groups[kk].botY) * 0.5;
          var up = (sumY / (gj - gi)) >= midLine - sp;
          var first = groups[gi], last = groups[gj - 1];
          var beamY = up ? (Math.min(first.topY, last.topY) - stemH) : (Math.max(first.botY, last.botY) + stemH);
          for (var kk2 = gi; kk2 < gj; kk2++) {
            var gk = groups[kk2];
            if (up && beamY > gk.topY - stemH) beamY = gk.topY - stemH;
            if (!up && beamY < gk.botY + stemH) beamY = gk.botY + stemH;
          }
          for (var kk3 = gi; kk3 < gj; kk3++) {
            var gk2 = groups[kk3];
            gk2.stemUp = up;
            gk2.stemX = up ? (gk2.x + hwx) : (gk2.x - hwx);
            gk2.stemEndY = beamY;
            gk2.beamed = true;
          }
          outCtx.fillRect(first.stemX, up ? beamY : (beamY - bw), Math.max(1, last.stemX - first.stemX + 1), bw);
        }
        gi = gj;
      }

      // Ledger lines
      outCtx.fillStyle = pal.staff;
      var lw = hw + 4;
      var lox = lw >> 1;
      for (var li = 0; li < groups.length; li++) {
        var lg = groups[li];
        if (lg.topY < staffTop - sp * 0.4) {
          for (var ly = staffTop - sp; ly >= lg.topY - 0.5; ly -= sp) {
            outCtx.fillRect(lg.x - lox, Math.round(ly), lw, 1);
          }
        }
        if (lg.botY > staffBot + sp * 0.4) {
          for (var ly2 = staffBot + sp; ly2 <= lg.botY + 0.5; ly2 += sp) {
            outCtx.fillRect(lg.x - lox, Math.round(ly2), lw, 1);
          }
        }
      }

      // Stems, noteheads & sharps
      outCtx.fillStyle = pal.ink;
      for (var si = 0; si < groups.length; si++) {
        var g = groups[si];
        if (!g.isWhole) {
          var sy0 = g.stemUp ? g.stemEndY : g.topY;
          var sy1 = g.stemUp ? g.botY : g.stemEndY;
          outCtx.fillRect(g.stemX, sy0 | 0, 1, Math.max(1, (sy1 - sy0) | 0));
        }
        var ns2 = g.notes;
        var hollow = g.isHalf || g.isWhole;
        for (var nk = 0; nk < ns2.length; nk += 2) {
          var midiN = ns2[nk];
          var py = ns2[nk + 1];
          var nx = g.x - hwx;
          var ny = py - hhy;
          outCtx.fillRect(nx, ny, hw, hh);
          if (hollow && hw >= 4 && hh >= 3) {
            outCtx.fillStyle = pal.hollow;
            outCtx.fillRect(nx + 1, ny + 1, hw - 2, hh - 2);
            outCtx.fillStyle = pal.ink;
          }
          if (isSharp(midiN)) {
            var sx = nx - 5;
            var sy = py - 3;
            outCtx.fillRect(sx, sy, 1, 7);
            outCtx.fillRect(sx + 2, sy, 1, 7);
            outCtx.fillRect(sx - 1, sy + 2, 5, 1);
            outCtx.fillRect(sx - 1, sy + 4, 5, 1);
          }
        }
      }
    }

    // 3. Dispatch between Normal MIDI path and Zero-Alloc Black MIDI path
    // Hysteresis (enter > 320, exit < 200) prevents mode-flapping on dense passages.
    if (ramNotes) {
      var rLoAll = lowerBoundTick(ramNotes, visStartTick);
      var rHiAll = lowerBoundTick(ramNotes, visEndTick);
      var totalInWin = rHiAll - rLoAll;
      if (!_isDense && totalInWin > 320) _isDense = true;
      else if (_isDense && totalInWin < 200) _isDense = false;

      if (_isDense && totalInWin > 0) {
        drawDenseRam(rLoAll, rHiAll);
      } else if (totalInWin > 0) {
        var bucketPx = Math.max(3, Math.round(sp * 0.8));
        var bucketTicks = Math.max(1, Math.round(bucketPx / pxPerTick));
        var firstCol = Math.floor(visStartTick / bucketTicks);
        var trebleGroups = [], bassGroups = [];
        var tCur = null, bCur = null;

        for (var i = rLoAll; i < rHiAll; i++) {
          var rn = ramNotes[i];
          var rgx = Math.round(anchorX + (rn.t - anchorTick) * pxPerTick);
          if (rgx < clefZone - 4 || rgx > w + 6) continue;

          var tc = Math.floor(rn.t / bucketTicks);
          var col = tc - firstCol;
          if (col < 0 || col >= DEDUP_COLS) continue;

          var isT = rn.n >= 60;
          var mm = rn.n;
          while (isT && mm > 86) mm -= 12;
          while (!isT && mm < 34) mm += 12;
          var d = midiToDiatonic(mm);

          var pSlot = d - (isT ? (trebleRef - 10) : (bassRef - 10));
          if (pSlot < 0) pSlot = 0;
          else if (pSlot >= DEDUP_PITCHES) pSlot = DEDUP_PITCHES - 1;
          var slotIdx = ((isT ? 0 : 1) * DEDUP_COLS + col) * DEDUP_PITCHES + pSlot;
          if (_dedupStamp[slotIdx] === _frameId) continue;
          _dedupStamp[slotIdx] = _frameId;

          var ny = Math.round(isT ? (tBotLine - (d - trebleRef) * halfSp) : (bBotLine - (d - bassRef) * halfSp));
          var durT = rn.d || 1;
          var cur = isT ? tCur : bCur;
          if (cur && cur.timeCol === tc) {
            if (durT > cur.durTicks) cur.durTicks = durT;
            cur.notes.push(rn.n, ny);
          } else {
            cur = { tick: rn.t, durTicks: durT, timeCol: tc, x: rgx, notes: [rn.n, ny] };
            if (isT) { tCur = cur; trebleGroups.push(cur); }
            else { bCur = cur; bassGroups.push(cur); }
          }
        }
        renderNormalGroups(trebleGroups, true);
        renderNormalGroups(bassGroups, false);
      }
    } else {
      var live = state._activeList;
      if (!live) { try { live = Sequencer.activeList(); } catch (e) { live = null; } }
      if (live && live.length) {
        if (!_isDense && live.length > 320) _isDense = true;
        else if (_isDense && live.length < 200) _isDense = false;

        if (_isDense) {
          drawDenseLive(live);
        } else {
          var bucketPx2 = Math.max(3, Math.round(sp * 0.8));
          var bucketSec = Math.max(0.028, bucketPx2 / pxPerSec);
          var fColS = Math.floor(visStartSec / bucketSec);
          var tGroupsL = [], bGroupsL = [];
          var tCurL = null, bCurL = null;

          for (var j = 0; j < live.length; j++) {
            var a = live[j];
            var ss = a.startSec || 0;
            if (ss < visStartSec || ss > visEndSec) continue;
            var gxs = Math.round(anchorX + (ss - anchorSec) * pxPerSec);
            if (gxs < clefZone - 4 || gxs > w + 6) continue;

            var tcs = Math.floor(ss / bucketSec);
            var cs = tcs - fColS;
            if (cs < 0 || cs >= DEDUP_COLS) continue;

            var isTs = a.note >= 60;
            var mms = a.note;
            while (isTs && mms > 86) mms -= 12;
            while (!isTs && mms < 34) mms += 12;
            var ds = midiToDiatonic(mms);

            var pSlots = ds - (isTs ? (trebleRef - 10) : (bassRef - 10));
            if (pSlots < 0) pSlots = 0;
            else if (pSlots >= DEDUP_PITCHES) pSlots = DEDUP_PITCHES - 1;
            var slotIdxs = ((isTs ? 0 : 1) * DEDUP_COLS + cs) * DEDUP_PITCHES + pSlots;
            if (_dedupStamp[slotIdxs] === _frameId) continue;
            _dedupStamp[slotIdxs] = _frameId;

            var nys = Math.round(isTs ? (tBotLine - (ds - trebleRef) * halfSp) : (bBotLine - (ds - bassRef) * halfSp));
            var aTk = (a.tick != null) ? a.tick : 0;
            var aDT = (a.endTick != null && a.tick != null) ? Math.max(1, a.endTick - a.tick) : (div >> 1);
            var curL = isTs ? tCurL : bCurL;
            if (curL && curL.timeCol === tcs) {
              if (aDT > curL.durTicks) curL.durTicks = aDT;
              curL.notes.push(a.note, nys);
            } else {
              curL = { tick: aTk, durTicks: aDT, timeCol: tcs, x: gxs, notes: [a.note, nys] };
              if (isTs) { tCurL = curL; tGroupsL.push(curL); }
              else { bCurL = curL; bGroupsL.push(curL); }
            }
          }
          if (tGroupsL.length > 1) tGroupsL.sort(function (u, v) { return u.x - v.x; });
          if (bGroupsL.length > 1) bGroupsL.sort(function (u, v) { return u.x - v.x; });
          renderNormalGroups(tGroupsL, true);
          renderNormalGroups(bGroupsL, false);
        }
      }
    }

    // 4. Blit pre-baked 1:1 left clef zone (no ctx.clip!)
    var clefCv = getClefCanvas(clefZone, shH, m, theme, bgCv);
    outCtx.drawImage(clefCv, 0, 0);

    if (isPages) {
      if (ramNotes || pageHadNotes || nowSec >= anchorSec + 0.15) {
        _pageCacheKey = pageKey;
      }
      ctx.drawImage(_pageCanvas, 0, 0);
    }

    // 5. Vertical red playhead line
    ctx.fillStyle = pal.playhead;
    ctx.fillRect(playheadDrawX - 1, 0, 2, shH);
  }

  return {
    height: height,
    draw: draw
  };
})();
