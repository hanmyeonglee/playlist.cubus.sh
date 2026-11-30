/**
 * visualizer.js — Resolution-Independent Pure SVG Vector Audio Visualizer
 *
 * Crisp at 4K/8K, smooth native 60fps, zero bitmap rasterization, strict CSP safe (createElementNS only).
 * Modes:
 *   - orb: Empty-center circular multi-bar radial equalizer
 *   - drums: 3-channel mirrored percussion meter (KICK / SNARE / HAT) + peak-hold caps
 *   - beat: 4/4 measure orbital tempo track + sweeping phase arc + pulse rings
 *   - wave: Layered luminous silk vector ribbons (Melody)
 *   - spectrum: Rounded vector spectrum bars + smooth heartbeat crest path
 */

const SVG_NS = "http://www.w3.org/2000/svg";

const DEFAULT_PALETTE = ["#d92b4b", "#f06a38", "#3b1332", "#ffb454"];

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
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
  constructor(svgRootEl) {
    this.svg = svgRootEl;
    this.mode = "orb";
    this.palette = [...DEFAULT_PALETTE];
    this.width = 320;
    this.height = 200;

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

    this._radialLevels = new Float32Array(36);
    this._drumBars = new Float32Array(15);
    this._drumCaps = new Float32Array(15);
    this._specLevels = new Float32Array(28);
    this._beatPulseAge = 1;
    this._lastBeatIdx = -1;
    this._kickPulseAge = 1;
    this._lastKickIdx = -1;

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

    this._syncSize();
    this._rebuildScene();

    if (typeof ResizeObserver === "function") {
      this._ro = new ResizeObserver(() => {
        const prevW = this.width;
        const prevH = this.height;
        this._syncSize();
        if (this.width !== prevW || this.height !== prevH) {
          this._rebuildScene();
        }
      });
      this._ro.observe(this.svg.parentElement || this.svg);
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
      if (this.mode !== mode) {
        this.mode = mode;
        this._rebuildScene();
      }
    }
  }

  setPalette(hexList) {
    if (!Array.isArray(hexList) || hexList.length < 4) return;
    this.palette = hexList.slice(0, 4).map((h, i) =>
      typeof h === "string" && /^#[0-9a-fA-F]{6}$/.test(h) ? h : DEFAULT_PALETTE[i],
    );
    this._updatePaletteStops();
  }

  _syncSize() {
    const parent = this.svg.parentElement || this.svg;
    let w = parent.clientWidth;
    let h = parent.clientHeight;
    if (!w || !h) {
      const rect = parent.getBoundingClientRect();
      w = rect.width;
      h = rect.height;
    }
    w = Math.max(100, Math.round(w || 320));
    h = Math.max(80, Math.round(h || 200));
    this.width = w;
    this.height = h;
    this.svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    this.svg.setAttribute("overflow", "hidden");
  }

  _updatePaletteStops() {
    const [c0, c1, c2, c3] = this.palette;
    const setStop = (id, color) => {
      const el = this._stops && this._stops[id];
      if (el) el.setAttribute("stop-color", color);
    };
    setStop("g0", c0);
    setStop("g1", c1);
    setStop("g2", c2);
    setStop("g3", c3);
    setStop("d0a", c0);
    setStop("d0b", c1);
    setStop("d1a", c1);
    setStop("d1b", c3);
    setStop("d2a", c3);
    setStop("w0", c0);
    setStop("w1", c1);
    setStop("w2", c3);
    if (this._nodes) {
      if (this._nodes.beatArc) this._nodes.beatArc.setAttribute("stroke", c3);
      if (this._nodes.beatRing) this._nodes.beatRing.setAttribute("stroke", c0);
      if (this._nodes.kickRing) this._nodes.kickRing.setAttribute("stroke", c0);
      if (this._nodes.waveStrokes) {
        this._nodes.waveStrokes[0].setAttribute("stroke", c0);
        this._nodes.waveStrokes[1].setAttribute("stroke", c1);
        this._nodes.waveStrokes[2].setAttribute("stroke", c3);
      }
      if (this._nodes.drumLabels) {
        this._nodes.drumLabels[0].setAttribute("fill", c1);
        this._nodes.drumLabels[1].setAttribute("fill", c3);
      }
    }
  }

  _rebuildScene() {
    this.svg.replaceChildren();
    const w = this.width;
    const h = this.height;
    const [c0, c1, c2, c3] = this.palette;

    const defs = svgEl("defs");
    this._stops = {};

    const mkGrad = (id, x1, y1, x2, y2, stops) => {
      const g = svgEl("linearGradient", { id, x1, y1, x2, y2 });
      for (const [key, offset, color, opacity] of stops) {
        const st = svgEl("stop", { offset, "stop-color": color, "stop-opacity": opacity });
        if (key) this._stops[key] = st;
        g.appendChild(st);
      }
      defs.appendChild(g);
    };

    mkGrad("vizGradMain", "0%", "100%", "0%", "0%", [
      ["g2", "0%", c2, "0.45"],
      ["g0", "40%", c0, "0.85"],
      ["g1", "78%", c1, "0.92"],
      ["g3", "100%", c3, "0.98"],
    ]);
    mkGrad("vizGradKick", "0%", "0%", "0%", "100%", [
      ["d0b", "0%", c1, "0.95"],
      ["d0a", "50%", c0, "0.78"],
      [null, "100%", c1, "0.95"],
    ]);
    mkGrad("vizGradSnare", "0%", "0%", "0%", "100%", [
      ["d1b", "0%", c3, "0.95"],
      ["d1a", "50%", c1, "0.78"],
      [null, "100%", c3, "0.95"],
    ]);
    mkGrad("vizGradHat", "0%", "0%", "0%", "100%", [
      [null, "0%", "#ffffff", "0.95"],
      ["d2a", "50%", c3, "0.76"],
      [null, "100%", "#ffffff", "0.95"],
    ]);
    mkGrad("vizWave0", "0%", "0%", "0%", "100%", [
      ["w0", "0%", c0, "0.30"],
      [null, "100%", c0, "0.0"],
    ]);
    mkGrad("vizWave1", "0%", "0%", "0%", "100%", [
      ["w1", "0%", c1, "0.28"],
      [null, "100%", c1, "0.0"],
    ]);
    mkGrad("vizWave2", "0%", "0%", "0%", "100%", [
      ["w2", "0%", c3, "0.24"],
      [null, "100%", c3, "0.0"],
    ]);

    this.svg.appendChild(defs);
    this._nodes = {};

    const padX = Math.max(16, Math.round(w * 0.08));
    const topPad = Math.max(30, Math.round(h * 0.16));
    const botPad = Math.max(14, Math.round(h * 0.09));
    const availW = Math.max(40, w - padX * 2);
    const availH = Math.max(40, h - topPad - botPad);
    const cx = w * 0.5;
    const cy = topPad + availH * 0.5;
    const minDim = Math.min(availW, availH);

    if (this.mode === "orb") {
      const count = w <= 205 ? 28 : 36;
      const innerR = minDim * 0.21;
      const barW = Math.max(2.0, Math.min(4.8, ((2 * Math.PI * innerR) / count) * 0.54));
      const maxOuterR = Math.max(innerR * 1.15 + 6, minDim * 0.45 - barW * 0.5);
      const group = svgEl("g", {
        "stroke-linecap": "round",
        "stroke-width": barW.toFixed(2),
      });
      const lines = [];
      for (let i = 0; i < count; i += 1) {
        const line = svgEl("line", {
          x1: cx,
          y1: cy,
          x2: cx,
          y2: cy,
          stroke: "url(#vizGradMain)",
        });
        group.appendChild(line);
        lines.push(line);
      }
      this.svg.appendChild(group);
      this._nodes.radialLines = lines;
      this._nodes.radialGeom = { cx, cy, innerR, maxLen: Math.max(8, maxOuterR - innerR * 1.1) };
    } else if (this.mode === "drums") {
      const usableW = availW;
      const showLabels = w > 205 && availH >= 88;
      const labelSpace = showLabels ? 18 : 0;
      const meterH = Math.max(28, availH - labelSpace);
      const midY = topPad + meterH * 0.5;
      const halfMaxH = Math.max(10, meterH * 0.43 - 5);
      const zoneGap = w <= 205 ? 8 : Math.max(12, usableW * 0.06);
      const zoneW = (usableW - zoneGap * 2) / 3;
      const barSlot = zoneW / 5;
      const barW = Math.max(2.4, Math.min(8, barSlot * 0.58));

      const kickRing = svgEl("ellipse", {
        cx,
        cy: midY,
        rx: usableW * 0.18,
        ry: halfMaxH * 0.35,
        fill: "none",
        stroke: c0,
        "stroke-width": "1.6",
        opacity: "0",
      });
      const axis = svgEl("line", {
        x1: padX,
        y1: midY,
        x2: w - padX,
        y2: midY,
        stroke: "rgba(255,255,255,0.14)",
        "stroke-width": "1",
      });
      this.svg.append(kickRing, axis);

      const grads = ["url(#vizGradKick)", "url(#vizGradSnare)", "url(#vizGradHat)"];
      const labels = ["KICK", "SNARE", "HAT"];
      const labelColors = [c1, c3, "#ffffff"];
      const bars = [];
      const topCaps = [];
      const botCaps = [];
      const labelEls = [];

      for (let z = 0; z < 3; z += 1) {
        const zx = padX + z * (zoneW + zoneGap);
        for (let b = 0; b < 5; b += 1) {
          const x = zx + b * barSlot + (barSlot - barW) * 0.5;
          const rect = svgEl("rect", {
            x: x.toFixed(1),
            y: (midY - 4).toFixed(1),
            width: barW.toFixed(1),
            height: "8",
            rx: (barW * 0.5).toFixed(1),
            fill: grads[z],
          });
          const tc = svgEl("rect", {
            x: x.toFixed(1),
            y: (midY - 8).toFixed(1),
            width: barW.toFixed(1),
            height: "2.2",
            rx: "1",
            fill: "rgba(255,255,255,0.85)",
          });
          const bc = svgEl("rect", {
            x: x.toFixed(1),
            y: (midY + 6).toFixed(1),
            width: barW.toFixed(1),
            height: "2.2",
            rx: "1",
            fill: "rgba(255,255,255,0.85)",
          });
          this.svg.append(rect, tc, bc);
          bars.push(rect);
          topCaps.push(tc);
          botCaps.push(bc);
        }
        if (showLabels) {
          const txt = svgEl("text", {
            x: (zx + zoneW * 0.5).toFixed(1),
            y: (topPad + meterH + 13).toFixed(1),
            "text-anchor": "middle",
            "font-size": "9.5",
            "font-weight": "600",
            "letter-spacing": "0.08em",
            fill: labelColors[z],
            opacity: "0.75",
          });
          txt.textContent = labels[z];
          this.svg.appendChild(txt);
          labelEls.push(txt);
        }
      }
      this._nodes.kickRing = kickRing;
      this._nodes.drumBars = bars;
      this._nodes.drumTopCaps = topCaps;
      this._nodes.drumBotCaps = botCaps;
      this._nodes.drumLabels = labelEls.length >= 2 ? labelEls : null;
      this._nodes.drumGeom = { midY, halfMaxH, usableW };
    } else if (this.mode === "beat") {
      const trackR = minDim * 0.30;
      const beatRing = svgEl("circle", {
        cx,
        cy,
        r: trackR,
        fill: "none",
        stroke: c0,
        "stroke-width": "2",
        opacity: "0",
      });
      const orbit = svgEl("circle", {
        cx,
        cy,
        r: trackR,
        fill: "none",
        stroke: "rgba(255,255,255,0.16)",
        "stroke-width": "1.5",
      });
      const beatArc = svgEl("path", {
        d: "",
        fill: "none",
        stroke: c3,
        "stroke-width": "3",
        "stroke-linecap": "round",
      });
      const head = svgEl("circle", {
        cx,
        cy: cy - trackR,
        r: "4",
        fill: "#ffffff",
      });
      const centerBar = svgEl("rect", {
        x: cx - 20,
        y: cy - 2,
        width: 40,
        height: 4,
        rx: 2,
        fill: "url(#vizGradMain)",
      });
      this.svg.append(beatRing, orbit, beatArc, centerBar);
      const beatNodes = [];
      for (let b = 0; b < 4; b += 1) {
        const theta = -Math.PI * 0.5 + (b / 4) * Math.PI * 2;
        const node = svgEl("circle", {
          cx: (cx + Math.cos(theta) * trackR).toFixed(1),
          cy: (cy + Math.sin(theta) * trackR).toFixed(1),
          r: b === 0 ? "5.5" : "4.2",
          fill: b === 0 ? c3 : "rgba(255,255,255,0.35)",
        });
        this.svg.appendChild(node);
        beatNodes.push(node);
      }
      this.svg.appendChild(head);
      this._nodes.beatRing = beatRing;
      this._nodes.beatArc = beatArc;
      this._nodes.beatHead = head;
      this._nodes.beatNodes = beatNodes;
      this._nodes.beatCenterBar = centerBar;
      this._nodes.beatGeom = { cx, cy, trackR, minDim };
    } else if (this.mode === "wave") {
      const fills = ["url(#vizWave0)", "url(#vizWave1)", "url(#vizWave2)"];
      const strokes = [c0, c1, c3, "rgba(255,255,255,0.88)"];
      const widths = [2.2, 2.0, 1.8, 1.3];
      const waveFills = [];
      const waveStrokes = [];
      for (let i = 0; i < 4; i += 1) {
        if (i < 3) {
          const fp = svgEl("path", { d: "", fill: fills[i] });
          this.svg.appendChild(fp);
          waveFills.push(fp);
        }
        const sp = svgEl("path", {
          d: "",
          fill: "none",
          stroke: strokes[i],
          "stroke-width": widths[i],
          "stroke-linecap": "round",
        });
        this.svg.appendChild(sp);
        waveStrokes.push(sp);
      }
      this._nodes.waveFills = waveFills;
      this._nodes.waveStrokes = waveStrokes;
      this._nodes.waveGeom = { padX, availW, midY: cy, availH };
    } else {
      const usableW = availW;
      const baseY = h - botPad;
      const usableH = Math.max(24, availH - 12);
      const count = w <= 205 ? 16 : 28;
      const slotW = usableW / count;
      const barW = Math.max(3, Math.min(9, slotW * 0.6));
      const bars = [];
      for (let i = 0; i < count; i += 1) {
        const x = padX + i * slotW + (slotW - barW) * 0.5;
        const rect = svgEl("rect", {
          x: x.toFixed(1),
          y: (baseY - 6).toFixed(1),
          width: barW.toFixed(1),
          height: "6",
          rx: (barW * 0.5).toFixed(1),
          fill: "url(#vizGradMain)",
        });
        this.svg.appendChild(rect);
        bars.push(rect);
      }
      const crest = svgEl("path", {
        d: "",
        fill: "none",
        stroke: "rgba(255,255,255,0.92)",
        "stroke-width": "2",
        "stroke-linecap": "round",
      });
      this.svg.appendChild(crest);
      this._nodes.specBars = bars;
      this._nodes.specCrest = crest;
      this._nodes.specGeom = { padX, slotW, barW, baseY, usableH, count };
    }
  }

  render(energy, dtSec, isPlaying) {
    const parent = this.svg.parentElement || this.svg;
    const cw = Math.round(parent.clientWidth || 0);
    const ch = Math.round(parent.clientHeight || 0);
    if (cw >= 100 && ch >= 80 && (cw !== this.width || ch !== this.height)) {
      this._syncSize();
      this._rebuildScene();
    }
    const dt = Math.min(0.05, Math.max(0.001, dtSec));
    const smoothBand = (cur, target) => {
      const rate = target > cur ? 1 - Math.exp(-dt * 22) : 1 - Math.exp(-dt * 9);
      return lerp(cur, target, rate);
    };

    const idleWave = isPlaying ? 0 : 0.03 * Math.sin(this.phase * 1.4);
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

    if (this.mode === "orb") {
      this._renderRadial(dt);
    } else if (this.mode === "drums") {
      this._renderDrums(dt, energy, isPlaying);
    } else if (this.mode === "beat") {
      this._renderBeat(dt, energy, isPlaying);
    } else if (this.mode === "wave") {
      this._renderWave();
    } else {
      this._renderSpectrum(dt);
    }
  }

  _renderRadial(dt) {
    const lines = this._nodes.radialLines;
    const g = this._nodes.radialGeom;
    if (!lines || !g) return;
    const { bass, mid, high, peak, beat } = this.smooth;
    const count = lines.length;
    const innerR = g.innerR * (1 + bass * 0.06 + beat * 0.04);
    const attack = 1 - Math.exp(-dt * 24);
    const release = 1 - Math.exp(-dt * 10);

    for (let i = 0; i < count; i += 1) {
      const u = i / count;
      const sym = 1 - Math.abs(2 * u - 1);
      const bassW = Math.exp(-Math.pow((sym - 0.15) / 0.28, 2));
      const midW = Math.exp(-Math.pow((sym - 0.52) / 0.3, 2));
      const highW = Math.exp(-Math.pow((sym - 0.88) / 0.25, 2));
      const detail = 0.54 + 0.26 * Math.sin(i * 0.65 + this.phase * 2.8) + 0.2 * Math.cos(i * 1.35 - this.phase * 3.9);
      const target = clamp01((bass * bassW * 1.15 + mid * midW * 1.1 + high * highW * 1.05 + peak * 0.24 + beat * 0.18) * detail);
      const prev = this._radialLevels[i];
      const level = lerp(prev, target, target > prev ? attack : release);
      this._radialLevels[i] = level;

      const theta = u * Math.PI * 2 - Math.PI * 0.5 + this.phase * 0.12;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const len = Math.max(5, level * g.maxLen * 0.94);

      const el = lines[i];
      el.setAttribute("x1", (g.cx + cosT * innerR).toFixed(1));
      el.setAttribute("y1", (g.cy + sinT * innerR).toFixed(1));
      el.setAttribute("x2", (g.cx + cosT * (innerR + len)).toFixed(1));
      el.setAttribute("y2", (g.cy + sinT * (innerR + len)).toFixed(1));
    }
  }

  _renderDrums(dt, energy, isPlaying) {
    const bars = this._nodes.drumBars;
    const g = this._nodes.drumGeom;
    if (!bars || !g) return;
    const { kick, snare, hat, beat } = this.smooth;
    const bIdx = energy.beatIndex || 0;
    if (isPlaying && bIdx !== this._lastKickIdx && energy.kick > 0.28) {
      this._lastKickIdx = bIdx;
      this._kickPulseAge = 0;
    }
    this._kickPulseAge = Math.min(1, this._kickPulseAge + dt * 1.8);
    if (this._nodes.kickRing) {
      const p = this._kickPulseAge;
      const ease = 1 - Math.pow(1 - p, 2.4);
      this._nodes.kickRing.setAttribute("rx", (g.usableW * (0.16 + ease * 0.34)).toFixed(1));
      this._nodes.kickRing.setAttribute("ry", (g.halfMaxH * (0.28 + ease * 0.7)).toFixed(1));
      this._nodes.kickRing.setAttribute("opacity", ((1 - p) * 0.45).toFixed(2));
    }

    const levels = [kick, snare, hat];
    const shapes = [
      [0.62, 0.86, 1.0, 0.86, 0.62],
      [0.55, 0.82, 1.0, 0.82, 0.55],
      [0.48, 0.76, 1.0, 0.76, 0.48],
    ];
    const attack = 1 - Math.exp(-dt * 34);
    const release = 1 - Math.exp(-dt * 12);
    const capGravity = dt * 0.65;

    for (let z = 0; z < 3; z += 1) {
      for (let b = 0; b < 5; b += 1) {
        const idx = z * 5 + b;
        const ripple = 0.84 + 0.16 * Math.sin(this.phase * (3.2 + z * 1.4) + b * 1.15);
        const target = clamp01((0.06 + levels[z] * 0.94 + beat * (z === 0 ? 0.12 : 0.05)) * shapes[z][b] * ripple);
        const prev = this._drumBars[idx];
        const cur = lerp(prev, target, target > prev ? attack : release);
        this._drumBars[idx] = cur;
        this._drumCaps[idx] = cur >= this._drumCaps[idx] ? cur : Math.max(cur, this._drumCaps[idx] - capGravity);

        const halfH = Math.max(3, cur * g.halfMaxH);
        const capOff = Math.max(halfH + 3, this._drumCaps[idx] * g.halfMaxH + 3);
        bars[idx].setAttribute("y", (g.midY - halfH).toFixed(1));
        bars[idx].setAttribute("height", (halfH * 2).toFixed(1));
        this._nodes.drumTopCaps[idx].setAttribute("y", (g.midY - capOff - 2.2).toFixed(1));
        this._nodes.drumBotCaps[idx].setAttribute("y", (g.midY + capOff).toFixed(1));
      }
    }
  }

  _renderBeat(dt, energy, isPlaying) {
    const g = this._nodes.beatGeom;
    if (!g) return;
    const { beat, bass } = this.smooth;
    const beatIdx = energy.beatIndex || 0;
    const beatInBar = beatIdx % 4;
    const prog = isPlaying ? energy.beatProgress || 0 : (this.phase * 0.35) % 1;

    if (isPlaying && beatIdx !== this._lastBeatIdx) {
      this._lastBeatIdx = beatIdx;
      this._beatPulseAge = 0;
    }
    this._beatPulseAge = Math.min(1, this._beatPulseAge + dt * 1.6);

    const p = this._beatPulseAge;
    this._nodes.beatRing.setAttribute("r", (g.trackR + p * g.minDim * 0.13).toFixed(1));
    this._nodes.beatRing.setAttribute("opacity", ((1 - p) * 0.65).toFixed(2));

    const startA = -Math.PI * 0.5 + (beatInBar / 4) * Math.PI * 2;
    const endA = startA + Math.max(0.04, (prog / 4) * Math.PI * 2);
    const sx = g.cx + Math.cos(startA) * g.trackR;
    const sy = g.cy + Math.sin(startA) * g.trackR;
    const ex = g.cx + Math.cos(endA) * g.trackR;
    const ey = g.cy + Math.sin(endA) * g.trackR;
    this._nodes.beatArc.setAttribute("d", `M ${sx.toFixed(1)} ${sy.toFixed(1)} A ${g.trackR.toFixed(1)} ${g.trackR.toFixed(1)} 0 0 1 ${ex.toFixed(1)} ${ey.toFixed(1)}`);
    this._nodes.beatHead.setAttribute("cx", ex.toFixed(1));
    this._nodes.beatHead.setAttribute("cy", ey.toFixed(1));

    const [c0, , , c3] = this.palette;
    this._nodes.beatNodes.forEach((node, b) => {
      const active = b === beatInBar && isPlaying;
      const baseR = b === 0 ? 5.5 : 4.2;
      node.setAttribute("r", (baseR + (active ? beat * 3.8 : 0)).toFixed(1));
      node.setAttribute("fill", active ? "#ffffff" : b === 0 ? c3 : c0);
      node.setAttribute("opacity", active ? "1" : b === 0 ? "0.65" : "0.38");
    });

    const barW = g.minDim * (0.2 + beat * 0.14 + bass * 0.06);
    this._nodes.beatCenterBar.setAttribute("x", (g.cx - barW * 0.5).toFixed(1));
    this._nodes.beatCenterBar.setAttribute("width", barW.toFixed(1));
  }

  _renderWave() {
    const g = this._nodes.waveGeom;
    if (!g) return;
    const { bass, mid, high, beat } = this.smooth;
    const configs = [
      { freq: 1.8, speed: 1.0, amp: 0.24 * (0.4 + bass * 0.95), off: 0 },
      { freq: 2.5, speed: -1.35, amp: 0.2 * (0.35 + mid * 0.9), off: 1.4 },
      { freq: 3.2, speed: 1.7, amp: 0.15 * (0.3 + high * 0.95 + beat * 0.28), off: 2.8 },
      { freq: 2.1, speed: 1.25, amp: 0.17 * (0.28 + bass * 0.65 + beat * 0.24), off: 0.7 },
    ];
    const steps = 32;
    const x0 = g.padX;
    const xEnd = g.padX + g.availW;
    configs.forEach((cfg, idx) => {
      let d = "";
      for (let i = 0; i <= steps; i += 1) {
        const u = i / steps;
        const x = x0 + u * g.availW;
        const env = Math.sin(u * Math.PI);
        const env2 = env * env;
        const val =
          Math.sin(u * Math.PI * 2 * cfg.freq + this.phase * cfg.speed + cfg.off) +
          0.4 * Math.sin(u * Math.PI * 4.1 * cfg.freq - this.phase * 1.5 + cfg.off);
        const y = g.midY + Math.max(-g.availH * 0.42, Math.min(g.availH * 0.42, val * g.availH * cfg.amp * env2));
        d += (i === 0 ? "M " : " L ") + `${x.toFixed(1)} ${y.toFixed(1)}`;
      }
      this._nodes.waveStrokes[idx].setAttribute("d", d);
      if (idx < 3) {
        this._nodes.waveFills[idx].setAttribute("d", `${d} L ${xEnd.toFixed(1)} ${g.midY.toFixed(1)} L ${x0.toFixed(1)} ${g.midY.toFixed(1)} Z`);
      }
    });
  }

  _renderSpectrum(dt) {
    const bars = this._nodes.specBars;
    const g = this._nodes.specGeom;
    if (!bars || !g) return;
    const { bass, mid, high, peak, beat } = this.smooth;
    const attack = 1 - Math.exp(-dt * 26);
    const release = 1 - Math.exp(-dt * 11);
    let crestD = "";

    for (let i = 0; i < g.count; i += 1) {
      const u = i / (g.count - 1);
      const bassW = Math.exp(-Math.pow((u - 0.18) / 0.24, 2));
      const midW = Math.exp(-Math.pow((u - 0.5) / 0.26, 2));
      const highW = Math.exp(-Math.pow((u - 0.84) / 0.22, 2));
      const detail = 0.52 + 0.28 * Math.sin(i * 0.72 + this.phase * 3.1) + 0.2 * Math.cos(i * 1.45 - this.phase * 4.2);
      const target = clamp01((bass * bassW * 1.18 + mid * midW * 1.12 + high * highW * 1.05 + peak * 0.22 + beat * 0.14 * (1 - Math.abs(u - 0.5))) * detail);

      const prev = this._specLevels[i];
      const level = lerp(prev, target, target > prev ? attack : release);
      this._specLevels[i] = level;

      const barH = Math.max(5, level * g.usableH * 0.9);
      const y = g.baseY - barH;
      bars[i].setAttribute("y", y.toFixed(1));
      bars[i].setAttribute("height", barH.toFixed(1));

      const cx = g.padX + i * g.slotW + g.slotW * 0.5;
      const cy = y - 6 - beat * 4;
      crestD += (i === 0 ? "M " : " L ") + `${cx.toFixed(1)} ${cy.toFixed(1)}`;
    }
    this._nodes.specCrest.setAttribute("d", crestD);
  }
}
