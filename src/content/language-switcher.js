(() => {
  'use strict';

  /**
   * Owns Shift+L caption-language selection, original-track heuristics, and
   * learning the user's manual choices from YouTube's subtitles menu.
   * Async race coordination (gen, tapSeq, pendingSelection) stays in main.js so
   * the TLA+ model remains a 1-to-1 specification of StableCaptionsController.
   * Single responsibility: caption language selection & manual-choice learning.
   */
  class CaptionLanguageSwitcher {
    constructor({
      provider,
      captionChoiceMs = 5000,
      getVideoId = () => null,
      getLoadedUrl = () => null,
      getTapFor = () => null,
      getBrowserLanguage = () => globalThis.navigator?.language || '',
      getLearnedLanguage = () => globalThis.document?.documentElement?.dataset?.ytscLearnedLanguage || '',
      isSwitchedOn = () => true,
      hasPendingSwitch = () => false,
      isSwitching = () => false,
      onMenuCancelSwitch = () => {},
      onReportManualLanguage = (language) => CaptionLanguageSwitcher.dispatchManualLanguage(language),
    } = {}) {
      this.provider = provider;
      this.captionChoiceMs = captionChoiceMs;
      this.getVideoId = getVideoId;
      this.getLoadedUrl = getLoadedUrl;
      this.getTapFor = getTapFor;
      this.getBrowserLanguage = getBrowserLanguage;
      this.getLearnedLanguage = getLearnedLanguage;
      this.isSwitchedOn = isSwitchedOn;
      this.hasPendingSwitch = hasPendingSwitch;
      this.isSwitching = isSwitching;
      this.onMenuCancelSwitch = onMenuCancelSwitch;
      this.onReportManualLanguage = onReportManualLanguage;

      this.originalSelection = null;
      this.selectionVideoId = null;
      this.startSeenFor = null; // video whose starting captions are already known or left behind
      this.activeCaptionLanguage = null;
      this.captionChoiceAt = 0; // last trusted click on a caption row in YouTube's menu
      this.applyingPlayerTrack = false;
    }

    /** Resets per-video language/selection state when navigating to another video. */
    resetForVideo() {
      this.originalSelection = null;
      this.selectionVideoId = null;
      this.startSeenFor = null;
      this.activeCaptionLanguage = null;
      this.captionChoiceAt = 0;
    }

    preferredCaptionLanguage() {
      return this.getLearnedLanguage() || this.getBrowserLanguage();
    }

    languageName(code) {
      try {
        return new Intl.DisplayNames([this.getBrowserLanguage() || 'en'], { type: 'language' }).of(code) || code;
      } catch {
        return code;
      }
    }

    entryMatchesSelection(entry, selection) {
      const { TrackProvider } = globalThis.YTSC;
      try {
        const u = new URL(entry.url, globalThis.location?.href || 'https://www.youtube.com/');
        // Manual and ASR tracks share a language code; only `kind` tells them apart.
        // A translation names its source track the same way, plus `tlang`.
        const sameSource = TrackProvider.normalizeLanguage(u.searchParams.get('lang')) ===
            TrackProvider.normalizeLanguage(selection.track.languageCode) &&
          (u.searchParams.get('kind') || '') === (selection.track.kind || '');
        const translated = u.searchParams.get('tlang');
        if (selection.translationLanguage) {
          return sameSource && TrackProvider.sameCaptionLanguage(translated, selection.translationLanguage);
        }
        return sameSource && !translated;
      } catch {
        return false;
      }
    }

    noteCaptionLanguage(language) {
      language = globalThis.YTSC.TrackProvider.normalizeLanguage(language);
      if (!language) return;
      this.activeCaptionLanguage = language;
    }

    noteLoadedCaption(url, source = null) {
      this.noteCaptionLanguage(globalThis.YTSC.TrackProvider.languageFromUrl(url));
      this.freezeOriginal(url, source);
    }

    /**
     * Original means the captions the video started with, translation and
     * manual/ASR track included. YouTube opens the next video in the language
     * you just picked, so a first download in the preferred language must not
     * become the track Shift+L restores: the player's default track, or the
     * source behind a carried translation, stands in for it. A
     * preferred-language placeholder is replaced once the real source is known.
     */
    freezeOriginal(url, source = null) {
      const { TrackProvider } = globalThis.YTSC;
      const videoId = this.getVideoId();
      if (!videoId) return;
      const found = this.provider.getTracksWithSource
        ? this.provider.getTracksWithSource()
        : { tracks: this.provider.getTracks?.() || [], defaultTrack: null };
      const tracks = found.tracks || [];
      let defaultTrack = found.defaultTrack || null;
      if (defaultTrack && !TrackProvider.sameVideo(defaultTrack, videoId)) defaultTrack = null;
      // Compare with the language Shift+L would show, not the raw request:
      // a carried pt-BR translation is the preference of a pt-PT browser when
      // pt-BR is the auto-translation YouTube offers.
      const preferred = this.resolvePreferred(found).language;
      const prior = this.selectionVideoId === videoId ? this.originalSelection : null;
      const observed = (url && TrackProvider.selectionFromUrl(url, tracks)) || null;
      const videoOwn = (seen) => (defaultTrack
        ? { track: defaultTrack, translationLanguage: null }
        : TrackProvider.videoOriginal({ observed: seen, preferred }));
      // The player's first download of this video is how it started. Our own
      // fetch is only a guess, and a Shift+L switch or menu choice is not a start.
      const starting = Boolean(observed) && source === 'tap' && this.startSeenFor !== videoId &&
        !this.hasPendingSwitch() && !this.captionMenuArmed();
      let selection;
      if (starting) {
        this.startSeenFor = videoId;
        selection = this.isPreferredSelection(observed, preferred) ? videoOwn(observed) : observed;
      } else {
        // A source track, once known, stays the original. Later menu languages
        // update the preference and must not replace it. A preferred-language
        // placeholder can still give way to the real source.
        if (prior && !this.isPreferredSelection(prior, preferred)) return;
        selection = videoOwn(observed || prior);
      }
      if (!selection?.track) return;
      this.selectionVideoId = videoId;
      this.originalSelection = selection;
    }

    isPreferredSelection(selection, preferred) {
      if (!selection?.track) return false;
      const visible = selection.translationLanguage || selection.track.languageCode;
      return globalThis.YTSC.TrackProvider.sameCaptionLanguage(visible, preferred);
    }

    /**
     * A caption row in YouTube's settings menu, not a quality or speed row.
     * Only a trusted click or Enter/Space counts: the player's own downloads
     * are not a choice.
     */
    onCaptionMenuEvent(event) {
      if (!event?.isTrusted || !this.isSwitchedOn()) return; // off: YouTube's menu is its own
      if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
      if (event.type === 'keydown' && event.repeat) return;
      const label = this.captionMenuLabel(event.target);
      if (!label) return;
      this.watchPlayer();
      this.armCaptionMenuChoice(label);
    }

    captionMenuLabel(target) {
      const item = target?.closest?.('.ytp-menuitem');
      if (!item?.closest?.('.ytp-settings-menu, .ytp-popup')) return '';
      return item.querySelector?.('.ytp-menuitem-label')?.textContent?.trim() || '';
    }

    armCaptionMenuChoice(label) {
      const found = this.provider.getTracksWithSource
        ? this.provider.getTracksWithSource()
        : { tracks: this.provider.getTracks?.() || [], translationLanguages: [] };
      const { TrackProvider } = globalThis.YTSC;
      if (!TrackProvider.matchesCaptionLabel(label, found.tracks, found.translationLanguages)) return false;
      this.captionChoiceAt = Date.now();
      return true;
    }

    captionMenuArmed() {
      return this.captionChoiceAt > 0 && Date.now() - this.captionChoiceAt < this.captionChoiceMs;
    }

    /**
     * YouTube applies a menu choice through setOption. Wrapping it catches the
     * language even when the signed download is slow. Calls with no preceding
     * caption-menu gesture are the player's own, and are ignored.
     */
    watchPlayer() {
      const player = this.provider.getPlayer?.();
      if (!player || player.__ytscSetOption || typeof player.setOption !== 'function') return;
      const original = player.setOption.bind(player);
      const switcher = this;
      player.setOption = function (module, option, value) {
        const result = original(module, option, value);
        if (module === 'captions' && option === 'track') switcher.notePlayerTrackChoice(value);
        return result;
      };
      player.__ytscSetOption = true;
    }

    notePlayerTrackChoice(track) {
      if (this.applyingPlayerTrack || !this.captionMenuArmed() || !this.isSwitchedOn()) return;
      const language = globalThis.YTSC.TrackProvider.normalizeLanguage(
        track?.translationLanguage?.languageCode || track?.languageCode
      );
      if (!language) return;
      this.captionChoiceAt = 0;
      // Downloads after a menu choice show that choice, not how the video started.
      this.startSeenFor = this.getVideoId();
      // A menu choice made while Shift+L waits wins: stop waiting so its download
      // loads like any other, and learn it now. A download of the shortcut's
      // language still in flight must not land after it.
      if (this.hasPendingSwitch()) this.onMenuCancelSwitch();
      this.onReportManualLanguage(language);
    }

    learnManualSelection(entry, previousLanguage) {
      if (this.isSwitching() || this.hasPendingSwitch() || !this.captionMenuArmed()) return;
      const selected = globalThis.YTSC.TrackProvider.languageFromUrl(entry.url);
      // A refetch of the language already showing leaves the gesture armed for
      // the download of the row the user actually picked.
      if (!selected || selected === previousLanguage) return;
      this.captionChoiceAt = 0;
      this.onReportManualLanguage(selected);
    }

    static dispatchManualLanguage(language) {
      // document is shared with the isolated-world bridge; each world's window is not.
      // A JSON string crosses where a detail object does not (notably Firefox).
      const target = globalThis.document;
      if (!target?.dispatchEvent) return;
      target.dispatchEvent(new CustomEvent('ytsc:manual-caption-language', {
        detail: JSON.stringify({ language }),
      }));
    }

    captureOriginalSelection(tracks) {
      const videoId = this.getVideoId();
      const loadedUrl = this.getLoadedUrl();
      const tapped = this.getTapFor(videoId);
      this.freezeOriginal(loadedUrl || tapped?.url);
      // Downloads after this press come from the shortcut, not from how the video started.
      this.startSeenFor = videoId;
      if (this.selectionVideoId === videoId && this.originalSelection) return this.originalSelection;
      let selection = globalThis.YTSC.TrackProvider.selectionFromUrl(loadedUrl || tapped?.url, tracks);
      if (!selection) {
        const player = this.provider.getPlayer?.();
        try {
          // The player reports an auto-translation on the track itself.
          const current = player?.getOption?.('captions', 'track');
          const sameKind = (t) => (t.kind || '') === (current?.kind || '');
          const track = current?.languageCode &&
            (this.provider.pickLanguage(tracks.filter(sameKind), current.languageCode) ||
              this.provider.pickLanguage(tracks, current.languageCode));
          if (track) selection = { track, translationLanguage: current.translationLanguage?.languageCode || null };
        } catch { /* use the provider's default below */ }
      }
      if (!selection) selection = { track: this.provider.pickBest(tracks), translationLanguage: null };
      this.selectionVideoId = videoId;
      this.originalSelection = selection.track ? selection : null;
      if (this.originalSelection && !this.activeCaptionLanguage) {
        this.noteCaptionLanguage(this.originalSelection.translationLanguage || this.originalSelection.track.languageCode);
      }
      return this.originalSelection;
    }

    /**
     * True when the captions on screen are the resolved preferred selection.
     * An exact track (zh-Hans) does not count as its sibling (zh-Hant). A base
     * track still counts for a regional code when no exact track exists (en for en-US).
     */
    showingPreferred(selection) {
      const { TrackProvider } = globalThis.YTSC;
      const visible = TrackProvider.normalizeLanguage(
        selection?.translationLanguage || selection?.track?.languageCode
      );
      const active = TrackProvider.normalizeLanguage(this.activeCaptionLanguage);
      if (!active || !visible) return false;
      if (active === visible) return true;
      const requested = TrackProvider.normalizeLanguage(this.preferredCaptionLanguage());
      if (requested === visible) return false;
      return TrackProvider.sameCaptionLanguage(active, visible);
    }

    /**
     * What the preferred language becomes on this video: a matching track, else
     * the auto-translate language YouTube offers for it (pt-PT can become
     * pt-BR). `language` is that visible code, or the request when nothing matches.
     */
    resolvePreferred(found) {
      const requested = this.preferredCaptionLanguage();
      if (!requested) return { requested, direct: null, supported: null, languages: [], language: '' };
      const direct = this.provider.pickLanguage(found.tracks || [], requested);
      const languages = found.translationLanguages || [];
      const supported = direct ? null : this.provider.findTranslationLanguage(languages, requested);
      const language = direct?.languageCode || supported?.languageCode || requested;
      return { requested, direct, supported, languages, language };
    }

    /** The preferred-language selection, or an error toast string. */
    preferredSelection(found, original) {
      const { requested, direct, supported, languages } = this.resolvePreferred(found);
      if (!requested) return { error: 'Caption language unavailable' };
      if (direct) return { selection: { track: direct, translationLanguage: null } };
      if (languages.length && !supported) {
        return { error: `${this.languageName(requested)} captions unavailable` };
      }
      return {
        selection: {
          track: original.track,
          translationLanguage: supported?.languageCode || requested,
        },
      };
    }

    showingSelection(selection) {
      const loadedUrl = this.getLoadedUrl();
      if (!selection?.track || !loadedUrl) return false;
      if (!this.entryMatchesSelection({ url: loadedUrl }, selection)) return false;
      // The player can already be on another language while the previous download's
      // URL is still the one we loaded. Trust the language we last asked for.
      const { TrackProvider } = globalThis.YTSC;
      const visible = TrackProvider.normalizeLanguage(selection.translationLanguage || selection.track.languageCode);
      return !this.activeCaptionLanguage || TrackProvider.sameCaptionLanguage(this.activeCaptionLanguage, visible);
    }

    /** True when `selection` is in the language on screen, on whichever track. zh-Hans is not zh-Hant. */
    showsLanguageOf(selection) {
      return globalThis.YTSC.TrackProvider.sameCaptionLanguage(
        this.activeCaptionLanguage,
        selection?.translationLanguage || selection?.track?.languageCode
      );
    }

    /** Computes the next Shift+L target for `found` tracks, or an error / already-showing notice. */
    planToggle(found) {
      const original = this.captureOriginalSelection(found.tracks);
      if (!original) return { error: 'No captions available' };
      const preferred = this.preferredSelection(found, original);
      if (preferred.error) return { error: preferred.error };
      // Follow the resolved selection on screen. A different script or region
      // with its own track is not already the preferred language.
      const selection = this.showingPreferred(preferred.selection) ? original : preferred.selection;
      const name = this.languageName(selection.translationLanguage || selection.track.languageCode);
      if (this.showingSelection(selection)) return { selection, name, alreadyShowing: true };
      return { selection, name, alreadyShowing: false };
    }

    /** Stable cache key for a `{ track, translationLanguage }` selection. */
    static selectionKey(selection) {
      const { TrackProvider } = globalThis.YTSC;
      if (!selection?.track) return '';
      const lang = TrackProvider.normalizeLanguage(selection.track.languageCode);
      const kind = selection.track.kind || '';
      const tlang = TrackProvider.normalizeLanguage(selection.translationLanguage || '');
      return `${lang}|${kind}|${tlang}`;
    }

    /**
     * Side-effect-free lookup of the companion language to show in the peeking tray:
     * the opposite side of the Shift+L pair, or null when only one language applies.
     * `found.tracks` must all belong to the current video.
     */
    planSecondary(found) {
      const { TrackProvider } = globalThis.YTSC;
      const tracks = found?.tracks || [];
      if (!tracks.length) return null;
      const videoId = this.getVideoId();
      let original = this.selectionVideoId === videoId ? this.originalSelection : null;
      if (original && !TrackProvider.sameVideo(original.track, videoId)) {
        // Noted while the player still listed the previous video's tracks.
        const { languageCode, kind = '' } = original.track;
        const track = tracks.find((t) => t.languageCode === languageCode && (t.kind || '') === (kind || ''));
        original = track ? { ...original, track } : null;
      }
      if (!original) {
        const url = this.getLoadedUrl() || this.getTapFor(videoId)?.url;
        const observed = url ? TrackProvider.selectionFromUrl(url, tracks) : null;
        let defaultTrack = found?.defaultTrack || null;
        if (defaultTrack && !TrackProvider.sameVideo(defaultTrack, videoId)) defaultTrack = null;
        const preferredLang = this.resolvePreferred(found).language;
        original = TrackProvider.videoOriginal({ defaultTrack, observed, preferred: preferredLang })
          || observed
          || (this.provider.pickBest(tracks) ? { track: this.provider.pickBest(tracks), translationLanguage: null } : null);
      }
      if (!original?.track) return null;
      const preferred = this.preferredSelection(found, original);
      if (preferred.error || !preferred.selection?.track) return null;
      const selection = this.showingPreferred(preferred.selection) ? original : preferred.selection;
      if (!selection?.track || this.showingSelection(selection)) return null;
      // Another track of the language on screen (manual next to auto-generated) adds nothing.
      if (this.showsLanguageOf(selection)) return null;
      const language = TrackProvider.normalizeLanguage(selection.translationLanguage || selection.track.languageCode);
      if (!language) return null;
      return {
        selection,
        language,
        name: this.languageName(language),
        key: CaptionLanguageSwitcher.selectionKey(selection),
      };
    }

    /** Applies `selection` through YouTube's player without mistaking it for a menu click. */
    applyTrack(player, selection) {
      const track = { languageCode: selection.track.languageCode };
      if (selection.track.kind) track.kind = selection.track.kind;
      // The player takes auto-translation on the track, not as a separate option.
      if (selection.translationLanguage) track.translationLanguage = { languageCode: selection.translationLanguage };
      this.watchPlayer();
      this.applyingPlayerTrack = true;
      try {
        player.setOption('captions', 'track', track);
      } finally {
        this.applyingPlayerTrack = false;
      }
    }
  }

  const api = { CaptionLanguageSwitcher };
  globalThis.YTSC = Object.assign(globalThis.YTSC || {}, api);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
