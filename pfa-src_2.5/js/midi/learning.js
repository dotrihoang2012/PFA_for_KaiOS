/**
 * learning.js — Interactive Piano Learning Mode for PFA (KaiOS 2.5 & 3.0).
 *
 * Supports:
 *  - Real-time Microphone piano pitch detection (2-pass YIN + Targeted Goertzel
 *    for chords, DC removal, parabolic interpolation, onset re-strike detection)
 *  - T9 Keypad input (1-9, *, 0, # mapped to 12 chromatic pitch classes C..B)
 *  - Wait Mode (freezes sequencer on target note until played) & Flow Mode (scored)
 *  - Hand Practice (Right / Left / Both) with automatic muting of player's hand
 *  - Compact 240x320 HUD overlay (Score, Combo, Accuracy, live MIC tuner pill,
 *    waiting note prompt, and target key highlights on keyboard)
 *
 * Strictly ES5 for KaiOS 2.5 (Gecko 48) precompile compatibility.
 */
var LearningMode = (function () {
  'use strict';

  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var T9_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
  var IS_BLACK = [0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0];

  var _micCtx = null;
  var _micStream = null;
  var _micSource = null;
  var _micAnalyser = null;
  var _micBuf = null;
  var _micActive = false;
  var _micStarting = false;
  var _micErr = '';

  var _yinDiff = new Float32Array(1024);

  var _micMidi = -1;
  var _micFreq = 0;
  var _micCents = 0;
  var _micRms = 0;
  var _stableMidi = -1;
  var _stableFrames = 0;
  var _lastHitMidi = -1;
  var _lastHitTime = 0;
  var _lastHitRms = 0;
  var _minRmsSinceHit = 1.0;

  var _waiting = [];
  var _heardUntil = new Float64Array(128);
  var _songKey = '';
  var _lastSec = -999;

  var _stats = { score: 0, combo: 0, maxCombo: 0, perfect: 0, good: 0, miss: 0 };
  var _fbText = '';
  var _fbColor = '#ffffff';
  var _fbUntil = 0;

  function midiName(m) {
    return NOTE_NAMES[m % 12] + (Math.floor(m / 12) - 1);
  }

  function isEnabled(st) {
    if (!st || !st.learningMode) return false;
    try {
      if (typeof window.isPlaybackLocked === 'function' && window.isPlaybackLocked()) {
        return false;
      }
    } catch (e) {}
    // Hide on player when cleared (no loaded MIDI/Note file)
    var hasSong = !!(st.fileName || (st.notes && st.notes.length > 0));
    if (!hasSong) return false;
    return true;
  }

  function isPlayerNote(st, midi) {
    var hand = (st && st.learningHand) ? st.learningHand : 'both';
    if (hand === 'both') return true;
    if (hand === 'left') return midi < 60;
    return midi >= 60;
  }

  function matchMidi(st, detectedMidi, targetMidi) {
    if (st && st.learningOctave === 'exact') return detectedMidi === targetMidi;
    return (detectedMidi % 12) === (targetMidi % 12);
  }

  function resetStats() {
    _stats.score = 0;
    _stats.combo = 0;
    _stats.maxCombo = 0;
    _stats.perfect = 0;
    _stats.good = 0;
    _stats.miss = 0;
    _waiting = [];
    _fbText = '';
    _fbUntil = 0;
    _lastHitMidi = -1;
    _lastHitTime = 0;
    for (var z = 0; z < 128; z++) _heardUntil[z] = 0;
  }

  function showFeedback(text, color) {
    _fbText = text;
    _fbColor = color;
    _fbUntil = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) + 650;
  }

  // ── Microphone Lifecycle (KaiOS 2.5 mozGetUserMedia + KaiOS 3.0 mediaDevices) ──
  function stopMic() {
    _micStarting = false;
    _micActive = false;
    _micMidi = -1;
    _micFreq = 0;
    _micCents = 0;
    _micRms = 0;
    try {
      if (_micStream) {
        var tracks = _micStream.getTracks ? _micStream.getTracks() : [];
        for (var i = 0; i < tracks.length; i++) tracks[i].stop();
        if (_micStream.stop) _micStream.stop();
      }
    } catch (e) {}
    try { if (_micSource && _micSource.disconnect) _micSource.disconnect(); } catch (e2) {}
    _micStream = null;
    _micSource = null;
    _micAnalyser = null;
  }

  function attachStream(stream) {
    _micStarting = false;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!_micCtx && AC) _micCtx = new AC();
      if (!_micCtx) { _micErr = 'No AudioCtx'; return; }
      if (_micCtx.state === 'suspended' && _micCtx.resume) _micCtx.resume();
      _micStream = stream;
      _micSource = _micCtx.createMediaStreamSource(stream);
      _micAnalyser = _micCtx.createAnalyser();
      _micAnalyser.fftSize = 2048;
      _micAnalyser.smoothingTimeConstant = 0;
      _micSource.connect(_micAnalyser);
      _micBuf = new Float32Array(_micAnalyser.fftSize);
      _micActive = true;
      _micErr = '';
    } catch (e) {
      _micErr = 'Mic Init Err';
      stopMic();
    }
  }

  function startMic() {
    if (_micActive || _micStarting) return;
    _micStarting = true;
    _micErr = '';

    var constraints = {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    };

    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        navigator.mediaDevices.getUserMedia(constraints).then(attachStream, function () {
          navigator.mediaDevices.getUserMedia({ audio: true }).then(attachStream, function () {
            _micStarting = false;
            _micErr = 'Mic Denied';
          });
        });
        return;
      }
      var legacy = navigator.mozGetUserMedia || navigator.webkitGetUserMedia || navigator.getUserMedia;
      if (legacy) {
        legacy.call(navigator, { audio: true }, attachStream, function () {
          _micStarting = false;
          _micErr = 'Mic Denied';
        });
        return;
      }
      _micStarting = false;
      _micErr = 'No Mic API';
    } catch (e) {
      _micStarting = false;
      _micErr = 'Mic Err';
    }
  }

  // ── 2-Pass YIN Pitch Detector (Accurate +/- 2 cents, KaiOS-friendly CPU) ──
  function detectPitchYIN(buf, sr, gateRms) {
    var n = buf.length;
    var mean = 0;
    for (var i = 0; i < n; i++) mean += buf[i];
    mean /= n;

    var sumSq = 0;
    for (var j = 0; j < n; j++) {
      var v = buf[j] - mean;
      buf[j] = v;
      sumSq += v * v;
    }
    var rms = Math.sqrt(sumSq / n);
    if (rms < gateRms) return { midi: -1, freq: 0, cents: 0, rms: rms };

    var half = n >> 1; // 1024
    var minTau = Math.max(16, Math.floor(sr / 2100));
    var maxTau = Math.min(half - 2, Math.floor(sr / 62));

    // Pass 1: compute full CMNDF across [1..maxTau]
    var runningSum = 0;
    _yinDiff[0] = 1;
    for (var tau = 1; tau <= maxTau; tau++) {
      var diff = 0;
      for (var k = 0; k < half; k++) {
        var d = buf[k] - buf[k + tau];
        diff += d * d;
      }
      runningSum += diff;
      _yinDiff[tau] = runningSum > 0 ? (diff * tau / runningSum) : 1;
    }

    // Pass 2: find first valley < 0.12 and walk to its TRUE local minimum
    var bestTau = -1;
    for (var t2 = minTau; t2 <= maxTau; t2++) {
      if (_yinDiff[t2] < 0.12) {
        while (t2 + 1 <= maxTau && _yinDiff[t2 + 1] < _yinDiff[t2]) t2++;
        bestTau = t2;
        break;
      }
    }
    if (bestTau < 0) {
      var minVal = 0.20;
      for (var t3 = minTau; t3 <= maxTau; t3++) {
        if (_yinDiff[t3] < minVal) { minVal = _yinDiff[t3]; bestTau = t3; }
      }
    }
    if (bestTau < minTau || bestTau >= maxTau) return { midi: -1, freq: 0, cents: 0, rms: rms };

    var s0 = _yinDiff[bestTau - 1];
    var s1 = _yinDiff[bestTau];
    var s2 = _yinDiff[bestTau + 1];
    var denom = 2 * (2 * s1 - s2 - s0);
    var shift = Math.abs(denom) > 1e-6 ? (s2 - s0) / denom : 0;
    if (shift < -0.5) shift = -0.5;
    if (shift > 0.5) shift = 0.5;

    var freq = sr / (bestTau + shift);
    var exactMidi = 69 + 12 * (Math.log(freq / 440) / Math.LN2);
    var midi = Math.round(exactMidi);
    var cents = Math.round((exactMidi - midi) * 100);
    if (midi < 21 || midi > 108 || Math.abs(cents) > 42) {
      return { midi: -1, freq: 0, cents: 0, rms: rms };
    }
    return { midi: midi, freq: freq, cents: cents, rms: rms };
  }

  function goertzelRatio(buf, sr, freq, rms) {
    if (rms <= 0) return 0;
    var n = buf.length;
    var k = Math.round((n * freq) / sr);
    var w = (2 * Math.PI * k) / n;
    var coeff = 2 * Math.cos(w);
    var s0 = 0, s1 = 0, s2 = 0;
    for (var i = 0; i < n; i++) {
      s0 = buf[i] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    var power = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
    var mag = Math.sqrt(power) / (n * 0.5);
    return mag / rms;
  }

  function markHit(noteObj, label, color, pts, detMidi, detRms, nowPerf) {
    noteObj._lmState = 'hit';
    if (noteObj.note >= 0 && noteObj.note < 128) _heardUntil[noteObj.note] = nowPerf + 260;
    _stats.combo++;
    if (_stats.combo > _stats.maxCombo) _stats.maxCombo = _stats.combo;
    _stats.score += pts + _stats.combo * 5;
    showFeedback(label, color);
    if (detMidi >= 0) {
      _lastHitMidi = detMidi;
      _lastHitTime = nowPerf;
      _lastHitRms = detRms;
      _minRmsSinceHit = detRms;
    }
  }

  function processMicFrame(st, nowPerf) {
    if (!_micActive || !_micAnalyser || !_micBuf || !_micCtx) return;
    if (_micCtx.state === 'suspended' && _micCtx.resume) {
      try { _micCtx.resume(); } catch (e) {}
    }
    _micAnalyser.getFloatTimeDomainData(_micBuf);

    var gatePct = (st.learningMicGate != null && isFinite(st.learningMicGate)) ? st.learningMicGate : 18;
    var gateRms = 0.004 + (gatePct / 100) * 0.09;
    var res = detectPitchYIN(_micBuf, _micCtx.sampleRate, gateRms);
    _micMidi = res.midi;
    _micFreq = res.freq;
    _micCents = res.cents;
    _micRms = res.rms;

    if (res.rms < _minRmsSinceHit) _minRmsSinceHit = res.rms;
    if (res.midi < 0) {
      _stableFrames = 0;
      _stableMidi = -1;
      return;
    }
    if (res.midi === _stableMidi) _stableFrames++;
    else { _stableMidi = res.midi; _stableFrames = 1; }
    if (_stableFrames < 2) return;

    // Light up the heard piano key right away (even while paused/free-playing!)
    if (res.midi >= 0 && res.midi < 128) {
      _heardUntil[res.midi] = nowPerf + 240;
    }

    var isPlay = false;
    var nowSec = 0;
    var live = null;
    try {
      if (typeof Sequencer !== 'undefined') {
        if (Sequencer.isPlaying) isPlay = !!Sequencer.isPlaying();
        if (Sequencer.getTime) nowSec = Sequencer.getTime();
        if (Sequencer.activeList) live = Sequencer.activeList();
      }
    } catch (e2) {}
    if (!isPlay || !live) return;

    var sameAsLast = (_lastHitMidi >= 0) && matchMidi(st, res.midi, _lastHitMidi);
    var dtSinceHit = nowPerf - _lastHitTime;
    var isFreshStrike = !sameAsLast ||
      (dtSinceHit > 220 && (_minRmsSinceHit < _lastHitRms * 0.72 || res.rms > _minRmsSinceHit * 1.32)) ||
      dtSinceHit > 550;
    if (!isFreshStrike) return;

    var practice = st.learningPractice || 'wait';
    if (practice === 'wait' && _waiting.length > 0) {
      var matchedAny = false;
      for (var i = 0; i < _waiting.length; i++) {
        var wn = _waiting[i];
        if (wn._lmState === 'hit') continue;
        if (matchMidi(st, res.midi, wn.note)) {
          _stats.perfect++;
          markHit(wn, 'PERFECT!', '#4ade80', 100, res.midi, res.rms, nowPerf);
          matchedAny = true;
        }
      }
      if (_waiting.length >= 2) {
        for (var c = 0; c < _waiting.length; c++) {
          var cn = _waiting[c];
          if (cn._lmState === 'hit') continue;
          var f0 = 440 * Math.pow(2, (cn.note - 69) / 12);
          var e1 = goertzelRatio(_micBuf, _micCtx.sampleRate, f0, res.rms);
          var e2 = goertzelRatio(_micBuf, _micCtx.sampleRate, f0 * 2, res.rms);
          if (e1 > 0.24 || (e1 + e2) > 0.38) {
            _stats.perfect++;
            markHit(cn, 'CHORD!', '#4ade80', 100, res.midi, res.rms, nowPerf);
            matchedAny = true;
          }
        }
      }
      if (matchedAny) {
        var nextW = [];
        for (var k = 0; k < _waiting.length; k++) {
          if (_waiting[k]._lmState !== 'hit') nextW.push(_waiting[k]);
        }
        _waiting = nextW;
      }
    } else if (practice === 'flow') {
      var best = null, bestErr = 999;
      for (var j = 0; j < live.length; j++) {
        var a = live[j];
        if (a._lmState === 'hit' || a._lmState === 'miss') continue;
        if (!isPlayerNote(st, a.note)) continue;
        if (!matchMidi(st, res.midi, a.note)) continue;
        var err = Math.abs((a.startSec || 0) - nowSec);
        if (err <= 0.28 && err < bestErr) { best = a; bestErr = err; }
      }
      if (best) {
        if (bestErr <= 0.12) {
          _stats.perfect++;
          markHit(best, 'PERFECT!', '#4ade80', 100, res.midi, res.rms, nowPerf);
        } else {
          _stats.good++;
          markHit(best, 'GOOD', '#facc15', 60, res.midi, res.rms, nowPerf);
        }
      }
    }
  }

  // ── Sequencer Hooks ──
  // Returns the exact tick to freeze at (>= 0) when waiting for a falling note,
  // or -1 when playback should advance normally.
  function getHoldTick(active, candSec) {
    var st = null;
    try { st = Store.getState(); } catch (e) {}
    if (!isEnabled(st)) { _waiting = []; return -1; }

    var sk = (st.fileName || '') + ':' + (st.totalNotes || 0);
    if (sk !== _songKey || candSec < _lastSec - 0.5) {
      _songKey = sk;
      resetStats();
    }
    _lastSec = candSec;

    var practice = st.learningPractice || 'wait';
    if (practice === 'flow') {
      _waiting = [];
      for (var i = 0; i < active.length; i++) {
        var a = active[i];
        if (a._lmState === 'hit' || a._lmState === 'miss') continue;
        if (!isPlayerNote(st, a.note)) continue;
        if (candSec - (a.startSec || 0) > 0.28) {
          a._lmState = 'miss';
          _stats.miss++;
          _stats.combo = 0;
          showFeedback('MISS', '#f87171');
        }
      }
      return -1;
    }

    // Wait mode: find the EARLIEST unhit player note that has reached candSec.
    // Clamping tick to its exact tick guarantees we NEVER skip over any note,
    // even on a frame drop or at t=0!
    var minStartSec = 1e18;
    var minTick = -1;
    for (var j = 0; j < active.length; j++) {
      var b = active[j];
      if (b._lmState === 'hit') continue;
      if (!isPlayerNote(st, b.note)) continue;
      var ss = b.startSec || 0;
      if (ss <= candSec + 0.015) {
        if (ss < minStartSec) {
          minStartSec = ss;
          minTick = (b.tick != null) ? b.tick : 0;
        }
      }
    }

    if (minTick < 0) {
      _waiting = [];
      return -1;
    }

    // Collect all unhit player notes in the same chord (within 40ms of earliest due note)
    var due = [];
    for (var k = 0; k < active.length; k++) {
      var c = active[k];
      if (c._lmState === 'hit') continue;
      if (!isPlayerNote(st, c.note)) continue;
      var css = c.startSec || 0;
      if (css <= minStartSec + 0.04) {
        due.push(c);
      }
    }
    _waiting = due;
    return minTick;
  }

  function shouldHold(active, nowSec) {
    return getHoldTick(active, nowSec) >= 0;
  }

  function shouldMuteNote(midi) {
    var st = null;
    try { st = Store.getState(); } catch (e) {}
    if (!isEnabled(st)) return false;
    if (isPlayerNote(st, midi)) return true;
    return st.learningAutoOther === false;
  }

  // ── Keypad Input Hook (1-9, *, 0, # -> pitch class 0..11) ──
  function handleKey(keyStr) {
    var st = null;
    try { st = Store.getState(); } catch (e) {}
    if (!isEnabled(st) || (st.learningInput || 'mic') !== 'keypad') return false;

    var pc = -1;
    for (var i = 0; i < T9_KEYS.length; i++) {
      if (T9_KEYS[i] === keyStr) { pc = i; break; }
    }
    if (pc < 0) return false;

    var nowPerf = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    var practice = st.learningPractice || 'wait';

    // Play feedback tone via Synth if available
    var playMidi = 60 + pc;
    if (practice === 'wait' && _waiting.length > 0) {
      var matched = null;
      for (var w = 0; w < _waiting.length; w++) {
        if (_waiting[w]._lmState !== 'hit' && (_waiting[w].note % 12) === pc) {
          matched = _waiting[w];
          break;
        }
      }
      if (matched) {
        playMidi = matched.note;
        _stats.perfect++;
        markHit(matched, 'PERFECT!', '#4ade80', 100, -1, 0, nowPerf);
        var nextW = [];
        for (var k = 0; k < _waiting.length; k++) {
          if (_waiting[k]._lmState !== 'hit') nextW.push(_waiting[k]);
        }
        _waiting = nextW;
      } else {
        _stats.combo = 0;
        showFeedback('WRONG', '#f87171');
      }
    } else if (practice === 'flow') {
      var live = null, nowSec = 0;
      try {
        if (typeof Sequencer !== 'undefined') {
          live = Sequencer.activeList();
          nowSec = Sequencer.getTime();
        }
      } catch (e2) {}
      if (live) {
        var best = null, bestErr = 999;
        for (var j = 0; j < live.length; j++) {
          var a = live[j];
          if (a._lmState === 'hit' || a._lmState === 'miss') continue;
          if (!isPlayerNote(st, a.note)) continue;
          if ((a.note % 12) !== pc) continue;
          var err = Math.abs((a.startSec || 0) - nowSec);
          if (err <= 0.25 && err < bestErr) { best = a; bestErr = err; }
        }
        if (best) {
          playMidi = best.note;
          if (bestErr <= 0.11) {
            _stats.perfect++;
            markHit(best, 'PERFECT!', '#4ade80', 100, -1, 0, nowPerf);
          } else {
            _stats.good++;
            markHit(best, 'GOOD', '#facc15', 60, -1, 0, nowPerf);
          }
        } else {
          _stats.combo = 0;
          showFeedback('MISS', '#fb923c');
        }
      }
    }

    if (playMidi >= 0 && playMidi < 128) _heardUntil[playMidi] = nowPerf + 240;
    try {
      if (typeof Synth !== 'undefined' && Synth.noteOn) {
        Synth.noteOn(playMidi, 0, 100, 0, 0.35);
      }
    } catch (e3) {}
    return true;
  }

  // ── Canvas HUD & Target Key Overlay ──
  function draw(st, ctx, w, h) {
    if (!isEnabled(st)) {
      if (_micActive || _micStarting) stopMic();
      if (_waiting.length) _waiting = [];
      return;
    }

    // When stopped, reset Learning Mode stats & waiting prompt back to initial state
    if (st.play === 'stop') {
      if (_stats.score || _stats.combo || _stats.perfect || _stats.good || _stats.miss || _waiting.length || _fbText) {
        resetStats();
      }
    }

    var inp = st.learningInput || 'mic';
    if (inp === 'mic') {
      if (!_micActive && !_micStarting && !_micErr) startMic();
    } else {
      if (_micActive || _micStarting) stopMic();
    }

    var nowPerf = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (inp === 'mic' && _micActive) {
      processMicFrame(st, nowPerf);
    }

    var shH = (typeof SheetMusic !== 'undefined' && SheetMusic.height) ? SheetMusic.height(st, h) : 0;
    var kbH = (typeof Keyboard !== 'undefined' && Keyboard.height) ? Keyboard.height(st) : 60;
    var hitY = h - kbH;
    var topY = shH + 4;

    function drawBox(bx, by, bw, bh, bg, bd, showBorder, isFloat) {
      if (isFloat) {
        var r = 4;
        ctx.beginPath();
        ctx.moveTo(bx + r, by);
        ctx.lineTo(bx + bw - r, by);
        ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
        ctx.lineTo(bx + bw, by + bh - r);
        ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - r, by + bh);
        ctx.lineTo(bx + r, by + bh);
        ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - r);
        ctx.lineTo(bx, by + r);
        ctx.quadraticCurveTo(bx, by, bx + r, by);
        ctx.closePath();
        ctx.fillStyle = bg;
        ctx.fill();
        if (showBorder) {
          ctx.strokeStyle = bd;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      } else {
        ctx.fillStyle = bg;
        ctx.fillRect(bx, by, bw, bh);
        if (showBorder) {
          ctx.strokeStyle = bd;
          ctx.lineWidth = 1;
          ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
        }
      }
    }

    // 1. Compact Learning Score/Combo/Acc HUD (Floating, Position Left/Right, Border On/Off, RGBA)
    var totalJ = _stats.perfect + _stats.good + _stats.miss;
    var acc = totalJ ? Math.round(((_stats.perfect + _stats.good * 0.6) / totalJ) * 100) : 100;
    var hudBg = st.lmHudBgColor || 'rgba(0, 0, 0, 0.85)';
    var hudBd = st.lmHudBorderColor || '#ffffff';
    var hudTx = st.lmHudTextColor || '#ffffff';
    var hudFloat = !!st.lmHudFloating;
    var hudBorder = st.lmHudBorder !== false;
    var hudPos = (st.lmHudPos === 'right') ? 'right' : 'left';
    var hudGap = hudFloat ? 6 : 0;
    var hudW = 134, hudH = 28;
    var hudX = (hudPos === 'right') ? (w - hudW - hudGap) : hudGap;
    var hudY = shH + hudGap;
    drawBox(hudX, hudY, hudW, hudH, hudBg, hudBd, hudBorder, hudFloat);

    ctx.font = 'bold 9px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = hudTx;
    ctx.fillText('SCR ' + _stats.score + '  CMB ' + _stats.combo, hudX + 5, hudY + 11);
    var pLbl = (st.learningPractice === 'flow') ? 'FLOW' : 'WAIT';
    var spStr = (st.speed != null && isFinite(st.speed)) ? Number(st.speed).toFixed(1) + 'x' : '1.0x';
    ctx.fillText('ACC ' + acc + '%  ' + pLbl + ' ' + spStr, hudX + 5, hudY + 23);

    // 2. Live Mic Status Pill (Floating, Position Left/Right, Border On/Off, RGBA)
    if (inp === 'mic') {
      var mpW = 72, mpH = 16;
      var micBg = st.lmMicBgColor || 'rgba(0, 0, 0, 0.85)';
      var micBd = st.lmMicBorderColor || '#ffffff';
      var micTx = st.lmMicTextColor || '#ffffff';
      var micFloat = !!st.lmMicFloating;
      var micBorder = st.lmMicBorder !== false;
      var micPos = (st.lmMicPos === 'left') ? 'left' : 'right';
      var micGap = micFloat ? 6 : 0;
      var mpX = (micPos === 'right') ? (w - mpW - micGap) : micGap;
      // Stack neatly below Score Card if both are placed on the same side
      var mpY = (micPos === hudPos) ? (hudY + hudH + (micFloat ? 4 : 0)) : (shH + micGap);
      drawBox(mpX, mpY, mpW, mpH, micBg, micBd, micBorder, micFloat);
      ctx.fillStyle = micTx;
      ctx.font = 'bold 9px monospace';
      ctx.textAlign = 'center';
      var mTxt = _micErr ? _micErr : (!_micActive ? 'MIC OFF' : (_micMidi >= 0 ? ('MIC ' + midiName(_micMidi)) : 'MIC ON'));
      ctx.fillText(mTxt, mpX + mpW / 2, mpY + 11);
    }

    // 3. Light up HEARD notes on the keyboard (customizable RGBA, white pass then black pass)
    var kbStart = (st.kbStart != null) ? st.kbStart : 21;
    var kbEnd = (st.kbEnd != null) ? st.kbEnd : 108;
    var whiteCnt = 0;
    if (kbH > 0) {
      for (var mw = kbStart; mw <= kbEnd; mw++) if (!IS_BLACK[mw % 12]) whiteCnt++;
    }
    if (kbH > 0 && whiteCnt > 0) {
      var wkW = w / whiteCnt;
      var heardCol = st.lmHeardKeyColor || 'rgba(255, 255, 255, 0.85)';
      var bkH = Math.round(kbH * 0.6);

      // 3a. Heard white keys
      var wiCnt = 0;
      for (var hwM = kbStart; hwM <= kbEnd; hwM++) {
        if (IS_BLACK[hwM % 12]) continue;
        if (_heardUntil[hwM] > nowPerf) {
          var hkx = Math.round(wiCnt * wkW);
          var hkw = Math.max(3, Math.round(wkW - 1));
          ctx.fillStyle = heardCol;
          ctx.fillRect(hkx, hitY + 1, hkw, kbH - 1);
          ctx.strokeStyle = '#000000';
          ctx.lineWidth = 1;
          ctx.strokeRect(hkx + 0.5, hitY + 1.5, Math.max(1, hkw - 1), Math.max(1, kbH - 2));
        }
        wiCnt++;
      }

      // 3b. Heard black keys (drawn on top so white highlights never cover them)
      var wiCnt2 = 0;
      for (var hbM = kbStart; hbM <= kbEnd; hbM++) {
        if (!IS_BLACK[hbM % 12]) { wiCnt2++; continue; }
        if (_heardUntil[hbM] > nowPerf) {
          var bkx = Math.round(wiCnt2 * wkW - wkW * 0.33);
          var bkw = Math.max(3, Math.round(wkW * 0.66));
          ctx.fillStyle = heardCol;
          ctx.fillRect(bkx, hitY + 1, bkw, bkH - 1);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1;
          ctx.strokeRect(bkx + 0.5, hitY + 1.5, Math.max(1, bkw - 1), Math.max(1, bkH - 2));
        }
      }

      // 4. Highlight waiting target keys + Play Prompt pill (default B&W, customizable RGBA)
      if (_waiting.length > 0) {
        var prBg = st.lmPromptBgColor || 'rgba(0, 0, 0, 0.90)';
        var prBd = st.lmPromptBorderColor || '#ffffff';
        var prTx = st.lmPromptTextColor || '#ffffff';

        // Highlight hit line
        ctx.fillStyle = prBd;
        ctx.fillRect(0, hitY - 2, w, 3);

        var seenMidi = {};
        var labels = [];
        for (var wi = 0; wi < _waiting.length; wi++) {
          var tm = _waiting[wi].note;
          if (seenMidi[tm]) continue;
          seenMidi[tm] = true;
          labels.push(inp === 'mic' ? midiName(tm) : ('[' + T9_KEYS[tm % 12] + ']' + NOTE_NAMES[tm % 12]));

          if (tm >= kbStart && tm <= kbEnd) {
            var wIdx = 0;
            for (var km = kbStart; km < tm; km++) if (!IS_BLACK[km % 12]) wIdx++;
            var isBk = IS_BLACK[tm % 12] === 1;
            var kx = isBk ? Math.round(wIdx * wkW - wkW * 0.33) : Math.round(wIdx * wkW);
            var kw = Math.max(3, Math.round(isBk ? wkW * 0.66 : wkW - 1));
            var kh = isBk ? bkH : kbH;
            ctx.fillStyle = isBk ? 'rgba(255, 255, 255, 0.85)' : 'rgba(200, 200, 200, 0.85)';
            ctx.fillRect(kx, hitY + 1, kw, kh - 1);
            ctx.strokeStyle = '#000000';
            ctx.lineWidth = 1;
            ctx.strokeRect(kx + 0.5, hitY + 1.5, Math.max(1, kw - 1), Math.max(1, kh - 2));
            if (st.learningLabels !== false && kw >= 6) {
              ctx.fillStyle = '#000000';
              ctx.font = 'bold 8px monospace';
              ctx.textAlign = 'center';
              ctx.fillText(inp === 'mic' ? NOTE_NAMES[tm % 12] : T9_KEYS[tm % 12], kx + kw * 0.5, hitY + kh - 3);
            }
          }
        }

        // Play Prompt pill above hit line (Floating vs full-width flush, Border On/Off, RGBA)
        var prFloat = st.lmPromptFloating !== false;
        var prBorder = st.lmPromptBorder !== false;
        var pText = (inp === 'mic' ? 'PLAY ' : 'PRESS ') + labels.slice(0, 3).join(' + ');
        var pillW = prFloat ? Math.min(w - 12, Math.max(88, pText.length * 6.5 + 16)) : w;
        var pillX = prFloat ? Math.round((w - pillW) / 2) : 0;
        var pillY = prFloat ? (hitY - 24) : (hitY - 20);
        drawBox(pillX, pillY, pillW, 18, prBg, prBd, prBorder, prFloat);
        ctx.fillStyle = prTx;
        ctx.font = 'bold 10px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(pText, w / 2, pillY + 12);
      } else if (_fbText && _fbUntil > nowPerf) {
        ctx.font = 'bold 12px monospace';
        ctx.textAlign = 'center';
        ctx.fillStyle = _fbColor;
        ctx.fillText(_fbText, w / 2, hitY - 10);
      }
    }
  }

  return {
    isEnabled: isEnabled,
    getHoldTick: getHoldTick,
    shouldHold: shouldHold,
    shouldMuteNote: shouldMuteNote,
    handleKey: handleKey,
    draw: draw,
    stopMic: stopMic,
    reset: resetStats
  };
})();
