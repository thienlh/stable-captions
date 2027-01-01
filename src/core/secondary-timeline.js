(() => {
  'use strict';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    throw new Error(`YTSC dependency missing: ${key}`);
  };

  const DEFAULTS = {
    maxChars: 64, // about what the caption above it holds; a longer sentence is shown in parts
    pauseMs: 900, // silence boundary between sentences/utterances
    softPauseMs: 300, // internal pause preferred when splitting a long sentence
    holdMs: 500, // brief tail extension when matching near the end of an utterance
    nearestToleranceMs: 400, // fallback tolerance when manual tracks are slightly offset
    maxCaptionColumns: 60, // two ordinary short captions (chunker.js), one above the other
  };
  // What a split costs, next to the squared unused columns of the parts it leaves.
  const CUT_COST = { clause: 0, pause: 100, plain: 400, dangling: 1000 };
  // Characters about twice as wide as a Latin letter (CJK, kana, Hangul, full-width forms).
  const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/g;
  const TURN_DASH = /^[-\u2010-\u2015]/; // "- Hi." / "- Hello." in one manual caption

  /**
   * Turns a secondary track's timed words into calm sentence-level segments for the
   * peeking tray, and matches the segment that best covers the active primary chunk
   * (and, the other way round, all the primary chunks that a segment translates).
   * Single responsibility: secondary words -> sentence segments & overlap matching.
   * Pure, no DOM, no fetch.
   */
  class SecondaryTimeline {
    constructor(options = {}, textUtils = null) {
      this.opts = { ...DEFAULTS, ...options };
      this.text = textUtils || loadDep('TextUtils', './text-utils.js');
      this.rules = new (loadDep('ChunkRules', './chunker.js'))({}, this.text);
    }

    build(words) {
      if (!Array.isArray(words) || !words.length) return [];
      const grouped = this.text.groupSoundTags(this.text.withSpeakerBoundaries(words));
      const segments = [];
      let current = [];

      const flush = () => {
        for (const slice of this._split(current)) {
          const text = this._join(slice);
          if (!text) continue;
          segments.push({
            startMs: slice[0].startMs,
            endMs: Math.max(slice[slice.length - 1].endMs, slice[0].startMs + 1),
            text,
          });
        }
        current = [];
      };

      for (let i = 0; i < grouped.length; i++) {
        const word = grouped[i];
        const last = current[current.length - 1];
        if (last && (
          word.speakerStart || word.cueStart || word.standalone || last.standalone ||
          (word.startMs - last.endMs >= this.opts.pauseMs)
        )) flush();
        current.push(word);
        if (!word.preserveLine && this.text.sentenceIsComplete(word.text, grouped[i + 1]?.text, grouped[i - 1]?.text)) flush();
      }
      if (current.length) flush();

      for (let i = 0; i < segments.length; i++) {
        const nextStart = i + 1 < segments.length ? segments[i + 1].startMs : Infinity;
        segments[i].endMs = Math.max(
          segments[i].startMs + 1,
          Math.min(segments[i].endMs + this.opts.holdMs, nextStart)
        );
      }
      return segments;
    }

    /**
     * Picks the secondary segment with maximum time overlap against the active
     * primary chunk (avoiding drift near a chunk's hold tail), falling back to
     * `timeMs` or a closely adjacent segment when independent manual tracks drift slightly.
     */
    match(segments, primaryChunk, timeMs = null) {
      const len = segments?.length || 0;
      if (!len) return null;

      let pStart = timeMs;
      let pEnd = timeMs != null ? timeMs + 1 : null;
      if (primaryChunk) {
        const words = primaryChunk.words;
        if (Array.isArray(words) && words.length) {
          pStart = words[0].startMs;
          pEnd = Math.max(words[words.length - 1].endMs ?? words[words.length - 1].startMs + 1, pStart + 1);
        } else if (Number.isFinite(primaryChunk.startMs)) {
          pStart = primaryChunk.startMs;
          pEnd = Math.max(primaryChunk.endMs ?? pStart + 1, pStart + 1);
        }
      }
      if (!Number.isFinite(pStart) || !Number.isFinite(pEnd)) return null;

      // Binary search for the first segment that could end after pStart - tolerance.
      const tol = this.opts.nearestToleranceMs;
      let low = 0;
      let high = len - 1;
      let startIdx = len;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (segments[mid].endMs >= pStart - tol) {
          startIdx = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }

      let best = null;
      let bestOverlap = 0;
      let atTime = null;
      let nearest = null;
      let nearestDist = Infinity;

      for (let i = startIdx; i < len; i++) {
        const seg = segments[i];
        if (seg.startMs > pEnd + tol) break;
        const overlap = Math.min(pEnd, seg.endMs) - Math.max(pStart, seg.startMs);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          best = seg;
        }
        if (timeMs != null && timeMs >= seg.startMs && timeMs < seg.endMs) {
          atTime = seg;
        }
        const dist = seg.endMs < pStart ? pStart - seg.endMs : (seg.startMs > pEnd ? seg.startMs - pEnd : 0);
        if (dist <= tol && dist < nearestDist) {
          nearestDist = dist;
          nearest = seg;
        }
      }

      return best || atTime || nearest || null;
    }

    /**
     * The reverse of match(): the run of primary cues around `index` that `segment`
     * translates, as { from, to } indexes, or null. Every cue of a run gives the same
     * answer, so a caption showing it holds still while the video plays through it.
     * A run too long for the caption is cut into even parts, between cues.
     */
    cueRange(segments, segment, cues, index) {
      const len = cues?.length || 0;
      if (!segment || !Number.isInteger(index) || index < 0 || index >= len) return null;
      const translated = (cue) => this.match(segments, cue) === segment;
      const alone = (cue) => Boolean(cue.words?.some((w) => w.standalone)); // ♪ and sound tags
      const speakerStarts = (cue) => Boolean(cue.words?.[0]?.speakerStart);
      const own = cues.at(index); // not cueAt(): that would evict the cue on screen from its cache
      if (!translated(own)) return null;
      if (alone(own)) return { from: index, to: index };

      const run = [own];
      let from = index;
      while (from > 0 && !speakerStarts(run[0])) {
        const cue = cues.at(from - 1);
        if (alone(cue) || !translated(cue)) break;
        run.unshift(cue);
        from--;
      }
      for (let i = index + 1; i < len; i++) {
        const cue = cues.at(i);
        if (alone(cue) || speakerStarts(cue) || !translated(cue)) break;
        run.push(cue);
      }

      const widths = run.map((cue) => this._columns(cue.text));
      let start = from;
      const gaps = run.map((cue) => (cue.words?.[0]?.glue ? 0 : 1));
      for (const size of this._evenParts(widths, gaps)) {
        if (index < start + size) return { from: start, to: start + size - 1 };
        start += size;
      }
      return null;
    }

    /**
     * How many cues go into each part: as few parts as fit the caption, with the widest
     * as narrow as that allows. Only a cue too wide by itself exceeds the limit.
     * `gaps` holds the space before each cue: 1, or 0 where joinCues adds none.
     */
    _evenParts(widths, gaps) {
      const fill = (limit) => {
        const sizes = [];
        let used = Infinity;
        for (let i = 0; i < widths.length; i++) {
          const width = widths[i];
          if (used + gaps[i] + width <= limit) {
            used += gaps[i] + width;
            sizes[sizes.length - 1]++;
          } else {
            used = width;
            sizes.push(1);
          }
        }
        return sizes;
      };
      let best = fill(this.opts.maxCaptionColumns);
      if (best.length === 1) return best;
      for (let limit = this.opts.maxCaptionColumns - 1; limit > 0; limit--) {
        const sizes = fill(limit);
        if (sizes.length > best.length) break;
        best = sizes;
      }
      return best;
    }

    /** Joins cues `from`..`to` into one caption with their word timing. */
    joinCues(cues, from, to) {
      const run = [];
      for (let i = from; i <= to; i++) run.push(cues.at(i));
      const words = run.flatMap((cue) => cue.words).map((word, i) => {
        // The lines were broken for a shorter caption. Only a second speaker keeps its own.
        const lineBreak = i > 0 && Boolean(word.lineBreak || word.cueStart) && TURN_DASH.test(word.text);
        return lineBreak === Boolean(word.lineBreak) ? word : { ...word, lineBreak };
      });
      const joined = {
        startMs: run[0].startMs,
        endMs: run[run.length - 1].endMs,
        text: run.reduce((text, cue) => text + (cue.words[0]?.glue ? '' : ' ') + cue.text, '').trim(),
        words,
        index: from,
        sentence: true,
      };
      if (run[0].speakerTurn !== undefined) joined.speakerTurn = run[0].speakerTurn;
      return joined;
    }

    _columns(text) {
      return text.length + (text.match(WIDE)?.length || 0);
    }

    /**
     * Cuts a sentence too long for the tray into parts that fit, about even in length,
     * preferably after a comma or at a pause, and not after a word like "the" or "and".
     */
    _split(words) {
      const n = words.length;
      const max = this.opts.maxChars;
      const ends = [0]; // columns up to each word, with the space after it if there is one
      for (let i = 0; i < n; i++) ends.push(ends[i] + this._columns(words[i].text) + (words[i + 1]?.glue ? 0 : 1));
      if (ends[n] - 1 <= max) return [words];
      // Cheapest way to lay out the first `to` words, and where its last part starts.
      const cost = [0];
      const start = [0];
      for (let to = 1; to <= n; to++) {
        cost[to] = Infinity;
        for (let from = to - 1; from >= 0; from--) {
          const width = ends[to] - ends[from] - (words[to]?.glue ? 0 : 1);
          if (width > max && from < to - 1) break; // a single word may be too long
          const total = cost[from] + Math.max(0, max - width) ** 2 + (from ? this._cutCost(words, from) : 0);
          if (total < cost[to]) {
            cost[to] = total;
            start[to] = from;
          }
        }
      }
      const parts = [];
      for (let to = n; to > 0; to = start[to]) parts.unshift(words.slice(start[to], to));
      return parts;
    }

    _cutCost(words, i) {
      const last = words[i - 1];
      if (this.text.pauseAfter(last.text) === 'clause') return CUT_COST.clause;
      if (words[i].startMs - last.endMs >= this.opts.softPauseMs) return CUT_COST.pause;
      return this.rules.isDanglingEnd(last, words[i], words[i - 2]) ? CUT_COST.dangling : CUT_COST.plain;
    }

    _join(words) {
      let out = '';
      for (let i = 0; i < words.length; i++) {
        const t = words[i].text;
        if (!t) continue;
        out += out && !words[i].glue ? ` ${t}` : t;
      }
      return out.trim();
    }
  }

  const api = { SecondaryTimeline };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
