/**
 * grid.js — Read-Only Auto-Choreographed 8x5 Subject-Aware Stage
 *
 * Pure ES module, zero dependencies, zero drag/resize overhead, strict CSP safe.
 * Applies pre-computed per-track layouts with smooth spring transitions.
 */

export const DESKTOP_COLS = 8;
export const DESKTOP_ROWS = 5;
export const TABLET_COLS = 4;
export const TABLET_ROWS = 5;

const CARD_IDS = ["info", "queue", "visualizer", "player", "lyrics", "clock"];

const DEFAULT_DESKTOP_LAYOUT = Object.freeze({
  info: { x: 0, y: 0, w: 2, h: 2 },
  queue: { x: 0, y: 2, w: 2, h: 3 },
  visualizer: { x: 6, y: 0, w: 2, h: 2 },
  lyrics: { x: 5, y: 2, w: 3, h: 3 },
  player: { x: 2, y: 4, w: 3, h: 1 },
  clock: { x: 2, y: 0, w: 2, h: 1 },
});

const TABLET_LAYOUT = Object.freeze({
  info: { x: 0, y: 0, w: 2, h: 2 },
  visualizer: { x: 2, y: 0, w: 2, h: 2 },
  queue: { x: 0, y: 2, w: 2, h: 2 },
  lyrics: { x: 2, y: 2, w: 2, h: 1 },
  clock: { x: 2, y: 3, w: 2, h: 1 },
  player: { x: 0, y: 4, w: 4, h: 1 },
});

function sanitizeRect(rect, fallback, cols, rows) {
  if (
    !rect ||
    !Number.isInteger(rect.x) ||
    !Number.isInteger(rect.y) ||
    !Number.isInteger(rect.w) ||
    !Number.isInteger(rect.h) ||
    rect.w < 1 ||
    rect.h < 1 ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.x + rect.w > cols ||
    rect.y + rect.h > rows
  ) {
    return { ...fallback };
  }
  return { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
}

export class SnapGridBoard {
  constructor(boardEl, _ghostEl, options = {}) {
    this.boardEl = boardEl;
    this.onLayoutChange = options.onLayoutChange || null;

    this.cardEls = new Map();
    for (const id of CARD_IDS) {
      const el = boardEl.querySelector(`[data-card-id="${id}"]`);
      if (el) this.cardEls.set(id, el);
    }

    this.desktopLayout = { ...DEFAULT_DESKTOP_LAYOUT };
    this.hiddenIds = new Set();
    this.mode = "grid"; // "grid" | "stack"
    this.cols = DESKTOP_COLS;
    this.maxRows = DESKTOP_ROWS;
    this.gap = 12;
    this.cellW = 166;
    this.cellH = 164;

    this._onWindowResize = () => this._measureAndRender();
    this.boardEl.classList.add("is-initializing");

    window.addEventListener("resize", this._onWindowResize, { passive: true });
    if (typeof ResizeObserver === "function") {
      this._ro = new ResizeObserver(() => this._measureAndRender());
      this._ro.observe(this.boardEl);
    }

    this._measureAndRender();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.boardEl.classList.remove("is-initializing");
      });
    });
  }

  destroy() {
    window.removeEventListener("resize", this._onWindowResize);
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
  }

  /**
   * Apply a track's pre-computed 8x5 layout and hidden card list with smooth spring choreography.
   */
  applyTrackLayout(trackLayout, hiddenCardIds = []) {
    this.hiddenIds = new Set(hiddenCardIds);
    const next = {};
    for (const id of CARD_IDS) {
      const raw = trackLayout && trackLayout[id] ? trackLayout[id] : null;
      next[id] = sanitizeRect(raw, DEFAULT_DESKTOP_LAYOUT[id], DESKTOP_COLS, DESKTOP_ROWS);
    }
    this.desktopLayout = next;
    this._applyDOM();
  }

  setCardHidden(cardId, hidden) {
    if (hidden) {
      this.hiddenIds.add(cardId);
    } else {
      this.hiddenIds.delete(cardId);
    }
    this._applyDOM();
  }

  _computeMetrics() {
    const viewportW = window.innerWidth;
    if (viewportW < 720) {
      this.mode = "stack";
      this.cols = 1;
      this.maxRows = DESKTOP_ROWS;
      this.gap = 14;
      return;
    }

    this.mode = "grid";
    const isTablet = viewportW < 1024;
    this.cols = isTablet ? TABLET_COLS : DESKTOP_COLS;
    this.maxRows = isTablet ? TABLET_ROWS : DESKTOP_ROWS;
    this.gap = 12;

    const boardWidth = Math.max(320, this.boardEl.clientWidth);
    const boardHeight = Math.max(320, this.boardEl.clientHeight);
    this.cellW = (boardWidth - this.gap * (this.cols - 1)) / this.cols;
    this.cellH = (boardHeight - this.gap * (this.maxRows - 1)) / this.maxRows;
  }

  _measureAndRender() {
    this._computeMetrics();
    this._applyDOM();
  }

  _cellToPx(item) {
    return {
      left: item.x * (this.cellW + this.gap),
      top: item.y * (this.cellH + this.gap),
      width: item.w * this.cellW + (item.w - 1) * this.gap,
      height: item.h * this.cellH + (item.h - 1) * this.gap,
    };
  }

  _applyDOM() {
    const activeLayout = this.cols === TABLET_COLS ? TABLET_LAYOUT : this.desktopLayout;

    if (this.mode === "stack") {
      for (const id of CARD_IDS) {
        const el = this.cardEls.get(id);
        if (!el) continue;
        el.style.removeProperty("width");
        el.style.removeProperty("height");
        el.style.removeProperty("transform");
        el.style.removeProperty("--card-transform");
        const hidden = this.hiddenIds.has(id);
        el.classList.toggle("is-hidden", hidden);
        el.inert = hidden;
        el.setAttribute("aria-hidden", hidden ? "true" : "false");
      }
      if (this.onLayoutChange) this.onLayoutChange(activeLayout, this.mode);
      return;
    }

    for (const id of CARD_IDS) {
      const el = this.cardEls.get(id);
      if (!el) continue;

      const hidden = this.hiddenIds.has(id);
      el.classList.toggle("is-hidden", hidden);
      el.inert = hidden;
      el.setAttribute("aria-hidden", hidden ? "true" : "false");

      const item = activeLayout[id] || DEFAULT_DESKTOP_LAYOUT[id];
      const px = this._cellToPx(item);
      el.dataset.size = `${item.w}x${item.h}`;
      el.dataset.w = String(item.w);
      el.dataset.h = String(item.h);

      el.style.width = `${px.width}px`;
      el.style.height = `${px.height}px`;
      const tr = `translate3d(${px.left}px, ${px.top}px, 0)`;
      el.style.setProperty("--card-transform", tr);
      if (hidden) {
        el.style.removeProperty("transform");
      } else {
        el.style.transform = tr;
      }
    }

    if (this.onLayoutChange) {
      this.onLayoutChange(activeLayout, this.mode);
    }
  }
}
