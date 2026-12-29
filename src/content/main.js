(() => {
  'use strict';

  // YouTube uses the compact button in some embedded players.
  const CC_BUTTON = '.ytp-subtitles-button, .ytmClosedCaptioningButtonButton';

  const loadDep = (key, path) => {
    if (globalThis.YTSC?.[key]) return globalThis.YTSC[key];
    if (typeof require !== 'undefined') return require(path)[key];
    return null;
  };
  const CompactWords = loadDep('CompactWords', '../core/compact-timeline.js');
  const CompactCues = loadDep('CompactCues', '../core/compact-timeline.js');
  const SecondaryTimeline = loadDep('SecondaryTimeline', '../core/secondary-timeline.js');

  const SECONDARY_RETRY_MS = 500; // how often to look for this video's tracks while none are listed

  /**
   * Composition root: wires provider/tap -> parser -> chunker -> lookup -> overlay,
   * backed by TapCache (bounded download cache) and CaptionLanguageSwitcher
   * (Shift+L selection heuristics & subtitles-menu learning).
   * Depends on abstractions (constructor injection) so tests can fake the player.
   *
   * `mode` is where the controller is:
   *   idle      not on a watch page (native captions untouched)
   *   loading   finding and fetching this video's captions
   *   timeline  the whole caption track is known; painted from video time
   *   live      stabilizing the native caption DOM as it changes
   *   none      nothing to show for this video (native captions untouched)
   *   off       switched off in the popup (native captions untouched)
   * Async steps can finish out of order, so each checks it is still wanted:
   *  - `gen` counts reloads; a reload or load started before the latest is dropped.
   *  - The player's own download (a tap) outranks our fetch: our fetch only fills
   *    the loading state, and among taps only the newest one installs (`tapSeq`).
   *  - Taps are ordered by when the player requested them, not when they arrived.
   * docs/tla model-checks these races.
   */
  class StableCaptionsController {
    constructor({
      provider,
      parser,
      chunker,
      disfluency,
      normalizer,
      lookup,
      secondaryTimeline,
      overlay,
      tapCache,
      language,
      log = () => {},
      pollMs = 250,
    } = {}) {
      const NS = globalThis.YTSC || {};
      const TapCache = loadDep('TapCache', './tap-cache.js');
      const LanguageSwitcher = loadDep('CaptionLanguageSwitcher', './language-switcher.js');
      this.provider = provider || new NS.TrackProvider();
      this.parser = parser || new NS.Json3Parser();
      this.chunker = chunker || new NS.CaptionChunker();
      this.disfluency = disfluency || new NS.Disfluency();
      this.normalizer = normalizer || (NS.CaptionNormalizer
        ? new NS.CaptionNormalizer()
        : { normalize: (words) => words });
      this.lookup = lookup || new NS.CueLookup();
      this.secondaryTimeline = secondaryTimeline || (SecondaryTimeline ? new SecondaryTimeline() : null);
      this.overlay = overlay || new NS.CaptionOverlay();
      this.tapCache = tapCache || new TapCache();
      this.language = language || new LanguageSwitcher({
        provider: this.provider,
        getVideoId: () => this.currentVideoId(),
        getLoadedUrl: () => this.loadedUrl,
        getTapFor: (id) => this.tapFor(id),
        getBrowserLanguage: () => this.browserLanguage(),
        getLearnedLanguage: () => this.learnedCaptionLanguage(),
        isSwitchedOn: () => this.switchedOn(),
        hasPendingSwitch: () => Boolean(this.pendingSelection),
        isSwitching: () => this.languageSwitching,
        onMenuCancelSwitch: () => {
          this.tapSeq++;
          this.settlePending('cancelled');
        },
        onReportManualLanguage: (lang) => this.reportManualLanguage(lang),
      });
      this.log = log;
      this.pollMs = pollMs;

      // Async state machine (modeled in docs/tla/StableCaptions.tla).
      this.mode = 'idle';
      this.gen = 0; // bumped by each navigation
      this.tapSeq = 0; // bumped by each tap, so an older tap refetch loses
      this.source = null; // 'tap' | 'fetch': where the installed timeline came from
      this.loadedUrl = null;
      this.videoId = null;
      this.languageSwitching = false;
      this.pendingSelection = null;
      this.selectionTimeoutMs = 10000;
      this.cacheMissRefetchMs = 250; // let a normal player download win before refetching
      this.resumeUrl = null; // the download to show again when switched back on
      this.loadedSeq = 0; // tapSeq of the tap load that installed what is showing
      this.tapLoadSeq = 0; // tapSeq of the latest tap load started
      this.newestTapOrder = 0; // request order of the newest tap accepted

      // Active playback & UI state.
      this.live = null;
      this.cues = []; // caption chunks
      this.words = []; // timed words of the loaded track (re-chunked when settings change)
      this.raf = 0;
      this.video = null;
      this.ccButton = null;
      this.playerEl = null;
      this.playerVideo = null;
      this.fetchAbort = null;
      this.tapAbort = null;
      this.ccObserver = null;
      this.ccTarget = null;
      this.controlsObserver = null;
      this.controlsTarget = null;
      this.lastStyle = null;
      // Dual-language peeking tray: lazy-loaded per video, shown when controls show
      // (pause / hover) or while holding Shift+L.
      this.secondaryCache = new Map();
      this.secondaryAbort = null;
      this.secondaryPendingKey = null;
      this.secondaryVideoId = null; // the video the cache above belongs to
      this.secondaryTapsChecked = false;
      this._secondaryPlanKey = '';
      this._secondaryPlan = null;
      this._secondaryRetryAt = 0;
      this._sentence = null; // { cues, segment, from, to, chunk }: the caption's part of the tray's sentence
      this.peeking = false;
      this.peekHoldMs = 220;
      this.pauseGraceMs = 1500;
      this.shiftLDown = false;
      this.shiftLHeld = false;
      this.shiftLTimer = 0;
      // Caption position (Shift+K up / Shift+J down, vim-style): for the current video only, never stored.
      this.liftVideoId = null;
      this.liftSteps = 0;
      this.liftRange = { min: 0, max: 14 };
    }

    // ---- Collaborator bridges (keep TLA+/test hooks concise) ----

    get taps() { return this.tapCache.entries; }
    set taps(value) { this.tapCache.entries = value; }
    get tapCacheLimit() { return this.tapCache.limit; }
    set tapCacheLimit(value) { this.tapCache.limit = value; }
    get tapCacheCharLimit() { return this.tapCache.charLimit; }
    set tapCacheCharLimit(value) { this.tapCache.charLimit = value; }

    get originalSelection() { return this.language.originalSelection; }
    set originalSelection(value) { this.language.originalSelection = value; }
    get activeCaptionLanguage() { return this.language.activeCaptionLanguage; }
    set activeCaptionLanguage(value) { this.language.activeCaptionLanguage = value; }
    get captionChoiceAt() { return this.language.captionChoiceAt; }
    set captionChoiceAt(value) { this.language.captionChoiceAt = value; }

    tapFor(videoId) { return this.tapCache.latestFor(videoId); }
    rememberTap(entry) {
      this.tapCache.remember(entry);
      this.secondaryTapsChecked = false;
    }
    pruneTapCache(videoId) { this.tapCache.prune(videoId); }
    clearTapCache() { this.tapCache.clear(); }
    cachedTap(selection) {
      return this.tapCache.findLast(this.currentVideoId(), (t) => this.entryMatchesSelection(t, selection));
    }
    resumeTap(videoId) { return this.tapCache.resume(videoId, this.resumeUrl); }

    browserLanguage() { return globalThis.navigator?.language || ''; }
    learnedCaptionLanguage() { return globalThis.document?.documentElement?.dataset?.ytscLearnedLanguage || ''; }
    entryMatchesSelection(entry, selection) { return this.language.entryMatchesSelection(entry, selection); }
    captureOriginalSelection(tracks) { return this.language.captureOriginalSelection(tracks); }
    noteCaptionLanguage(lang) { this.language.noteCaptionLanguage(lang); }
    noteLoadedCaption(url, source = null) { this.language.noteLoadedCaption(url, source); }
    onCaptionMenuEvent(event) { this.language.onCaptionMenuEvent(event); }
    captionMenuLabel(target) { return this.language.captionMenuLabel(target); }
    armCaptionMenuChoice(label) { return this.language.armCaptionMenuChoice(label); }
    captionMenuArmed() { return this.language.captionMenuArmed(); }
    watchPlayer() { this.language.watchPlayer(); }
    notePlayerTrackChoice(track) { this.language.notePlayerTrackChoice(track); }
    learnManualSelection(entry, previousLanguage) { this.language.learnManualSelection(entry, previousLanguage); }
    reportManualLanguage(language) { globalThis.YTSC.CaptionLanguageSwitcher.dispatchManualLanguage(language); }

    // ---- Lifecycle & DOM wiring ----

    start() {
      window.addEventListener('yt-navigate-finish', () => this.reload());
      // The player's own (signed) caption download, captured by timedtext-tap.js.
      // Also fires when the user switches CC language, so we follow their choice.
      window.addEventListener('ytsc:timedtext', (e) => this.onTap(e.detail));
      window.addEventListener('keydown', (e) => {
        this.onCaptionMenuEvent(e);
        this.onLanguageKey(e);
        this.onPositionKey(e);
      }, true);
      window.addEventListener('keyup', (e) => this.onLanguageKeyUp(e), true);
      window.addEventListener('blur', () => this.cancelLanguageHold());
      // Capture runs before YouTube's own menu handler, so a caption click is armed
      // before the player applies the track.
      window.addEventListener('click', (e) => this.onCaptionMenuEvent(e), true);
      // Media events don't bubble, but a capturing listener on document still sees
      // them, including from a <video> YouTube swapped in (e.g. after a long sleep).
      for (const type of ['play', 'pause', 'seeked', 'loadeddata']) {
        document.addEventListener(type, (e) => this.onMediaEvent(e), true);
      }
      // The master switch, "clean verbatim" and the style (chunk length) are popup
      // settings mirrored onto <html> by settings-bridge.js.
      this.followStyle();
      new MutationObserver((records) => {
        const changed = (name) => records.some((r) => r.attributeName === name);
        const style = document.documentElement.dataset.ytscStyle;
        const styleChanged = changed('data-ytsc-style') && style !== this.lastStyle;
        if (changed('data-ytsc-enabled')) this.reload(); // switched off, or back on
        if (styleChanged) {
          this.followStyle();
          if (style === 'tiktok') this.overlay.armIntro?.();
          else this.overlay.clearIntro?.();
        }
        if (styleChanged || changed('data-ytsc-clean')) this.rechunk();
        if (changed('data-ytsc-dual-tray') || changed('data-ytsc-learned-language')) {
          this.invalidateSecondaryPlan();
          this.renderNow();
        }
        if (styleChanged && style === 'tiktok') this.overlay.flushIntro?.();
      }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          'data-ytsc-enabled', 'data-ytsc-clean',
          'data-ytsc-style', 'data-ytsc-dual-tray', 'data-ytsc-learned-language',
        ],
      });
      // Settings shortcuts in the isolated world ask overlay.js to show toasts here.
      document.addEventListener('ytsc:toast', (e) => {
        try {
          const { text, durationMs } = JSON.parse(e.detail);
          if (text) this.showToast(text, durationMs);
        } catch { /* ignore malformed toast */ }
      });
      this.observeCcButton();
      this.observePlayerControls();
      this.reload();
    }

    /**
     * Watches aria-pressed inside the player so toggling captions while paused
     * repaints immediately—even when YouTube inserts or replaces the CC button—
     * without observing the entire page subtree.
     */
    observeCcButton() {
      if (typeof MutationObserver === 'undefined') return;
      const target = document.querySelector('.html5-video-player') || document.querySelector(CC_BUTTON);
      if (!target || target === this.ccTarget) return;
      if (!this.ccObserver) {
        this.ccObserver = new MutationObserver((records) => {
          if (!records.some((r) => r.target?.matches?.(CC_BUTTON))) return;
          if (this.captionsEnabled() && !this.overlay.chunk) this.overlay.armIntro?.();
          this.renderNow();
        });
      }
      this.ccObserver.disconnect();
      this.ccObserver.observe(target, { attributes: true, subtree: true, attributeFilter: ['aria-pressed'] });
      this.ccTarget = target;
    }

    disconnectCcObserver() {
      this.ccObserver?.disconnect();
      this.ccTarget = null;
      this.controlsObserver?.disconnect();
      this.controlsTarget = null;
    }

    /**
     * Watches YouTube's control-bar visibility (`ytp-autohide`) so showing controls
     * (on pause or hover) triggers the peeking translation tray and repaints.
     */
    observePlayerControls() {
      if (typeof MutationObserver === 'undefined') return;
      const target = document.querySelector('.html5-video-player');
      if (!target || target === this.controlsTarget) return;
      if (!this.controlsObserver) {
        this.controlsObserver = new MutationObserver(() => {
          if (this.mode !== 'timeline') return;
          this.renderNow();
        });
      }
      this.controlsObserver.disconnect();
      this.controlsObserver.observe(target, { attributes: true, attributeFilter: ['class'] });
      this.controlsTarget = target;
    }

    dualTrayEnabled() {
      const value = globalThis.document?.documentElement?.dataset?.ytscDualTray;
      return value !== 'false';
    }

    controlsVisible() {
      const player = this.controlsTarget?.isConnected
        ? this.controlsTarget
        : (this.playerEl?.isConnected ? this.playerEl : globalThis.document?.querySelector?.('.html5-video-player'));
      return Boolean(player && !player.classList?.contains('ytp-autohide'));
    }

    wantsSecondaryTray() {
      if (this.mode !== 'timeline' || !this.captionsEnabled() || this.adShowing()) return false;
      if (this.peeking) return true;
      return this.dualTrayEnabled() && (this.controlsVisible() || Boolean(this.video?.paused));
    }

    invalidateSecondaryPlan() {
      this._secondaryPlanKey = '';
      this._secondaryPlan = null;
      this._secondaryRetryAt = 0;
    }

    clearSecondaryCache() {
      this.secondaryAbort?.abort();
      this.secondaryAbort = null;
      this.secondaryPendingKey = null;
      this.secondaryCache.clear();
      this.invalidateSecondaryPlan();
    }

    buildSecondarySegments(words, url) {
      if (!this.secondaryTimeline || !words?.length) return [];
      const { TrackProvider } = globalThis.YTSC;
      const language = TrackProvider?.languageFromUrl(url) || '';
      const translated = Boolean(TrackProvider?.isAutoTranslatedUrl?.(url));
      let source = words;
      if (this.cleanEnabled()) {
        source = this.disfluency.clean(source, this.cleanOptions(language, url));
        if (TrackProvider?.isAutoCaptionUrl?.(url)) {
          source = this.normalizer.normalize(source, { language, translated });
        }
      }
      return this.secondaryTimeline.build(source);
    }

    resolveSecondaryPlan() {
      if (!this.secondaryTimeline || !this.language?.planSecondary) return null;
      const videoId = this.currentVideoId();
      // A tap can install the next video's captions before load() resets anything.
      if (videoId !== this.secondaryVideoId) {
        this.clearSecondaryCache();
        this.secondaryVideoId = videoId;
      }
      const key = `${videoId || ''}|${this.loadedUrl || ''}|${this.learnedCaptionLanguage()}|${this.activeCaptionLanguage || ''}`;
      if (key === this._secondaryPlanKey) return this._secondaryPlan;
      if (Date.now() < this._secondaryRetryAt) return null;
      const { TrackProvider } = globalThis.YTSC;
      const found = this.provider.getTracksWithSource
        ? this.provider.getTracksWithSource()
        : { tracks: this.provider.getTracks?.() || [], translationLanguages: [] };
      // While navigating, the player lists no tracks yet, or still the previous video's;
      // the captions on screen can be the previous video's too. Not an answer to keep.
      const tracks = (found.tracks || []).filter((track) => TrackProvider.sameVideo(track, videoId));
      if (!tracks.length || !TrackProvider.sameVideo({ baseUrl: this.loadedUrl }, videoId)) {
        this._secondaryRetryAt = Date.now() + SECONDARY_RETRY_MS; // renders ask every frame
        return null;
      }
      this._secondaryPlanKey = key;
      this.secondaryTapsChecked = false;
      this._secondaryPlan = this.language.planSecondary({ ...found, tracks });
      return this._secondaryPlan;
    }

    ensureSecondaryLoaded({ explicit = false } = {}) {
      if (this.mode !== 'timeline' || !this.switchedOn() || !this.captionsEnabled()) return null;
      const plan = this.resolveSecondaryPlan();
      if (!plan) return null;
      const known = this.secondaryCache.get(plan.key);
      if (known) return known;

      // Reuse already-tapped words (e.g. after a previous Shift+L toggle) with zero network
      // cost, also when our own request failed before. Once per plan or new tap, not per frame.
      if (!this.secondaryTapsChecked) {
        this.secondaryTapsChecked = true;
        const cachedTap = this.cachedTap(plan.selection);
        const loaded = cachedTap && this._loadSecondaryFromTap(plan, cachedTap);
        if (loaded) return loaded;
      }
      if (this.secondaryCache.has(plan.key)) return null; // failed before: don't ask again

      if (this.secondaryPendingKey === plan.key) return null;
      const { TrackProvider } = globalThis.YTSC;
      const requestUrl = TrackProvider?.secondaryUrl?.(plan.selection, this.loadedUrl);
      if (!requestUrl) {
        this.secondaryCache.set(plan.key, null);
        return null;
      }

      const videoId = this.currentVideoId();
      this.secondaryAbort?.abort();
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      this.secondaryAbort = controller;
      this.secondaryPendingKey = plan.key;

      void this.provider.fetchUrl(
        requestUrl,
        'json3',
        controller ? { signal: controller.signal } : undefined
      ).then((payload) => {
        if (this.secondaryAbort === controller) this.secondaryAbort = null;
        if (this.secondaryPendingKey !== plan.key || videoId !== this.currentVideoId() || this.mode !== 'timeline') return;
        this.secondaryPendingKey = null;
        const rawWords = this.parser.parseWords(payload, {
          asr: TrackProvider.isAsrUrl(requestUrl),
          translated: TrackProvider.isAutoTranslatedUrl(requestUrl),
        });
        if (!rawWords.length) {
          this.secondaryCache.set(plan.key, null);
          return;
        }
        const packedWords = CompactWords ? CompactWords.from(rawWords) : rawWords;
        const segments = this.buildSecondarySegments(rawWords, requestUrl);
        this.secondaryCache.set(plan.key, {
          words: packedWords,
          segments,
          language: plan.language,
          url: requestUrl,
        });
        this.renderNow();
      }).catch((err) => {
        if (this.secondaryAbort === controller) this.secondaryAbort = null;
        if (controller?.signal?.aborted) return;
        if (this.secondaryPendingKey === plan.key) this.secondaryPendingKey = null;
        if (videoId === this.currentVideoId()) this.secondaryCache.set(plan.key, null);
        this.log(`[ytsc] secondary captions unavailable: ${err?.message || err}`);
        if (explicit && this.peeking) this.showToast(`${plan.name} captions unavailable`);
      });
      return null;
    }

    _loadSecondaryFromTap(plan, tapEntry) {
      const { TrackProvider } = globalThis.YTSC;
      let rawWords = null;
      let packedWords = null;
      if (CompactWords && tapEntry.words instanceof CompactWords) {
        packedWords = tapEntry.words;
        rawWords = tapEntry.words.toArray();
      } else if (tapEntry.body) {
        try {
          const payload = JSON.parse(tapEntry.body);
          rawWords = this.parser.parseWords(payload, {
            asr: TrackProvider.isAsrUrl(tapEntry.url),
            translated: TrackProvider.isAutoTranslatedUrl(tapEntry.url),
          });
          if (rawWords.length) packedWords = CompactWords ? CompactWords.from(rawWords) : rawWords;
        } catch {
          return null;
        }
      }
      if (!rawWords?.length) return null;
      const segments = this.buildSecondarySegments(rawWords, tapEntry.url);
      const entry = { words: packedWords, segments, language: plan.language, url: tapEntry.url };
      this.secondaryCache.set(plan.key, entry);
      return entry;
    }

    resolveSecondaryTray(cue, timeMs) {
      if (!cue || !this.wantsSecondaryTray()) return null;
      const entry = this.ensureSecondaryLoaded();
      const matched = entry?.segments?.length
        ? this.secondaryTimeline.match(entry.segments, cue, timeMs)
        : null;
      if (matched?.text) {
        // YouTube also fades its controls out while paused: hold the tray open without them.
        const pausedAlone = Boolean(this.video?.paused) && !this.controlsVisible();
        return {
          text: matched.text,
          lang: entry.language,
          peeking: this.peeking || pausedAlone,
          segment: matched,
          segments: entry.segments,
        };
      }
      return this.peeking ? { text: '', lang: '', peeking: true } : null;
    }

    /**
     * What the caption shows with the tray open: all that the tray translates (a sentence,
     * or a part of a long one), rather than the few words of it being spoken. The same object for as long as it
     * applies, so the overlay only moves the highlight.
     */
    captionForTray(cue, tray) {
      if (!tray?.segment) return cue;
      const kept = this._sentence;
      if (kept && kept.cues === this.cues && kept.segment === tray.segment &&
        cue.index >= kept.from && cue.index <= kept.to) return kept.chunk || cue;
      const { cues, secondaryTimeline } = this;
      const range = secondaryTimeline.cueRange(tray.segments, tray.segment, cues, cue.index);
      if (!range) return cue;
      const { from, to } = range;
      const chunk = to > from ? secondaryTimeline.joinCues(cues, from, to) : null;
      this._sentence = { cues, segment: tray.segment, from, to, chunk };
      return chunk || cue;
    }

    /**
     * A short silence between two cues of the sentence on screen doesn't take it down,
     * as long as the tray still shows its translation.
     */
    cueHeldBySentence(timeMs) {
      const kept = this._sentence;
      if (!kept?.chunk || kept.cues !== this.cues || timeMs < kept.chunk.startMs || timeMs >= kept.chunk.endMs) return null;
      const cue = this.lookup.recentBefore?.(this.cues, timeMs, this.pauseGraceMs) || null;
      return cue && this.resolveSecondaryTray(cue, timeMs)?.segment === kept.segment ? cue : null;
    }

    onMediaEvent(e) {
      if (!e.target.matches?.('video.html5-main-video')) return;
      if (this.mode !== 'timeline' && this.mode !== 'live') return;
      this.video = e.target;
      this.overlay.mount(); // re-homes the overlay if YouTube rebuilt the player
      this.observeCcButton();
      this.observePlayerControls();
      this.live?.observe();
      this.renderNow();
    }

    cleanEnabled() {
      return globalThis.document?.documentElement?.dataset?.ytscClean === 'true';
    }

    /** Options for Disfluency.clean. */
    cleanOptions(language = this.activeCaptionLanguage, url = this.loadedUrl) {
      const { TrackProvider } = globalThis.YTSC;
      return {
        language,
        auto: Boolean(TrackProvider?.isAutoCaptionUrl?.(url)),
      };
    }

    /**
     * The caption track live mode is reading: a language switch in flight, the
     * player's current track, the last loaded URL, or the track we would fetch.
     */
    liveCaptionSelection() {
      const pending = this.pendingSelection?.selection;
      if (pending?.track) return pending;
      const { TrackProvider } = globalThis.YTSC;
      const found = this.provider.getTracksWithSource
        ? this.provider.getTracksWithSource()
        : { tracks: this.provider.getTracks?.() || [] };
      const tracks = found.tracks || [];
      if (this.loadedUrl) {
        const fromUrl = TrackProvider?.selectionFromUrl?.(this.loadedUrl, tracks);
        if (fromUrl) return fromUrl;
      }
      try {
        const current = this.provider.getPlayer?.()?.getOption?.('captions', 'track');
        if (current?.languageCode && tracks.length) {
          const sameKind = (track) => (track.kind || '') === (current.kind || '');
          const track = this.provider.pickLanguage?.(tracks.filter(sameKind), current.languageCode)
            || this.provider.pickLanguage?.(tracks, current.languageCode);
          if (track) {
            const translation = current.translationLanguage;
            return {
              track,
              translationLanguage: translation?.languageCode || translation || null,
            };
          }
        }
      } catch { /* the player track is optional */ }
      if (this.originalSelection?.track) return this.originalSelection;
      const best = tracks.length ? this.provider.pickBest?.(tracks) : null;
      return best ? { track: best, translationLanguage: null } : null;
    }

    /** True when live captions are auto-generated or auto-translated. */
    isAutoCaptionSelection(selection) {
      if (selection?.translationLanguage) return true;
      const track = selection?.track;
      if (!track) return false;
      if (track.kind === 'asr' || String(track.vssId || '').startsWith('.')) return true;
      return Boolean(track.baseUrl && globalThis.YTSC.TrackProvider?.isAutoCaptionUrl?.(track.baseUrl));
    }

    /**
     * The popup's master switch: 'on', 'off', or null until settings-bridge.js has
     * read it from storage (then the <html> attribute observer reloads).
     */
    power() {
      const dataset = globalThis.document?.documentElement?.dataset;
      if (!dataset) return 'on'; // no page: under node:test
      return { true: 'on', false: 'off' }[dataset.ytscEnabled] ?? null;
    }

    switchedOn() {
      return this.power() === 'on';
    }

    /** Each style has its own chunk length (see chunker.js). */
    followStyle() {
      const style = document.documentElement.dataset.ytscStyle;
      this.lastStyle = style;
      this.chunker.setStyle?.(style);
      this.live?.chunker.setStyle?.(style);
    }

    buildChunks(words, url = this.loadedUrl) {
      const { TrackProvider } = globalThis.YTSC;
      const language = TrackProvider?.languageFromUrl(url) || '';
      const translated = Boolean(TrackProvider?.isAutoTranslatedUrl?.(url));
      const speakerMarkers = !this.cleanEnabled();
      if (this.cleanEnabled()) {
        words = this.disfluency.clean(words, this.cleanOptions(language, url));
        if (TrackProvider.isAutoCaptionUrl(url)) {
          words = this.normalizer.normalize(words, {
            language,
            translated,
          });
        }
      }
      return this.chunker.build(
        words,
        speakerMarkers ? { language, translated } : { language, translated, speakerMarkers: false }
      );
    }

    rechunk() {
      this.live?.chunker.setSpeakerMarkers?.(!this.cleanEnabled());
      if (!this.words.length) return;
      const sourceWords = typeof this.words.toArray === 'function' ? this.words.toArray() : this.words;
      const speakerMarkers = !this.cleanEnabled();
      const chunks = this.buildChunks(sourceWords);
      this.lookup.reset?.();
      this._sentence = null;
      this.cues = chunks.length && CompactCues
        ? CompactCues.from(chunks, sourceWords, CompactWords && this.words instanceof CompactWords ? this.words : null, { speakerMarkers })
        : chunks;
      for (const [key, entry] of this.secondaryCache) {
        if (!entry?.words) continue;
        const secWords = typeof entry.words.toArray === 'function' ? entry.words.toArray() : entry.words;
        this.secondaryCache.set(key, {
          ...entry,
          segments: this.buildSecondarySegments(secWords, entry.url),
        });
      }
      // Cleaning can leave no cues at all (a "[Music]"-only track): take the last one down.
      if (!this.cues.length) this.overlay.render(null);
      this.renderNow();
    }

    // ---- Taps, switches & async race guards (modeled in docs/tla) ----

    /**
     * The player's own caption download. It is signed and in the language the
     * viewer picked, so it replaces whatever is showing or still loading.
     */
    async onTap(entry) {
      if (!entry) return;
      if (entry.videoId !== this.currentVideoId()) {
        // The tap bridge publishes before the controller sees the event. Do not
        // let an unwanted mini-player/other-video response linger in that global.
        this.tapCache.dropLatest(entry);
        return;
      }
      this.rememberTap(entry);
      // A response to an older request than one already seen (e.g. a slow
      // download of the language the viewer just left) is not what YouTube shows.
      // It stays cached for Shift+L.
      if (entry.order < this.newestTapOrder) return;
      if (entry.order) this.newestTapOrder = entry.order;
      // The newest download is what YouTube shows, so switching back on shows it
      // too. Switched off (or not known yet), that is all there is to do.
      this.resumeUrl = entry.url;
      if (!this.switchedOn()) return;
      // Already showing. A load of another download still in flight is older than
      // this one (the viewer went back to this language), so it must not land.
      if (entry.url === this.loadedUrl) {
        this.tapSeq++;
        return;
      }
      const pending = this.pendingSelection;
      if (!pending) {
        const previousLanguage = this.activeCaptionLanguage;
        const loaded = await this.loadFromTap(entry);
        if (loaded) this.learnManualSelection(entry, previousLanguage);
        return;
      }
      // Until a shortcut switch ends, only its requested language may load: a
      // late download of another language would show it and discard the
      // requested one.
      if (pending.videoId !== entry.videoId || !this.entryMatchesSelection(entry, pending.selection)) return;
      // A matching tap is now the preferred load attempt. Do not let the delayed
      // cache-miss fallback supersede its in-flight JSON3 refetch.
      clearTimeout(pending.refetchTimer);
      await this.loadForSwitch(pending, entry);
    }

    /**
     * Loads a download of the language a shortcut switch asked for. A newer one
     * (a fresh download while a cached one is fetched again) takes over, so only
     * the latest attempt may end the switch as failed. The timeout keeps running:
     * a non-JSON download is fetched again, which can stall.
     */
    async loadForSwitch(pending, entry, payloadPromise = null) {
      const attempt = pending.attempts = (pending.attempts || 0) + 1;
      let loaded = false;
      try {
        loaded = await this.loadFromTap(entry, payloadPromise);
      } finally {
        if (loaded || pending.attempts === attempt) this.settleSwitch(pending, loaded);
      }
    }

    /** An evicted track may not produce a player download when it comes from YouTube's cache. */
    refetchForSwitch(pending) {
      const { TrackProvider } = globalThis.YTSC;
      const selection = pending.selection;
      const url = new URL(selection.track.baseUrl, globalThis.location?.href || 'https://www.youtube.com/');
      if (selection.translationLanguage) url.searchParams.set('tlang', selection.translationLanguage);
      else url.searchParams.delete('tlang');
      const requestUrl = TrackProvider.withJson3(url.toString());
      const entry = {
        url: requestUrl,
        body: '',
        videoId: pending.videoId,
        lang: selection.translationLanguage || selection.track.languageCode,
        at: Date.now(),
      };
      return this.loadForSwitch(pending, entry, this.provider.fetchUrl(requestUrl));
    }

    settlePending(result) {
      this.settleSwitch(this.pendingSelection, result);
    }

    /**
     * Ends a shortcut switch once: its captions loaded (true), did not (false),
     * or a caption-menu choice took over ('cancelled').
     */
    settleSwitch(pending, result) {
      if (!pending || pending.settled) return;
      pending.settled = true;
      if (this.pendingSelection === pending) this.pendingSelection = null;
      clearTimeout(pending.timer);
      clearTimeout(pending.refetchTimer);
      pending.resolve?.(result);
    }

    /**
     * After a download: still on this video, still switched on, and no newer tap
     * load or language switch started. Not `gen`: a reload that keeps this video's
     * timeline must not drop the viewer's newer language still downloading.
     */
    tapStillWanted(entry, seq) {
      return seq === this.tapSeq && entry.videoId === this.currentVideoId() && this.switchedOn();
    }

    async loadFromTap(entry, payloadPromise = null) {
      const seq = ++this.tapSeq;
      this.tapLoadSeq = seq;
      this.tapAbort?.abort();
      this.tapAbort = null;
      let payload = null;
      const fromCompact = Boolean(!payloadPromise && CompactWords && entry.words instanceof CompactWords);
      try {
        if (fromCompact) {
          payload = entry.words;
        } else if (payloadPromise) {
          payload = await payloadPromise;
          if (!this.tapStillWanted(entry, seq)) return false;
        } else {
          payload = JSON.parse(entry.body);
        }
      } catch (error) {
        if (payloadPromise) {
          this.log(`[ytsc] cache-miss refetch failed: ${error?.message || error}`);
          return false;
        }
        // Player asked for another format; the same signed URL works as json3.
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        this.tapAbort = controller;
        try {
          payload = await this.provider.fetchUrl(
            globalThis.YTSC.TrackProvider.withJson3(entry.url),
            'json3',
            controller ? { signal: controller.signal } : undefined
          );
        } catch (err) {
          this.log(`[ytsc] tap refetch failed: ${err?.message || err}`);
          return false;
        } finally {
          if (this.tapAbort === controller) this.tapAbort = null;
        }
        // Navigated, switched off, or a newer tap or language switch started while this downloaded.
        if (!this.tapStillWanted(entry, seq)) return false;
      }
      const ok = this.useTimeline(payload, entry.url, `tap lang=${entry.lang}`, 'tap', entry.videoId);
      payload = null;
      if (!ok) return false;
      if (!fromCompact && CompactWords && this.words instanceof CompactWords) {
        this.tapCache.compact(entry, this.words);
      }
      this.videoId = entry.videoId;
      this.loadedSeq = seq;
      return true;
    }

    /**
     * Our own fetch is no longer wanted: the page changed, or something else is
     * showing (the player's download, or live captions bridging a Shift+L switch).
     */
    superseded(gen) {
      return gen !== this.gen || this.source === 'tap' || this.mode !== 'loading';
    }

    useTimeline(payload, url, label, source, videoId = null) {
      const prePacked = Boolean(CompactWords && payload instanceof CompactWords);
      const { TrackProvider } = globalThis.YTSC;
      const rawWords = prePacked
        ? payload.toArray()
        : this.parser.parseWords(payload, {
            asr: TrackProvider.isAsrUrl(url),
            translated: TrackProvider.isAutoTranslatedUrl(url),
          });
      const packedWords = prePacked ? payload : (CompactWords && rawWords.length ? CompactWords.from(rawWords) : rawWords);
      payload = null; // allow GC of parsed JSON3 AST before building chunks
      if (!rawWords.length) return false;
      if (videoId && videoId !== this.videoId) this.overlay.armIntro?.();
      // Drop the previous timeline before building the new chunks to lower peak heap.
      this.stop();
      const speakerMarkers = !this.cleanEnabled();
      const chunks = this.buildChunks(rawWords, url);
      const packedCues = chunks.length && CompactCues
        ? CompactCues.from(chunks, rawWords, CompactWords && packedWords instanceof CompactWords ? packedWords : null, { speakerMarkers })
        : chunks;
      this.mode = 'timeline';
      this.source = source;
      this.words = packedWords;
      this.cues = packedCues;
      this.noteLoadedCaption(url, source);
      this.loadedUrl = url;
      this.invalidateSecondaryPlan();
      this.log(`[ytsc] ${chunks.length} chunks (${label})`);
      this.overlay.mount();
      this.attachVideo();
      return true;
    }

    /**
     * Switches the player itself, like its own subtitles menu, so a later download
     * (CC toggled, player rebuilt) brings back the same language instead of the old
     * one. Our own fetch could not do that, and a rewritten URL can't auto-translate.
     * Returns null if the player didn't switch, else a promise of whether the new
     * captions loaded.
     */
    switchPlayerCaptions(selection) {
      const player = this.provider.getPlayer?.();
      if (!player || typeof player.setOption !== 'function') return null;
      // The player may answer a track it loaded before from its cache, without a download.
      const cached = this.cachedTap(selection);
      const pending = { selection, videoId: this.currentVideoId() };
      const loaded = new Promise((resolve) => { pending.resolve = resolve; });
      this.settlePending(false);
      this.pendingSelection = pending;
      this.tapSeq++; // a tap refetch still in flight is for the language we are leaving
      this.tapAbort?.abort();
      this.tapAbort = null;
      try {
        this.language.applyTrack(player, selection);
      } catch (err) {
        this.settlePending(false);
        this.log(`[ytsc] player language switch failed: ${err?.message || err}`);
        return null;
      }
      // The player is on this track now, even if its download has not arrived.
      this.noteCaptionLanguage(selection.translationLanguage || selection.track.languageCode);
      // Fires while waiting for the tap or while loading it, cached or not: a cached
      // non-JSON tap is downloaded again too, which can stall.
      pending.timer = setTimeout(() => this.settleSwitch(pending, false), this.selectionTimeoutMs);
      // A cached JSON download shows at once. Otherwise YouTube's request is
      // captured by timedtext-tap, or the cached one is fetched again as json3:
      // live captions in the new language bridge the gap, and stay if it stalls.
      if (cached) {
        this.loadForSwitch(pending, cached).catch((err) => {
          this.log(`[ytsc] cached caption load failed: ${err?.message || err}`);
        });
      } else {
        // YouTube can answer from its own cache without a timedtext request. Give a
        // normal player download a head start, then refetch an evicted/missing track
        // ourselves instead of waiting for a tap forever or duplicating every request.
        pending.refetchTimer = setTimeout(() => {
          if (this.pendingSelection !== pending || pending.settled) return;
          this.refetchForSwitch(pending).catch((err) => {
            this.log(`[ytsc] cache-miss caption load failed: ${err?.message || err}`);
          });
        }, this.cacheMissRefetchMs);
      }
      if (!cached || this.loadedUrl !== cached.url) this.startLiveMode();
      return loaded;
    }

    async toggleCaptionLanguage() {
      if (this.languageSwitching) return;
      this.languageSwitching = true;
      // This press is ours. A caption click just before it must not be learned
      // from the download the shortcut itself triggers.
      this.captionChoiceAt = 0;
      try {
        const videoId = this.currentVideoId();
        const found = this.provider.getTracksWithSource
          ? this.provider.getTracksWithSource()
          : { tracks: this.provider.getTracks(), translationLanguages: [] };
        const plan = this.language.planToggle(found);
        if (plan.error) {
          this.showToast(plan.error);
          return;
        }
        if (plan.alreadyShowing) {
          this.showToast(`Captions: ${plan.name}`);
          return;
        }
        const loading = this.switchPlayerCaptions(plan.selection);
        if (!loading) {
          this.showToast('Could not switch caption language');
          return;
        }
        const loaded = await loading;
        // A caption-menu choice replaced this switch; YouTube shows its own selection.
        if (loaded === 'cancelled' || videoId !== this.currentVideoId()) return;
        const autoTranslated = Boolean(plan.selection.translationLanguage);
        this.showToast(loaded
          ? `Captions: ${plan.name}${autoTranslated ? ' (auto-translated)' : ''}`
          : `${plan.name} captions did not load`);
      } finally {
        this.languageSwitching = false;
      }
    }

    // ---- Keyboard shortcuts & position ----

    onLanguageKey(e) {
      if ((e.code !== 'KeyL' && e.key !== 'L') || !e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      if (this._isTyping(e.target)) return;
      if ((this.mode !== 'timeline' && this.mode !== 'live') || !this.captionsEnabled()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat || this.shiftLDown) return;
      this.shiftLDown = true;
      this.shiftLHeld = false;
      clearTimeout(this.shiftLTimer);
      this.shiftLTimer = setTimeout(() => {
        if (!this.shiftLDown) return;
        this.shiftLHeld = true;
        this.startPeeking();
      }, this.peekHoldMs);
    }

    onLanguageKeyUp(e) {
      if (!this.shiftLDown) return;
      if (e.code !== 'KeyL' && e.key !== 'L' && e.key !== 'l' && e.key !== 'Shift') return;
      clearTimeout(this.shiftLTimer);
      this.shiftLTimer = 0;
      const wasHeld = this.shiftLHeld;
      this.shiftLDown = false;
      this.shiftLHeld = false;
      if (wasHeld) this.stopPeeking();
      else void this.toggleCaptionLanguage();
    }

    cancelLanguageHold() {
      clearTimeout(this.shiftLTimer);
      this.shiftLTimer = 0;
      this.shiftLDown = false;
      this.shiftLHeld = false;
      this.stopPeeking();
    }

    startPeeking() {
      if (this.peeking || this.mode !== 'timeline' || !this.captionsEnabled()) return;
      this.peeking = true;
      this.invalidateSecondaryPlan(); // an explicit ask never waits for the next retry
      const plan = this.resolveSecondaryPlan();
      if (!plan) {
        const found = this.provider.getTracksWithSource
          ? this.provider.getTracksWithSource()
          : { tracks: this.provider.getTracks?.() || [], translationLanguages: [] };
        const toggle = this.language.planToggle?.(found);
        if (toggle?.error) this.showToast(toggle.error);
        else if (toggle?.alreadyShowing || this.language.showsLanguageOf(toggle?.selection)) {
          this.showToast(`Already in ${toggle.name}`);
        }
      } else {
        this.ensureSecondaryLoaded({ explicit: true });
      }
      this.renderNow();
    }

    stopPeeking() {
      if (!this.peeking) return;
      this.peeking = false;
      this.renderNow();
    }

    onPositionKey(e) {
      // Shifted only: plain j and k are YouTube's rewind and pause (so is Caps Lock's K).
      if (e.key !== 'K' && e.key !== 'J') return;
      if (!e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return; // held down repeats
      if (this._isTyping(e.target)) return;
      if ((this.mode !== 'timeline' && this.mode !== 'live') || !this.captionsEnabled()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.moveCaptions(e.key === 'K' ? 1 : -1);
    }

    _isTyping(target) {
      return Boolean(target?.isContentEditable || target?.closest?.('input, textarea, select, [contenteditable]'));
    }

    /** Nudges the captions for this video only; a new video starts at the default. */
    moveCaptions(delta) {
      this.followLiftVideo(this.currentVideoId());
      this.liftRange.min = this.overlay.getMinLift();
      const { min, max } = this.liftRange;
      // Resizing or changing styles can shorten the range.
      // Discard steps beyond the edge so reversing direction moves immediately.
      const current = Math.min(max, Math.max(min, this.liftSteps));
      const steps = Math.min(max, Math.max(min, current + delta));
      this.liftSteps = steps;
      this.overlay.setLift?.(steps, { delta, clamped: steps === current });
      const where = steps === 0 ? 'default'
        : steps === max ? 'highest'
          : steps === min ? 'lowest'
            : `${steps > 0 ? 'up' : 'down'} ${Math.abs(steps)}`;
      this.showToast(`Caption position: ${where}`);
    }

    followLiftVideo(videoId) {
      if (videoId === this.liftVideoId) return;
      this.liftVideoId = videoId;
      if (!this.liftSteps) return;
      this.liftSteps = 0;
      this.overlay.setLift?.(0);
    }

    showToast(text, durationMs = 1600) {
      this.overlay.showToast?.(text, durationMs);
    }

    // ---- Navigation & track loading ----

    currentVideoId() {
      try {
        const url = new URL(location.href);
        if (url.pathname === '/watch') return url.searchParams.get('v');
        // HackerTube uses YouTube's privacy-enhanced /embed/<id> player.
        // This method runs in that iframe, not on HackerTube's own watch page.
        return url.pathname.match(/^\/embed\/([\w-]+)\/?$/)?.[1] || null;
      } catch {
        return null;
      }
    }

    async reload() {
      const gen = ++this.gen; // supersedes any older reload, load or tap refetch
      // A tap may already have installed this video's timeline (checked below).
      const id = this.currentVideoId();
      this.followLiftVideo(id);
      if (!id) {
        // Also the mini player: leave its native captions alone.
        this.release('idle');
        return;
      }
      // Not read yet counts as off; the attribute observer calls back in once it is.
      if (this.power() !== 'on') {
        this.switchOff(id);
        return;
      }
      // Switched back on: show what was showing, from the kept download, without
      // waiting for the player to list its tracks again.
      if (this.mode === 'off') {
        const kept = this.resumeTap(id);
        if (kept && (await this.loadFromTap(kept))) return;
        if (gen !== this.gen) return;
      }
      // Wait for the player to expose captions (SPA navigation is async).
      for (let i = 0; i < 40; i++) {
        const found = this.provider.getTracksWithSource
          ? this.provider.getTracksWithSource()
          : { tracks: this.provider.getTracks() };
        if (found.tracks.length) break;
        await new Promise((r) => setTimeout(r, this.pollMs));
        if (gen !== this.gen) return; // navigated again
      }
      if (gen !== this.gen || this.currentVideoId() !== id) return;
      // Already showing this video, or a Shift+L switch for it brings its own
      // captions (live until they load): a load now would show the language left.
      if (id === this.videoId && (this.mode === 'timeline' || this.pendingSelection?.videoId === id)) {
        this.invalidateSecondaryPlan(); // the tracks are known now
        this.attachVideo();
        return;
      }
      await this.load(id, gen);
    }

    async load(videoId, gen = ++this.gen) {
      this.stop();
      this.mode = 'loading';
      if (this.videoId !== videoId) {
        this.language.resetForVideo();
        this.clearSecondaryCache();
        this.settlePending(false);
        this.pruneTapCache(videoId);
        this.tapSeq++; // a tap load from an earlier visit must not land on this one
        this.tapAbort?.abort();
        this.tapAbort = null;
        this.overlay.armIntro?.();
      }
      this.videoId = videoId;
      try {
        const found = this.provider.getTracksWithSource
          ? this.provider.getTracksWithSource()
          : { tracks: this.provider.getTracks(), source: 'legacy' };
        const tracks = found.tracks;
        const best = this.provider.pickBest(tracks);
        if (!best) {
          const player = document.getElementById('movie_player');
          let hint = 'no-player';
          try {
            const resp = player?.getPlayerResponse?.();
            hint = resp ? `resp-keys=${Object.keys(resp).join(',')}` : 'empty-response';
            if (resp?.captions) hint += ` captions-keys=${Object.keys(resp.captions).join(',')}`;
          } catch (e) { hint = `err=${e?.message}`; }
          this.log(`[ytsc] no caption tracks (source=${found.source}, ${hint}, init=${window.ytInitialPlayerResponse ? 'yes' : 'no'})`);
          this.release('none');
          return;
        }
        const tapped = this.tapFor(videoId);
        if (tapped) this.rememberTap(tapped);
        if (tapped && (await this.loadFromTap(tapped))) return;
        if (this.superseded(gen)) return;
        this.log(`[ytsc] loading track ${best.languageCode} kind=${best.kind || 'manual'} source=${found.source} (${tracks.length} tracks)`);
        this.fetchAbort?.abort();
        const fetchController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        this.fetchAbort = fetchController;
        try {
          const payload = await this.provider.fetchJson3(
            best,
            'json3',
            fetchController ? { signal: fetchController.signal } : undefined
          );
          if (this.superseded(gen)) return; // navigated, or the player's own download is showing
          if (!this.useTimeline(payload, best.baseUrl, 'fetch mode', 'fetch')) throw new Error('no words in payload');
        } catch (err) {
          if (this.superseded(gen)) return;
          // Timedtext is increasingly gated (empty body). Live DOM until the player's
          // own download is tapped (turn CC on), then onTap switches to timeline mode.
          this.log(`[ytsc] fetch failed, live mode: ${err?.message || err}`);
          this.startLiveMode();
        } finally {
          if (this.fetchAbort === fetchController) this.fetchAbort = null;
        }
      } catch (err) {
        this.log(`[ytsc] load failed: ${err?.message || err}`);
        if (gen === this.gen) this.release('none');
      }
    }

    // ---- Playback loop & live mode ----

    /** Follows the player's own CC toggle (the `c` key or the CC button). */
    captionsEnabled() {
      let button = this.ccButton;
      if (!button || button.isConnected !== true) {
        button = document.querySelector(CC_BUTTON);
        this.ccButton = button?.isConnected === true ? button : null;
      }
      return !button || button.getAttribute('aria-pressed') !== 'false';
    }

    /** YouTube marks its player while an ad plays in the main video element. */
    adShowing() {
      const video = this.video;
      if (!video) return false;
      let player = this.playerVideo === video ? this.playerEl : null;
      if (!player || player.isConnected !== true) {
        player = video.closest?.('.html5-video-player') || null;
        this.playerVideo = video;
        this.playerEl = player?.isConnected === true ? player : null;
      }
      return Boolean(player?.classList.contains('ad-showing'));
    }

    attachVideo() {
      this.video = document.querySelector('video.html5-main-video');
      this.observeCcButton();
      this.observePlayerControls();
      this.renderNow();
    }

    /**
     * Paints the cue at the current time, then keeps a frame loop going only while
     * the video plays. A paused video is repainted by onMediaEvent (seek, play) or a
     * CC toggle, so paused tabs do no per-frame work.
     */
    renderNow() {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      if (this.mode === 'live') {
        // Live mode paints from its own source; CC off takes its caption down now.
        if (!this.captionsEnabled()) this.hideLiveChunk();
        return;
      }
      if (!this.cues.length) return;
      const tick = () => {
        this.raf = 0;
        if (!this.video?.isConnected) this.video = document.querySelector('video.html5-main-video');
        // No video yet: its 'loadeddata'/'play' event calls back in.
        if (!this.video) return;
        const timeMs = this.video.currentTime * 1000;
        // An ad plays in the same <video>, so its clock is not the video's.
        const show = this.captionsEnabled() && !this.adShowing();
        let cue = show ? this.lookup.atTime(this.cues, timeMs) : null;
        let highlightMs = timeMs;
        if (!cue && show) cue = this.cueHeldBySentence(timeMs);
        // Pausing a beat after a phrase ends holds that phrase + its tray translation.
        if (!cue && show && this.video.paused && this.pauseGraceMs > 0) {
          const recent = this.lookup.recentBefore?.(this.cues, timeMs, this.pauseGraceMs) || null;
          if (recent) {
            cue = recent;
            highlightMs = recent.words?.at(-1)?.startMs ?? timeMs;
          }
        }
        const tray = cue ? this.resolveSecondaryTray(cue, highlightMs) : null;
        if (tray) this.overlay.render(this.captionForTray(cue, tray), highlightMs, tray);
        else this.overlay.render(cue, highlightMs);
        if (!this.video.paused) this.raf = requestAnimationFrame(tick);
      };
      tick();
    }

    startLiveMode() {
      const NS = globalThis.YTSC || {};
      const DomSource = NS.LiveDomSource;
      if (!DomSource || !NS.LiveChunker) {
        this.log('[ytsc] live mode unavailable (missing live-source.js), reload extension');
        this.release('none');
        return;
      }
      this.stop();
      this.mode = 'live';
      this.overlay.mount();
      this.observeCcButton();
      this.log('[ytsc] live mode: stabilizing native captions (enable CC in player)');
      let previousWord = null;
      let pendingDroppedTag = false;
      this.live = new DomSource({
        chunker: new NS.LiveChunker({
          style: document.documentElement.dataset.ytscStyle,
          speakerMarkers: !this.cleanEnabled(),
        }),
        onChunk: (chunk) => {
          if (!this.captionsEnabled()) {
            previousWord = null;
            pendingDroppedTag = false;
            this.hideLiveChunk();
            return;
          }
          // Live chunks are cleaned one at a time (repeats spanning two chunks stay).
          // A size-based split can put "tôi tôi nghĩ gì" just after "họ hỏi".
          const preceding = previousWord;
          previousWord = chunk.words.at(-1);
          if (this.cleanEnabled()) {
            const selection = this.liveCaptionSelection();
            const liveAuto = this.isAutoCaptionSelection(selection);
            const opts = { ...this.cleanOptions(), auto: liveAuto };
            let words = this.disfluency.clean(chunk.words, {
              ...opts,
              previousWord: preceding,
              leadingTag: pendingDroppedTag,
            });
            const endedWithTag = Boolean(this.disfluency.constructor._trailingTag?.has(words));
            if (!words.length) {
              pendingDroppedTag = pendingDroppedTag || endedWithTag;
              previousWord = preceding;
              this.hideLiveChunk();
              return;
            }
            pendingDroppedTag = endedWithTag;
            if (liveAuto) {
              words = this.normalizer.normalize(words, {
                language: this.activeCaptionLanguage,
                translated: Boolean(selection?.translationLanguage),
                previousWord: preceding,
              });
            }
            previousWord = words.at(-1);
            chunk = { ...chunk, words, text: NS.TextUtils.captionText(words, { speakerMarkers: false }) };
          } else {
            pendingDroppedTag = false;
          }
          this.overlay.render(chunk);
          clearTimeout(this.liveHold);
          this.liveHold = setTimeout(() => this.overlay.render(null), 3000);
        },
      });
      this.live.start();
    }

    hideLiveChunk() {
      clearTimeout(this.liveHold);
      this.overlay.render(null);
    }

    /** Tears down what is showing. Native captions stay hidden (a load may follow). */
    stop() {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      clearTimeout(this.shiftLTimer);
      this.shiftLTimer = 0;
      this.shiftLDown = false;
      this.shiftLHeld = false;
      this.peeking = false;
      this.fetchAbort?.abort();
      this.fetchAbort = null;
      this.secondaryAbort?.abort();
      this.secondaryAbort = null;
      this.secondaryPendingKey = null;
      this.invalidateSecondaryPlan();
      this.lookup?.reset?.();
      this._sentence = null;
      this.cues = [];
      this.words = [];
      this.loadedUrl = null;
      this.source = null;
      this.video = null;
      this.ccButton = null;
      this.playerEl = null;
      this.playerVideo = null;
      clearTimeout(this.liveHold);
      this.live?.stop();
      this.live = null;
      this.mode = 'idle';
      this.overlay.resetSpeaker?.();
      this.overlay.clear();
    }

    /**
     * Switched off in the popup: native captions come back, as in release(), but
     * this video's caption downloads are kept for when it is switched back on.
     * Another video's are dropped (navigating while off).
     */
    switchOff(videoId) {
      // Shift+L can show a cached download that is not the player's latest:
      // remember which one was showing, unless a newer download started loading.
      if (this.mode === 'timeline' && this.source === 'tap' && this.loadedSeq === this.tapLoadSeq) {
        this.resumeUrl = this.loadedUrl;
      }
      this.settlePending('cancelled'); // a Shift+L switch in flight: no toast, YouTube's captions show
      this.tapAbort?.abort();
      this.tapAbort = null;
      this.stop();
      this.clearSecondaryCache();
      this.disconnectCcObserver();
      this.mode = 'off';
      this.overlay.destroy();
      this.pruneTapCache(videoId);
    }

    /** Nothing of ours to show: remove the overlay and give native captions back. */
    release(mode) {
      this.tapAbort?.abort();
      this.tapAbort = null;
      this.stop();
      this.clearSecondaryCache();
      this.disconnectCcObserver();
      this.clearTapCache();
      this.mode = mode;
      this.overlay.destroy();
    }
  }

  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, { StableCaptionsController });

  // Auto-start in the page (not under node:test). In an isolated content-script
  // world the player API is invisible, so don't start there.
  const isolatedWorld = Boolean((globalThis.browser ?? globalThis.chrome)?.runtime?.id);
  if (typeof window !== 'undefined' && window.document && !isolatedWorld && !globalThis.YTSC_STARTED) {
    globalThis.YTSC_STARTED = true;
    const start = () => new StableCaptionsController({ log: console.debug.bind(console) }).start();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }
})();
