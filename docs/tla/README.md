# TLA+ model of the caption controller

`StableCaptions.tla` models `StableCaptionsController` in `src/content/main.js`. It covers
which caption timeline ends up on screen when these events race each other:

- navigations, and `yt-navigate-finish` for the same video
- the player's own downloads, which `timedtext-tap.js` captures (taps), answered in any order
- our own `fmt=json3` fetch
- Shift+L language switches, with their cache-miss refetch and timeout
- caption choices in YouTube's settings menu
- the popup's on/off switch

It does not model cue building, chunking, cleaning, the overlay, language learning or the
original-selection heuristics. Unit tests cover those.

## Running it

```sh
docs/tla/check.sh                 # the default models, a few minutes on a laptop
docs/tla/check.sh Unfixed Power   # only some of them
docs/tla/check.sh SwitchingFull LivenessFull   # wider bounds, 20-30 minutes each
```

You need Java 11 or later. The script downloads `tla2tools.jar` v1.8.0 to `~/.cache/tla2tools/`
and checks its SHA-256. To use a jar you already have, set `TLA2TOOLS=/path/to/tla2tools.jar`.

| Model | What it explores | Expected |
|---|---|---|
| `Switching` | Two Shift+L presses and a menu choice. | ok |
| `Power` | Two on/off flips, a same-video reload, Shift+L and a menu choice. | ok |
| `Navigation` | A navigation, a same-video reload, a power flip and Shift+L. | ok |
| `Liveness` | Checks that Shift+L always finishes and the page settles. | ok |
| `Unfixed` | The code before the fixes below. | `SwitchHonored` violated |
| `SwitchingFull` | Not run by default. `Switching` plus a navigation. | ok |
| `LivenessFull` | Not run by default. `Liveness` plus a navigation. | ok |

The environment is bounded (`Max*` constants), so every model is finite. Each `Fix*` constant
stands for one of the fixes below: `TRUE` is the code as it is now, `FALSE` is the code before
that fix. To see a race again, copy the model listed for it, set its `Fix*` constant to `FALSE`
and run the copy.

| Fix | Models where turning it off shows the race |
|---|---|
| `FixFetchSupersede` | `Switching`, `Power`, `Navigation` |
| `FixReloadKeepsSwitch` | `Switching`, `Power`, `Navigation` |
| `FixTapStaleness` | `Switching`, `Power`, `Navigation` |
| `FixResumeNewest` | `Power` |
| `FixSameUrlCancels` | `Switching`, `Power` |
| `FixRequestOrder` | `Switching`, `Power`, `Navigation` |

## How the model maps to the code

The page runs on one thread. One model step is one macrotask (an event handler, a timer callback
or a network response) plus the microtasks it queues, up to the next network or timer `await`.
Each pending `await` is a record in `c.tasks`, and any of them can run next. That covers every
order in which responses and timers can complete.

| Code | Model |
|---|---|
| `reload()`, before and after its track poll | `Reload`, task `reloadReady` |
| `load()`, `fetchJson3(best)` | `Load`, task `loadFetch` |
| The player's timedtext requests, numbered by `timedtext-tap.js` | `inflight`, `PlayerReRequest` |
| A response: `publish()`, then `onTap()` inside it | `PlayerResponse`, `OnTap` |
| `loadFromTap()` and its json3 refetch | `LoadFromTap`, task `tapRefetch` |
| `switchPlayerCaptions()` | `ToggleLanguage` in `PressL` |
| `refetchForSwitch()`, the 250 ms timer and the 10 s timeout | tasks `refetchTimer`, `switchRefetch`, `switchTimeout` |
| `notePlayerTrackChoice()` | `MenuChoice` |
| `switchOff()`, `resumeTap()` | `SwitchOff`, `ResumeTap` |
| `gen`, `tapSeq`, `pendingSelection`, `taps`, `__ytscTimedtext`, `resumeUrl` | `c.gen`, `c.seq`, `c.pending`, `c.taps`, `c.latest`, `c.resume` |
| `newestTapOrder`, `tapLoadSeq`, `loadedSeq` | `c.newest`, `c.loadSeq`, `c.shownSeq` |

There are two videos and two languages. `Orig` is what the video starts with, and also what our
fetch of the "best" track returns. `Pref` is the viewer's preferred language, and Shift+L toggles
between the two. A download is `[v, l, k]`: `k = "json"` parses at once, `"srv3"` stands for any
other format that has to be refetched as json3, and `"ours"` is a URL we requested ourselves.

The player requests captions when the video or its language changes (and, up to `MaxExtraDl`
times, on its own, as when CC is toggled). Each request is numbered when it starts and answered
later, in any order, or not at all if `PlayerMaySkipDownload`.

## Properties

- `NoForeignVideo`: once a navigation is handled, no timeline from another video stays up. The
  wait in `reload()` for the new video's tracks is exempt, because the old timeline stays up
  during it.
- `SwitchHonored`: while a Shift+L switch is pending, only its language may load. This is the
  rule in the comment in `onTap()`.
- `OffMeansNative`: when switched off, only YouTube's native captions show.
- `SwitchCanEnd`: a pending switch always has its timeout armed.
- `SettlesToConsistent`: with nothing in flight (no task, no navigation, no player request), we
  show the player's video and language (or live captions).
- `SwitchEnds` (liveness): `languageSwitching` always becomes false again.
- `EventuallyOK` (liveness): the page always settles into a consistent state.

## What it found

TLC found six races, all now fixed. Each fix has a regression test in
`test/controller.test.js` (under "Races found by the TLA+ model") that fails without it. Setting
a fix's constant to `FALSE` brings its counterexample back: `SwitchHonored` for the first two,
`SettlesToConsistent` for the rest. Races 1, 2 and 6 need nothing unusual from YouTube. Races 3 to
5 need the player to download a non-JSON format, which triggers the json3 refetch.

### 1. Our fetch lands during a Shift+L switch (`FixFetchSupersede`)

1. `load()` starts our own fetch.
2. The player's download arrives and installs.
3. The viewer presses Shift+L. Live mode starts, which clears `source`.
4. Our fetch completes. `superseded(gen)` is false: same `gen`, and `source` is no longer
   `'tap'`.
5. The fetched `Orig` track installs while the switch to `Pref` is pending. It replaces the
   live captions that were bridging the gap.

If the player's download for the switch never comes (it answered from its cache and the refetch
failed), the wrong language stays.

Fix: our fetch only fills the loading state.

```js
superseded(gen) {
  return gen !== this.gen || this.source === 'tap' || this.mode !== 'loading';
}
```

### 2. `reload()` restarts `load()` under a Shift+L switch (`FixReloadKeepsSwitch`)

1. The player's download installs while `reload()` is still polling for tracks.
2. The viewer presses Shift+L, and mode becomes `'live'`.
3. The poll finishes. The early return only checks for `mode === 'timeline'`, so `load()` runs.
4. `load()` stops live mode and installs `tapFor(id)`, which is the download of the language the
   viewer just left.

Fix:

```js
if (id === this.videoId && (this.mode === 'timeline' || this.pendingSelection?.videoId === id)) {
```

### 3. A reload drops the refetch of the viewer's new language (`FixTapStaleness`)

1. A track is showing.
2. The viewer picks another language in the menu. The player downloads it in a non-JSON format,
   so its json3 refetch is in flight.
3. `reload()` runs for the same video, from `yt-navigate-finish` or the power observer. It bumps
   `gen`, then keeps the current timeline (`id === this.videoId && mode === 'timeline'`).
4. The refetch completes, `gen` has changed, and it is dropped.

The old language stays for as long as the video plays.

Fix: `loadFromTap()` tests what `gen` stood for there, in `tapStillWanted()`. `tapSeq` already
covers newer taps and switches.

```js
return seq === this.tapSeq && entry.videoId === this.currentVideoId() && this.switchedOn();
```

`load()` also bumps `tapSeq` when the video changes. Without that, a refetch from a first visit to
video A could still land after the viewer went to B and back to A. The model has only one
navigation, so a unit test covers that round trip instead.

### 4. Off and back on restores the language the viewer left (`FixResumeNewest`)

1. The viewer picks a new language in the menu, and its non-JSON download is being refetched.
2. They switch Stable Captions off. `switchOff()` pins `resumeUrl` to the timeline still
   showing, the old language.
3. Back on, `resumeTap()` restores the old language. The player shows the new one.

Fix:

- `onTap()` sets `resumeUrl = entry.url` before the `switchedOn()` check.
- `switchOff()` pins `loadedUrl` only if no newer tap load has started since it installed
  (`loadedSeq === tapLoadSeq`). It compares against tap loads only, so a Shift+L that the player
  rejects does not count as a newer load.

Pinning is still needed for Shift+L's cached download, which is not the player's latest.

### 5. A re-download of what is showing does not cancel an older load (`FixSameUrlCancels`)

1. While language A shows, the viewer picks language B. B's non-JSON download is being
   refetched.
2. The viewer goes back to A. The player downloads A again.
3. `onTap()` returns early on `entry.url === this.loadedUrl` without bumping `tapSeq`.
4. B's refetch completes as the newest load. B shows while the player shows A.

Fix:

```js
if (entry.url === this.loadedUrl) { this.tapSeq++; return; }
```

This is only right because of fix 6. Without it, the same sequence of arrivals can mean the
opposite: a slow response to an earlier request for A.

### 6. Responses are ordered by arrival, not by request (`FixRequestOrder`)

Responses can arrive out of order. Suppose the viewer picks B while a request for A is still in
flight, and A's response arrives after B's:

- `onTap()` treats A as the newest download, so A shows while the player shows B.
- `window.__ytscTimedtext` ends up holding A, so a later `load()` picks up A too.

This race was already there before fix 5. Fix 5 added one more way to hit it: a late response for
the language showing cancels the newer language's refetch.

Fix: `timedtext-tap.js` numbers each request when it starts and passes the number along as
`entry.order`.

- The global only moves to a newer request's response.
- `onTap()` keeps a late response to an older request in the cache for Shift+L, but does not show
  it, resume it or let it cancel anything.

`test/timedtext-tap.test.js` covers the numbering.

With all six fixes, every model passes.

## Limits

Some environments still break `SettlesToConsistent`. These look like design limits rather than
races:

- `RefetchCanFail = TRUE`: the json3 refetch of the player's only download fails. We keep our
  fetch's `Orig` track while the player shows `Pref`.
- `PlayerMaySkipDownload = TRUE`: the viewer picks a language in the menu that was downloaded
  before, and the player answers from its cache without a timedtext request. Nothing tells us,
  so the old language stays. Shift+L handles this case with `cachedTap()` and
  `refetchForSwitch()`, but menu choices do not. Whether YouTube really skips the request for a
  menu choice is not confirmed.

The model only covers what the bounds allow: two videos, two languages, at most one non-JSON
download, and a few presses, menu choices and power flips per run. A race that needs more events
than that would go unnoticed.
