(() => {
  'use strict';

  const getTextUtils = () =>
    globalThis.YTSC?.TextUtils || (typeof require !== 'undefined' && require('./text-utils.js').TextUtils);

  /**
   * Measures suffix/prefix word overlap between rolling ASR windows
   * ("Was" -> "Was bedeutet" -> "Was bedeutet das?") so callers keep only new words.
   * Single responsibility: rolling-window overlap detection.
   */
  class RollingTextMerger {
    constructor(textUtils = getTextUtils()) {
      this.text = textUtils;
    }

    /** How many leading words of `next` already end `prev` (rolling-window overlap). */
    overlapSize(prevWords, nextWords) {
      const T = this.text;
      const max = Math.min(prevWords.length, nextWords.length);
      for (let size = max; size > 0; size--) {
        const left = prevWords.slice(-size);
        const right = nextWords.slice(0, size);
        if (left.every((w, i) => T.comparableWord(w) === T.comparableWord(right[i]))) {
          return size;
        }
      }
      return 0;
    }
  }

  const api = { RollingTextMerger };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
