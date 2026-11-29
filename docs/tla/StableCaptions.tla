--------------------------- MODULE StableCaptions ---------------------------
(***************************************************************************)
(* A model of StableCaptionsController (src/content/main.js): which        *)
(* caption timeline gets installed when navigations, the player's own      *)
(* downloads (taps), our own json3 fetch, Shift+L language switches,       *)
(* caption-menu choices and the popup's on/off switch race each other.     *)
(*                                                                         *)
(* Granularity. The page is single-threaded, so one step is one macrotask  *)
(* plus the microtasks it queues: an event handler, a timer callback or a  *)
(* network response, run up to the next network or timer await. Each such *)
(* await becomes a record in c.tasks; the scheduler may run any of them    *)
(* next, which covers every completion order.                              *)
(*                                                                         *)
(* Abstractions. Two videos, two languages: Orig (what the video starts   *)
(* with, and what our fetch of the "best" track returns) and Pref (the     *)
(* viewer's preferred language). A caption download is identified by       *)
(* [v, l, k]; k = "json" parses at once, "srv3" is another format the      *)
(* controller must refetch as json3, "ours" is a URL we requested. Cue     *)
(* building, chunking, cleaning, the overlay, language learning and the    *)
(* original-selection heuristics are left out: unit tests cover them.      *)
(* Captions (CC) are on in the player and every track exists. Shift+L     *)
(* toggles between Orig and Pref.                                          *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
    Videos,                 \* e.g. {v1, v2}
    Orig, Pref,             \* the two caption languages
    NULL,
    \* How much the environment may do (keeps the state space finite).
    MaxNav,                 \* navigations to another video
    MaxRenav,               \* yt-navigate-finish again for the same video
    MaxPress,               \* Shift+L presses
    MaxMenu,                \* caption choices in YouTube's settings menu
    MaxPower,               \* popup on/off flips
    MaxExtraDl,             \* spontaneous player re-downloads (CC toggle, rebuild)
    MaxSrv3,                \* player downloads in a non-JSON format
    \* How well the network and the player behave.
    RefetchCanFail,         \* can the json3 refetch of a player URL fail?
    OurFetchCanFail,        \* can our own fetches fail (gated, empty body)?
    PlayerMaySkipDownload,  \* can the player answer a track change from its cache?
    \* Fixes for the races this model found. TRUE is the code as it is now;
    \* FALSE brings back the code before the fix (see README.md).
    FixFetchSupersede,      \* our fetch only fills the 'loading' state
    FixReloadKeepsSwitch,   \* reload() leaves a Shift+L switch alone
    FixTapStaleness,        \* a tap load is stale by video/power/seq, not gen
    FixResumeNewest,        \* resumeUrl follows the newest download
    FixSameUrlCancels,      \* a re-download of what is showing cancels older loads
    FixRequestOrder         \* taps are ordered by request, not by arrival

Langs == {Orig, Pref}
Kinds == {"json", "srv3", "ours"}
\* What the player may download in (MaxSrv3 bounds the non-JSON ones).
Formats == IF MaxSrv3 > 0 THEN {"json", "srv3"} ELSE {"json"}
Entry == [v: Videos, l: Langs, k: Kinds]
Modes == {"idle", "loading", "timeline", "live", "off"}
Pids  == 1..MaxPress

VARIABLES
    \* The page and the player (environment).
    url,            \* the video in location.href
    navPending,     \* URL changed, yt-navigate-finish not yet handled
    power,          \* data-ytsc-enabled on <html>
    playerLang,     \* the caption language the player is on
    inflight,       \* the player's caption requests not answered yet: [v, l, o]
    reqs,           \* requests numbered so far (o, as timedtext-tap.js numbers them)
    \* The controller, and the async work it has in flight.
    c,
    \* Bounds on the environment, so the state space is finite.
    navs, presses, menus, powers, extraDl, renavs, srv3s

env    == <<url, navPending, power, playerLang, inflight, reqs>>
budget == <<navs, presses, menus, powers, extraDl, renavs, srv3s>>
vars   == <<env, c, budget>>

Bool(b) == IF b THEN BOOLEAN ELSE {TRUE}

-----------------------------------------------------------------------------
(* Async work in flight. One record shape for every kind keeps TLC happy. *)

Task(k, g, s, e, caller, pid, att, v) ==
    [k |-> k, g |-> g, s |-> s, e |-> e, caller |-> caller,
     pid |-> pid, att |-> att, v |-> v]

\* reload()'s wait for the player to list its tracks, then load().
ReloadReady(g, v)  == Task("reloadReady", g, 0, NULL, NULL, NULL, 0, v)
\* load()'s own fetchJson3(best).
LoadFetch(g, s, v) == Task("loadFetch", g, s, NULL, NULL, NULL, 0, v)
\* loadFromTap() refetching a non-JSON player download as json3.
TapRefetch(g, s, e, caller, pid, att, v) ==
    Task("tapRefetch", g, s, e, caller, pid, att, v)
\* refetchForSwitch(): a Shift+L track the player answered from its cache.
SwitchRefetch(g, s, e, pid, att) == Task("switchRefetch", g, s, e, NULL, pid, att, e.v)
SwitchTimeout(pid) == Task("switchTimeout", 0, 0, NULL, NULL, pid, 0, NULL)
RefetchTimer(pid)  == Task("refetchTimer", 0, 0, NULL, NULL, pid, 0, NULL)

-----------------------------------------------------------------------------
(* Controller helpers: each maps a controller record to the next one, in  *)
(* the order the JavaScript runs them.                                    *)

AddTask(s, t) == [s EXCEPT !.tasks = @ \cup {t}]
DropTimers(s, pid) ==
    [s EXCEPT !.tasks = {t \in @ : ~(t.k \in {"switchTimeout", "refetchTimer"} /\ t.pid = pid)}]

\* stop(): tears down what is showing.
Stop(s) == [s EXCEPT !.shown = NULL, !.mode = "idle"]

\* useTimeline(): installs a whole track; noteLoadedCaption() follows it.
Install(s, e, src) ==
    [s EXCEPT !.mode = "timeline", !.shown = [e |-> e, src |-> src], !.active = e.l,
              !.shownSeq = s.seq]

\* loadFromTap() also adopts the download's video.
InstallTap(s, e) == [Install(s, e, "tap") EXCEPT !.vid = e.v]

StartLive(s) == [s EXCEPT !.shown = NULL, !.mode = "live"]

Source(s) == IF s.shown = NULL THEN NULL ELSE s.shown.src

\* settleSwitch(): ends a Shift+L switch once. The awaiting
\* toggleCaptionLanguage() then finishes in the same task's microtasks.
Settle(s, pid) ==
    IF pid = NULL \/ pid \in s.settled THEN s
    ELSE [DropTimers(s, pid) EXCEPT
            !.settled   = @ \cup {pid},
            !.pending   = IF @ # NULL /\ @.id = pid THEN NULL ELSE @,
            !.switching = IF s.switchPid = pid THEN FALSE ELSE @]

SettlePending(s) == IF s.pending = NULL THEN s ELSE Settle(s, s.pending.id)

\* rememberTap() and pruneTapCache(). The four-entry limit never bites:
\* a video has at most |Langs| * 2 distinct player downloads here.
RememberTap(s, e) ==
    LET Keep(t) == t.v = e.v /\ t # e
    IN [s EXCEPT !.taps = Append(SelectSeq(@, Keep), e)]

PruneTaps(s, v) ==
    LET Mine(t) == t.v = v
        drop    == s.latest # NULL /\ s.latest.v # v
    IN [s EXCEPT !.taps        = SelectSeq(@, Mine),
                 !.latest      = IF drop THEN NULL ELSE @,
                 !.latestOrder = IF drop THEN 0 ELSE @]

\* The finally of loadForSwitch(): only the latest attempt may fail the switch.
SwitchFinally(s, pid, att, loaded) ==
    IF loaded \/ s.attempts[pid] = att THEN Settle(s, pid) ELSE s

\* loadFromTap(entry) up to its first await. A JSON body installs at once and
\* the caller's continuation runs in the same task; another format is
\* refetched as json3, which the caller awaits.
LoadFromTap(s, e, caller, pid, att, v) ==
    LET seq == s.seq + 1
        s1  == [s EXCEPT !.seq = seq, !.loadSeq = seq]
    IN IF e.k = "json"
       THEN IF caller = "switch"
            THEN SwitchFinally(InstallTap(s1, e), pid, att, TRUE)
            ELSE InstallTap(s1, e)
       ELSE AddTask(s1, TapRefetch(s.gen, seq, e, caller, pid, att, v))

\* loadForSwitch(pending, entry).
LoadForSwitch(s, pid, e) ==
    LET att == s.attempts[pid] + 1
    IN LoadFromTap([s EXCEPT !.attempts[pid] = att], e, "switch", pid, att, e.v)

\* superseded(gen) in load().
Superseded(s, g) ==
    \/ g # s.gen
    \/ Source(s) = "tap"
    \/ (FixFetchSupersede /\ s.mode # "loading")

\* load(videoId, gen) up to its first network await.
Load(s, v, g) ==
    LET s1 == [Stop(s) EXCEPT !.mode = "loading"]
        \* A new video: with the fix, tap loads from an earlier visit are dropped.
        s2 == IF s1.vid # v
              THEN PruneTaps(SettlePending([s1 EXCEPT !.active = NULL,
                                                      !.seq = IF FixTapStaleness THEN @ + 1 ELSE @]), v)
              ELSE s1
        s3 == [s2 EXCEPT !.vid = v]
        tapped == IF s3.latest # NULL /\ s3.latest.v = v THEN s3.latest ELSE NULL
    IN IF tapped # NULL
       THEN LoadFromTap(RememberTap(s3, tapped), tapped, "load", NULL, 0, v)
       ELSE AddTask(s3, LoadFetch(g, s3.seq, v))

\* switchOff(videoId): native captions back, this video's downloads kept.
\* onTap() records the newest download; this keeps what was showing only when
\* no newer tap load has started since it installed (loadedSeq = tapLoadSeq).
SwitchOff(s, v) ==
    LET s1 == IF s.mode = "timeline" /\ Source(s) = "tap" /\
                 ~(FixResumeNewest /\ s.shownSeq # s.loadSeq)
              THEN [s EXCEPT !.resume = s.shown.e]
              ELSE s
        s2 == SettlePending(s1)
    IN PruneTaps([Stop(s2) EXCEPT !.mode = "off"], v)

\* resumeTap(videoId): what was showing, else the newest download.
ResumeTap(s, v) ==
    LET Mine(t) == t.v = v
        mine    == SelectSeq(s.taps, Mine)
    IN IF \E i \in 1..Len(mine) : mine[i] = s.resume THEN s.resume
       ELSE IF mine = <<>> THEN NULL
       ELSE mine[Len(mine)]

\* reload() up to its first await, reading the page's power and url.
Reload(s, pw) ==
    LET g  == s.gen + 1
        s1 == [s EXCEPT !.gen = g]
        kept == ResumeTap(s1, url)
    IN IF pw # "on" THEN SwitchOff(s1, url)
       ELSE IF s1.mode = "off" /\ kept # NULL
       THEN LoadFromTap(s1, kept, "reload", NULL, 0, url)
       ELSE AddTask(s1, ReloadReady(g, url))

\* onTap(entry), run synchronously inside the tap's publish(). o is the
\* request's number. Another video's response (the URL moved on) is dropped,
\* and so is the bridge's global if it holds that response.
OnTap(s, e, o) ==
    IF e.v # url
    THEN IF s.latest = e /\ s.latestOrder = o
         THEN [s EXCEPT !.latest = NULL, !.latestOrder = 0] ELSE s
    ELSE
    LET s0 == RememberTap(s, e)
        s1 == [s0 EXCEPT !.newest = o, !.resume = IF FixResumeNewest THEN e ELSE @]
    IN IF FixRequestOrder /\ o < s0.newest THEN s0  \* an older request's late response
       ELSE IF power # "on" THEN [s1 EXCEPT !.resume = e]
       ELSE IF s1.shown # NULL /\ s1.shown.e = e
            THEN IF FixSameUrlCancels THEN [s1 EXCEPT !.seq = @ + 1] ELSE s1
       ELSE IF s1.pending = NULL THEN LoadFromTap(s1, e, "onTap", NULL, 0, e.v)
       ELSE IF s1.pending.v # e.v \/ s1.pending.l # e.l THEN s1
       ELSE LET pid == s1.pending.id
                s2  == [s1 EXCEPT !.tasks = {t \in @ : ~(t.k = "refetchTimer" /\ t.pid = pid)}]
            IN LoadForSwitch(s2, pid, e)

\* toggleCaptionLanguage() -> switchPlayerCaptions(selection), sync part.
\* The original track is Orig; the preferred one is Pref.
ToggleLanguage(s) ==
    LET s0  == IF s.active = NULL THEN [s EXCEPT !.active = Orig] ELSE s
        sel == IF s0.active = Pref THEN Orig ELSE Pref
        hits == {i \in 1..Len(s0.taps) : s0.taps[i].v = url /\ s0.taps[i].l = sel}
        cached == IF hits = {} THEN NULL ELSE s0.taps[CHOOSE i \in hits : \A j \in hits : j <= i]
        pid == s0.nextPid
        s1  == SettlePending(s0)
        s2  == AddTask([s1 EXCEPT !.pending   = [id |-> pid, v |-> url, l |-> sel],
                                  !.seq       = @ + 1,
                                  !.nextPid   = @ + 1,
                                  !.active    = sel,
                                  !.switching = TRUE,
                                  !.switchPid = pid],
                       SwitchTimeout(pid))
    IN [sel |-> sel,
        c   |-> IF cached # NULL
                THEN LET s3 == LoadForSwitch(s2, pid, cached)
                     IN IF s3.shown # NULL /\ s3.shown.e = cached THEN s3 ELSE StartLive(s3)
                ELSE StartLive(AddTask(s2, RefetchTimer(pid)))]

\* After loadFromTap()'s await: is this load still wanted? tapStillWanted():
\* no newer tap or switch started (seq), same video, still on. Before the fix
\* it asked whether any reload() had run since (gen).
Fresh(s, t) ==
    IF FixTapStaleness
    THEN t.s = s.seq /\ t.e.v = url /\ power = "on"
    ELSE t.s = s.seq /\ t.g = s.gen

-----------------------------------------------------------------------------
(* Running one task in flight. *)

RunTask(t) ==
    LET s == [c EXCEPT !.tasks = @ \ {t}]
    IN
    /\ \/ /\ t.k = "reloadReady"
          /\ c' = IF t.g # s.gen \/ url # t.v THEN s
                  ELSE IF t.v = s.vid /\ s.mode = "timeline" THEN s
                  ELSE IF FixReloadKeepsSwitch /\ t.v = s.vid /\ s.pending # NULL /\ s.pending.v = t.v
                       THEN s
                  ELSE Load(s, t.v, t.g)
       \/ /\ t.k = "loadFetch"
          /\ \E ok \in Bool(OurFetchCanFail) :
               c' = IF Superseded(s, t.g) THEN s
                    ELSE IF ok THEN Install(s, [v |-> t.v, l |-> Orig, k |-> "ours"], "fetch")
                    ELSE StartLive(s)
       \/ /\ t.k = "tapRefetch"
          /\ \E ok \in Bool(RefetchCanFail) :
               LET loaded == ok /\ Fresh(s, t)
                   s1 == IF loaded THEN InstallTap(s, t.e) ELSE s
               IN c' = CASE t.caller = "onTap"  -> s1
                         [] t.caller = "load"   ->
                              IF loaded \/ Superseded(s1, t.g) THEN s1
                              ELSE AddTask(s1, LoadFetch(t.g, s1.seq, t.v))
                         [] t.caller = "reload" ->
                              IF loaded \/ t.g # s1.gen THEN s1
                              ELSE AddTask(s1, ReloadReady(t.g, t.v))
                         [] t.caller = "switch" -> SwitchFinally(s1, t.pid, t.att, loaded)
       \/ /\ t.k = "switchRefetch"
          /\ \E ok \in Bool(OurFetchCanFail) :
               LET loaded == ok /\ Fresh(s, t)
                   s1 == IF loaded THEN InstallTap(s, t.e) ELSE s
               IN c' = SwitchFinally(s1, t.pid, t.att, loaded)
       \/ /\ t.k = "switchTimeout"
          /\ c' = Settle(s, t.pid)
       \/ /\ t.k = "refetchTimer"
          /\ c' = IF s.pending = NULL \/ s.pending.id # t.pid \/ t.pid \in s.settled THEN s
                  ELSE LET att == s.attempts[t.pid] + 1
                           seq == s.seq + 1
                           e   == [v |-> s.pending.v, l |-> s.pending.l, k |-> "ours"]
                       IN AddTask([s EXCEPT !.attempts[t.pid] = att, !.seq = seq, !.loadSeq = seq],
                                  SwitchRefetch(s.gen, seq, e, t.pid, att))
    /\ UNCHANGED <<env, budget>>

TaskStep == \E t \in c.tasks : RunTask(t)

-----------------------------------------------------------------------------
(* The page, the player and the viewer. *)

\* The player requests captions for a video in a language. timedtext-tap.js
\* numbers each request when it starts.
Request(v, l) == [v |-> v, l |-> l, o |-> reqs + 1]

\* SPA navigation: the URL changes and the player requests the new video's
\* captions in the language it was on; yt-navigate-finish comes later.
Navigate == \E v \in Videos \ {url} :
    /\ navs < MaxNav /\ ~navPending
    /\ navs' = navs + 1
    /\ url' = v /\ navPending' = TRUE
    /\ inflight' = inflight \cup {Request(v, playerLang)} /\ reqs' = reqs + 1
    /\ UNCHANGED <<power, playerLang, c, presses, menus, powers, extraDl, renavs, srv3s>>

NavFinish ==
    /\ navPending
    /\ navPending' = FALSE
    /\ c' = Reload(c, power)
    /\ UNCHANGED <<url, power, playerLang, inflight, reqs, budget>>

\* yt-navigate-finish for the video already on screen. YouTube fires it on
\* the first page load too, after start() has already called reload().
Renav ==
    /\ ~navPending /\ renavs < MaxRenav
    /\ renavs' = renavs + 1
    /\ c' = Reload(c, power)
    /\ UNCHANGED <<env, navs, presses, menus, powers, extraDl, srv3s>>

\* The player downloads its current track again (CC toggled, player rebuilt).
PlayerReRequest ==
    /\ extraDl < MaxExtraDl
    /\ extraDl' = extraDl + 1
    /\ inflight' = inflight \cup {Request(url, playerLang)} /\ reqs' = reqs + 1
    /\ UNCHANGED <<url, navPending, power, playerLang, c, navs, presses, menus, powers, renavs, srv3s>>

\* A request is answered, in any order. timedtext-tap.js publishes it: the
\* global keeps the newest request's response (before the fix, the latest to
\* arrive), and onTap() runs synchronously inside the publish.
PlayerResponse == \E r \in inflight, k \in Formats :
    LET e     == [v |-> r.v, l |-> r.l, k |-> k]
        newer == ~FixRequestOrder \/ c.latestOrder <= r.o
        c1    == IF newer THEN [c EXCEPT !.latest = e, !.latestOrder = r.o] ELSE c
    IN /\ k = "srv3" => srv3s < MaxSrv3
       /\ srv3s' = IF k = "srv3" THEN srv3s + 1 ELSE srv3s
       /\ inflight' = inflight \ {r}
       /\ c' = OnTap(c1, e, r.o)
       /\ UNCHANGED <<url, navPending, power, playerLang, reqs, navs, presses, menus, powers,
                      extraDl, renavs>>

\* The player answers a track change from its own cache: no timedtext request.
PlayerCacheHit == \E r \in inflight :
    /\ PlayerMaySkipDownload
    /\ inflight' = inflight \ {r}
    /\ UNCHANGED <<url, navPending, power, playerLang, reqs, c, budget>>

\* Shift+L (onLanguageKey). Ignored while a switch is still running.
PressL ==
    /\ presses < MaxPress
    /\ c.mode \in {"timeline", "live"}
    /\ ~c.switching
    /\ LET r == ToggleLanguage(c)
       IN /\ c' = r.c
          /\ playerLang' = r.sel   \* player.setOption('captions', 'track', ...)
          /\ inflight' = inflight \cup {Request(url, r.sel)}
    /\ reqs' = reqs + 1
    /\ presses' = presses + 1
    /\ UNCHANGED <<url, navPending, power, navs, menus, powers, extraDl, renavs, srv3s>>

\* A trusted click on a caption row in YouTube's menu; the player applies it
\* through the wrapped setOption (notePlayerTrackChoice).
MenuChoice == \E l \in Langs :
    /\ menus < MaxMenu
    /\ menus' = menus + 1
    /\ playerLang' = l
    /\ inflight' = inflight \cup {Request(url, l)} /\ reqs' = reqs + 1
    /\ c' = IF power = "on" /\ c.pending # NULL
            THEN SettlePending([c EXCEPT !.seq = @ + 1])
            ELSE c
    /\ UNCHANGED <<url, navPending, power, navs, presses, powers, extraDl, renavs, srv3s>>

\* The popup's master switch, mirrored onto <html> by settings-bridge.js.
\* The attribute observer's callback is a microtask of the same task, so
\* no download or timer can run between the change and reload().
PowerToggle ==
    /\ powers < MaxPower
    /\ powers' = powers + 1
    /\ power' = IF power = "on" THEN "off" ELSE "on"
    /\ c' = Reload(c, power')
    /\ UNCHANGED <<url, navPending, playerLang, inflight, reqs, navs, presses, menus, extraDl,
                   renavs, srv3s>>

-----------------------------------------------------------------------------

InitController ==
    [gen |-> 0, seq |-> 0, loadSeq |-> 0, mode |-> "idle", shown |-> NULL, shownSeq |-> 0,
     vid |-> NULL, active |-> NULL, taps |-> <<>>, latest |-> NULL, latestOrder |-> 0,
     newest |-> 0, resume |-> NULL,
     pending |-> NULL, attempts |-> [p \in Pids |-> 0], settled |-> {},
     switching |-> FALSE, switchPid |-> NULL, nextPid |-> 1, tasks |-> {}]

\* start() at document_idle: listeners first, then reload(). The player's
\* first request may already be answered, and timedtext-tap.js (document_start)
\* left it in window.__ytscTimedtext with no listener to tell; or it is still
\* in flight. YouTube's yt-navigate-finish for this first page may still be on
\* its way. power "off" also stands for "not read from storage yet".
Init ==
    /\ url \in Videos
    /\ navPending \in BOOLEAN
    /\ power \in {"on", "off"}
    /\ playerLang \in Langs
    /\ reqs = 1
    /\ \E early \in {NULL} \cup {[v |-> url, l |-> playerLang, k |-> k] : k \in Formats} :
         /\ inflight = IF early = NULL THEN {[v |-> url, l |-> playerLang, o |-> 1]} ELSE {}
         /\ srv3s = IF early # NULL /\ early.k = "srv3" THEN 1 ELSE 0
         /\ c = Reload([InitController EXCEPT !.latest = early,
                                              !.latestOrder = IF early = NULL THEN 0 ELSE 1], power)
    /\ navs = 0 /\ presses = 0 /\ menus = 0 /\ powers = 0 /\ extraDl = 0 /\ renavs = 0

Next ==
    \/ TaskStep
    \/ Navigate \/ NavFinish \/ Renav
    \/ PlayerReRequest \/ PlayerResponse \/ PlayerCacheHit
    \/ PressL \/ MenuChoice
    \/ PowerToggle

\* Pending tasks, events and requests all finish eventually. Neither the
\* viewer nor the player has to start anything new.
Fairness ==
    /\ WF_vars(TaskStep)
    /\ WF_vars(NavFinish)
    /\ WF_vars(PlayerResponse \/ PlayerCacheHit)

Spec == Init /\ [][Next]_vars /\ Fairness

\* Videos are interchangeable (for safety checking only).
VideoSymmetry == Permutations(Videos)

-----------------------------------------------------------------------------
(* Properties. *)

TypeOK ==
    /\ url \in Videos /\ navPending \in BOOLEAN
    /\ power \in {"on", "off"}
    /\ playerLang \in Langs /\ reqs \in Nat
    /\ \A r \in inflight : r.v \in Videos /\ r.l \in Langs /\ r.o \in 1..reqs
    /\ c.mode \in Modes
    /\ c.shown \in {NULL} \cup [e: Entry, src: {"tap", "fetch"}]
    /\ (c.mode = "timeline") <=> (c.shown # NULL)
    /\ c.pending \in {NULL} \cup [id: Pids, v: Videos, l: Langs]
    /\ c.switching \in BOOLEAN

\* No timeline of another video stays up once the navigation is handled.
\* reload() leaves the old timeline up while it waits for the player to list
\* the new video's tracks (up to 40 polls), so that wait is exempt.
Reloading == \E t \in c.tasks : t.k = "reloadReady" /\ t.g = c.gen
NoForeignVideo ==
    c.mode = "timeline" /\ ~navPending /\ ~Reloading => c.shown.e.v = url

\* "Until a shortcut switch ends, only its requested language may load."
SwitchHonored ==
    c.pending # NULL /\ c.mode = "timeline" => c.shown.e.l = c.pending.l

\* Switched off: YouTube's native captions only.
OffMeansNative ==
    power = "off" => c.mode = "off"

\* A Shift+L switch in progress always has a timeout that will end it.
SwitchCanEnd ==
    c.pending # NULL => SwitchTimeout(c.pending.id) \in c.tasks

\* Nothing in flight anywhere: what we show is what the player shows.
Quiescent ==
    c.tasks = {} /\ ~navPending /\ inflight = {}

Consistent ==
    IF power = "off" THEN c.mode = "off"
    ELSE /\ c.mode \in {"timeline", "live"}
         /\ c.mode = "timeline" => /\ c.shown.e.v = url
                                   /\ c.shown.e.l = playerLang

SettlesToConsistent == Quiescent => Consistent

\* Liveness: Shift+L always finishes; the page always settles.
SwitchEnds    == c.switching ~> ~c.switching
EventuallyOK  == <>[]Consistent
=============================================================================
