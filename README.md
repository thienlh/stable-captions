# Stable Captions

Replaces flowing auto-captions on YouTube and [HackerTube](https://hackertube.org/)
with short, stable caption chunks (≤6 words, shown whole) on a frosted,
visionOS-inspired panel, with a
subtle emphasis on the word being spoken. A bold, playful **Short** style and a
**Boring** one (YouTube's white on black in your system font, a full line of up to 7
words, for legibility;
its word highlight starts off) are available from the toolbar popup.

Install on Chrome from the [Chrome Web Store](https://chromewebstore.google.com/detail/stable-captions/pnbjnjdceehalphkhaibplklhjoboodd),
on Firefox from [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/stable-captions/)
or on Safari (Mac) from the [Mac App Store](https://apps.apple.com/app/stable-captions/id6823212176).
If it is useful, [tip on Ko-fi](https://ko-fi.com/stablecaptions).

## What it does

- Captions source, in order:
  1. **Tap**: the player's own signed timedtext download, captured at
     `document_start` (follows the CC language you pick in the player)
  2. **Fetch**: our own `fmt=json3` request (often gated by YouTube → empty body)
  3. **Live**: YouTube's caption DOM, diffed to new words only
- Extracts timed words (ASR per-word offsets; manual lines spread by length)
- Finds the words in scripts written without spaces (Japanese, Chinese, Thai…) with `Intl.Segmenter`
- De-dupes rolling ASR windows (`Was` → `Was bedeutet` → `Was bedeutet das?`)
- Cuts words into chunks at max words/chars, sentence ends, commas and pauses
- Hides `.ytp-caption-window-container`, renders its own frosted overlay (bundled Inter font)
- Runs in YouTube's privacy-enhanced embedded player, which powers HackerTube
- Syncs via `requestAnimationFrame` against `video.currentTime` while playing (idle when paused)

Live mode can't see the future, so it shows each chunk once it is complete
(~1–2 s behind speech). Turning CC on lets the tap switch to exact timing.

No AI cleanup yet — that is the next iteration. The deterministic cues alone
remove the flowing-text distraction.

## Structure (SOLID)

- `src/core/text-utils.js` — string normalization only
- `src/core/rolling-merger.js` — rolling-window merge only
- `src/core/json3-parser.js` — JSON3 → stable cues (rollup + streaming paths)
- `src/core/cue-lookup.js` — binary-search `cueAtTime`
- `src/core/chunker.js` — timed words → short chunks (batch + live)
- `src/core/disfluency.js` — cleans hesitation sounds and unfinished restarts, formats sound tags, and repairs punctuation and timing
- `src/core/caption-normalizer.js` — normalizes erratic ALL-CAPS bursts, sentence-start casing, and malformed punctuation on auto-generated and auto-translated tracks
- `src/content/timedtext-tap.js` — captures the player's caption response
- `src/content/live-source.js` — caption DOM → new words → live chunks
- `src/content/track-provider.js` — track discovery + `fmt=json3` fetch
- `src/content/tap-cache.js` — bounded per-video tap cache and global cleanup
- `src/content/language-switcher.js` — `Shift+L` language resolution, original-track freezing and subtitles-menu learning
- `src/content/overlay.js` — DOM rendering and toast lifecycle only
- `src/content/settings-bridge.js` — popup settings + local language learning → `<html>`, font registration (isolated world)
- `src/core/settings.js` — settings vocabulary (keys, defaults, sizes, levels, labels) shared by popup and bridge
- `src/core/language-preference.js` — latest-choice, local-only language preference model
- `src/popup/` — toolbar popup: the TV in the header switches it on/off; every style previewed live, size, background, clean verbatim; a festive theme (on by default, 1 December – 1 January): snow and fairy lights on the TV, snow in the backdrop, wintry Frosted captions
- `src/background.js` — toolbar icon follows the on/off switch (`icons/*-off.png`)
- `src/content/main.js` — composition root (`StableCaptionsController`)

Core files attach to `globalThis.YTSC` and also export via CommonJS, so the
same code runs in the extension and under `node --test`.

## Run tests

```bash
cd yt-stable-captions
npm test
```

The controller's async races (navigation, player downloads, our fetch, Shift+L,
the on/off switch) are also model-checked in TLA+: see [docs/tla](docs/tla/README.md).

## Memory benchmarks

See [the memory optimization project](docs/memory-optimization.md) for the measured
baseline, current results, and optimization backlog. Run the real controller and
caption pipeline against a JSON3 fixture with:

```bash
npm run memory -- --fixture /path/to/captions.json3 --runs 5
```

On macOS with Google Chrome installed, an isolated extension-off/on browser run is
also available (it uses disposable profiles, not your normal Chrome session):

```bash
npm run chrome:build
npm run memory:chrome -- --fixture /path/to/captions.json3 --runs 3
```

## Try in Chromium

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. **Load unpacked** → select this folder (`yt-stable-captions`)
4. Open a YouTube or HackerTube video with captions, e.g. any video with auto-subs
5. Turn **CC on** in the player (the player's download is what gets tapped)
6. DevTools console → filter `[ytsc]` (enable *Verbose* level) → expect `N chunks (tap lang=…)`
7. Native captions disappear; short chunks appear on a translucent frosted panel

To disable: `chrome://extensions` → toggle off.

## Clean verbatim (on by default)

Popup toggle or `Shift+C`. Drops hesitation fillers (*um, uh, er* · *äh, ähm* · *ờ, ừm*).
Ordinary doubled words stay, including *vân vân* and *very very*. When a speaker
restarts with a personal pronoun, *tôi tôi nghĩ* becomes *tôi nghĩ*, *I I think*
becomes *I think*, and *wir wir glauben* becomes *wir glauben*. The cleaner uses
the caption track’s language (Vietnamese, English, or German) to recognize pronouns.
For forms that can also be objects, it looks for the start of a clause. That keeps
both copies in *họ hỏi tôi tôi nghĩ gì* and *I told you you were right*.
Other words on the restart list need a hesitation between copies
(*but, uh, but then*) or at least three attempts within a sentence. A live chunk can
end partway through a restart, as in *so I I*. The cleaner keeps the final *I*.
The cleaner also recognizes unfinished phrases up to four words long, such as
*I had a I had a plan*. Repeated replies like *I am, I am.* stay intact.
Matching stops at sentence ends, speaker changes, caption cues and pauses.
Punctuation, opening quotes and capitals move onto neighbouring words. Short
hesitations can extend the previous word, but new sentences, speaker turns and long pauses
do not. In normal Clean verbatim, YouTube's `>>` speaker markers stay visible beside the
next surviving word (except on Glass lens, which signals speaker turns with reflected light).

YouTube's `[Music]` tags (`[Musik]`, `[âm nhạc]`, …) become a standalone ♪ chunk, merged when
adjacent, including brief music cues. On auto-generated and auto-translated tracks, an isolated
`Heat.` or `Foreign` guess is treated the same way: YouTube's English speech recognition writes
those one-word sentences over music and noise. A real phrase such as `turn up the heat` stays.
Other tags like `[Applause]` and `[Laughter]` stay whole in their own chunk (while `[ __ ]` stays inline). In live mode cleaning works per chunk,
so repeats spanning two chunks remain; an entirely removed chunk clears the previous caption.

On auto-generated (`kind=asr`) and auto-translated (`tlang`) tracks, Clean verbatim also calms broadcast-style ALL-CAPS bursts (restoring acronyms and recurring proper nouns from the rest of the video), repairs lowercase sentence starts (including after speaker turns and paused sound tags), cleans colliding punctuation, and fixes mid-sentence capitals added at auto-translate boundaries (leaving German nouns and manual tracks untouched).

**Strict**, "squeaky clean" (popup: the sparkly aqua dot beside the clean verbatim switch; the mint one is the default level) goes further: every sound tag
YouTube's auto-captions insert (`[Applause]`, `[Laughter]`, `[Music]`, `[snorts]`, …, up to six
words) is dropped, so only speech is left; no ♪ either, isolated `Heat.` / `Foreign` guesses
are dropped with them, and `>>` speaker markers are removed
across all styles (speaker turns still begin new chunks and still shift Glass lens's reflected
light). A tag's sentence stop stays on the word before it, and its time is left as a gap (the
pause is real). `[ __ ]`, YouTube's bleeped swear word, is kept.

## Popup

The three styles sit side by side as still previews that follow the size, background and highlight
settings, so choosing one is a click on the picture. Below: text size (Tiny → XXL, seven steps), the current
style's background level, word highlight, and clean verbatim. The little TV says whether the active
tab contains a supported video, including a YouTube player embedded on another site.
On stable.monster, the demo hands captions over to the installed extension so the player's CC
button controls them. When permission is missing (Firefox can withhold it), an **Allow video sites**
button requests it. The same
setting shortcuts work inside the popup (except `c`, which belongs to YouTube, and `Shift+L` and
`Shift+K`/`Shift+J`, which control the video). Kanagawa blue accent; follows the system light/dark mode.

## Keyboard shortcuts

Same keys as YouTube's own captions:

| Key | Action |
|---|---|
| `c` | Captions on/off — YouTube's own toggle; the overlay follows the player's CC state |
| `=` / `+` | Larger caption text (while stable captions are showing) |
| `-` | Smaller caption text |
| `w` | Cycle background: frosted panel Glass lens → Clear → Light → Medium → Dark → Solid; Short box Off → 25–100% |
| `h` | Word highlight on/off — off shows each caption plainly, without marking the spoken word |
| `Alt+C` / `⌥C` | Switch style: Frosted ↔ Short |
| `Shift+C` | Clean verbatim on/off — hide fillers and false starts |
| `Shift+L` | Toggle between the video's original captions and your preferred language |
| `Shift+K` / `Shift+J` | Move the captions up (`K`) or down (`J`), vim-style, e.g. off subtitles burned into the video. Applies to the current video only and is never saved; the next video starts at the default position |

The language shortcut starts with your browser language. Choosing a language in YouTube's
subtitles menu replaces it immediately, including another choice on the same video and a
choice of the language the video started in. Downloads the player makes on its own, and
switches from this shortcut, are not learned. Only the latest language code and selection
timestamp are stored (no video ID), in `storage.local`, and never leave the browser.

The shortcut prefers an existing target-language track, otherwise it uses YouTube auto-translate
when offered. The next press restores the video's own caption track: the player's default track
when YouTube reports one, otherwise the source track behind a translation carried over from the
previous video. Every switch goes through YouTube's own player, like
its subtitles menu, so a later caption download (CC toggled off and on) keeps the language.

Setting keys are taken over only while the stable captions are visible (otherwise they reach
YouTube as usual), are ignored while typing or with Ctrl/⌘ (Alt only for `Alt+C`), and save to the popup setting.

## Try in Firefox (128+)

```bash
npm run firefox         # launches a fresh Firefox profile with the extension, opens YouTube
```

Or by hand: `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick
`manifest.json` (removed again when Firefox quits).

Then make sure the extension may run on YouTube: Firefox treats MV3 host permissions as
opt-in, and without them no content script runs. If the popup shows **Allow on YouTube**,
click it (or Extensions button → Stable Captions → *Always allow on www.youtube.com*),
then reload the YouTube tab.

```bash
npm run firefox:lint    # addons-linter (web-ext lint)
npm run firefox:build   # dist/stable-captions-firefox-<version>.zip for AMO
```

Firefox notes:
- `browser_specific_settings.gecko` gives a fixed add-on ID (needed for `storage.sync` and
  AMO signing) and declares no data collection. Chrome warns about the unknown key; harmless
- Minimum 128 because that is the first Firefox with `"world": "MAIN"` content scripts
  (Chrome added these in 111; our minimum is 123 for `paint-order` on HTML caption text).
  There is no fallback: injecting
  `<script src>` from an isolated content script is blocked by YouTube's CSP
- Permanent installs need the zip signed by AMO (listed or unlisted)

## Try in Safari (macOS)

Needs Xcode. From a clone of this repo:

```bash
npm run safari:xcode   # safari:build, then generates safari/Stable Captions/*.xcodeproj
DEVELOPMENT_TEAM=XXXXXXXXXX npm run safari:xcode   # same, with your signing team on both targets
```

`scripts/xcode-setup.js` then sets what the converter leaves out: macOS 14+, the version
from `manifest.json`, the Utilities category, the copyright line and
`ITSAppUsesNonExemptEncryption = NO`. `safari/` is generated, so it isn't committed.

The project references `dist/safari/`'s `src/`, `fonts/` and `icons/` folders,
`manifest.json` and `LICENSE` (no copies), so after changing, adding or removing a file
in those folders, run `npm run safari:build` again and build in Xcode. Run the converter
on `dist/safari`, never on the repo root: it would copy the repo (and the project
itself) into the extension's resources. Regenerate only for a new top-level file or
folder. `safari:xcode` stops while `safari/Stable Captions` exists
(`scripts/safari-guard.js`): regenerating replaces the project, and a build without your
signing team is a new extension to Safari (its permissions and settings start over).
Move `safari/` aside first and pass `DEVELOPMENT_TEAM`.

The Safari build differs in its toolbar icon: a monochrome glyph
(`icons/toolbar-*.png`, source in `design/icons/toolbar.svg`) that Safari renders as a
template image — grey normally, accent-tinted when the extension can run on the tab.
Chrome and Firefox keep the colour icon. Switched off in the popup (click the TV), the toolbar shows
`*-off.png` instead: the glyph with a slash on Safari (`design/icons/toolbar-off.svg`),
a greyed colour icon elsewhere.

The Frosted panel's **Glass lens** level (`src/content/liquid-glass.js`, tuned in
`playground/liquid-glass.html`) draws a refracting pill over the video (WebGL2 on SDR,
upgrading to a WebGPU `rgba16float` extended-tone-mapping canvas on HDR displays so the
refracted video stays legible SDR while the glass rim, shine and glint render in true HDR:
`on (hdr-webgpu)`, with a WebGL2 fallback `on (hdr)`). Without WebGL2, with Reduce
Transparency or Forced Colors on, or when a video frame can't be read, it looks like Clear;
`document.documentElement.dataset.ytscGlass` says why.

The zip is for App Store Connect's packager.

The popup's title links to stable.monster, which has a Ko-fi tip button. If App Review
rejects a build for that (guideline 3.1.1, tips outside in-app purchase), link the
Safari build to `https://stable.monster/?from=safari` and hide the tip button on the
site for that parameter.

1. Xcode opens the generated project → **Run** (⌘R); a small host app launches
2. Safari → Settings → Advanced → **Show features for web developers**
3. **Develop → Allow Unsigned Extensions** (resets on every Safari quit unless signed
   with a paid Apple Developer team)
4. Safari → Settings → Extensions → enable **Stable Captions**, allow on youtube.com

Safari notes:
- The page-world scripts rely on `"world": "MAIN"`; YouTube's CSP blocks injecting
  extension scripts with `<script src>` in Safari, so there is no fallback
- `styles.css` is also applied from `settings-bridge.js`: Safari can stop applying
  manifest CSS until restarted, which left the overlay unstyled behind the video.
  Safari loads it with a `<link>`; Chrome and Firefox inline it, because a `<link>`
  to `chrome-extension://` is blocked
- The font is registered at runtime with the browser's own extension URL; on Safari the
  caption uses the real system font (SF Pro) via `@supports (font: -apple-system-body)`
- Settings use `storage.sync` when available, else `storage.local` (per-Mac)

## Release packages

`manifest.json` and `package.json` must already carry the version you are releasing.
One command builds every store package and checks that each zip matches that version:

```bash
npm run release:build
```

It runs the tests and Firefox lint, then writes:

- `dist/stable-captions-chrome-<version>.zip` — Chrome Web Store, and Edge
- `dist/stable-captions-firefox-<version>.zip` — Firefox Add-ons (unsigned until AMO signs it)
- `dist/stable-captions-safari-<version>.zip` — App Store Connect’s packager
- `dist/SHA256SUMS`

On a Mac with Xcode it also builds the Safari app, ad-hoc signed so the App Sandbox
entitlement stays in place:

- `dist/Stable Captions.app`
- `dist/stable-captions-safari-app-<version>.zip`

`npm run safari:app` does that Safari app build on its own. It generates the Xcode
project only when `safari/Stable Captions` is missing, then sets the marketing version
and the build number from `manifest.json`. A later App Store upload needs a new version,
because App Store Connect rejects a build number it has already accepted.
Pass `DEVELOPMENT_TEAM` when you want that build signed with your team.

CI builds the three store zips on every pull request, and builds the Safari app on
macOS. Pushing a `v*` tag that matches `manifest.json` publishes those files on the
GitHub release. Store submission stays manual: Chrome Web Store, Firefox Add-ons, and
an App Store Connect upload signed with the Apple Developer team.

## Playgrounds

Open directly in Chromium (no build step); both run the real `src/core` code:

- `playground/caption-styles.html` — compare caption styles, chunk sizes, highlight modes
- `playground/speaker-marks.html` — ways to handle YouTube's `>>` speaker-change marks
- `playground/popup-ui.html` — popup designs; A2 is what shipped
- `playground/disfluency.html` — verbatim vs dimmed vs cleaned fillers/repeats, both styles
- `playground/liquid-glass.html` — liquid glass caption panel (WebGL2 refraction), A/B against the CSS panel; Lens shipped as the Glass lens panel

Inter is bundled from https://rsms.me/inter (SIL OFL 1.1, see `fonts/Inter-LICENSE.txt`); the popup title uses
Instrument Serif, latin subset (SIL OFL 1.1, see `fonts/InstrumentSerif-LICENSE.txt`), and the popup's interface
text uses Paper Mono, latin subset (SIL OFL 1.1, see `fonts/PaperMono-LICENSE.txt`).

## Next iterations

1. Punctuation/AI pass (local Ollama helper, cached by videoId+lang)
2. More popup settings: chunk size, hold time
3. Side transcript panel (Omarchy app candidate — reader, not overlay)

## License

Copyright (C) 2026 Thien Hung Le

Stable Captions is free software: you can redistribute it and/or modify it under the
terms of the GNU General Public License, version 3, as published by the Free Software
Foundation. It is distributed WITHOUT ANY WARRANTY. See [LICENSE](LICENSE) for the full text.

The bundled fonts keep their own licenses: Inter, Instrument Serif and Paper Mono are under the
SIL Open Font License 1.1 (see `fonts/*-LICENSE.txt`).
