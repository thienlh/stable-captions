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
      const pLen = prevWords.length;
      const nLen = nextWords.length;
      const max = pLen < nLen ? pLen : nLen;
      if (!max) return 0;
      const T = this.text;
      if (max === 1) {
        return T.comparableWord(prevWords[pLen - 1]) === T.comparableWord(nextWords[0]) ? 1 : 0;
      }
      const pOff = pLen - max;
      const prevKeys = new Array(max);
      const nextKeys = new Array(max);
      for (let i = 0; i < max; i++) {
        prevKeys[i] = T.comparableWord(prevWords[pOff + i]);
        nextKeys[i] = T.comparableWord(nextWords[i]);
      }
      for (let size = max; size > 0; size--) {
        const start = max - size;
        let match = true;
        for (let i = 0; i < size; i++) {
          if (prevKeys[start + i] !== nextKeys[i]) {
            match = false;
            break;
          }
        }
        if (match) return size;
      }
      return 0;
    }
  }

  const api = { RollingTextMerger };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
