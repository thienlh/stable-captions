(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  /**
   * Live fallback when no timedtext payload is available.
   * Reads YouTube's own caption DOM, extracts only newly spoken words, and
   * groups them into short chunks that are shown whole (never word by word).
   *
   * - LiveWordDiff: pure snapshot -> new words
   * - LiveDomSource: MutationObserver on .ytp-caption-window-container
   */

  class LiveWordDiff {
    constructor({ merger = null, textUtils = null } = {}) {
      this.text = textUtils || loadDep('TextUtils', '../core/text-utils.js');
      this.merger = merger || new (loadDep('RollingTextMerger', '../core/rolling-merger.js'))();
      this.prev = [];
      this.prevKeys = [];
    }

    /** Returns the words in `snapshot` that were not on screen before. */
    push(snapshot) {
      const next = this.text.splitWords(snapshot);
      if (!next.length) return [];
      const prev = this.prev;
      const prevKeys = this.prevKeys;
      const nextKeys = new Array(next.length);
      for (let i = 0; i < next.length; i++) nextKeys[i] = this.text.comparableWord(next[i]);

      // Partial re-render or a scrolled-off row: nothing new was said.
      const at = this._indexOf(prevKeys, nextKeys);
      if (at >= 0) {
        if (at + next.length === prev.length) {
          this.prev = next;
          this.prevKeys = nextKeys;
        }
        return [];
      }

      let overlap = this.merger.overlapSize(prevKeys, nextKeys);
      if (!overlap && prev.length > 1) {
        // ASR often rewrites its last word; ignore it and retry.
        const stable = this.merger.overlapSize(prevKeys.slice(0, -1), nextKeys);
        // A marker-only match (">> Um" -> ">> Hi") is a new short turn,
        // not evidence that ASR rewrote a word already delivered to the chunker.
        if (stable && nextKeys.slice(0, stable).some(k => /[\p{L}\p{N}]/u.test(k))) {
          overlap = stable + (nextKeys.length > stable ? 1 : 0);
        }
      }
      this.prev = next;
      this.prevKeys = nextKeys;
      return next.slice(overlap);
    }

    _indexOf(haystack, needle) {
      outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
        for (let j = 0; j < needle.length; j++) {
          if (haystack[i + j] !== needle[j]) continue outer;
        }
        return i;
      }
      return -1;
    }
  }

  class LiveDomSource {
    constructor({ diff = null, chunker = null, onChunk = () => {}, pauseMs = 700 } = {}) {
      this.diff = diff || new LiveWordDiff();
      this.chunker = chunker || new (loadDep('LiveChunker', '../core/chunker.js'))();
      this.onChunk = onChunk;
      this.pauseMs = pauseMs;
      this.observer = null;
      this.target = null;
      this._container = null;
      this.lastSeen = '';
      this.frame = 0;
      this.idle = 0;
    }

    container() {
      let c = this._container;
      if (!c || c.isConnected !== true) {
        c = document.querySelector('.ytp-caption-window-container');
        this._container = c?.isConnected === true ? c : null;
      }
      return c;
    }

    readText() {
      const c = this.container();
      if (!c) return '';
      const segs = c.querySelectorAll('.ytp-caption-segment');
      const parts = segs.length ? [...segs].map((s) => s.textContent || '') : [c.textContent || ''];
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    }

    start() {
      // Coalesce bursts of mutations into one read per frame to avoid half-rendered snapshots,
      // and ignore player-wide churn (scrubber/timer/tooltips) outside the caption container.
      this.observer = new MutationObserver((records) => {
        if (this.frame) return;
        const c = this._container;
        if (c && c.isConnected === true && records?.length) {
          let relevant = false;
          for (let i = 0; i < records.length; i++) {
            const target = records[i].target;
            if (target === c || c.contains?.(target)) {
              relevant = true;
              break;
            }
          }
          if (!relevant) return;
        }
        this.frame = requestAnimationFrame(() => this._read());
      });
      this.observe();
      this._read();
    }

    /**
     * (Re)attaches to the caption container directly when present so player-wide
     * scrubber/timer/tooltip mutations never allocate MutationRecords. Falls back to
     * observing the player (childList only) until the caption container mounts.
     */
    observe() {
      if (!this.observer) return;
      const player = document.querySelector('.html5-video-player') || document.body;
      const container = this.container();
      if (container) {
        if (this.target === container) return;
        this.observer.disconnect();
        this.observer.observe(container, { childList: true, subtree: true, characterData: true });
        // Shallow childList watch on each ancestor up to the player catches both direct
        // container removal and intermediate wrapper swaps without player subtree churn.
        let ancestor = container.parentNode;
        for (let depth = 0; ancestor && depth < 16; depth++) {
          this.observer.observe(ancestor, { childList: true });
          if (ancestor === player) break;
          ancestor = ancestor.parentNode;
        }
        this.target = container;
        return;
      }
      if (!player || player === this.target) return;
      this.observer.disconnect();
      this.observer.observe(player, { childList: true, subtree: true });
      this.target = player;
    }

    _read() {
      this.frame = 0;
      const c = this.container();
      if (c && this.target !== c) this.observe();
      else if (!c && this.target && this.target.isConnected === false) this.observe();
      const t = this.readText();
      if (!t || t === this.lastSeen) return;
      this.lastSeen = t;
      const words = this.diff.push(t);
      if (!words.length) return;
      for (const chunk of this.chunker.push(words, performance.now())) this.onChunk(chunk);
      clearTimeout(this.idle);
      this.idle = setTimeout(() => {
        const chunk = this.chunker.flush();
        if (chunk) this.onChunk(chunk);
      }, this.pauseMs);
    }

    stop() {
      this.observer?.disconnect();
      this.observer = null;
      this.target = null;
      this._container = null;
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      clearTimeout(this.idle);
    }
  }

  const api = { LiveWordDiff, LiveDomSource };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
