(() => {
  'use strict';

  /**
   * Bounded per-video cache of tapped timedtext downloads, used to reuse tracks
   * when YouTube answers from its own cache (Shift+L or off -> on).
   * Also cleans up `window.__ytscTimedtext` so evicted or foreign responses are
   * not kept alive through the tap bridge global.
   * Single responsibility: tap storage and memory budgeting. No player or DOM.
   */
  class TapCache {
    constructor({ limit = 4, charLimit = 1000000 } = {}) {
      this.entries = [];
      this.limit = limit;
      this.charLimit = charLimit;
    }

    /** The latest tap published by timedtext-tap.js, when it belongs to `videoId`. */
    latestFor(videoId) {
      const entry = globalThis.window?.__ytscTimedtext;
      return entry && entry.videoId === videoId ? entry : null;
    }

    /** Drops the tap-bridge global if it still points to `entry`. */
    dropLatest(entry) {
      if (globalThis.window?.__ytscTimedtext === entry) {
        delete globalThis.window.__ytscTimedtext;
      }
    }

    remember(entry) {
      this.entries = this.entries.filter((t) => t.videoId === entry.videoId && t.url !== entry.url);
      this.entries.push(entry);
      this.prune(entry.videoId);
      // An oversized/evicted response still loads through onTap's local reference,
      // but must not stay alive through the tap bridge's latest-entry global.
      if (!this.entries.includes(entry)) this.dropLatest(entry);
    }

    prune(videoId) {
      this.entries = this.entries.filter((entry) => entry.videoId === videoId);
      let chars = this.entries.reduce((sum, entry) => sum + (entry.body?.length || 0), 0);
      while (this.entries.length > this.limit || chars > this.charLimit) {
        chars -= this.entries[0].body?.length || 0;
        this.entries.shift();
      }
      const latest = globalThis.window?.__ytscTimedtext;
      if (latest && latest.videoId !== videoId) delete globalThis.window.__ytscTimedtext;
    }

    clear() {
      this.entries = [];
      if (globalThis.window?.__ytscTimedtext) delete globalThis.window.__ytscTimedtext;
    }

    findLast(videoId, matches) {
      return this.entries.findLast((t) => t.videoId === videoId && matches(t)) || null;
    }

    /** The kept download to show when switched back on: `resumeUrl`, else the newest. */
    resume(videoId, resumeUrl) {
      const mine = this.entries.filter((t) => t.videoId === videoId);
      return mine.findLast((t) => t.url === resumeUrl) || mine.at(-1) || null;
    }
  }

  const api = { TapCache };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
