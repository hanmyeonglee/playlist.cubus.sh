/**
 * visualizer.js — High-DPI 60fps Apple Liquid Glass Audio Visualizer
 *
 * Modes:
 *   - orb: Empty-center radial circular bar equalizer (Full Mix)
 *   - drums: Transient percussion visualizer (Kick shockwaves + Snare bursts + Hi-hat sparks)
 *   - beat: Tempo & 4/4 bar pulse visualizer synchronized to BPM/beats
 *   - wave: Layered luminous fluid silk ribbons (Melody / Harmonic focus)
 *   - spectrum: Prismatic glass bars + luminous heartbeat wave line
 */

const DEFAULT_PALETTE = [
  [217, 43, 75],
  [240, 106, 56],
  [59, 19, 50],
  [255, 180, 84],
];

function parseHexColor(hex, fallback) {
  if (typeof hex !== "string" || !/^#[0-9a-fA-F]{6}$/.test(hex)) {
    return [...fallback];
  }
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function rgba(rgb, alpha) {
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alpha})`;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function sampleSeries(arr, fps, timeSec) {
  if (!Array.isArray(arr) || arr.length === 0 || !Number.isFinite(timeSec) || timeSec < 0) {
    return 0;
  }
  const pos = Math.max(0, timeSec * fps);
  const i0 = Math.floor(pos);
  if (i0 >= arr.length - 1) return clamp01(Number(arr[arr.length - 1]) || 0);
  const frac = pos - i0;
  const v0 = Number(arr[i0]) || 0;
  const v1 = Number(arr[i0 + 1]) || 0;
  return clamp01(v0 + (v1 - v0) * frac);
}

function computeBeatInfo(beats, timeSec) {
  if (!Array.isArray(beats) || beats.length === 0 || !Number.isFinite(timeSec) || timeSec < 0) {
    return { pulse: 0, index: 0, progress: 0 };
  }
  let lo = 0;
  let hi = beats.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] <= timeSec) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return { pulse: 0, index: 0, progress: 0 };
  const dt = timeSec - beats[best];
  const pulse = dt > 0.65 ? 0 : clamp01(Math.exp(-dt * 8.2));
  const nextTime = best + 1 < beats.length ? beats[best + 1] : beats[best] + 0.5;
  const interval = Math.max(0.18, nextTime - beats[best]);
  const progress = clamp01(dt / interval);
  return { pulse, index: best, progress };
}

export function sampleTrackEnergy(analysis, timeSec, isPlaying) {
  if (!analysis || !isPlaying) {
    return {
      bass: 0.14,
      mid: 0.12,
      high: 0.1,
      peak: 0.14,
      beat: 0,
      beatIndex: 0,
      beatProgress: 0,
      kick: 0,
      snare: 0,
      hat: 0,
    };
  }
  const fps = Number(analysis.fps) > 0 ? Number(analysis.fps) : 20;
  const bass = sampleSeries(analysis.bass, fps, timeSec);
  const mid = sampleSeries(analysis.mid, fps, timeSec);
  const high = sampleSeries(analysis.high, fps, timeSec);
  const peak = sampleSeries(analysis.peaks, fps, timeSec);
  const beatInfo = computeBeatInfo(analysis.beats, timeSec);
  const beat = beatInfo.pulse;

  // Short-window positive flux (transient onset) for percussion separation
  const prevT = Math.max(0, timeSec - 0.085);
  const bassFlux = Math.max(0, bass - sampleSeries(analysis.bass, fps, prevT));
  const midFlux = Math.max(0, mid - sampleSeries(analysis.mid, fps, prevT));
  const highFlux = Math.max(0, high - sampleSeries(analysis.high, fps, prevT));

  const isDownbeat = beatInfo.index % 2 === 0;
  const kick = clamp01(bassFlux * 3.4 + beat * (isDownbeat ? 0.85 : 0.45) * bass);
  const snare = clamp01(midFlux * 3.6 + beat * (isDownbeat ? 0.28 : 0.82) * mid);
  const hat = clamp01(highFlux * 4.2 + high * 0.45 * (0.4 + beat * 0.6));

  return {
    bass,
    mid,
    high,
    peak,
    beat,
    beatIndex: beatInfo.index,
    beatProgress: beatInfo.progress,
    kick,
    snare,
    hat,
  };
}

export class AudioVisualizer {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext("2d", { alpha: true });

    this.mode = "orb"; // "orb" | "wave" | "spectrum"
    this.width = 300;
    this.height = 300;
    this.dpr = 1;

    this.currentRgb = DEFAULT_PALETTE.map((c) => [...c]);
    this.targetRgb = DEFAULT_PALETTE.map((c) => [...c]);

    this.smooth = {
      bass: 0.16,
      mid: 0.14,
      high: 0.12,
      peak: 0.16,
      beat: 0,
      kick: 0,
      snare: 0,
      hat: 0,
    };
    this.phase = 0;
    this._drumRings = [];
    this._lastDrumBeatIdx = -1;
    this._beatRings = [];
    this._lastBeatRingIdx = -1;

    this._mqlReduced =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    this.reducedMotion = Boolean(this._mqlReduced && this._mqlReduced.matches);
    this._onReducedMotionChange = (ev) => {
      this.reducedMotion = Boolean(ev.matches);
    };
    if (this._mqlReduced && typeof this._mqlReduced.addEventListener === "function") {
      this._mqlReduced.addEventListener("change", this._onReducedMotionChange);
    }

    this._barLevels = new Float32Array(44);
    this._radialLevels = new Float32Array(56);
    this._drumCaps = new Float32Array(15);
    this._drumBars = new Float32Array(15);
    this._syncSize();

    if (typeof ResizeObserver === "function") {
      this._ro = new ResizeObserver(() => this._syncSize());
      this._ro.observe(this.canvas.parentElement || this.canvas);
    }
  }

  destroy() {
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    if (this._mqlReduced && typeof this._mqlReduced.removeEventListener === "function") {
      this._mqlReduced.removeEventListener("change", this._onReducedMotionChange);
    }
  }

  setMode(mode) {
    if (
      mode === "orb" ||
      mode === "drums" ||
      mode === "beat" ||
      mode === "wave" ||
      mode === "spectrum"
    ) {
      this.mode = mode;
    }
  }

  setPalette(hexList) {
    if (!Array.isArray(hexList)) return;
    for (let i = 0; i < 4; i += 1) {
      this.targetRgb[i] = parseHexColor(hexList[i], DEFAULT_PALETTE[i]);
    }
  }

  _syncSize() {
    const parent = this.canvas.parentElement || this.canvas;
    const rect = parent.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = 1;

    if (w === this.width && h === this.height && dpr === this.dpr) return;

    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.round(w * dpr));
    this.canvas.height = Math.max(1, Math.round(h * dpr));
  }

  render(energy, dtSec, isPlaying) {
    const ctx = this.ctx;
    if (!ctx) return;

    const currentDpr = 1;
    if (currentDpr !== this.dpr) {
      this._syncSize();
    }
    if (this.width < 2 || this.height < 2) return;

    const dt = Math.min(0.05, Math.max(0.001, dtSec));

    // Cross-fade palette smoothly over ~1.2s
    const colorRate = 1 - Math.exp(-dt * 2.8);
    for (let i = 0; i < 4; i += 1) {
      for (let ch = 0; ch < 3; ch += 1) {
        this.currentRgb[i][ch] = lerp(this.currentRgb[i][ch], this.targetRgb[i][ch], colorRate);
      }
    }

    // Fast attack, smooth liquid release on audio bands
    const smoothBand = (cur, target) => {
      const rate = target > cur ? 1 - Math.exp(-dt * 20) : 1 - Math.exp(-dt * 8);
      return lerp(cur, target, rate);
    };

    const idleWave = isPlaying ? 0 : 0.04 * Math.sin(this.phase * 1.4);
    this.smooth.bass = smoothBand(this.smooth.bass, energy.bass + idleWave);
    this.smooth.mid = smoothBand(this.smooth.mid, energy.mid + idleWave * 0.7);
    this.smooth.high = smoothBand(this.smooth.high, energy.high);
    this.smooth.peak = smoothBand(this.smooth.peak, energy.peak);
    this.smooth.beat = smoothBand(this.smooth.beat, energy.beat);
    this.smooth.kick = smoothBand(this.smooth.kick, energy.kick || 0);
    this.smooth.snare = smoothBand(this.smooth.snare, energy.snare || 0);
    this.smooth.hat = smoothBand(this.smooth.hat, energy.hat || 0);

    const motionScale = this.reducedMotion ? 0.2 : 1;
    const speed = isPlaying ? 1.4 + this.smooth.bass * 1.9 : 0.45;
    this.phase += dt * speed * motionScale;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    const isCompact = this.width <= 205;
    const activeMode = this.mode;

    if (activeMode === "orb") {
      this._drawOrb(ctx, dt, isCompact);
    } else if (activeMode === "drums") {
      this._drawDrums(ctx, dt, energy, isPlaying, isCompact);
    } else if (activeMode === "beat") {
      this._drawBeat(ctx, dt, energy, isPlaying, isCompact);
    } else if (activeMode === "wave") {
      this._drawWave(ctx, isCompact);
    } else {
      this._drawSpectrum(ctx, dt, isCompact);
    }

    ctx.restore();
  }

  _drawOrb(ctx, dt, compact) {
    const w = this.width;
    const h = this.height;
    const reserveBottom = compact ? 6 : h <= 215 ? 36 : 48;
    const reserveTop = compact ? 6 : h <= 215 ? 18 : 26;
    const availH = Math.max(40, h - reserveBottom - reserveTop);
    const cx = w * 0.5;
    const cy = compact ? h * 0.5 : reserveTop + availH * 0.5;
    const minDim = Math.min(Math.max(40, w - 16), availH);
    const { bass, mid, high, peak, beat } = this.smooth;
    const [c0, c1, c2, c3] = this.currentRgb;

    // Empty center with radial multi-bar ring around it
    const innerR = minDim * (compact ? 0.22 : 0.24) * (1 + bass * 0.06 + beat * 0.04);
    const maxBarLen = Math.max(10, minDim * 0.48 - innerR);
    const barCount = compact ? 32 : 52;
    const barWidth = Math.max(2, Math.min(5.2, ((2 * Math.PI * innerR) / barCount) * 0.52));

    const attackRate = 1 - Math.exp(-dt * 24);
    const releaseRate = 1 - Math.exp(-dt * 10);

    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.lineCap = "round";

    // Single shared radial gradient instead of 52 per-bar createLinearGradient calls
    const radialGrad = ctx.createRadialGradient(cx, cy, innerR, cx, cy, innerR + maxBarLen);
    radialGrad.addColorStop(0, rgba(c0, 0.72));
    radialGrad.addColorStop(0.55, rgba(c1, 0.88));
    radialGrad.addColorStop(1, rgba(c3, 0.96));
    ctx.strokeStyle = radialGrad;
    ctx.lineWidth = barWidth;

    ctx.beginPath();
    for (let i = 0; i < barCount; i += 1) {
      const u = i / barCount;
      const sym = 1 - Math.abs(2 * u - 1);
      const bassW = Math.exp(-Math.pow((sym - 0.15) / 0.28, 2));
      const midW = Math.exp(-Math.pow((sym - 0.52) / 0.3, 2));
      const highW = Math.exp(-Math.pow((sym - 0.88) / 0.25, 2));

      const detail =
        0.54 +
        0.26 * Math.sin(i * 0.65 + this.phase * 2.8) +
        0.2 * Math.cos(i * 1.35 - this.phase * 3.9);

      const target = clamp01(
        (bass * bassW * 1.15 +
          mid * midW * 1.1 +
          high * highW * 1.05 +
          peak * 0.24 +
          beat * 0.18) *
          detail,
      );

      const prev = this._radialLevels[i];
      const level = lerp(prev, target, target > prev ? attackRate : releaseRate);
      this._radialLevels[i] = level;

      const theta = u * Math.PI * 2 - Math.PI * 0.5 + this.phase * 0.12;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);

      const barLen = Math.max(compact ? 4 : 6, level * maxBarLen * 0.94);
      ctx.moveTo(cx + cosT * innerR, cy + sinT * innerR);
      ctx.lineTo(cx + cosT * (innerR + barLen), cy + sinT * (innerR + barLen));
    }
    ctx.stroke();

    ctx.restore();
  }

  _drawDrums(ctx, dt, energy, isPlaying, compact) {
    const w = this.width;
    const h = this.height;
    const reserveBottom = compact ? 10 : h <= 215 ? 42 : 54;
    const reserveTop = compact ? 10 : h <= 215 ? 20 : 28;
    const availH = Math.max(40, h - reserveBottom - reserveTop);
    const midY = reserveTop + availH * 0.48;
    const { kick, snare, hat, beat } = this.smooth;
    const [c0, c1, c2, c3] = this.currentRgb;

    // Spawn subtle wide shockwave on strong kick hits
    const bIdx = energy.beatIndex || 0;
    if (isPlaying && bIdx !== this._lastDrumBeatIdx && energy.kick > 0.3) {
      this._lastDrumBeatIdx = bIdx;
      this._drumRings.push({
        age: 0,
        maxAge: 0.58,
        strength: energy.kick,
      });
      if (this._drumRings.length > 4) this._drumRings.shift();
    }

    const padX = compact ? Math.max(12, w * 0.08) : Math.max(24, w * 0.09);
    const usableW = Math.max(48, w - padX * 2);
    const halfMaxH = Math.max(14, availH * (compact ? 0.42 : 0.38));

    // 3 sleek mirrored percussion zones: KICK (5 bars), SNARE (5 bars), HAT (5 bars)
    const zones = [
      { label: "KICK", level: kick, colorA: c0, colorB: c1, shape: [0.62, 0.86, 1.0, 0.86, 0.62] },
      { label: "SNARE", level: snare, colorA: c1, colorB: c3, shape: [0.55, 0.82, 1.0, 0.82, 0.55] },
      { label: "HAT", level: hat, colorA: c3, colorB: [255, 255, 255], shape: [0.48, 0.76, 1.0, 0.76, 0.48] },
    ];

    const zoneGap = compact ? 8 : Math.max(14, usableW * 0.06);
    const zoneW = (usableW - zoneGap * 2) / 3;
    const barsPerZone = 5;
    const barSlot = zoneW / barsPerZone;
    const barW = Math.max(2.5, Math.min(8, barSlot * 0.58));

    ctx.save();

    // 1. Subtle kick floor glow & horizontal baseline
    const baseGlow = ctx.createRadialGradient(w * 0.5, midY, 4, w * 0.5, midY, Math.max(w, availH) * 0.48);
    baseGlow.addColorStop(0, rgba(c0, 0.14 + kick * 0.24));
    baseGlow.addColorStop(0.6, rgba(c1, 0.05 + snare * 0.1));
    baseGlow.addColorStop(1, rgba(c2, 0));
    ctx.fillStyle = baseGlow;
    ctx.fillRect(0, 0, w, h);

    // Subtle expanding kick pulse ellipse behind the bars
    const nextRings = [];
    for (const ring of this._drumRings) {
      ring.age += dt;
      if (ring.age >= ring.maxAge) continue;
      nextRings.push(ring);
      const p = ring.age / ring.maxAge;
      const ease = 1 - Math.pow(1 - p, 2.5);
      const rx = usableW * (0.16 + ease * 0.36);
      const ry = halfMaxH * (0.28 + ease * 0.72);
      ctx.strokeStyle = rgba(c0, (1 - p) * (0.24 + ring.strength * 0.32));
      ctx.lineWidth = 1.6 * (1 - p * 0.4);
      ctx.beginPath();
      ctx.ellipse(w * 0.5, midY, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    this._drumRings = nextRings;

    // Hairline center equilibrium axis
    ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padX, midY);
    ctx.lineTo(w - padX, midY);
    ctx.stroke();

    const attackRate = 1 - Math.exp(-dt * 34);
    const releaseRate = 1 - Math.exp(-dt * 12);
    const capGravity = dt * 0.62;

    ctx.globalCompositeOperation = "lighter";

    for (let z = 0; z < 3; z += 1) {
      const zone = zones[z];
      const zx = padX + z * (zoneW + zoneGap);
      // One shared vertical gradient per zone instead of 15 per-bar gradients
      const zoneGrad = ctx.createLinearGradient(0, midY - halfMaxH, 0, midY + halfMaxH);
      zoneGrad.addColorStop(0, rgba(zone.colorB, 0.94));
      zoneGrad.addColorStop(0.5, rgba(zone.colorA, 0.72));
      zoneGrad.addColorStop(1, rgba(zone.colorB, 0.94));

      for (let b = 0; b < barsPerZone; b += 1) {
        const idx = z * barsPerZone + b;
        const ripple = 0.84 + 0.16 * Math.sin(this.phase * (3.2 + z * 1.4) + b * 1.15);
        const target = clamp01((0.06 + zone.level * 0.94 + beat * (z === 0 ? 0.12 : 0.05)) * zone.shape[b] * ripple);

        const prev = this._drumBars[idx];
        const cur = lerp(prev, target, target > prev ? attackRate : releaseRate);
        this._drumBars[idx] = cur;

        // Floating peak-hold cap with gentle gravity
        if (cur >= this._drumCaps[idx]) {
          this._drumCaps[idx] = cur;
        } else {
          this._drumCaps[idx] = Math.max(cur, this._drumCaps[idx] - capGravity);
        }
        const cap = this._drumCaps[idx];

        const barHalfH = Math.max(3, cur * halfMaxH);
        const x = zx + b * barSlot + (barSlot - barW) * 0.5;
        const yTop = midY - barHalfH;
        const totalH = barHalfH * 2;

        ctx.fillStyle = zoneGrad;
        const r = barW * 0.5;
        ctx.beginPath();
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(x, yTop, barW, totalH, r);
        } else {
          ctx.rect(x, yTop, barW, totalH);
        }
        ctx.fill();

        // Crisp floating peak-hold caps (top & bottom)
        const capOffset = Math.max(barHalfH + 3, cap * halfMaxH + 3);
        const capH = 2.2;
        ctx.fillStyle = rgba([255, 255, 255], 0.55 + cur * 0.4);
        ctx.fillRect(x, midY - capOffset - capH, barW, capH);
        ctx.fillRect(x, midY + capOffset, barW, capH);
      }

      // Minimal micro-label underneath each percussion zone (hidden in compact 1x1)
      if (!compact && availH >= 110) {
        ctx.save();
        ctx.globalCompositeOperation = "source-over";
        ctx.font = "600 10px -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.textAlign = "center";
        ctx.fillStyle = rgba(zone.colorB, 0.55 + zone.level * 0.4);
        ctx.fillText(zone.label, zx + zoneW * 0.5, midY + halfMaxH + 20);
        ctx.restore();
      }
    }

    ctx.restore();
  }

  _drawBeat(ctx, dt, energy, isPlaying, compact) {
    const w = this.width;
    const h = this.height;
    const reserveBottom = compact ? 6 : h <= 215 ? 36 : 48;
    const reserveTop = compact ? 6 : h <= 215 ? 18 : 26;
    const availH = Math.max(40, h - reserveBottom - reserveTop);
    const cx = w * 0.5;
    const cy = compact ? h * 0.5 : reserveTop + availH * 0.5;
    const minDim = Math.min(Math.max(40, w - 16), availH);
    const { beat, bass } = this.smooth;
    const [c0, c1, c2, c3] = this.currentRgb;

    const beatIdx = energy.beatIndex || 0;
    const beatInBar = beatIdx % 4;
    const beatProg = isPlaying ? energy.beatProgress || 0 : (this.phase * 0.35) % 1;

    if (isPlaying && beatIdx !== this._lastBeatRingIdx) {
      this._lastBeatRingIdx = beatIdx;
      this._beatRings.push({
        age: 0,
        maxAge: beatInBar === 0 ? 0.85 : 0.62,
        isDownbeat: beatInBar === 0,
      });
      if (this._beatRings.length > 6) this._beatRings.shift();
    }

    const trackR = minDim * 0.33;

    ctx.save();
    ctx.globalCompositeOperation = "lighter";

    // 1. Expanding tempo pulse wave from the track ring
    const nextBeatRings = [];
    for (const r of this._beatRings) {
      r.age += dt;
      if (r.age >= r.maxAge) continue;
      nextBeatRings.push(r);
      const p = r.age / r.maxAge;
      const rad = trackR + p * minDim * 0.16;
      const alpha = (1 - p) * (r.isDownbeat ? 0.72 : 0.42);
      ctx.strokeStyle = rgba(r.isDownbeat ? c3 : c0, alpha);
      ctx.lineWidth = r.isDownbeat ? 2.6 : 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      ctx.stroke();
    }
    this._beatRings = nextBeatRings;

    // 2. Subtle tempo orbit circle
    ctx.strokeStyle = rgba([255, 255, 255], 0.14);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, trackR, 0, Math.PI * 2);
    ctx.stroke();

    // 3. Sweeping phase arc moving cleanly from beat to beat (4 beats per revolution)
    const startAngle = -Math.PI * 0.5 + (beatInBar / 4) * Math.PI * 2;
    const sweepAngle = startAngle + (beatProg / 4) * Math.PI * 2;
    ctx.strokeStyle = rgba(c3, 0.78);
    ctx.lineWidth = compact ? 2.4 : 3.2;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx, cy, trackR, startAngle, sweepAngle);
    ctx.stroke();

    // Orbiting phase head
    const headX = cx + Math.cos(sweepAngle) * trackR;
    const headY = cy + Math.sin(sweepAngle) * trackR;
    ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
    ctx.beginPath();
    ctx.arc(headX, headY, compact ? 3 : 4.2, 0, Math.PI * 2);
    ctx.fill();

    // 4. Four 4/4 measure beat nodes (12, 3, 6, 9 o'clock)
    for (let b = 0; b < 4; b += 1) {
      const theta = -Math.PI * 0.5 + (b / 4) * Math.PI * 2;
      const nx = cx + Math.cos(theta) * trackR;
      const ny = cy + Math.sin(theta) * trackR;
      const isActive = b === beatInBar && isPlaying;
      const isDownbeat = b === 0;
      const baseNodeR = compact ? (isDownbeat ? 5 : 3.6) : isDownbeat ? 7.5 : 5.5;
      const nodeR = baseNodeR + (isActive ? beat * (compact ? 4 : 6.5) : 0);

      if (isActive) {
        const halo = ctx.createRadialGradient(nx, ny, 0, nx, ny, nodeR * 2.8);
        halo.addColorStop(0, rgba(isDownbeat ? c3 : c0, 0.65 * beat));
        halo.addColorStop(1, rgba(c2, 0));
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(nx, ny, nodeR * 2.8, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = isActive
        ? "rgba(255, 255, 255, 0.96)"
        : rgba(isDownbeat ? c3 : c1, isDownbeat ? 0.55 : 0.34);
      ctx.beginPath();
      ctx.arc(nx, ny, nodeR, 0, Math.PI * 2);
      ctx.fill();
    }

    // 5. Minimal central horizontal beat-bar gauge (reacts purely to beat pulse)
    const barW = minDim * (0.2 + beat * 0.14 + bass * 0.06);
    const barH = compact ? 3 : 4;
    const barGrad = ctx.createLinearGradient(cx - barW * 0.5, cy, cx + barW * 0.5, cy);
    barGrad.addColorStop(0, rgba(c0, 0.3));
    barGrad.addColorStop(0.5, rgba(c3, 0.85 + beat * 0.15));
    barGrad.addColorStop(1, rgba(c1, 0.3));
    ctx.fillStyle = barGrad;
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") {
      ctx.roundRect(cx - barW * 0.5, cy - barH * 0.5, barW, barH, barH * 0.5);
    } else {
      ctx.rect(cx - barW * 0.5, cy - barH * 0.5, barW, barH);
    }
    ctx.fill();

    ctx.restore();
  }

  _drawWave(ctx, compact = false) {
    const w = this.width;
    const h = this.height;
    const reserveBottom = compact ? 6 : h <= 215 ? 38 : 50;
    const reserveTop = compact ? 6 : h <= 215 ? 16 : 24;
    const availH = Math.max(40, h - reserveBottom - reserveTop);
    const midY = reserveTop + availH * 0.5;
    const { bass, mid, high, beat } = this.smooth;
    const [c0, c1, c2, c3] = this.currentRgb;

    // Soft central ambient glow
    const glow = ctx.createRadialGradient(w * 0.5, midY, 8, w * 0.5, midY, Math.max(w, availH) * 0.52);
    glow.addColorStop(0, rgba(c0, 0.22 + bass * 0.22));
    glow.addColorStop(0.6, rgba(c1, 0.08 + mid * 0.1));
    glow.addColorStop(1, rgba(c2, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    const layers = [
      { color: c0, freq: 1.8, speed: 1.0, amp: 0.22 * (0.4 + bass * 0.95), alpha: 0.42, width: 2.4, phaseOff: 0 },
      { color: c1, freq: 2.5, speed: -1.35, amp: 0.19 * (0.35 + mid * 0.9), alpha: 0.46, width: 2.2, phaseOff: 1.4 },
      { color: c3, freq: 3.3, speed: 1.75, amp: 0.14 * (0.3 + high * 0.95 + beat * 0.28), alpha: 0.62, width: 1.8, phaseOff: 2.8 },
      { color: [255, 255, 255], freq: 2.1, speed: 1.25, amp: 0.16 * (0.28 + bass * 0.65 + beat * 0.24), alpha: 0.65, width: 1.4, phaseOff: 0.7 },
    ];

    const steps = Math.max(36, Math.floor(w / 5));

    ctx.save();
    ctx.globalCompositeOperation = "lighter";

    for (const layer of layers) {
      const points = [];
      for (let i = 0; i <= steps; i += 1) {
        const u = i / steps;
        const x = u * w;
        // Smooth Hann-like envelope so ribbons taper gently into the glass edges
        const env = Math.sin(u * Math.PI);
        const envSoft = env * env;
        const primary = Math.sin(u * Math.PI * 2 * layer.freq + this.phase * layer.speed + layer.phaseOff);
        const harmonic = 0.42 * Math.sin(u * Math.PI * 4.2 * layer.freq - this.phase * 1.6 + layer.phaseOff);
        const offset = Math.max(-availH * 0.46, Math.min(availH * 0.46, (primary + harmonic) * availH * layer.amp * envSoft));
        const y = midY + offset;
        points.push([x, y]);
      }

      // Soft luminous ribbon body fill
      ctx.beginPath();
      ctx.moveTo(points[0][0], points[0][1]);
      for (let i = 1; i < points.length; i += 1) {
        ctx.lineTo(points[i][0], points[i][1]);
      }
      ctx.lineTo(w, midY);
      ctx.lineTo(0, midY);
      ctx.closePath();

      const fillGrad = ctx.createLinearGradient(0, midY - availH * 0.4, 0, midY + availH * 0.4);
      fillGrad.addColorStop(0, rgba(layer.color, layer.alpha * 0.35));
      fillGrad.addColorStop(0.5, rgba(layer.color, layer.alpha * 0.14));
      fillGrad.addColorStop(1, rgba(layer.color, 0));
      ctx.fillStyle = fillGrad;
      ctx.fill();

      // Crisp specular crest stroke
      ctx.beginPath();
      ctx.moveTo(points[0][0], points[0][1]);
      for (let i = 1; i < points.length; i += 1) {
        ctx.lineTo(points[i][0], points[i][1]);
      }
      ctx.strokeStyle = rgba(layer.color, Math.min(0.95, layer.alpha + 0.28));
      ctx.lineWidth = layer.width;
      ctx.stroke();
    }

    ctx.restore();
  }

  _drawSpectrum(ctx, dt, compact = false) {
    const w = this.width;
    const h = this.height;
    const { bass, mid, high, peak, beat } = this.smooth;
    const [c0, c1, c2, c3] = this.currentRgb;

    const padX = compact ? Math.max(10, w * 0.06) : Math.max(18, w * 0.06);
    const padTop = compact ? 14 : h <= 215 ? 24 : Math.max(36, h * 0.16);
    const padBottom = compact ? 14 : h <= 215 ? 40 : Math.max(54, h * 0.22);
    const usableW = Math.max(32, w - padX * 2);
    const usableH = Math.max(24, h - padTop - padBottom);
    const baseY = h - padBottom;

    const minBars = compact ? 12 : 22;
    const barCount = Math.min(this._barLevels.length, Math.max(minBars, Math.floor(usableW / (compact ? 8 : 10))));
    const slotW = usableW / barCount;
    const barW = Math.max(2.5, Math.min(9, slotW * 0.58));

    const heartbeatPts = [];
    // Single shared vertical bar gradient (eliminates 44 per-bar createLinearGradient allocations)
    const barGrad = ctx.createLinearGradient(0, baseY, 0, padTop);
    barGrad.addColorStop(0, rgba(c2, 0.35));
    barGrad.addColorStop(0.45, rgba(c0, 0.78));
    barGrad.addColorStop(0.82, rgba(c1, 0.88));
    barGrad.addColorStop(1, rgba(c3, 0.96));
    ctx.fillStyle = barGrad;

    for (let i = 0; i < barCount; i += 1) {
      const u = i / (barCount - 1);
      // Shape spectrum across bass (left), mid (center), high (right) with musical symmetry
      const bassWeight = Math.exp(-Math.pow((u - 0.18) / 0.24, 2));
      const midWeight = Math.exp(-Math.pow((u - 0.5) / 0.26, 2));
      const highWeight = Math.exp(-Math.pow((u - 0.84) / 0.22, 2));

      const detail =
        0.52 +
        0.28 * Math.sin(i * 0.72 + this.phase * 3.1) +
        0.2 * Math.cos(i * 1.45 - this.phase * 4.2);

      const target = clamp01(
        (bass * bassWeight * 1.18 +
          mid * midWeight * 1.12 +
          high * highWeight * 1.05 +
          peak * 0.22 +
          beat * 0.14 * (1 - Math.abs(u - 0.5))) *
          detail,
      );

      const attackRate = 1 - Math.exp(-dt * 26);
      const releaseRate = 1 - Math.exp(-dt * 11);
      this._barLevels[i] = lerp(
        this._barLevels[i],
        target,
        target > this._barLevels[i] ? attackRate : releaseRate,
      );
      const level = this._barLevels[i];
      const barH = Math.max(5, level * usableH * 0.88);
      const x = padX + i * slotW + (slotW - barW) * 0.5;
      const y = baseY - barH;

      const radius = barW * 0.5;
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, barW, barH, [radius, radius, 2, 2]);
      } else {
        ctx.rect(x, y, barW, barH);
      }
      ctx.fill();

      heartbeatPts.push([x + barW * 0.5, y - 6 - beat * 5]);
    }

    // Luminous heartbeat wave line gliding over the bar peaks
    if (heartbeatPts.length > 2) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.beginPath();
      ctx.moveTo(heartbeatPts[0][0], heartbeatPts[0][1]);
      for (let i = 1; i < heartbeatPts.length - 1; i += 1) {
        const xc = (heartbeatPts[i][0] + heartbeatPts[i + 1][0]) * 0.5;
        const yc = (heartbeatPts[i][1] + heartbeatPts[i + 1][1]) * 0.5;
        ctx.quadraticCurveTo(heartbeatPts[i][0], heartbeatPts[i][1], xc, yc);
      }
      const last = heartbeatPts[heartbeatPts.length - 1];
      ctx.lineTo(last[0], last[1]);

      const lineGrad = ctx.createLinearGradient(padX, 0, w - padX, 0);
      lineGrad.addColorStop(0, rgba(c0, 0.85));
      lineGrad.addColorStop(0.5, "rgba(255, 255, 255, 0.95)");
      lineGrad.addColorStop(1, rgba(c3, 0.9));

      ctx.strokeStyle = lineGrad;
      ctx.lineWidth = 2 + beat * 0.8;
      ctx.stroke();
      ctx.restore();
    }
  }
}
