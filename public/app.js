/**
 * app.js — playlist.cubus.sh Orchestrator & Dual-Mode Playback Engine
 *
 * Pure ES module, zero build step, strict CSP compliant (safe DOM APIs only).
 */

import { SnapGridBoard } from "./grid.js";
import { AudioVisualizer, sampleTrackEnergy } from "./visualizer.js";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LRC_TAG_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_META_RE = /^\[(?:ti|ar|al|au|lr|length|by|offset|re|ve):.*\]$/i;
const YT_API_SRC = "https://www.youtube.com/iframe_api";

const FALLBACK_PALETTE = ["#d92b4b", "#f06a38", "#3b1332", "#ffb454"];

function formatTime(seconds) {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function sanitizeImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//")) return null;
  if (trimmed.startsWith("/backdrops/") || trimmed.startsWith("./backdrops/")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") return parsed.href;
    if (parsed.protocol === "http:" && parsed.origin === window.location.origin) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function sanitizePalette(palette) {
  if (!Array.isArray(palette) || palette.length < 4) return [...FALLBACK_PALETTE];
  return palette.slice(0, 4).map((hex, i) =>
    typeof hex === "string" && HEX_COLOR_RE.test(hex) ? hex : FALLBACK_PALETTE[i],
  );
}

/**
 * Parse LRC formatted synchronized lyrics into a sorted timeline.
 * Handles multi-timestamp lines, 1-3 digit fractional seconds, CRLF, metadata tags,
 * and empty/whitespace break timestamps (e.g. "[03:25.17] " end-of-vocal clear markers).
 */
export function parseLrc(lrcText) {
  if (typeof lrcText !== "string" || lrcText.trim() === "") return [];
  const entries = [];
  const rawLines = lrcText.split(/\r?\n/);

  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || LRC_META_RE.test(line)) continue;

    LRC_TAG_RE.lastIndex = 0;
    const timestamps = [];
    let match;
    while ((match = LRC_TAG_RE.exec(line)) !== null) {
      const mins = parseInt(match[1], 10);
      const secs = parseInt(match[2], 10);
      const fracRaw = match[3] || "0";
      const frac =
        fracRaw.length === 1
          ? parseInt(fracRaw, 10) / 10
          : fracRaw.length === 2
            ? parseInt(fracRaw, 10) / 100
            : parseInt(fracRaw, 10) / 1000;
      const timeSec = mins * 60 + secs + frac;
      if (Number.isFinite(timeSec) && timeSec >= 0) {
        timestamps.push(timeSec);
      }
    }

    if (timestamps.length === 0) continue;

    const text = line.replace(LRC_TAG_RE, "").trim();
    const isBreak = text.length === 0;
    for (const time of timestamps) {
      entries.push({ time, text, isBreak, domIndex: -1 });
    }
  }

  entries.sort((a, b) => a.time - b.time);

  let domCounter = 0;
  for (const entry of entries) {
    if (!entry.isBreak) {
      entry.domIndex = domCounter;
      domCounter += 1;
    }
  }

  return entries;
}

function findActiveLyricTimelineIndex(timeline, effectiveTimeSec) {
  if (!timeline || timeline.length === 0) return -1;
  let lo = 0;
  let hi = timeline.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].time <= effectiveTimeSec) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

class PlaylistApp {
  constructor() {
    this.tracks = [];
    this.currentIndex = 0;
    this.isPlaying = false;
    this.isSeeking = false;
    this.isMuted = false;
    this.volume = 80;
    this.vizMode = "orb";
    this.pipOpen = false;

    // Dual-mode playback state: "youtube" | "demo"
    this.source = "youtube";
    this.userForcedDemo = false;
    this.ytState = "idle"; // "idle" | "loading" | "ready" | "failed"
    this.ytPlayer = null;
    this.ytLoadedVideoId = null;
    this.ytPlaying = false;
    this.ytBuffering = false;
    this.ytHasStartedVideo = false;
    this.ytPendingPlay = false;
    this.ytWatchdogTimer = null;
    this.ytApiTimeout = null;

    // 60fps interpolated playhead clock
    this.anchorTimeSec = 0;
    this.anchorPerfMs = performance.now();
    this.currentTimeSec = 0;

    // Lyrics state
    this.lyricsTimeline = [];
    this.lyricRowEls = [];
    this.activeTimelineIdx = -2;
    this.trackOffsetsMs = new Map();
    this.userScrollPauseUntil = 0;

    // Idle CSS var write throttling & reduced motion
    this.cssVarsSettledPaused = false;
    this._mqlReduced =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    this.reducedMotion = Boolean(this._mqlReduced && this._mqlReduced.matches);

    // Toast & loop handles
    this.toastTimer = null;
    this.rafId = null;
    this.lastFrameMs = performance.now();
    this.lastVizFrameMs = 0;
    this.lastUiSyncMs = 0;
    this.lastUiTimeLabelSec = -1;
    this.lastClockSec = -1;
    this.clockTimer = null;
    this.activeBackdropSlot = "a";

    // Bound global listeners for clean teardown in destroy()
    this._onKeyDown = (e) => this._handleKeyDown(e);
    this._onVisibilityChange = () => this._handleVisibilityChange();
    this._onPageHide = () => this.destroy();
    this._onScrubPointerUp = () => this._finishScrub(true);
    this._onScrubPointerCancel = () => this._finishScrub(false);
    this._onReducedMotionChange = (ev) => {
      this.reducedMotion = Boolean(ev.matches);
    };

    this._cacheDom();
    this.board = new SnapGridBoard(this.dom.board, null, {
      onLayoutChange: (layoutMap) => {
        this._handleBoardLayoutChange(layoutMap);
        this._renderIdleVisualizer();
      },
    });
    this.visualizer = new AudioVisualizer(this.dom.vizCanvas);

    this._bindEvents();
    this._updateVolumeUi();
    this._startClock();
    this._init();
  }

  _cacheDom() {
    const $ = (id) => document.getElementById(id);
    this.dom = {
      root: document.documentElement,
      body: document.body,
      board: $("widget-board"),
      toast: $("toast-banner"),

      backdropA: $("backdrop-a"),
      backdropB: $("backdrop-b"),

      vizLabel: $("viz-label"),
      vizCanvas: $("viz-canvas"),

      cardInfo: $("card-info"),
      artFrame: $("art-frame"),
      albumArt: $("album-art"),
      pipStage: $("pip-stage"),
      pipToggleBtn: $("pip-toggle-btn"),
      infoTitle: $("info-title"),
      infoArtist: $("info-artist"),
      infoTitleCompact: $("info-title-compact"),
      infoArtistCompact: $("info-artist-compact"),
      infoBpm: $("info-bpm"),
      infoLyricsBadge: $("info-lyrics-badge"),

      spotlightActive: $("spotlight-active"),
      spotlightNext: $("spotlight-next"),
      lyricsScroll: $("lyrics-scroll"),

      queueCount: $("queue-count"),
      queueList: $("queue-list"),
      upnextBtn: $("upnext-btn"),
      upnextThumb: $("upnext-thumb"),
      upnextTitle: $("upnext-title"),
      upnextArtist: $("upnext-artist"),
      upnextNow: $("upnext-now"),

      prevBtn: $("prev-btn"),
      playBtn: $("play-btn"),
      nextBtn: $("next-btn"),
      timeCurrent: $("time-current"),
      timeDuration: $("time-duration"),
      seekSlider: $("seek-slider"),
      seekFill: $("seek-fill"),
      muteBtn: $("mute-btn"),
      volumeSlider: $("volume-slider"),
      volumeFill: $("volume-fill"),

      clockHm: $("clock-hm"),
      clockSec: $("clock-sec"),
      clockWeekday: $("clock-weekday"),
      clockDate: $("clock-date"),
    };
  }

  _bindEvents() {
    this.dom.albumArt.addEventListener("error", () => {
      this.dom.artFrame.classList.add("has-art-error");
    });
    this.dom.albumArt.addEventListener("load", () => {
      this.dom.artFrame.classList.remove("has-art-error");
    });

    this.dom.pipToggleBtn.addEventListener("click", () => this.togglePip());

    const pauseAutoScroll = () => {
      this.userScrollPauseUntil = performance.now() + 3500;
    };
    this.dom.lyricsScroll.addEventListener("wheel", pauseAutoScroll, { passive: true });
    this.dom.lyricsScroll.addEventListener("touchstart", pauseAutoScroll, { passive: true });
    this.dom.lyricsScroll.addEventListener("touchmove", pauseAutoScroll, { passive: true });

    this.dom.upnextBtn.addEventListener("click", () => this.nextTrack(true));

    this.dom.prevBtn.addEventListener("click", () => this.prevTrack());
    this.dom.playBtn.addEventListener("click", () => this.togglePlay());
    this.dom.nextBtn.addEventListener("click", () => this.nextTrack(this.isPlaying));

    // Robust seek scrubber: commit before clearing isSeeking; bind window pointerup/cancel
    this.dom.seekSlider.addEventListener("pointerdown", () => {
      this.isSeeking = true;
      window.addEventListener("pointerup", this._onScrubPointerUp);
      window.addEventListener("pointercancel", this._onScrubPointerCancel);
    });
    this.dom.seekSlider.addEventListener("input", () => {
      this.isSeeking = true;
      const val = Number(this.dom.seekSlider.value);
      this._renderProgressUi(val, this.getCurrentTrackDuration());
      this._updateLyricsForTime(val, true);
    });
    this.dom.seekSlider.addEventListener("change", () => {
      this._finishScrub(true);
    });
    this.dom.seekSlider.addEventListener("blur", () => {
      if (this.isSeeking) {
        this._finishScrub(false);
      }
    });

    this.dom.muteBtn.addEventListener("click", () => this.toggleMute());
    this.dom.volumeSlider.addEventListener("input", () => {
      this.setVolume(Number(this.dom.volumeSlider.value));
    });

    if (this._mqlReduced && typeof this._mqlReduced.addEventListener === "function") {
      this._mqlReduced.addEventListener("change", this._onReducedMotionChange);
    }

    document.addEventListener("keydown", this._onKeyDown);
    document.addEventListener("visibilitychange", this._onVisibilityChange);
    window.addEventListener("pagehide", this._onPageHide);
  }

  _finishScrub(commit) {
    window.removeEventListener("pointerup", this._onScrubPointerUp);
    window.removeEventListener("pointercancel", this._onScrubPointerCancel);

    if (!this.isSeeking) return;
    const val = Number(this.dom.seekSlider.value);
    if (commit) {
      // Commit seek BEFORE clearing isSeeking so rAF never overwrites slider value mid-commit
      this.seekTo(val);
    }
    this.isSeeking = false;
    this._renderProgressUi(this.currentTimeSec, this.getCurrentTrackDuration());
  }

  _handleBoardLayoutChange(layoutMap) {
    if (!this.pipOpen) return;
    const isGrid1x1 = Boolean(
      layoutMap && layoutMap.info && layoutMap.info.w === 1 && layoutMap.info.h === 1,
    );
    const infoEl = this.dom.cardInfo;
    const isCompactBox = Boolean(
      infoEl &&
        infoEl.clientWidth > 0 &&
        infoEl.clientHeight > 0 &&
        infoEl.clientWidth <= 240 &&
        infoEl.clientHeight <= 240,
    );
    if (isGrid1x1 || isCompactBox) {
      this.setPipOpen(false);
    }
  }

  async _init() {
    try {
      let data = null;
      this.useBackendApi = false;
      try {
        const apiResp = await fetch("/api/tracks", { cache: "no-cache" });
        if (apiResp.ok) {
          data = await apiResp.json();
          this.useBackendApi = true;
        }
      } catch {
        // Fallback to static mock-tracks.json for local file preview
      }
      if (!data) {
        const response = await fetch("./mock-tracks.json", { cache: "no-cache" });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        data = await response.json();
      }
      if (!data || !Array.isArray(data.tracks) || data.tracks.length === 0) {
        this.dom.infoTitle.textContent = "Playlist is empty";
        this.dom.infoArtist.textContent = "Add tracks in admin.cubus.sh";
        return;
      }

      this.tracks = data.tracks.slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      for (const t of this.tracks) {
        this.trackOffsetsMs.set(t.id, Number(t.lyrics_offset_ms) || 0);
      }

      this._renderQueue();
      this.selectTrack(0, false);
      this._updateSourceUi();
      this._renderIdleVisualizer();
      this._loadYouTubeApi();
    } catch (err) {
      this.dom.infoTitle.textContent = "Unable to load playlist";
      this.dom.infoArtist.textContent = "Check playlist API availability";
      this.showToast(
        `Failed to load tracks: ${err instanceof Error ? err.message : "unknown error"}`,
        6000,
      );
    }
  }

  async _ensureTrackDetails(track) {
    if (!this.useBackendApi || !track || track._detailsLoaded) return;
    try {
      const resp = await fetch(`/api/tracks/${encodeURIComponent(track.id)}`, { cache: "no-cache" });
      if (!resp.ok) return;
      const full = await resp.json();
      Object.assign(track, full, { _detailsLoaded: true });
      this.trackOffsetsMs.set(track.id, Number(track.lyrics_offset_ms) || 0);
      if (this.getCurrentTrack() && this.getCurrentTrack().id === track.id) {
        this._renderLyrics(track);
        this._updateLyricsForTime(this.currentTimeSec, true);
      }
    } catch {
      // Keep lightweight metadata if detail fetch fails
    }
  }

  destroy() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    clearTimeout(this.ytWatchdogTimer);
    clearTimeout(this.ytApiTimeout);
    clearTimeout(this.toastTimer);
    clearInterval(this.clockTimer);

    window.removeEventListener("pointerup", this._onScrubPointerUp);
    window.removeEventListener("pointercancel", this._onScrubPointerCancel);
    window.removeEventListener("pagehide", this._onPageHide);
    document.removeEventListener("keydown", this._onKeyDown);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
    if (this._mqlReduced && typeof this._mqlReduced.removeEventListener === "function") {
      this._mqlReduced.removeEventListener("change", this._onReducedMotionChange);
    }

    this.board.destroy();
    this.visualizer.destroy();
  }

  getCurrentTrack() {
    return this.tracks[this.currentIndex] || null;
  }

  getCurrentTrackDuration() {
    const track = this.getCurrentTrack();
    return track && Number(track.duration_sec) > 0 ? Number(track.duration_sec) : 180;
  }

  showToast(message, durationMs = 3200) {
    this.dom.toast.textContent = message;
    this.dom.toast.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.dom.toast.hidden = true;
    }, durationMs);
  }

  /* ------------------------------------------------------------------------
     YouTube IFrame API (youtube-nocookie.com) + Demo Preview Clock Fallback
     ------------------------------------------------------------------------ */

  _loadYouTubeApi() {
    if (this.ytState === "loading" || this.ytState === "ready") return;

    if (window.YT && typeof window.YT.Player === "function") {
      this._createYouTubePlayer();
      return;
    }

    this.ytState = "loading";

    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prevCallback === "function") {
        try {
          prevCallback();
        } catch {
          // Ignore foreign handler errors
        }
      }
      clearTimeout(this.ytApiTimeout);
      if (this.ytState !== "ready") {
        this._createYouTubePlayer();
      }
    };

    // Deduplicate script injection on retry
    if (!document.querySelector(`script[src="${YT_API_SRC}"]`)) {
      const script = document.createElement("script");
      script.src = YT_API_SRC;
      script.async = true;
      script.addEventListener("error", () => {
        clearTimeout(this.ytApiTimeout);
        this._handleYouTubeUnavailable("YouTube API unreachable — using Demo Clock");
      });
      document.head.appendChild(script);
    }

    clearTimeout(this.ytApiTimeout);
    this.ytApiTimeout = setTimeout(() => {
      if (this.ytState !== "ready") {
        this._handleYouTubeUnavailable("YouTube timed out — using Demo Clock");
      }
    }, 5500);
  }

  _createYouTubePlayer() {
    const track = this.getCurrentTrack();
    const videoId = track && YT_ID_RE.test(track.youtube_id) ? track.youtube_id : "z2_Lrg6rRks";
    this.ytLoadedVideoId = videoId;

    const playerVars = {
      autoplay: 0,
      controls: 0,
      disablekb: 1,
      fs: 0,
      iv_load_policy: 3,
      modestbranding: 1,
      playsinline: 1,
      rel: 0,
      enablejsapi: 1,
    };

    if (window.location.protocol === "http:" || window.location.protocol === "https:") {
      playerVars.origin = window.location.origin;
    }

    try {
      this.ytPlayer = new window.YT.Player("yt-player-mount", {
        host: "https://www.youtube-nocookie.com",
        videoId,
        width: "100%",
        height: "100%",
        playerVars,
        events: {
          onReady: () => this._onYouTubeReady(),
          onStateChange: (ev) => this._onYouTubeStateChange(ev),
          onError: (ev) => this._onYouTubeError(ev),
        },
      });
    } catch {
      this._handleYouTubeUnavailable("YouTube player init failed — using Demo Clock");
    }
  }

  _onYouTubeReady() {
    this.ytState = "ready";
    this._syncYouTubeVolume();
    this._updateSourceUi();

    const track = this.getCurrentTrack();
    if (this.source !== "youtube" || !track || !YT_ID_RE.test(track.youtube_id)) {
      return;
    }

    try {
      if (this.ytPendingPlay || this.isPlaying) {
        this.ytPendingPlay = false;
        this.ytLoadedVideoId = track.youtube_id;
        this.ytHasStartedVideo = false;
        this.ytPlayer.loadVideoById({
          videoId: track.youtube_id,
          startSeconds: this.currentTimeSec,
        });
        this._armYouTubeWatchdog();
      } else if (this.ytLoadedVideoId !== track.youtube_id || this.currentTimeSec > 0) {
        this.ytLoadedVideoId = track.youtube_id;
        this.ytHasStartedVideo = false;
        this.ytPlayer.cueVideoById({
          videoId: track.youtube_id,
          startSeconds: this.currentTimeSec,
        });
      }
    } catch {
      this._fallbackToDemo("YouTube sync failed — switched to Demo Clock", false);
    }
  }

  _onYouTubeStateChange(event) {
    if (this.source !== "youtube" || !window.YT || !window.YT.PlayerState) return;
    const PS = window.YT.PlayerState;

    if (event.data === PS.PLAYING) {
      clearTimeout(this.ytWatchdogTimer);
      this.ytBuffering = false;
      this.ytPlaying = true;
      this.ytHasStartedVideo = true;
      this.isPlaying = true;
      this.cssVarsSettledPaused = false;
      const ytNow = this._safeYtCurrentTime();
      this.anchorTimeSec = ytNow;
      this.anchorPerfMs = performance.now();
      this.currentTimeSec = ytNow;
      this._updatePlayStateUi();
    } else if (event.data === PS.BUFFERING) {
      this.ytBuffering = true;
    } else if (event.data === PS.PAUSED) {
      clearTimeout(this.ytWatchdogTimer);
      this.ytBuffering = false;
      this.ytPlaying = false;
      this.isPlaying = false;
      const ytNow = this._safeYtCurrentTime();
      this.anchorTimeSec = ytNow;
      this.anchorPerfMs = performance.now();
      this.currentTimeSec = ytNow;
      this._updatePlayStateUi();
    } else if (event.data === PS.ENDED) {
      clearTimeout(this.ytWatchdogTimer);
      this.ytBuffering = false;
      this.ytPlaying = false;
      this.nextTrack(true);
    }
  }

  _onYouTubeError(event) {
    clearTimeout(this.ytWatchdogTimer);
    const code = event ? event.data : "unknown";
    this._fallbackToDemo(`YouTube embed blocked (code ${code}) — switched to Demo Clock`, false);
  }

  _handleYouTubeUnavailable(reason) {
    this.ytState = "failed";
    if (this.source === "youtube") {
      this._fallbackToDemo(reason, false);
    }
  }

  _armYouTubeWatchdog() {
    clearTimeout(this.ytWatchdogTimer);
    this.ytWatchdogTimer = setTimeout(() => {
      if (this.source !== "youtube" || !this.isPlaying) return;
      const PS = window.YT && window.YT.PlayerState;
      let st = -1;
      try {
        if (this.ytPlayer && typeof this.ytPlayer.getPlayerState === "function") {
          st = this.ytPlayer.getPlayerState();
        }
      } catch {
        st = -1;
      }
      if (!PS || (st !== PS.PLAYING && st !== PS.BUFFERING)) {
        this._fallbackToDemo("YouTube did not start — seamlessly switched to Demo Clock", false);
      }
    }, 3500);
  }

  _fallbackToDemo(notice, userInitiated = false) {
    clearTimeout(this.ytWatchdogTimer);
    const wasPlaying = this.isPlaying;
    const savedTime = this.currentTimeSec;
    this.source = "demo";
    if (userInitiated) {
      this.userForcedDemo = true;
    }
    this.ytPlaying = false;
    this.ytBuffering = false;
    this.ytPendingPlay = false;

    if (this.ytPlayer && typeof this.ytPlayer.pauseVideo === "function") {
      try {
        this.ytPlayer.pauseVideo();
      } catch {
        // Ignore player teardown state
      }
    }

    if (this.pipOpen) {
      this.setPipOpen(false);
    }

    this.anchorTimeSec = savedTime;
    this.anchorPerfMs = performance.now();
    this.isPlaying = wasPlaying;
    this.cssVarsSettledPaused = false;
    this._updateSourceUi();
    this._updatePlayStateUi();

    if (notice) {
      this.showToast(notice, 4200);
    }
  }

  _safeYtCurrentTime() {
    if (!this.ytPlayer || typeof this.ytPlayer.getCurrentTime !== "function") {
      return this.currentTimeSec;
    }
    try {
      const t = Number(this.ytPlayer.getCurrentTime());
      return Number.isFinite(t) && t >= 0 ? t : this.currentTimeSec;
    } catch {
      return this.currentTimeSec;
    }
  }

  _syncYouTubeVolume() {
    if (!this.ytPlayer || this.ytState !== "ready") return;
    try {
      if (this.isMuted || this.volume === 0) {
        this.ytPlayer.mute();
      } else {
        this.ytPlayer.unMute();
        this.ytPlayer.setVolume(this.volume);
      }
    } catch {
      // Ignore YT volume sync errors
    }
  }

  /* ------------------------------------------------------------------------
     Track Selection, Palette Cross-Fade & Lyrics Auto-Hide
     ------------------------------------------------------------------------ */

  selectTrack(index, autoPlay = false) {
    if (this.tracks.length === 0) return;
    const safeIdx = ((index % this.tracks.length) + this.tracks.length) % this.tracks.length;
    this.currentIndex = safeIdx;
    const track = this.tracks[safeIdx];

    clearTimeout(this.ytWatchdogTimer);
    this.anchorTimeSec = 0;
    this.anchorPerfMs = performance.now();
    this.currentTimeSec = 0;
    this.activeTimelineIdx = -2;
    this.lastUiTimeLabelSec = -1;
    this.ytPlaying = false;
    this.ytBuffering = false;
    this.ytHasStartedVideo = false;
    this.cssVarsSettledPaused = false;

    // If a previous track's YouTube embed failed (not user-forced Demo), try YouTube again on new track
    if (this.source === "demo" && !this.userForcedDemo && this.ytState === "ready") {
      this.source = "youtube";
      this._updateSourceUi();
    }

    // 1. Apply 4-color palette & crossfade pre-baked Backdrop
    const palette = sanitizePalette(track.palette);
    this.dom.root.style.setProperty("--c0", palette[0]);
    this.dom.root.style.setProperty("--c1", palette[1]);
    this.dom.root.style.setProperty("--c2", palette[2]);
    this.dom.root.style.setProperty("--c3", palette[3]);
    this.visualizer.setPalette(palette);
    this._setBackdrop(track.backdrop_url);

    // 1b. Auto-select per-track visualizer mode & apply subject-aware choreography
    this.setVisualizerMode(track.visualizer_mode || "orb");
    const isInstrumental = track.lyrics_type === "none";
    this.board.applyTrackLayout(track.layout || null, isInstrumental ? ["lyrics"] : []);
    this._renderIdleVisualizer();

    // 2. Update Track Info card
    const bpmText = `${Math.round(Number(track.bpm) || 120)} BPM`;
    this.dom.infoBpm.textContent = bpmText;
    this.dom.infoTitle.textContent = track.title || "Untitled";
    this.dom.infoArtist.textContent = track.artist || "Unknown Artist";
    this.dom.infoTitleCompact.textContent = track.title || "Untitled";
    this.dom.infoArtistCompact.textContent = track.artist || "";

    const badgeText =
      track.lyrics_type === "synced"
        ? "Synced LRC"
        : track.lyrics_type === "plain"
          ? "Plain Lyrics"
          : "Instrumental";
    this.dom.infoLyricsBadge.textContent = badgeText;

    const safeThumb = sanitizeImageUrl(track.thumbnail_url);
    if (safeThumb) {
      this.dom.artFrame.classList.remove("has-art-error");
      this.dom.albumArt.src = safeThumb;
      this.dom.albumArt.alt = `${track.title} by ${track.artist} artwork`;
    } else {
      this.dom.artFrame.classList.add("has-art-error");
      this.dom.albumArt.removeAttribute("src");
    }

    // 3. Render lyrics (visibility already choreographed in step 1b)
    this._renderLyrics(track);
    this._ensureTrackDetails(track);

    // 4. Update Queue active highlight & 1x1 Up Next preview
    this._updateQueueActive();

    // 5. Update Player duration & scrubber
    const dur = this.getCurrentTrackDuration();
    this.dom.seekSlider.max = String(dur);
    this._renderProgressUi(0, dur);

    // 6. Sync playback engine safely (no race with YouTube onReady)
    if (this.source === "youtube" && this.ytState === "ready" && this.ytPlayer) {
      const vid = YT_ID_RE.test(track.youtube_id) ? track.youtube_id : null;
      if (!vid) {
        this._fallbackToDemo("Invalid YouTube ID — switched to Demo Clock", false);
        this.isPlaying = Boolean(autoPlay);
      } else {
        this.ytLoadedVideoId = vid;
        try {
          if (autoPlay) {
            this.isPlaying = true;
            this.ytPlayer.loadVideoById({ videoId: vid, startSeconds: 0 });
            this._armYouTubeWatchdog();
          } else {
            this.isPlaying = false;
            this.ytPlayer.cueVideoById({ videoId: vid, startSeconds: 0 });
          }
        } catch {
          this._fallbackToDemo("YouTube load error — switched to Demo Clock", false);
          this.isPlaying = Boolean(autoPlay);
        }
      }
    } else {
      this.isPlaying = Boolean(autoPlay);
      this.ytPendingPlay = Boolean(autoPlay && this.source === "youtube" && this.ytState === "loading");
      this.anchorPerfMs = performance.now();
      if (this.ytPendingPlay) {
        this._armYouTubeWatchdog();
      }
    }

    this._updatePlayStateUi();
    this._updateLyricsForTime(0, true);
  }

  /* ------------------------------------------------------------------------
     Playback Controls
     ------------------------------------------------------------------------ */

  togglePlay() {
    if (this.tracks.length === 0) return;

    if (this.isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  play() {
    const track = this.getCurrentTrack();
    if (!track) return;
    this.cssVarsSettledPaused = false;

    if (this.source === "youtube") {
      if (this.ytState === "ready" && this.ytPlayer && YT_ID_RE.test(track.youtube_id)) {
        this.isPlaying = true;
        this.anchorTimeSec = this.currentTimeSec;
        this.anchorPerfMs = performance.now();
        try {
          if (this.ytLoadedVideoId !== track.youtube_id || !this.ytHasStartedVideo) {
            this.ytLoadedVideoId = track.youtube_id;
            this.ytPlayer.loadVideoById({
              videoId: track.youtube_id,
              startSeconds: this.currentTimeSec,
            });
          } else {
            this.ytPlayer.seekTo(this.currentTimeSec, true);
            this.ytPlayer.playVideo();
          }
          this._armYouTubeWatchdog();
        } catch {
          this._fallbackToDemo("YouTube playback failed — running on Demo Clock", false);
        }
      } else if (this.ytState === "loading") {
        this.isPlaying = true;
        this.ytPendingPlay = true;
        this.anchorTimeSec = this.currentTimeSec;
        this.anchorPerfMs = performance.now();
        this._armYouTubeWatchdog();
      } else {
        this._fallbackToDemo("YouTube unavailable — running on Demo Clock", false);
        this.isPlaying = true;
        this.anchorTimeSec = this.currentTimeSec;
        this.anchorPerfMs = performance.now();
      }
    } else {
      this.isPlaying = true;
      this.anchorTimeSec = this.currentTimeSec;
      this.anchorPerfMs = performance.now();
    }

    this._updatePlayStateUi();
  }

  pause() {
    clearTimeout(this.ytWatchdogTimer);
    this.isPlaying = false;
    this.ytPlaying = false;
    this.ytPendingPlay = false;
    this.anchorTimeSec = this.currentTimeSec;
    this.anchorPerfMs = performance.now();

    if (this.source === "youtube" && this.ytState === "ready" && this.ytPlayer) {
      try {
        this.ytPlayer.pauseVideo();
      } catch {
        // Ignore pause error
      }
    }

    this._updatePlayStateUi();
  }

  seekTo(targetSec) {
    if (!Number.isFinite(targetSec)) return;
    const dur = this.getCurrentTrackDuration();
    const clamped = Math.max(0, Math.min(dur, targetSec));

    this.currentTimeSec = clamped;
    this.anchorTimeSec = clamped;
    this.anchorPerfMs = performance.now();
    this.cssVarsSettledPaused = false;

    if (this.source === "youtube" && this.ytState === "ready" && this.ytPlayer) {
      const track = this.getCurrentTrack();
      try {
        if (!this.isPlaying && !this.ytHasStartedVideo) {
          // Re-cue instead of seekTo on UNSTARTED/CUED so YouTube never auto-starts audio while paused
          if (track && YT_ID_RE.test(track.youtube_id)) {
            this.ytLoadedVideoId = track.youtube_id;
            this.ytPlayer.cueVideoById({
              videoId: track.youtube_id,
              startSeconds: clamped,
            });
          }
        } else {
          this.ytPlayer.seekTo(clamped, true);
          if (!this.isPlaying) {
            this.ytPlayer.pauseVideo();
          }
        }
      } catch {
        // Ignore seek errors
      }
    }

    this._renderProgressUi(clamped, dur);
    this._updateLyricsForTime(clamped, true);
  }

  prevTrack() {
    if (this.currentTimeSec > 4) {
      this.seekTo(0);
      return;
    }
    this.selectTrack(this.currentIndex - 1, this.isPlaying);
  }

  nextTrack(autoPlay = true) {
    this.selectTrack(this.currentIndex + 1, autoPlay);
  }

  togglePlaybackSource() {
    if (this.source === "youtube") {
      this._fallbackToDemo("Switched to Demo Preview Clock (60fps)", true);
      return;
    }

    const track = this.getCurrentTrack();
    if (!track || !YT_ID_RE.test(track.youtube_id)) {
      this.showToast("Current track has no embeddable YouTube ID");
      return;
    }

    this.userForcedDemo = false;

    if (this.ytState === "failed") {
      this.ytState = "idle";
      this._loadYouTubeApi();
      this.showToast("Retrying YouTube IFrame API...");
    }

    this.source = "youtube";
    this.ytPlaying = false;
    this._updateSourceUi();

    if (this.ytState === "ready" && this.ytPlayer) {
      this.ytLoadedVideoId = track.youtube_id;
      try {
        if (this.isPlaying) {
          this.ytPlayer.loadVideoById({
            videoId: track.youtube_id,
            startSeconds: this.currentTimeSec,
          });
          this._armYouTubeWatchdog();
        } else {
          this.ytHasStartedVideo = false;
          this.ytPlayer.cueVideoById({
            videoId: track.youtube_id,
            startSeconds: this.currentTimeSec,
          });
        }
        this.showToast("Switched to YouTube Audio");
      } catch {
        this._fallbackToDemo("YouTube switch failed — staying on Demo Clock", false);
      }
    } else {
      this.ytPendingPlay = this.isPlaying;
      this._loadYouTubeApi();
      if (this.isPlaying) {
        this._armYouTubeWatchdog();
      }
      this.showToast("Connecting YouTube Audio...");
    }
  }

  togglePip() {
    if (!this.pipOpen) {
      if (this.source !== "youtube" || this.ytState !== "ready") {
        if (this.ytState === "ready") {
          this.togglePlaybackSource();
        } else {
          this.showToast("YouTube PIP requires YouTube mode (currently on Demo Clock)");
          return;
        }
      }
      if (this.source !== "youtube" || this.ytState !== "ready") {
        return;
      }
      this.setPipOpen(true);
    } else {
      this.setPipOpen(false);
    }
  }

  setPipOpen(open) {
    this.pipOpen = Boolean(open);
    this.dom.artFrame.classList.toggle("is-pip-open", this.pipOpen);
    this.dom.pipStage.inert = !this.pipOpen;
    this.dom.pipStage.setAttribute("aria-hidden", this.pipOpen ? "false" : "true");
    this.dom.pipToggleBtn.setAttribute("aria-pressed", this.pipOpen ? "true" : "false");
  }

  setVolume(val) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(val) || 0)));
    this.volume = clamped;
    if (clamped > 0 && this.isMuted) {
      this.isMuted = false;
    }
    this._updateVolumeUi();
    this._syncYouTubeVolume();
  }

  toggleMute() {
    this.isMuted = !this.isMuted;
    this._updateVolumeUi();
    this._syncYouTubeVolume();
  }

  setVisualizerMode(mode) {
    const labels = {
      orb: "Radial",
      drums: "Drums",
      beat: "Beat",
      wave: "Melody",
      spectrum: "Spectrum",
    };
    const safeMode = labels[mode] ? mode : "orb";
    this.vizMode = safeMode;
    this.visualizer.setMode(safeMode);
    if (this.dom.vizLabel) {
      this.dom.vizLabel.textContent = labels[safeMode];
    }
    this._renderIdleVisualizer();
  }

  _setBackdrop(rawUrl) {
    if (!this.dom.backdropA || !this.dom.backdropB) return;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return;
    const nextSlot = this.activeBackdropSlot === "a" ? "b" : "a";
    const incoming = nextSlot === "a" ? this.dom.backdropA : this.dom.backdropB;
    const outgoing = nextSlot === "a" ? this.dom.backdropB : this.dom.backdropA;

    const activate = () => {
      incoming.classList.add("is-active");
      outgoing.classList.remove("is-active");
      this.activeBackdropSlot = nextSlot;
    };

    incoming.onload = activate;
    incoming.src = rawUrl;
    if (incoming.complete && incoming.naturalWidth > 0) {
      activate();
    }
  }

  /* ------------------------------------------------------------------------
     Lyrics Rendering, Offset Fine-Tuning & Smooth Sync
     ------------------------------------------------------------------------ */

  _renderLyrics(track) {
    this.dom.lyricsScroll.replaceChildren();
    this.lyricRowEls = [];
    this.lyricsTimeline = [];
    this.activeTimelineIdx = -2;

    if (!track || track.lyrics_type === "none") {
      this.dom.spotlightActive.textContent = "Instrumental";
      this.dom.spotlightNext.textContent = "";
      return;
    }

    if (track.lyrics_type === "synced" && track.lyrics_lrc) {
      this.lyricsTimeline = parseLrc(track.lyrics_lrc);
      const frag = document.createDocumentFragment();

      for (const entry of this.lyricsTimeline) {
        if (entry.isBreak) continue;

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "lyric-line";
        btn.textContent = entry.text;
        btn.dataset.time = String(entry.time);
        btn.title = `Jump to ${formatTime(entry.time)}`;

        btn.addEventListener("click", () => {
          const offsetSec = this._getActiveOffsetMs() / 1000;
          const dur = this.getCurrentTrackDuration();
          const seekTarget = Math.max(0, Math.min(dur, entry.time + offsetSec));
          this.userScrollPauseUntil = 0;
          this.seekTo(seekTarget);
          if (!this.isPlaying) {
            this.play();
          }
        });

        frag.appendChild(btn);
        this.lyricRowEls.push(btn);
      }

      this.dom.lyricsScroll.appendChild(frag);
      this.dom.lyricsScroll.scrollTop = 0;

      const firstLine = this.lyricsTimeline.find((e) => !e.isBreak);
      this.dom.spotlightActive.textContent = firstLine ? firstLine.text : track.title;
      this.dom.spotlightNext.textContent = "";
      return;
    }

    // Fallback for plain unsynced lyrics
    const plainLines = String(track.lyrics_plain || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const frag = document.createDocumentFragment();
    for (const text of plainLines) {
      const p = document.createElement("p");
      p.className = "lyric-line is-plain";
      p.textContent = text;
      frag.appendChild(p);
    }
    this.dom.lyricsScroll.appendChild(frag);
    this.dom.spotlightActive.textContent = plainLines[0] || track.title;
    this.dom.spotlightNext.textContent = plainLines[1] || "";
  }

  _getActiveOffsetMs() {
    const track = this.getCurrentTrack();
    if (!track) return 0;
    return this.trackOffsetsMs.has(track.id) ? this.trackOffsetsMs.get(track.id) : 0;
  }

  _updateLyricsForTime(timeSec, forceScroll = false) {
    if (this.lyricsTimeline.length === 0) return;

    // Positive offset (+0.5s) delays lyrics (shifts later); negative (-0.5s) shows lyrics earlier
    const effective = timeSec - this._getActiveOffsetMs() / 1000;
    const idx = findActiveLyricTimelineIndex(this.lyricsTimeline, effective);
    if (idx === this.activeTimelineIdx && !forceScroll) return;

    this.activeTimelineIdx = idx;
    const activeEntry = idx >= 0 ? this.lyricsTimeline[idx] : null;
    const activeDomIdx = activeEntry && !activeEntry.isBreak ? activeEntry.domIndex : -1;

    for (let i = 0; i < this.lyricRowEls.length; i += 1) {
      const el = this.lyricRowEls[i];
      const isAct = i === activeDomIdx;
      el.classList.toggle("is-active", isAct);
      if (activeDomIdx < 0) {
        el.dataset.dist = i === 0 ? "1" : "3";
      } else {
        const dist = Math.abs(i - activeDomIdx);
        el.dataset.dist = String(Math.min(3, dist));
      }
    }

    // Find next non-break line after current timeline position
    let nextText = "";
    for (let k = idx + 1; k < this.lyricsTimeline.length; k += 1) {
      if (!this.lyricsTimeline[k].isBreak) {
        nextText = this.lyricsTimeline[k].text;
        break;
      }
    }

    if (activeEntry && !activeEntry.isBreak) {
      if (this.dom.spotlightActive.textContent !== activeEntry.text) {
        this.dom.spotlightActive.textContent = activeEntry.text;
        this.dom.spotlightActive.classList.remove("is-entering");
        void this.dom.spotlightActive.offsetWidth;
        this.dom.spotlightActive.classList.add("is-entering");
      }
      this.dom.spotlightNext.textContent = nextText;
    } else {
      this.dom.spotlightActive.textContent = "♪  ·  ·  ·";
      this.dom.spotlightNext.textContent = nextText;
    }

    if (activeDomIdx >= 0 && this.lyricRowEls[activeDomIdx]) {
      const now = performance.now();
      if (forceScroll || now >= this.userScrollPauseUntil) {
        const container = this.dom.lyricsScroll;
        const row = this.lyricRowEls[activeDomIdx];
        if (container.clientHeight > 0) {
          const targetTop = Math.max(
            0,
            row.offsetTop - container.clientHeight * 0.5 + row.clientHeight * 0.5,
          );
          if (forceScroll || this.reducedMotion) {
            this._cancelLyricScroll();
            container.scrollTop = targetTop;
          } else {
            this._smoothScrollLyrics(container, targetTop, 560);
          }
        }
      }
    }
  }

  _cancelLyricScroll() {
    if (this._lyricScrollRaf) {
      cancelAnimationFrame(this._lyricScrollRaf);
      this._lyricScrollRaf = null;
    }
  }

  _smoothScrollLyrics(container, targetTop, durationMs = 560) {
    this._cancelLyricScroll();
    const startTop = container.scrollTop;
    const delta = targetTop - startTop;
    if (Math.abs(delta) < 1.5) return;
    const startMs = performance.now();
    const step = (nowMs) => {
      const t = Math.min(1, (nowMs - startMs) / durationMs);
      // Silky quintic ease-out (Apple Music glide)
      const ease = 1 - Math.pow(1 - t, 4);
      container.scrollTop = startTop + delta * ease;
      if (t < 1) {
        this._lyricScrollRaf = requestAnimationFrame(step);
      } else {
        this._lyricScrollRaf = null;
      }
    };
    this._lyricScrollRaf = requestAnimationFrame(step);
  }

  /* ------------------------------------------------------------------------
     Playlist Queue DOM Rendering (Strict createElement / textContent)
     ------------------------------------------------------------------------ */

  _renderQueue() {
    this.dom.queueList.replaceChildren();
    this.dom.queueCount.textContent = `${this.tracks.length} tracks`;

    const frag = document.createDocumentFragment();
    this.tracks.forEach((track, idx) => {
      const li = document.createElement("li");

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "queue-item";
      btn.dataset.trackIndex = String(idx);

      const thumbWrap = document.createElement("div");
      thumbWrap.className = "queue-thumb-wrap";

      const img = document.createElement("img");
      img.className = "queue-thumb";
      img.alt = "";
      img.decoding = "async";
      const safeThumb = sanitizeImageUrl(track.thumbnail_url);
      if (safeThumb) img.src = safeThumb;

      const eq = document.createElement("div");
      eq.className = "eq-bars";
      eq.setAttribute("aria-hidden", "true");
      for (let b = 0; b < 3; b += 1) {
        const bar = document.createElement("span");
        bar.className = "eq-bar";
        eq.appendChild(bar);
      }

      thumbWrap.append(img, eq);

      const info = document.createElement("div");
      info.className = "queue-info";

      const title = document.createElement("div");
      title.className = "queue-title";
      title.textContent = track.title || "Untitled";

      const artist = document.createElement("div");
      artist.className = "queue-artist";
      artist.textContent = track.artist || "Unknown Artist";

      info.append(title, artist);

      const right = document.createElement("div");
      right.className = "queue-right";

      const bpm = document.createElement("span");
      bpm.className = "queue-bpm";
      bpm.textContent = `${Math.round(Number(track.bpm) || 120)} BPM`;

      const dur = document.createElement("span");
      dur.className = "queue-dur";
      dur.textContent = formatTime(track.duration_sec);

      right.append(bpm, dur);

      btn.append(thumbWrap, info, right);
      btn.addEventListener("click", () => {
        if (idx === this.currentIndex) {
          this.togglePlay();
        } else {
          this.selectTrack(idx, true);
        }
      });

      li.appendChild(btn);
      frag.appendChild(li);
    });

    this.dom.queueList.appendChild(frag);
  }

  _updateQueueActive() {
    const items = this.dom.queueList.querySelectorAll(".queue-item");
    items.forEach((btn, idx) => {
      const active = idx === this.currentIndex;
      btn.classList.toggle("is-active", active);
      if (active) {
        btn.setAttribute("aria-current", "true");
      } else {
        btn.removeAttribute("aria-current");
      }
    });

    if (this.tracks.length > 0) {
      const cur = this.tracks[this.currentIndex];
      const next = this.tracks[(this.currentIndex + 1) % this.tracks.length];
      this.dom.upnextTitle.textContent = next.title || "Untitled";
      this.dom.upnextArtist.textContent = next.artist || "";
      this.dom.upnextNow.textContent = `Now: ${cur.title || ""}`;
      const nextThumb = sanitizeImageUrl(next.thumbnail_url);
      if (nextThumb) {
        this.dom.upnextThumb.src = nextThumb;
      } else {
        this.dom.upnextThumb.removeAttribute("src");
      }
    }
  }

  /* ------------------------------------------------------------------------
     UI State Sync Helpers
     ------------------------------------------------------------------------ */

  _updatePlayStateUi() {
    this.dom.body.classList.toggle("is-playing", this.isPlaying);
    this.dom.playBtn.setAttribute("aria-label", this.isPlaying ? "Pause" : "Play");
    if (this.isPlaying && !document.hidden) {
      this._startLoop();
    } else {
      this._stopLoop();
      this._renderIdleVisualizer();
    }
  }

  _updateSourceUi() {
    // Playback source badge intentionally omitted from the minimal player card
  }

  _startClock() {
    this._updateClock();
    clearInterval(this.clockTimer);
    this.clockTimer = setInterval(() => this._updateClock(), 1000);
  }

  _updateClock() {
    if (!this.dom.clockHm) return;
    const now = new Date();
    const sec = now.getSeconds();
    if (sec === this.lastClockSec) return;
    this.lastClockSec = sec;

    const pad = (n) => (n < 10 ? `0${n}` : String(n));
    this.dom.clockHm.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    this.dom.clockSec.textContent = `:${pad(sec)}`;

    const weekday = now.toLocaleDateString(undefined, { weekday: "long" });
    const dateStr = now.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
    this.dom.clockWeekday.textContent = weekday;
    this.dom.clockDate.textContent = dateStr;
  }

  _updateVolumeUi() {
    const effective = this.isMuted ? 0 : this.volume;
    this.dom.body.classList.toggle("is-muted", effective === 0);
    this.dom.muteBtn.setAttribute("aria-label", effective === 0 ? "Unmute" : "Mute");
    this.dom.volumeSlider.value = String(effective);
    this.dom.volumeFill.style.width = `${effective}%`;
  }

  _renderProgressUi(currentSec, durationSec) {
    const dur = Math.max(1, durationSec);
    const pct = Math.max(0, Math.min(100, (currentSec / dur) * 100));
    this.dom.seekFill.style.width = `${pct.toFixed(2)}%`;

    if (!this.isSeeking) {
      this.dom.seekSlider.value = String(currentSec);
    }

    const wholeSec = Math.floor(currentSec);
    if (wholeSec !== this.lastUiTimeLabelSec) {
      this.lastUiTimeLabelSec = wholeSec;
      this.dom.timeCurrent.textContent = formatTime(currentSec);
    }
    this.dom.timeDuration.textContent = formatTime(dur);
  }

  /* ------------------------------------------------------------------------
     60fps Master Animation & Clock Interpolation Loop
     ------------------------------------------------------------------------ */

  _renderIdleVisualizer() {
    if (this.isPlaying || !this.visualizer) return;
    requestAnimationFrame(() => {
      if (this.isPlaying || !this.visualizer) return;
      const energy = sampleTrackEnergy(null, 0, false);
      this.visualizer.render(energy, 0.04, false);
    });
  }

  _stopLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _startLoop() {
    if (this.rafId !== null) return;
    this.lastFrameMs = performance.now();
    this.lastVizFrameMs = 0;
    this.lastUiSyncMs = 0;
    const UI_SYNC_MS = 200; // 5Hz progress bar + lyrics sync (zero 60fps DOM thrash)

    const tick = (nowMs) => {
      if (!this.isPlaying || document.hidden) {
        this.rafId = null;
        return;
      }
      this.rafId = requestAnimationFrame(tick);

      const vizDt =
        this.lastVizFrameMs > 0
          ? Math.min(0.05, Math.max(0.001, (nowMs - this.lastVizFrameMs) / 1000))
          : 1 / 60;
      this.lastVizFrameMs = nowMs;
      this.lastFrameMs = nowMs;
      this._advanceClock(nowMs);

      const track = this.getCurrentTrack();
      const dur = this.getCurrentTrackDuration();

      if (!this.isSeeking && nowMs - this.lastUiSyncMs >= UI_SYNC_MS) {
        this.lastUiSyncMs = nowMs;
        this._renderProgressUi(this.currentTimeSec, dur);
        this._updateLyricsForTime(this.currentTimeSec, false);
      }

      const energy = sampleTrackEnergy(
        track ? track.analysis : null,
        this.currentTimeSec,
        true,
      );
      this.visualizer.render(energy, vizDt, true);
    };

    this.rafId = requestAnimationFrame(tick);
  }

  _advanceClock(nowMs) {
    const dur = this.getCurrentTrackDuration();
    if (!this.isPlaying) {
      this.anchorPerfMs = nowMs;
      return;
    }

    if (this.source === "youtube" && this.ytState === "ready" && this.ytPlayer && this.ytPlaying) {
      if (this.ytBuffering) {
        this.anchorPerfMs = nowMs;
        return;
      }

      const predicted = this.anchorTimeSec + (nowMs - this.anchorPerfMs) / 1000;
      const ytNow = this._safeYtCurrentTime();
      const diff = ytNow - predicted;

      if (Math.abs(diff) > 0.35) {
        this.anchorTimeSec = ytNow;
        this.anchorPerfMs = nowMs;
        this.currentTimeSec = Math.min(dur, ytNow);
      } else {
        if (Math.abs(diff) > 0.04) {
          this.anchorTimeSec += diff * 0.14;
        }
        this.currentTimeSec = Math.max(
          0,
          Math.min(dur, this.anchorTimeSec + (nowMs - this.anchorPerfMs) / 1000),
        );
      }
      return;
    }

    // Demo Preview Clock (or smooth provisional advance while YouTube initializes)
    const elapsed = (nowMs - this.anchorPerfMs) / 1000;
    const nextSec = this.anchorTimeSec + elapsed;
    if (nextSec >= dur) {
      this.nextTrack(true);
      return;
    }
    this.currentTimeSec = Math.max(0, nextSec);
  }

  _handleVisibilityChange() {
    if (document.hidden) {
      this._stopLoop();
      return;
    }
    if (this.isPlaying) {
      const now = performance.now();
      if (this.source === "youtube" && this.ytState === "ready" && this.ytPlayer && this.ytPlaying) {
        this.anchorTimeSec = this._safeYtCurrentTime();
      } else {
        this.anchorTimeSec = this.currentTimeSec;
      }
      this.anchorPerfMs = now;
      this.lastFrameMs = now;
      this._startLoop();
    }
  }

  _handleKeyDown(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select") return;

    if (event.code === "Space") {
      if (tag === "button") return;
      event.preventDefault();
      this.togglePlay();
    } else if (event.code === "ArrowRight") {
      event.preventDefault();
      this.seekTo(this.currentTimeSec + 5);
    } else if (event.code === "ArrowLeft") {
      event.preventDefault();
      this.seekTo(this.currentTimeSec - 5);
    } else if (event.key === "n" || event.key === "N") {
      this.nextTrack(true);
    } else if (event.key === "p" || event.key === "P") {
      this.prevTrack();
    } else if (event.key === "m" || event.key === "M") {
      this.toggleMute();
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  new PlaylistApp();
});
