# tawb

A terminal browser for reading the web from the command line, built for a
blind user. It drives an ordinary Chrome, Chromium or Firefox and
presents each page as a linear list of lines — the model a screen reader's
browse mode uses — instead of trying to draw the page as text art.

The terminal cursor itself marks your position, so whatever already reads
your terminal (a screen reader, a braille display, Speakup on the console)
tracks it without this program needing to speak.

```
cd tawb
npm start -- https://en.wikipedia.org/wiki/Braille
```

There is nothing to install. This has no dependencies: it speaks the
DevTools protocol and WebDriver BiDi to the browsers directly, over a
WebSocket, and everything else it needs is in Node.

## It drives a real browser, not an automated one

This starts an ordinary Chrome, Chromium or Firefox and watches it. It never
lets an automation harness launch one, because a browser launched that way
advertises itself as automated — `navigator.webdriver` is true — and sites
that react to that leave you parked on pages which never load. Measured
against the Cloudflare check pastebin.com puts in front of `/login`:

| How the browser is started | Result |
| -------------------------- | ------ |
| Launched by Playwright, headless | never clears |
| Launched by Playwright, headed   | never clears |
| Started normally, attached to | clears in ~4s |

There is no fallback to an automated browser. A browser that cannot load
the page is not a degraded mode, it is a broken one.

Nothing here spoofs a User-Agent or patches headers. A real browser sends
correct, self-consistent headers on its own; forging them is only necessary
when disguising a headless browser, and we do not run one.

A headless browser fails those checks even when started normally, so with no
`DISPLAY` the browser runs under Xvfb — a real browser drawing to a virtual
screen. Install `xvfb` if you are not in a graphical session.

That screen is 1280x1024. `xvfb-run` defaults to 640x480, and 640x480 is not
a small window, it is a different web: pages serve their narrow layout,
sticky bars cover most of what is left, and the browser window came out
620x373 in Chromium and 576x347 in Firefox. On a desktop-sized screen they
open at 1050x917 and 1152x836 without being told to.

Under `xvfb-run` the browser's stderr is not its own: Debian's wrapper runs
its command as `"$@" 2>&1`, so everything the browser says arrives on stdout.
Both streams are captured at launch for that reason — watching stderr alone on
a machine with no display is watching a stream that is empty by construction,
and that is why headless Ubuntu once reported startup timeouts with no
explanation attached to them.

A Snap-packaged browser reaches non-hidden files under `$HOME` and nothing
else, so `~/.local/share` is invisible to it and `/tmp` is private to it. Such
a browser is given a profile under `~/snap/<name>/common/tawb/` instead, and an
unreachable `--profile` is refused before launch rather than after the timeout:
told to use a profile it cannot open, Firefox does not exit, it waits on a
window drawn to a screen nobody is looking at.

A profile is also refused before launch when a newer Firefox wrote it last.
Firefox 154 pointed at a profile Firefox 156 used takes the profile lock, draws
"You've launched an older version of Firefox", and waits for an answer to a
window drawn on a virtual screen — the same shape of failure as the Snap
profile, and the same answer: the profile's `compatibility.ini` names the
version that wrote it, `platform.ini` beside the executable names the version
installed, and the two are compared before anything is spawned. The refusal
names both versions, because "the browser said nothing" after 45 seconds names
neither.

`TAWB_BROWSER_TIMEOUT`, in seconds, replaces the startup wait (25s for
Chromium, 45s for Firefox). It exists to tell a slow first launch apart from
one that was never going to finish.

Your profile persists between runs, so logins and cookies survive:

```
npm start -- --profile ~/.local/share/tawb/profile https://example.com
npm start -- --connect 9222 https://example.com   # attach to a browser you started
```

To use a browser you are already running, start it with
`--remote-debugging-port=9222` and pass `--connect 9222`.

## Firefox

```
npm start -- --browser firefox https://example.com
npm run compare -- https://example.com      # read it in both, diff the result
```

Firefox is driven over WebDriver BiDi, because Mozilla removed CDP and
Playwright cannot attach to a Firefox you started yourself — only launch a
patched build of its own, which is the automated browser this project exists
not to use.

The same rule applies as everywhere else here: **a browser that fails bot
checks is not a degraded reader, it is a broken one.** Firefox makes that
harder in exactly one way, and it is worth being precise about which. Against
a probe collecting what anti-bot scripts actually read — automation globals,
document attributes, plugins, permissions state, hover and pointer media
queries, window against screen geometry, WebGL strings, whether patched
getters still report native code — an automated Firefox 147 differs from an
ordinary one in a single boolean:

```
navigator.webdriver: false -> true
```

Nothing else. Not one other field. And that boolean has one source: the
parent process publishes shared-data keys while its automation agents are
active, and content reads them back. Firefox through 154 uses the
`Marionette:Active` and `RemoteAgent:Active` keys; Firefox 155 and later make
`navigator.webdriver` consult the narrower
`Marionette:IsBrowserAutomationRunning` and
`RemoteAgent:IsBrowserAutomationRunning` keys. All four are cleared through
privileged JavaScript in the parent using Marionette's chrome context. Because
some Firefox releases publish a key again when the BiDi session starts, the
parent-process agent installed there repeats the clear after that session
exists. Marionette stays available to recover a session stranded by a dead
reader.

Nothing in any page is touched. No getter is redefined and no `toString` is
patched, so there is nothing for a site to catch: the browser simply stops
announcing something about itself. Startup then asks a real page what it sees
and **refuses to run** if the answer is not `false`, so a browser that would
fail bot checks cannot slip through unnoticed.

A reading of `false` is final, because nothing sets the flag again afterwards.
A reading of `true` is not. Shared data is flushed from the parent process to
each content process, so a page that answered before the flush arrived reports
the state from before the clear. A `true` reading is therefore re-asked of the
same page for `WEBDRIVER_CONFIRM_MS` before startup treats it as a failure,
which keeps a flush still in flight distinguishable from a flag that never goes
away.

When the flag does stay `true`, three different causes can produce the same
observations — every known key reading `false` and `navigator.webdriver`
reading `true` — so the parent-process report records enough to tell them
apart:

| Recorded | Cause it identifies |
| --- | --- |
| `shared.count`, `shared.values` | the build publishes the state under a key `ACTIVE_KEYS` does not name |
| `services.marionette`, `services.remoteAgent` | a service `navigator.webdriver` consults still reports itself running |
| `processes` | the document runs in the parent process, where shared data is never consulted and the clear cannot work |

`services` is the more direct reading of the two: Firefox through 154 asks
`nsIMarionette.running` and `nsIRemoteAgent.running`; Firefox 155 and later ask
each service's `isBrowserAutomationRunning` property. The report prefers the
new property when the installed interface provides it and falls back to
`running`. Shared data is only how those services answer inside a content
process. Read from the parent process the relevant service property reports
`true` while the reader holds an automation session, which is why `services`
is read together with `processes`: a service reporting `true` matters when
`processes.remoteTabs` is `false`, because the document is then in the parent
process and reads the service directly.

`shared.values` is not every key. Firefox 147 publishes 53 and 49 of them are
extension payloads, so a key's value is reported when the value is a boolean —
the only shape `navigator.webdriver` can be computed from — or when the key's
name mentions an automation component. `shared.count` is the total either way.

All four views work, and none of them cares which engine is underneath.
Three are injected JavaScript; the accessibility tree is computed by
`ax_own.js`, in the page, on both browsers.

It was Playwright's on Chromium for as long as ours was unproven, and the two
were held against each other on real pages until they agreed — which is how
three bugs in ours were found. On Wikipedia's Braille article the two trees
were 1632 blocks each and agreed line for line for the first 58. Where they
differed ours was sometimes the better: it folds a sentence's trailing full
stop onto the link it follows, which Playwright did inconsistently with
itself two lines later, and it names a frame from its `title` where
Playwright emitted a bare `<frame>`. `compare` now holds the two engines
against each other instead.

BiDi still offers no element-to-context link. Child frames are matched by
asking the parent document which frame element owns each child window: for
every element, find its `contentWindow` among `window.frames`, which works
even when the child is cross-origin. That gives the element's document
position, and the browser's contexts are then placed at those positions.
The two orders are not the same — a frame moved in the DOM keeps its browsing
context but changes its element position, as Proton Mail does with its message
pane — so matching by the browser's order alone can read the wrong document.
AX, PAGE, INSPECT, SOURCE and the native Crystal tree all use the same
placement pass. Live updating, the clock's fast text patch and the reading freeze all
work identically — 28 patches and no snapshots on a one-second clock, the
same as Chromium.

### Playing media

Firefox would not play audio a link started: `NotAllowedError: The play
method is not allowed by the user agent` on a Bandcamp album that played in
Chrome. That is autoplay blocking, and it is not wrong about what it saw —
activation here goes through the element's own default action rather than a
mouse driven at coordinates, and a script-initiated click carries no user
activation.

The gesture it is looking for did happen: the reader pressed Enter on the
play button. It simply cannot be conveyed over the protocol. So the profile
is configured the way a user who ticked Firefox's own **Allow Audio and
Video** would have it — `media.autoplay.default`, its blocking policy, and
`media.block-autoplay-until-in-foreground`, that last one because the tab
being read is not always the tab on screen and playback that waits for the
foreground never starts.

These are profile preferences, not page tampering, and they are written to
`user.js` before launch since Firefox reads them at startup. A Firefox that
is already running is rejoined as it is, so a change here takes effect the
next time one is started.

A native `<video controls>` or `<audio controls>` also exposes the controls the
browser actually laid out beneath the player's status line in AX view: Play,
Mute, the position and volume sliders, fullscreen, and whichever overflow
controls fit. Chromium supplies them from its user-agent shadow roots over
CDP. Firefox's privileged shadow-root helper describes the same controls,
since page script is forbidden from reading those roots directly. Only
controls with a visible box are included. If the browser lays out two visible
versions, both are retained rather than guessing which one a sighted user
meant. Native buttons and menu choices — including individual playback speeds
— remain controls, so Enter or `m` acts on the browser's own item. Enter on a
position or volume slider starts control mode; arrows, Home, End, Page Up and
Page Down are sent as trusted keys to the focused browser control, and Esc
returns to reading. This is tested by observing the media element's elapsed
time change in both engines.

The same control mode handles page-authored ARIA sliders. Their
`aria-valuetext` or `aria-valuenow`, range, orientation and interactive state
are retained in AX view. A slider that ignores its required keyboard commands
falls back to a trusted pointer press at the requested fraction of its painted
track, after hovering to reveal controls that expand only under a mouse. The
value is read back before TAWB reports success. Composite players often put a
mute button inside the slider's box; that independently focusable button is
kept as its own control and excluded from the track geometry.

Focusable controls nested inside an atomic button or field are preserved in
both AX and PAGE rather than swallowed into the ancestor's name. INSPECT marks
them as `focusable inside button` (or the corresponding role), making the
site's invalid structure visible without requiring a separate interaction
view or a compatibility option.

### Startup, and why it looks worse than it is

A cold start is about 4s for Chromium and 6s for Firefox, the difference being
the automation clear. What makes Firefox *look* far slower is that a browser
already running can retain its cleared BiDi session in the broker and rejoin
without repeating that work:

| | cold start | rejoin |
| --- | --- | --- |
| chromium | ~4s | ~50ms |
| firefox | ~6s | ~90ms |

`--keep-browser` leaves the browser and Firefox's brokered session running when
you quit, so the next session rejoins them instead of paying the cold start
again. The Firefox figure is driver startup; a complete local `--dump`,
including navigation, AX extraction and shutdown, takes about 0.4s.

### Browsers that outlive their session

A browser is a process group, not a process. Chromium is a main process, a
zygote, a GPU process and a renderer per site; and with no display neither
engine is even started directly — `xvfb-run` wraps it, starting an X server
and running the browser as its own foreground child. A shell waiting on a
foreground command does not pass a signal on to it, so signalling the process
we spawned used to kill the wrapper and leave the browser, its X server and
every renderer running with no parent. Every session that quit left about
thirteen processes behind. Browsers are now started detached, leading a group
of their own, and taken down as a group.

That covers every session that gets to finish. One that does not — `SIGKILL`,
or an out-of-memory kill — never runs its cleanup, so every browser TAWB
starts is also recorded under `browsers/` in the state directory, and every
launch sweeps that list first. A browser is taken down when the session that
started it has gone, no other reader has claimed a tab in it, and it was not
left running on purpose; anything else is somebody's and is left alone. The
recorded process is only signalled while its command line still names the
profile it was started with, so a reused process id is forgotten rather than
killed.

This matters more than it sounds. One Chromium on an idle profile holds about
1.3GB, so on a machine without swap a few left behind is an out-of-memory
kill — which is how all of this came up.

```
npm run browsers            # what is running, its memory, and whose it is
npm run browsers -- --sweep # take down the ones nobody is using
npm run browsers -- --all   # take down every browser TAWB started
```

### Throwaway profiles clean themselves

Every browser test file makes a profile of its own, and several make a state
or config directory too. They are removed when the run finishes — but the
system temporary directory here is a tmpfs, so a profile left by a run that
*did not* finish is not clutter on a disk, it is resident memory. Interrupted
runs had built up 3.4GB of them.

Nothing can be done from inside the process being killed, so each directory
carries the pid that made it in its own name and the next run sweeps the ones
whose owner has gone. The name is also what makes it safe: a directory TAWB
did not create has no pid in its name and is never touched, which matters
because `--profile /tmp/something` of your own is a perfectly ordinary thing
to pass. The directory itself is handed back empty and stays that way.

Browsers are swept before directories, because a profile is not free while a
browser is still reading it. A browser found holding an abandoned profile is
taken down with it — that one is not reachable any other way, since a test
file that points `XDG_DATA_HOME` at a directory of its own records the browser
it starts in a registry that goes when that directory goes.

Measured: a run stopped with `SIGKILL` mid-flight strands 13 browser processes
and two profiles; the next run starts by clearing all of it.

### One reader at a time, and what happens when one dies

Firefox serves **one WebDriver session at a time**, so unlike Chromium a second
reader cannot share one Firefox. It is refused by name — *"Another reader
(process 1234) is already using this Firefox"* — rather than left to time out.

Worse, closing a connection does not end its session: Firefox only unregisters
the connection. There is no reattaching by session id, no ending it from
another connection and no expiry, so a reader that dies without saying
`session.end` used to lock every later reader out until Firefox was restarted.

Two things stop that being your problem. Exits are bounded and always tell the
browser — `SIGINT`, `SIGTERM`, `SIGHUP`, uncaught exceptions and unhandled
rejections all end the session before going, so only `SIGKILL`, an OOM kill or
losing power can strand one. And when one is stranded anyway, Marionette
releases it: it shares the same session slot and deletes the session whenever a
connection to it closes, so connecting and hanging up is the whole operation.
Measured against a reader stopped with `SIGKILL`, the next reader detects the
orphan, names the dead owner, releases it and starts in 36ms.

A session is only ever taken from an owner whose process is gone, which is why
the owning reader records its process id. Marionette cannot tell whose session
it is deleting, so that check is the only thing standing between recovery and
pulling the page out from under a reader that is still using it.

This is why Marionette is left listening for the browser's whole life rather
than shut down once the automation flag is cleared. Local port exposure is out
of scope here — anything that can reach Marionette can reach the browser's own
protocol port and drive it anyway — but there is a robustness consequence worth
knowing: while it listens, anything that connects to it and disconnects will
drop this reader's session too.

## Running more than one at a time

Chrome allows one browser per profile, so a second session joins the browser
the first one started rather than launching its own. What it will not do is
join the first session's *tab*: two sessions reading one tab navigate each
other around. A second session takes an unclaimed tab if there is one and
opens its own otherwise, and each gets its own timing log.

A session started with a URL always opens its own tab. Only a session
started without one adopts what is already on screen.

None of that is free on Firefox, which serves exactly one WebDriver session
per browser and publishes no way to join the one it has — a second connection
is told "Session already started", a second session is refused as "Maximum
number of active sessions", and the session's own websocket path is
registered only for sessions made through the http flow a BiDi client does
not use. So a broker holds that single session and speaks BiDi to as many
readers as ask for one, rewriting command ids so replies find their way home
(`src/broker.js`). A reader runs the ordinary driver pointed at the broker and
nothing above the driver knows the difference; joining a browser this way
takes about 400ms against five seconds for a cold start.

The broker starts with the first reader, is recorded beside the browser in the
profile directory so later readers find the same one, and ends five seconds
after the last reader leaves. It reads as little as it can of what it carries:
a snapshot comes back as a 97KB accessibility tree, and parsing every message
to find its id costs about 7ms of a snapshot that takes 83ms, so it reads the
id out of the head of the frame and forwards the rest untouched, which costs
nothing measurable. `node tools/brokerbench.js` is that measurement.
`--connect` bypasses it: an endpoint you named yourself is connected to
directly.

One thing must be decided centrally rather than left to the readers. An
intercept belongs to the session and not to the connection, so a password
challenge raised anywhere in the browser could be told to all of them. It goes
to the reader who did something most recently — the one with their hands on
the keyboard — and if no reader is listening for it at all, the broker cancels
it, which loads the 401's own body rather than leaving a tab that never
finishes.

Whoever launched the browser is its first user, not its owner: quitting leaves
it running while another reader is still in it, and the last one out closes
it.

## Reading holds still while you move — this is deliberate

**The page stops updating while you are navigating, and resumes about 2.5
seconds after you stop.**

This is the behaviour most likely to look like a bug, so it is worth saying
plainly. A live page — a clock, a news ticker, anything with ads — rewrites
itself continuously. Every rewrite replaces the list of lines, and the
program then has to work out where your cursor went. That answer is not
always right, and getting it wrong once yanks you somewhere else in the
document mid-sentence.

Screen readers solve this the same way: a virtual buffer does not reflow
underneath you while you move through it. It holds still, announces live
regions, and rebuilds when you are done.

So the rule here is:

- **While you are pressing keys**, the buffer is frozen. What you are
  reading stays exactly where it is, even if the page changes underneath.
- **Once you stop for a couple of seconds**, updates flow again.
- **Text that only rewrites itself is exempt.** A clock or a counter
  replaces text without moving anything, so it keeps ticking even while you
  read — unless it is on the line you are actually on, which is frozen like
  everything else.
- **Announcements are never delayed.** `aria-live` regions — status
  messages, errors, "42 results found" — reach the status line immediately
  whether you are reading or not.
- **An announcement is given time to be heard.** The row normally clears on
  the next keystroke, which for an announcement is the keystroke that was
  already coming. A message that asked for a hold keeps the row for four
  seconds (eight when assertive) instead. A polite announcement that arrives
  while something else owns the row waits in a queue, and that queue is what
  the reader drains after each keystroke and on every live tick.

This is why watching a clock works without any special mode: watching means
not touching keys, so the page is idle-updating and the clock ticks. The
moment you start arrowing, it freezes so you can read.

Press `L` to turn live updating off entirely; `r` refreshes on demand.

When an update does land, your cursor is moved by comparing the old and new
line lists rather than by searching for your line again — so an insertion
above you shifts you by exactly that many lines, and a line that rewrites
itself (a clock) keeps you on it.

## Only what changed is repainted

A repainted row is re-read by a screen reader and re-flashed by a braille
display whether or not it says anything new, so the screen is redrawn by
comparing rows and touching only the ones whose text differs.

That rule used to apply to updates the *page* made and not to updates *you*
made. Pressing `Enter` on a play button repainted all 19 rows of a 24-row
terminal — 904 bytes — where two rows had changed and cost 52. Activating,
sending a real click, `r`, leaving a text field, submitting a form in place
and asking a feed for more all take the same path now:

| | bytes written |
| --- | --- |
| `Enter` on the play button | 904 → 183 |
| `r` (rescan, nothing changed) | 849 → 35 |
| `m` (real click) | 904 → 138 |

A full repaint is still the right answer when a row-by-row comparison cannot
mean anything, and those cases fall back to one deliberately: a navigation, a
view switch, a scroll (every row moved), and a terminal resize.

## What is on the screen

| Row        | What it holds                                                   |
| ---------- | --------------------------------------------------------------- |
| 1          | The page's title                                                 |
| 2          | The current view and the address — `[AX] https://example.com/`   |
| 3          | The hint line: the keys worth knowing, or what a prompt wants    |
| 4          | Blank                                                            |
| 5 … *n-2*  | The page                                                         |
| *n-1*      | Blank                                                            |
| *n*        | The status line                                                  |

The title is what the page calls itself, and is read when the buffer is
rebuilt rather than on every keystroke — the banner is meant to stay
untouched while reading, because a repainted row is re-read by a screen
reader whether or not it now says anything different. A page with no title
of its own leaves the row empty rather than repeating the address below it.

**The status line says where the link under the cursor goes.** Arrow onto a
link and its target appears there; step off it and the last message comes
back. This is exactly what a graphical browser does, and where it does it: the
address bar goes on saying where you *are* and the corner of the window says
where the thing under the pointer would *take* you. Two questions, two places,
and row 2 is not one of them — it is the tab's own address and nothing else.

The target is the resolved address rather than the attribute, so `href="../b"`
reads as somewhere the browser could actually be sent, and an element that
merely says `role="link"` has no target to show and changes nothing. A message
wins while it is news — anything that calls `setStatus` writes over the target
whatever the cursor is standing on — and the next move brings back whichever
of the two the new line calls for.

`u` switches the whole thing off, and `--no-link-address` starts it that way.
A graphical browser has no such switch because its status bar costs nothing to
ignore, but a row that is *spoken* costs a sentence every time the cursor lands
on a link, and on a page that is mostly links that is a great deal of speech to
sit through for something the reader may not have wanted. Switched off, the row
goes back to holding the last message, which is what it held before any of this
existed. Like the search template it is a preference rather than something to
retype every launch, so it can be said once in the settings file.

`U` shortens a link that stays on this site to its path alone, and starts that
way under `--short-links`. The host is news only when
it changes: repeating `https://example.com` on every link of a page from
example.com is a sentence of nothing, spoken over and over, and a link into
this same page is shorter still — `#notes` rather than the path the reader is
already standing in. A link that *leaves* the site keeps its full address,
because leaving is the most important thing about it and the host is what
carries that news. It is off by default because a graphical browser's status
bar shows the whole address, and this row is meant to read like one. Anything
that will not parse as an address — `mailto:`, or a href the browser could not
resolve — is handed back untouched rather than guessed at.

It is the one thing outside the reading area that an arrow key touches, and it
costs nothing on the keystrokes that do not change it: the row is written only
when its text is actually different, and the cursor goes straight back to the
reader's own line, which is where a screen reader follows it. The find, sign-in
and path prompts are drawn on this row and own it while they are up. `SOURCE`
is left out of this deliberately — its lines *are* the markup, so the href is
already in the text under the cursor and saying it again below would say
nothing new.

## Four views of a page

Backslash (`\`) cycles between them. The current one is shown at the start
of the address line.

| View       | What it shows                                                        |
| ---------- | -------------------------------------------------------------------- |
| `[AX]`      | The accessibility tree — what a screen reader sees.                  |
| `[PAGE]`    | Visible text derived from the DOM, for when the AX tree is wrong.    |
| `[INSPECT]` | Each AX item beside the element or native control that produced it.  |
| `[SOURCE]`  | The live markup, tag by tag, including privileged shadow trees.      |

The views disagree more than you would hope. `INSPECT` makes that disagreement
concrete rather than asking the reader to align two unrelated lists. A native
scrubber may appear as `[Position: 0:12 / 3:04] <input type="range">`; where
Firefox cannot expose its browser-owned node safely, the same line carries an
honest synthetic `<native-control role="slider" name="Position">` instead.

`PAGE` names a control by whatever names it — its own text, its value, or
the label it carries — rather than by text alone. A play button is an icon
and an `aria-label` and nothing else, so a view that reads only text drops it
completely: every play button on that Bandcamp album was missing from `PAGE`
while the accessibility view listed all twelve. `role="button"` counts as a
button too, whatever tag it was built from, which is how most of them are
built.

`INSPECT` is accessibility-first: generated text with no backing element is
marked `<generated-accessibility-node>`, and items inside closed or user-agent
shadow roots say so on their line. `SOURCE` is markup-first:

```
<p>
teenagers are just
<em>really</em>
dumb in general
</p>
```

Every element opens and closes on its own line unless it fits on one.
Script and style bodies are summarised by size instead of printed, since a
page can carry hundreds of kilobytes of code and none of it is markup. It
reads the live DOM, so it shows the page after its scripts have run — the
same page the other three views describe.

### Web components are part of the page

All four views descend into shadow roots, following the tree the browser
actually renders: an element with a shadow root renders that tree instead of
its own children, and a `<slot>` renders whatever the light DOM assigned to
it. Stopping at `childNodes` stops dead at every web component.

That is not a corner case. On the Bandcamp album page above, `<page-footer>`
is a custom element, and inside its shadow root are the whole page footer
*and* a cookie consent dialog — "We care about your privacy", `Accept all`,
`Accept necessary only` — covering the page with a fixed, 72%-opaque backdrop
on a fresh profile. None of the four views showed a word of it. The reader
could not read the dialog, could not dismiss it, and could not see why a real
click kept being refused.

Now `## We care about your privacy` and `[*Accept all]` are in all four
views, `Enter` dismisses the dialog, and `m` reaches the play button behind
it. `SOURCE` marks boundaries as `#open-shadow-root`, `#closed-shadow-root`
or `#user-agent-shadow-root`. Chromium supplies actual browser-owned markup;
Firefox supplies explicit `<native-control>` descriptors where its internal
nodes cannot safely cross the privilege boundary.

`SOURCE` is not indented, deliberately. Leading spaces shift every line
sideways, and a reader who cannot see the shape of the indentation pays the
whole cost of it — `Home` lands on whitespace, a braille display spends
cells on blanks — for none of the benefit. The tags say what the
indentation would have said.

Links can be followed from any view, `SOURCE` included: `l` finds the next
`<a>` and `Enter` follows it.

### Switching views keeps your place

Position is matched by **element**, not by line number and not by text. The
four views have completely different line counts — a Bandcamp album page is
135 lines of accessibility tree and 1500 lines of markup — so a line number
means nothing across a switch, and the text does not carry either: the play
button that reads `[*Play Weird Fish]` in the accessibility tree is
`<a aria-label=Play Weird Fish>` paired with its AX line in `INSPECT`, while
`SOURCE` shows `<a role="button" aria-label="Play Weird Fish">` and its
`<div class="playbutton">` child on separate lines.

Every view already knows which element each of its lines came from, because
that is how a line is activated. So switching asks the view you are leaving
which element you are on, and the view you are entering which of its lines
that element produced. Standing on the play button in any view and cycling
all the way round lands you back on the play button.

Two cases need more than that, and the status line says `nearest place`
rather than leaving you to work out why you are somewhere else:

- **Prose has no element of its own.** It is a text node, and the views
  number elements. The nearest element above you is the anchor, and your own
  line is then found again by its text, searched *down from where that
  element landed* — so repeated text does not throw you across the page.
- **The `AX` view keeps a reference to every element it read**, on both
  engines, because we compute that tree ourselves. So all four views match
  exactly: a line knows which node it came from, and moving between views is
  a question about elements rather than a search for text that looks
  similar. The list of nodes is published only once a walk has finished: a
  page with media controls asks for a second, privileged pass, and on a frame
  that pass can be refused, so a half-built list must never replace the
  complete one the items were numbered against.

An element that simply is not in the view you are entering — `PAGE` lists
only what is visible — puts you on the nearest line above where it would
have been, which is a much smaller move than landing wherever its text first
matched.

### Diagnostic layout order

The four views describe the same document in different vocabularies. They do
not change its document order, and sometimes CSS puts the thing a reader needs
somewhere the DOM does not. Three command-only actions re-linearize the
current view instead: `layout-container` reorders coherent groups inside the
flex, grid, table and CSS-column containers that place them, `layout-rectangle`
orders every block by its rendered row and inline position, and
`layout-default` restores ordinary order and the zero-geometry snapshot path.

They are reached through the command line (`:`) rather than a key or the
backslash cycle. A layout action captures the element under the cursor, changes
the core's order, rebuilds the current view, and restores that element rather
than its old line number. The order lives on the core, so `r`, a live rebuild,
and a switch between AX, PAGE, INSPECT and SOURCE all keep it. The contract and
its fallbacks are in `docs/layout-order-contract.md`.

## Finding text

`/` searches forward, `?` backward. The cursor lands on the matching text
itself, not merely on the line holding it, so a braille display or screen
reader reads from the match.

Case follows what you type: an all-lowercase search ignores case, one with a
capital in it does not — so `braille` finds the heading and `Braille` finds
the name. Searches wrap, and say so when they do.

There is no `n` for the next match: `n` is non-link text in the JAWS
vocabulary this reader uses, and taking a jump key away to save two
keystrokes is a poor trade. `Ctrl+G` repeats the search, which is Firefox's
key for it, and `/` or `?` with nothing typed repeats the last search in that
direction — which is how you reverse one.

## An address bar that is not an address bar

Every graphical browser's address bar takes an address when it is given one
and searches when it is not, and the second half is most of what it is used
for. This one used to do only the first half: anything without a scheme had
`https://` put in front of it, so three words became `https://three words` and
a name that does not resolve. That is not a degraded address bar, it is a
broken one.

`address.js` is the guess a browser makes, and it is made from the text alone
— no DNS lookup, nothing asked of the network first, because the reader is
waiting on the keystroke and a browser does not ask either:

| What was typed | Where it goes | Why |
| -------------- | ------------- | --- |
| `https://a.test/`, `about:blank`, `file:///tmp/x` | as typed | it already says |
| `wikipedia.org`, `example.com:8443/x` | `https://` | a dotted host, and this is the web now |
| `localhost:8080`, `127.0.0.1`, `printer.local`, `192.168.1.5` | `http://` | none of these normally has a certificate |
| `myhost:3000` | `http://` | a host and a port and no dot is a development server, not a scheme called `myhost` |
| `braille dots`, `braille` | the search engine | no host in it |

The dotless-host-and-port rule is the one that needs care: written as "a name,
a colon and digits" it also matches `example.com:8443`, which would send every
explicit port over plaintext. The dot is excluded from that pattern so a
dotted host falls through to the https rule instead.

A search says it was a search — *Searching for "braille dots"…* — since a
reader who mistyped a host name is otherwise handed a results page with no
account of how they got there.

**Which engine is a preference, not a discovery.** A browser asks its own
settings; neither CDP nor BiDi will tell us what the reader chose there, and
reading it out of the profile is the thing this project does not do. So it is
said on the command line — `--search`, or `TAWB_SEARCH` — with `%s` for where
the words go, and DuckDuckGo when nobody has said anything.

The command line is read the same way, so `tawb wikipedia.org` is an address.

`edb_server.js` had its own copy of these rules and now defers to this one.
What it does with the answer still differs, deliberately: the terminal
searches, and edbrowse offers a link to the search instead, because a page is
somewhere a reader can leave and come back to and a redirect they did not ask
for is one they cannot undo.

## Keys

The named terminal keys are not assumed to have one universal escape
sequence. At startup TAWB asks the current terminal's terminfo entry through
`tput` for PageUp, PageDown, arrows, Alt+Left, Alt+Right, Home and End, and
keeps the common xterm-compatible sequences as fallbacks. `$TERM` therefore
needs to describe the terminal accurately; a missing `tput` or terminfo entry
does not prevent TAWB from starting.

Press `Alt+?` to open the keyboard wizard while reading, or open it without
starting a browser:

```
npm start -- --keyboard
```

The wizard uses a temporary terminal screen, so leaving it restores exactly
what was underneath rather than dropping into an empty window. It lists every
browse-mode and editing action with its bindings, grouped into sections by the
reader's task. The section order is a display table in
`src/wizard_order.js`, kept apart from the order in `keys.js`, which decides
which action wins a shared key; an action the table does not name falls into a
trailing Other section rather than vanishing.

Press `/` to filter. Every term must appear in the row, so a label, an action
id, a Lynx function name and the current bindings are all searchable; a key
the reader remembers is enough. Sections with no matching row lose their
heading, while Restore default bindings and Exit keyboard wizard stay pinned
at the bottom. While filtering, `Backspace` erases and `Ctrl+U` clears; press
`Enter` or `Esc` to keep the filter and browse its results. Outside that input
mode the configured movement keys work, including `j` and `k`, along with the
arrow, page, Home and End fallbacks. Press `Enter` to replace an action's
binding, or `Alt+A` to add another; `Backspace` during replacement leaves the
action unbound, and `Esc` leaves. A rebind clears the filter and keeps that
action selected, so the row cannot disappear under the reader because its new
binding no longer matches.

Press `:` while reading to open a command line over the same action list.
Type the name the wizard shows for the action, press `Tab` to complete a
prefix, and press `Enter` to run it. A name may be an action label or, in the
Lynx interface, the function name the wizard leads the row with. This is the
escape hatch for an action whose key was unbound or belongs to another
keyboard. `Esc` cancels. Actions that only exist while editing are named but
report that they are unavailable outside a field.

Browsing and editing are two keyboards on the same keys, and the wizard treats
the two keyboards separately. An action prefixed `edit-` is reachable only
while a field is being edited. Every other action is reachable only while a
page is being read, except for the list keyboard, whose one command is
reachable only while one of the browser's own lists is open. The four
movements a field shares with a line — start of line, end of line, previous
character, next character — belong to both keyboards. A key already held on the
other keyboard is therefore not a clash: the wizard binds it without a
question, and the other action keeps it. `Ctrl+D` files a bookmark while
reading and deletes a character while typing; `Alt+D` downloads the link under
the cursor while reading, deletes the next word while typing, and removes the
selected bookmark while the bookmarks list is open, for exactly this reason.

While a binding or confirmation answer is being read, the terminal cursor moves
from the selected row to that prompt, marking where the next key will take
effect.

Choose `Exit keyboard wizard` at the bottom to leave. The wizard then accepts
only `y` or `n` at its save prompt and ignores every other key. Saved bindings
are written atomically to `$XDG_CONFIG_HOME/tawb/keys.json`, or
`~/.config/tawb/keys.json` when `XDG_CONFIG_HOME` is unset. Standard
keys such as `PageDown` are stored by name and resolved through terminfo on
each machine; an unusual sequence recorded by the wizard is retained exactly.

### Moving

| Key            | Action                                                       |
| -------------- | ------------------------------------------------------------ |
| `j` / `k`, `↓` / `↑` | Next / previous line (down at the end asks for more)   |
| `→` / `←`      | Next / previous character, carrying on to the next line       |
| `PgDn` / `PgUp`| Next / previous screen                                        |
| `g` / `G`      | Top / bottom of the page                                      |
| `Home` / `End` | Start / end of the current line                               |

### Jumping (the JAWS vocabulary; uppercase goes backwards except `L`, which toggles live updates)

| Key   | Jumps to                                                          |
| ----- | ----------------------------------------------------------------- |
| `h`   | Heading                                                           |
| `l`   | Link (JAWS uses `k`, which is taken by line movement here)         |
| `f`   | Form field                                                        |
| `b`   | Button                                                            |
| `n`   | Non-link text                                                     |
| `p`   | Paragraph                                                         |

`Tab` and `Shift+Tab` move between all three kinds of control at once — the
next link, button or form field, whichever comes first — which is what they do
in a graphical browser. The single-letter jumps stay, because knowing that the
next thing is a *button* is worth a key of its own; `Tab` is for when it does
not matter which it is.

`Tab` is the same byte as `Ctrl+I`, and is bound and displayed as `Tab`.
`Shift+Tab` has no single sequence every terminal agrees on, so terminfo's
back-tab (`kcbt`) is asked for first and `\e[Z` is the fallback.

### Webpage keyboard mode

`Alt+K` switches to a separate keyboard whose input goes through the browser's
trusted input pipeline. Browse commands are not interpreted there: `Space`,
letters, arrows, page keys, `Escape`, and control or Alt combinations belong
to the site. The exceptions are the configurable webpage-keyboard toggle and
its default one-byte `Ctrl+\\` alternative; either returns to reading. Exit
does not wait behind a snapshot: it marks the buffer dirty and the ordinary
live-update path rescans after input becomes idle. A short repeat guard keeps
a second toggle queued by key repeat from immediately re-entering the mode.
This gives keyboard-driven players and applications their own shortcuts
without taking any keys away from browse mode. It also provides a
way to scroll a visual feed upward again when scrolling down hid its controls.
For example, Instagram Reels uses `Space` for play/pause and `m` for
mute/unmute.

### Filtered Reader view

`Alt+R` serializes the current document's doctype and `outerHTML`, writes it to
the command configured by `--reader-command`, and expects HTML on stdout. The
rdrview invocation is `rdrview -H -u {url}`: stdin remains the browser's live,
authenticated DOM, and `-u` only supplies the base used to resolve relative
links. The command string is split with the settings parser and passed directly
to the process API; no shell interprets either the command or page metadata.

Returned markup is parsed with `DOMParser` and never attached to the live
document. Scripts and event handlers therefore remain inert. The detached walk
produces PAGE-shaped blocks, with synthetic links navigating directly to their
resolved addresses. Other controls are text because they have no live element
to operate. `Core` caches these blocks by tab: switching tabs preserves the
filtered view, while Alt+R, navigation, or activation removes it. A rescan runs
the filter again against the current DOM.

### Everything else

| Key      | Action                                                          |
| -------- | --------------------------------------------------------------- |
| `Enter`  | Activate the link, button or field on this line                  |
| `/` / `?`| Find text forward / backward (empty repeats the last search)     |
| `Ctrl+G` | Find the same text again                                        |
| `m`      | Send a real click — trusted, carries user activation             |
| `Ctrl+L` | Address bar — an address, or words to search for (`Esc` cancels)  |
| `Alt+-` / `Alt++` | Back / forward in this tab's page history              |
| `Alt+?`  | Open the keyboard binding wizard                               |
| `:`      | Run any keyboard-wizard action by name                         |
| `Alt+K` / `Ctrl+\\` | Toggle webpage keyboard mode (other keys go to the page) |
| `\`      | Cycle view: AX → PAGE → INSPECT → SOURCE                         |
| `Ctrl+T` | Open and follow a new tab                                        |
| `Ctrl+O` | Bookmarks                                                        |
| `Ctrl+D` | Bookmark this page                                              |
| `Alt+H`  | History                                                          |
| `Alt+J`  | Downloads                                                        |
| `>` / `<`| Next / previous tab                                              |
| `Shift+F4`| Close this tab (never the last one)                              |
| `c` / `C`| Jump to the next / previous area that changed                    |
| `r`      | Rescan the current view without reloading the page                |
| `F5`     | Reload the page in the browser                                   |
| `Alt+R`  | Filter through the configured text reader, or leave it           |
| `L`      | Turn live updating on or off                                     |
| `=`      | Say where you are (line, column, what kind of thing it is)       |
| `q`      | Quit                                                             |

There is no `>` marker on the focused line: the terminal cursor is already
sitting there, and printing a marker would only shift every line sideways.

## The Lynx compatibility interface

`--front-end=lynx` is a presentation and interaction profile over the same
browser, `Core`, and activation paths. It does not launch Lynx for browsing and
does not give Lynx's network, cookie, proxy, or command settings to the page.
The boundary is deliberate: Lynx supplies keyboard policy; Chrome or Firefox
continues to supply the modern web platform.

`src/lynx_config.js` obtains the effective maps by spawning the selected binary
without a shell:

```
lynx -dump LYNXKEYMAP:
lynx -dump LYNXEDITMAP:
lynx -show_cfg
```

The C locale keeps function identifiers stable. Asking Lynx itself means its
compiled defaults, `LYNX_CFG`, include processing, `.lynxrc`, vi/Emacs keys,
and line-editor selection have already been resolved. `-show_cfg` and `.lynxrc`
provide only the interaction preferences TAWB needs: numbering mode, marker
side, text-field activation, and `SHOW_CURSOR`. Function names are translated
to TAWB semantic action ids. Unknown or unsafe functions are retained as an
unsupported list for keyboard help; they are never executed.
A failed or absent binary selects `src/interfaces.js`'s built-in Lynx defaults,
and writes nothing, so a later run imports for real once Lynx is present.

This runs on the first Lynx run and on `--lynx-reimport`, not on every start.
The first run writes what it found into `keys-lynx.json` and the persistent
preferences into `settings.lynx.json`; later runs read those and never spawn
Lynx. A first run keeps preferences already saved in TAWB, while a reimport
overwrites them along with the keymap, which is what asking for one means.

`Keymap` takes the imported bindings as its reset baseline before it writes
`keys-lynx.json`. That file is keyed by Lynx function name — `LIST`,
`NEXT_LINK`, `FASTFORW_LINK`, `DOWN_LINK` — with the extensions TAWB adds under
a `TAWB_` prefix, so one Lynx function is always one entry and the file, the
imported map and the keyboard screen all use the same vocabulary.
`src/lynx_keymap.js` owns the translation, reads a version-1 file (keyed by
TAWB action id) in memory, and writes version 2. The ordinary interface
continues to read the original version-1 `keys.json`; its path, schema,
defaults, and interpretation did not change. Any future schema change must load
and convert version 1 in memory before writing a newer version, so merely
upgrading TAWB can never require a user migration.

`src/lynx_display.js` creates display copies of Core blocks. It renders classic
form markers and adds link/form numbers as metadata. `src/layout.js` reserves
terminal cells for those markers but does not insert them into block or line
text. Search offsets, live comparisons, place restoration, and browser element
identity therefore remain independent of numbering. `renderRow()` is the only
place that adds reverse-video or bold ANSI attributes, keeping escape bytes out
of searchable text and caret arithmetic. Movement repaints the old and new
wrapped active regions when highlighting changes.

Lynx hides the cursor at the bottom-right unless `SHOW_CURSOR` is on, where
its own documentation recommends the setting for speech and braille. TAWB's
Lynx profile follows the imported value in browse mode: off leaves the cursor
off the page, on parks it on the reader's line the way the ordinary interface
always does. Prompts, choosers, lists, and dialogs keep the cursor where their
own code put it, as Lynx does.

### Printing and saving

`p` opens Lynx's Printing Options screen. The screen is fixed and drawn by
`src/lynx_print_screen.js`, not by the page list, so it owns the terminal while
it is open. TAWB offers one standard print option: Save to a local file. The
filename prompt reuses the file-input path completion, accepts a new file,
checks the directory, and asks before overwriting an existing one.

The saved text is the current buffer, not a new browser fetch: every line is
written with the same margin, marker, and suffix the Lynx display uses, so a
source view saves source and a numbered presentation keeps its numbers. Lynx's
mail, print-to-screen, and printer choices are deliberately absent; each would
mean handing the document to another program or another screen.

`src/lynx_settings.js` owns `$XDG_CONFIG_HOME/tawb/settings.lynx.json`. Its
versioned document requires every preference below a `lynx` key; misplaced,
unknown, or malformed values are errors. `keymapForOptions()` opens it only for
the Lynx interface and overlays it on imported Lynx preferences. Writes use a
0600 temporary file and rename. `src/lynx_options.js` holds Lynx's
single-screen Options menu: the rows, the columns and the words are Lynx's own,
taken from the screen a real Lynx prints. `SCREEN_ROWS` is one entry per row,
and a row with `fields` carries one or more options as
`[letter, valueColumn, prefix]`, so several options share a line and each keeps
its own column. `screenLines()` fills in the values and
`optionPosition()` says where each one landed.

`openOptions()` puts the screen up in `state.mode === 'options'`, which owns the
whole terminal: `drawOptionsScreen()` writes the rows itself rather than going
through the page list, `placeOptionsCursor()` puts the terminal cursor on the
Command prompt or beside the value being chosen, and no hint row is drawn. It
changes only options TAWB implements, while browser-owned entries remain
visible and read-only rather than being migrated to global browser settings.
Choosing an option enters a second keyboard layer — `state.options.choosing` —
which mirrors Lynx's `boolean_choice`: any key moves a boolean, the arrows walk a
list, RETURN accepts and `q` or Ctrl-C restores the old value.

`test/lynx_tty.js` drives a real Lynx in a tmux pane;
`test/lynx_options_real.test.js` records what it does, and
`test/lynx_options_compare.test.js` presses the same keys at both programs and
compares the screen row for row, the cursor, the words and the saved settings.
`docs/lynx-parity.md` is the map of the two keymap stacks, the cursor rules, the
screen layouts, and the differences that remain.

Lynx's link movements are kept as separate actions rather than folded into
one: NEXT_LINK and PREV_LINK walk the links and fields on the row the reader
is standing on before another row, DOWN_LINK and UP_LINK move a row at a time,
and FASTFORW_LINK and FASTBACKW_LINK stop only on links and buttons. The
distinction is visible wherever a reflowed paragraph or table row puts several
items on one display row, and `findQuickNav()` takes a column as it crosses
rows, as Lynx does. DOWN_HALF and UP_HALF are a step of half the viewport.

The other Lynx pairs that were once one action are separate too: `confirm-quit`
asks before quitting where `abort` does not, `link-address` edits the address of
the link under the cursor where `location-edit` edits the document's, and
`context-help` describes the control under the cursor where `help` opens the
help page. `askYesNo()` takes a default answer, so Enter accepts Lynx's own
`(y)` prompt.

`VLINKS` (`V`) and `HISTORY` (`Backspace`, `Ctrl+H`) are session lists rather
than the browser's own. `noteVisitedLink()` records a followed link once and at
the top, `notePageVisit()` records each page read, and both are capped at 200
entries. The browser-wide history and downloads lists remain the ordinary
interface's, so `history` is a default-only action.

The Lynx interface's own extensions — cycling views, the webpage keyboard,
clicking and hovering, returning to a browser question — live on control keys
Lynx never binds (`^O`, `^\`, `^Y`, `^]`, `^_`), not on Alt. Tabs are offered
but unbound, because no Lynx-free key is worth spending on them. An open popup
closes on q, Left or Escape whatever Escape is bound to, and the terminal's own
interrupt leaves every mode.

Number entry snapshots references to the numbered block objects rather than
indexes. `^` and `$` scan display spans as well as ordinary lines, so the first
or last control in a reflowed paragraph retains the column of its exact browser
block. If a live rebuild replaces the page before entry completes, the old
object is no longer present and the command reports no such link; it cannot
activate whichever unrelated block inherited that index. Links continue
through `activateCurrent`. Numbered form controls and the `g` suffix only move
the terminal selection.

Every list has an explicit filter input. `j` and `k` remain movement until
`/` opens the input; while it owns the keyboard, printable characters are
filter text whatever the page keyboard binds them to. List commands therefore
live on the navigation keys and Alt chords: `Alt+D` removes a bookmark, and
`Esc` closes the list. `Backspace` erases, `Ctrl+U` clears, and `Enter` or
`Escape` keeps the narrowed rows and returns to movement. Selection follows
the row's stable key, so narrowing the filter keeps the reader on the same
entry; removal names the entry's position in the filtered list, so the cursor
stays on the entry that takes its place, or on the one before it when the last
entry was removed.

The same list state and filter handler serve the library, chooser, internal
lists and wizard; see `src/list_screen.js` and `docs/screen-contract.md`.

The reference, information, and Lynx help commands reuse the internal-list
buffer while holding live rebuilds. Help is a read-only internal page, while
`k`/`K` retain the configurable keymap wizard. `m`/`M` loads the same initial
address used for the session rather than mistaking the top of the current page
for Lynx's main screen. Bookmark entries retain the browser's opaque bookmark
identity, so `Alt+D` removes the selected entry through Chrome's bookmarks API
or Firefox Places rather than deleting an arbitrary bookmark with the same
URL. `x`/`X` passes the protocols' native `ignoreCache` flag to reload rather
than emulating a cache clear, and `z`/`Z` shares Escape's interrupt path while
an address navigation owns the keyboard. `Ctrl+T` controls TAWB's own private
NDJSON trace rather than Lynx's parser trace, and `;` shows its last 500 lines
as a read-only internal page. Reference entries likewise retain
original block objects and activate
through the page after the list closes. This preserves
fragment handling, authentication, focus observation, and history instead of
turning every reference into a fresh address-bar navigation.

An ignored upstream checkout at `./lynx` is used to check behavior against Lynx
2.9.3a. The initial display and configuration work was verified at commit
`29d5a703b02a2c137c8c03949ccfec74d6c17b8a`, particularly `LYKeymap.c`,
`LYEditmap.c`, `LYrcFile.c`, `LYShowInfo.c`, `LYList.c`, `LYGetFile.c`, and the
numbering and highlight paths in `GridText.c` and `LYUtils.c`.

## How lines are written

One item per line, so positions stay predictable:

```
## History              a heading, at its nesting depth
{Louis Braille}         a link
[*Search]               a button
[Search Wikipedia: dots]a field, with its current value
(image) Wikipedia logo  an image, by its alt text
Braille was based on…   ordinary text
[*Account, collapsed]   a control that opens something, closed
[*Account, expanded]    the same control, with its menu now on the page
```

A control only says `collapsed` or `expanded` if the page says so, through
`aria-expanded`. Most controls say nothing, and nothing is what they get: a
plain button is not a closed anything. The distinction is the difference
between "press this to see the menu" and "the menu is already here, further
down" — which, with no screen to glance at, is otherwise invisible.

AX and `INSPECT` know this. `PAGE` and `SOURCE` are DOM walks with no notion
of a control's accessibility state. It is also one of the two reasons
we compute that tree ourselves rather than asking Playwright for it:
`ariaSnapshot` marks a control that is open and has no way to say that one is
closed, so it can report `expanded` and never `collapsed`.

Separator punctuation (`|`, `,`) is folded onto the end of the preceding
link rather than taking a line of its own, since a lone `|` says nothing.

One item per line applies to items, not to words. A bold or italic word is
a node of its own in the accessibility tree, so `teenagers are just
<em>really</em> dumb` would otherwise become three lines — and a one-word
line reads as a heading or a link when you are arrowing through, a
structural break that is not in the page. Runs of prose are joined back
into one line. In the default interface links remain separate, so their
position stays predictable. The Lynx interface additionally retains the
nearest HTML block-container identity during extraction and uses it to reflow
inline links with that prose. Character spans still resolve every displayed
link to its original browser-backed block, while a paragraph, list-item, or
cell boundary ends the run. `[INSPECT]` keeps AX's item boundaries so each
semantic line stays paired with its producer, and `[SOURCE]` shows the
emphasis itself.

A line longer than the terminal wraps, and each wrapped row is navigable in
its own right — so several rows in a row of plain prose are wrapping, while
a lone short word between full ones is not.

Text fields, the address bar and the find prompt accept the usual readline
editing keys: `Ctrl+A`/`Ctrl+E` for the ends, `Ctrl+B`/`Ctrl+F` by character,
`Alt+B`/`Alt+F` by word, `Ctrl+H` or Backspace and `Ctrl+D` or Delete,
`Ctrl+W`/`Alt+D` to delete a word, and `Ctrl+U`/`Ctrl+K` to delete to the start
or end. Arrow, Home and End keys continue to work as well. All of these
bindings appear in the keyboard wizard and can be replaced or extended there.

Embedded frames are rendered inline, where they sit in the parent page —
neither the accessibility tree nor a DOM walk descends into them on its own,
so an embedded video or comment thread would otherwise simply be missing.

## Feeds do not have a bottom

A feed has a scroll position instead. On Reddit, a search results page, a
long comment thread, the posts below the fold are not in the document at all
until something scrolls towards them — and this reader never scrolls, since
it reads the document rather than the window onto it. So the last line of
the list is not necessarily the end of the page, and from where you are
sitting the two look identical.

**Pressing down at the last line asks for the rest.** The page is scrolled to
its bottom, given a moment for whatever that sets off, and rebuilt; the new
lines appear below you and you move onto the first of them. The status line
says how many arrived, or `End of page.` if nothing did.

Nothing is rebuilt when nothing arrives — the scroll is put back as it was.
That matters more than it sounds: scrolled to the bottom, a Wikipedia article
collapses its table of contents and the page loses a couple of hundred lines
you had a moment ago.

## Tabs and windows

Page history remembers the line, column and scroll position where each entry
was left. Returning with Back or Forward resumes there instead of starting at
the top of the restored page.

A link with `target="_blank"` opens a tab and the browser moves to it. **So do
we** — the browser has already gone there and you should be where the browser
is. The status line says so: *"Followed a new tab — tab 3 of 3: Page B"*.

A tab that opens *behind* is announced and left alone, because nothing moves
you without saying so. `Ctrl+T` opens a new blank tab and follows it. `>` and
`<` step through everything open, wrapping at either end. Each tab keeps the
line, column and scroll position it was left at; switching back resumes there.
A tab that navigated while it was in the background is a different document,
so it starts at the top instead of restoring a stale line number.

Tabs in separate windows are in that same list. Neither browser's protocol
says which window a tab belongs to, and for reading purposes a window is just
somewhere else a tab can be.

If the tab you are reading closes — the page closes itself, or you close it in
the browser — you are moved to one that still exists rather than left holding
a buffer full of lines that refer to nothing.

**`Shift+F4` closes the tab you are on** and moves you to the next one, so
closing repeatedly walks forward through what is open rather than doubling
back. The last tab is never closed: a reader with no tab has no page, no
buffer and nowhere to be moved to, so the key says so and does nothing.
Quitting is `q`.

Function keys are the least standardised part of terminal input, so four
encodings of Shift+F4 are recognised: `\e[1;2S` (xterm, VTE, kitty,
alacritty, tmux), `\eO2S`, `\e[14;2~`, and `\e[26~` — the Linux console and
rxvt, which send a shifted function key as a higher-numbered one, so Shift+F4
arrives as F14. With `--log`, any escape sequence nothing claims is written
to the diagnostic log with its bytes, so a terminal speaking a fifth dialect
can be added by reading the log.

The input reader delimits complete terminal sequences before the keymap sees
them, so a sequence is never split into its bytes and mistaken for typing.
That includes Escape, Alt-prefixed keys, CSI and SS3 sequences, OSC, DCS, SOS,
PM and APC strings, and the payload bytes of an X10 mouse report. A prefix that
is also a key on its own — Escape, Alt+Escape, Alt+[, Alt+O or Alt+] — is
delivered after the same short timeout that tells Escape from Alt+letter.
Terminfo is not needed to recognise the shape of a sequence; it supplies the
names and terminal-specific byte sequences for the keys TAWB exposes. A key
the table does not name is still kept whole and can be bound as a raw sequence
by the keyboard wizard.

## The browser's own lists

Bookmarks, history and downloads are not pages, and neither protocol will
answer for them. CDP and BiDi describe documents; a record of where you have
been is not a document. Nothing here reads the profile either — the files those
records are kept in are the browser's private business, and a reader that
parsed them would be reimplementing the browser's own schema, version by
version, for data the browser will hand over if you ask it properly.

So each engine is asked the way that engine can be asked, and the two answers
look nothing alike.

### Chromium: its own pages, over CDP

Chrome has a page for each of the three, and they are ordinary tabs that CDP
can attach to and run script in. A background tab is opened on the page that
owns the list, the page's own API is called, and the tab is closed again.

All three are calls into an interface the browser implements in C++ for its own
UI. The page is how we reach it, and the page's own module — importable, since
we are on that page — is where the binding to it is published:

| List | What is called |
| ---- | -------------- |
| bookmarks | `chrome.bookmarks.getTree()` — the real extension API, which that WebUI is granted |
| history   | `queryHistory(term, max)` on the handler from `BrowserProxyImpl`, exported by `chrome://history/history.js` |
| downloads | `getDownloads()` on the handler from `browserProxyFactory`, exported by `chrome://downloads/downloads.js` |

Two of the three answer the caller. Downloads does not: it answers *into* the
page, and only with what has changed since the handler last spoke — ask a
second time and the reply is an empty insert, because the page already has
them. So the call is made and the list is read off the element that has been
accumulating it since the page loaded, which by then is every download there
is. That is the one place here that touches a page's own field rather than an
interface.

Folder names arrive already in the browser's own words, because the browser is
the one saying them. There is nothing here to relabel.

The tab used for this is **internal**: created in the background so the browser
does not move to it, kept out of `pages()`, never announced as a new tab, and
closed as soon as the answer is in hand. Its target is marked before the tab is
waited for, which is soon enough — a tab is announced only once it has been
wired up, and wiring it costs several round trips after the response that names
it. So the reader is never told a tab opened, and never finds one in the list
that was not theirs.

### Firefox: a privileged agent, installed at startup

Firefox has no equivalent page. Places lives in the parent process behind APIs
only privileged code may call, and the Library is a chrome window rather than a
document, so there is nothing for content to be pointed at.

While we legitimately hold the WebDriver session in chrome context at startup,
an agent is installed in the parent process. It calls `PlacesUtils` and
`Downloads`, the APIs the Library and downloads panel are themselves built on,
and answers TAWB over an ephemeral loopback-only raw TCP socket. The endpoint
is recorded beside Firefox's BiDi endpoint.

The socket uses Firefox's own DevTools transport: decimal byte length, colon,
then JSON. This is also the security boundary. A webpage can issue HTTP and
open WebSockets to loopback, but cannot open raw TCP; both start with a `GET` or
`POST` request line that the packet reader rejects before dispatch. Local
programs acting as the user need no secret. Requests are limited to the four
known operations and their arguments are bounded.

The listener belongs to the parent process and is anchored there, so it
survives the Marionette installer, BiDi sessions, brokers, and a TAWB process
leaving a browser under `--keep-browser`. No function, token, or property is
installed in content windows. An arbitrary Firefox reached with `--connect`
still has no agent, because the one opportunity to install privileged code was
its TAWB startup; a Firefox TAWB kept retains both the agent and its recorded
endpoint.

Firefox stores its own five folders under internal names — `toolbar`,
`unfiled` — and shows them under translated ones, so those four are relabelled
on the way out. A tag is stored as a bookmark too, under the tags root,
pointing at the page it tags; that subtree is skipped, because listing it shows
every tagged page once per tag, filed under folders the reader never made.

### What both answers become

Entries of one shape — title, url, when, and whatever else that kind has —
which `library.js` orders and writes on a line. History and downloads are
newest first, which is the only order a record of what happened has; bookmarks
keep the order they are filed in, because a bookmark's place in its folder is
something the reader chose.

One thing there is policy rather than shape. **A long address wraps and buries
the list**: one entry of a real history — a tracking link carrying a base64
payload — filled twelve of a twenty-two row screen. An address over a hundred
characters is cut back to its host and path and marked with an ellipsis, and a
title that is itself an address gets the same treatment, because a page that
never titled itself is titled by its address. Enter still goes to the address
the browser gave us; only the line is short.

The list itself is a buffer like any other: the same lines, cursor, wrapping
and repainting, so a braille display tracks a bookmark exactly as it tracks a
paragraph. What it borrows is the dropdown's *mode* rather than the page's.
Typing filters instead of jumping, because a reader looking for a page they saw
yesterday knows a word of its title and not its position, and every
space-separated word has to appear somewhere in the entry — `wiki braille`
finds the article without knowing which order they come in. The filter, the
selection rule and the movement are the shared list model rather than a copy
per screen; a row keeps its browser identity, and a row that disappears leaves
the selection on the nearest remaining position. Live rebuilds are held while
a list is open, for the same reason the dropdown holds them: a refresh would
replace the block list, and the block list is not the page's. The core is not
told where the reader is standing either, since block twelve of a list of
bookmarks is not block twelve of the tab, and a text patch aimed there would
land where they are not. Escape puts the reader back on the line, column and
screen they left, because closing a list is not a navigation and must not
read as one.

The library, the chooser, Lynx options and the keyboard wizard are screens on
the screen stack: the page is the base, and a raised screen owns the keyboard
until it leaves. The screen's own enter and leave still restore the page and
hold live rebuilds; the stack only decides which screen receives a key. The
wizard runs its own key loop inside its screen, and prompts and browser
dialogs stay input layers above the stack. The contract is in
`docs/screen-contract.md`.

### Filing one

Reading those lists and writing to them are the same road travelled twice.
`chrome.bookmarks.create` on a background `chrome://bookmarks` tab;
`PlacesUtils.bookmarks.insert` in the privileged agent, which now answers a
fourth question. Nothing goes near the file either browser keeps them in, for
the reason nothing else here does: that schema is the browser's business, and a
bookmark the browser does not know about is a note in a second program rather
than a bookmark.

Three things about it are policy rather than mechanism.

**The reader names it before it is filed, not after.** A graphical browser
saves on Ctrl+D and puts an editable bubble in front of you afterwards; Escape
there dismisses the bubble and keeps the bookmark. Here the name is asked for
first, with the page's title already in the buffer, so Enter is the same one
keystroke — and Escape files nothing, because Escape has meant "leave this
alone" on every other prompt in this program, including the browser's own
dialogs, and a reader who cannot reopen a bubble to undo it needs the key that
backs out to actually back out. A page that never titled itself is offered its
address, since a bookmark with no name is one nobody finds again.

**A page already filed is reported, not filed again.** Both browsers open an
editor rather than making a duplicate, so the reader is told the name it is
already under — which is usually the point, since a title they chose months ago
is not the one the page has now. On Chromium the whole tree is already in hand
from the folder lookup, so the question costs nothing; on Firefox it is
`PlacesUtils.bookmarks.fetch({ url })`.

**It says which folder.** New ones go where the browser's own star puts them —
"Other bookmarks", `unfiledGuid` on Firefox and the id `2` that has meant the
same thing in Chrome since before there was an extension API. An id is not a
promise, so it is looked for and the last top-level folder taken when it is
absent. Naming the folder back is the part a sighted user gets by glancing at
the sidebar.

One trap, met on the way: the Chromium half runs in the WebUI page, sent as its
own source, so a constant declared beside it in `library_chromium.js` is a name
the page has never heard of. The ReferenceError lands inside a `getTree`
callback where it settles no promise, and the caller waits out a thirty-second
protocol timeout instead of being told what happened. `readDownloads` already
declares its state table inside itself for the same reason.

### Ctrl+D belonged to something already

Browsers file a bookmark with Ctrl+D and readline deletes the character under
the cursor with it, and both are right. `keys.js` built one map from sequence
to action, so the two could not both have the key: whichever was listed second
would take it, silently, which is the thing that file exists to prevent — and
what it would have taken is `edit-delete`, a binding this program documents.

So `rebuild()` now builds a second map over the actions that mean something
inside a field, and `editAction` asks that one. The set is the `edit-` prefixed
actions plus the four browse movements editing shares on purpose — Home, End
and the two arrows do the same thing in a field as on a line, and rebinding
them once should still move both. Everything else is unchanged: the wizard
still assigns against the flat map, so taking Ctrl+D for a third action still
takes it from both.

## When something changes elsewhere

Pressing a button often updates a part of the page you are not looking at.
When that happens the status line says so — *"3 areas changed, press c to
jump"* — and `c` walks through them. Nothing moves you automatically.

## Where a click lands

`Enter` activates through the element's own default action, not by driving a
mouse at coordinates: a blind user has no viewport, and legitimate targets —
skip links, visually hidden controls — sit off-screen where a pointer could
never reach them.

But `element.click()` fires at that element, and a real click does not. A
mouse lands on the innermost element under the pointer and the event travels
*up* from there, so a handler bound below the labelled control hears a real
click and never heard ours. On a Bandcamp album page the control is

```
<a role="button" aria-label="Play Weird Fish"><div class="play_status"></div></a>
```

and the player listens on the inner `div`. Pressing `Enter` on the play
button did nothing at all, in both browsers, and the only way to play a
track was to use the old tag-summary view and activate the bare `<div>` there.

So the click is aimed the way a mouse would be: at the deepest descendant
covering the middle of the element. Events bubble from there back up through
the element itself, so a handler on either one hears it. The aim uses layout
boxes rather than `elementFromPoint`, which answers only for what is on
screen and would make an off-screen control unclickable again.

## A click the browser accepts as a person's

`Enter` activates through the DOM's own default action. That is the right
default for reading — it needs no viewport, and it reaches controls that are
off-screen, which is where skip links and visually hidden controls live —
but it cannot produce **user activation**. The browser knows perfectly well
that nobody touched anything, so everything gated on a real gesture refuses:
playing audio, going fullscreen, reading the clipboard, opening a window.
No amount of cleverness inside the page changes that, since the gate exists
precisely to tell the two apart.

**`m` sends a real click** — through the browser's own input pipeline, above
content, where the events are trusted and carry activation. Measured on a
Bandcamp play button: `mousedown`, `mouseup` and `click` all arrive with
`isTrusted: true` and `navigator.userActivation.isActive` true, on the inner
element the browser hit-tested to, and the track plays.

It is a separate key rather than a smarter `Enter` because it is a different
act with different costs. A real click goes to a *point on the screen*, so
the element has to be scrolled into view, and whatever is painted on top of
that point receives it. Both are checked first and reported rather than
discovered afterwards from whatever the click did instead:

```
Cannot click "Play Weird Fish": it is covered by <div.overlay-background>.
Enter activates it without a real click.
```

That was a cookie consent dialog dimming the whole page — a real click there
would have hit the modal, and saying so is more use than clicking the wrong
thing. Where the element sits is ours to choose, though, so it is placed four
ways (centre, top, bottom, nearest) and the first placement that leaves it
reachable is the one the click uses; a control under a sticky bar in the
middle of the window is often clear at the top of it.

Hit testing descends through shadow roots, because `elementFromPoint`
retargets to the shadow host — a custom element several hundred pixels away
would otherwise be reported as the thing in the way.

Both engines then perform the pointer actions themselves, over the same road
their keyboards take. Chromium asks the protocol where the element's box is
and dispatches a move, a press and a release there; Firefox names the target
by shared reference and lets the browser work the centre out. Either way the
events are the browser's own, so they are trusted and carry activation.

## Signing in

A site that answers 401 with a `WWW-Authenticate` header is not sending a
page. It is asking the browser to put up a dialog — drawn by browser chrome,
outside the document, and so outside everything a reader of the accessibility
tree can see. Before this existed, such an address simply never arrived.

Both engines let a client take that dialog over, and both are answered the
same way: with a username and a password, never with an `Authorization`
header. That distinction is the whole design. Basic would be a base64 of the
pair, but digest is a nonce, a client nonce, a request counter and two rounds
of hashing per request, with a stale nonce starting it again — RFC 7616 in
full. Handing the pair to the network stack means the engine performs the
scheme, so digest costs nothing here, and NTLM and Negotiate work wherever the
platform can do them at all.

The prompt is on the status line: who is asking on the hint line above it,
then a username, then a password, which is not echoed — a terminal keeps
scrollback. `Esc` cancels, and cancelling is not failing: the 401's own body
then loads, which is frequently a page saying what the realm is and how to get
an account.

Who is asking is the origin that raised the challenge, never the page being
read. A challenge can come from an image or a frame belonging to somewhere
else entirely, and being told to sign in to the site you can see while the
password goes elsewhere is the shape of every credential trick there is.

What you type answers this session and goes no further; nothing is written to
disk. A realm is remembered once, so a page with thirty protected images asks
once rather than thirty times. `https://user:password@host` typed into the
address bar is taken apart and used to answer the challenge instead of being
passed on — Chrome strips that form from subresources and Firefox interrupts
it with a confirmation of its own — which also keeps the password out of the
address the session then goes on holding.

Wrong passwords are counted here, because nothing stops the browser retrying
on its own: given one the server refuses, Chromium goes round about thirty
times before `ERR_TOO_MANY_RETRIES` and Firefox goes round for ever. Three
tries, and the challenge is cancelled.

Whatever is still unanswered when the session ends is cancelled on the way
out. The prompt belongs to us from the moment the interception is armed — the
browser stops drawing its own dialog and holds the request instead — so a
challenge left paused in a browser that outlives the reader is a tab loading
for ever with no dialog anybody could answer. It also costs the reader their
terminal back: detaching from a connection with requests paused on it is
itself a wait, measured at over twenty seconds. The same is true of a prompt
whose keyboard disappears, which declines for the same reason.

The engines pay very different prices for this. Firefox's intercept is
auth-only: no ordinary request is paused, so a page that is not asking for a
password pays nothing. Chromium has no such mode — asking for the events
pauses every matching request, and a pattern list that matches nothing gets
neither the events nor the dialog, only a load that fails with
`ERR_INVALID_AUTH_CREDENTIALS`. So everything is intercepted and continued
immediately, measured at 300ms against 250ms over a page of 101 requests. It
is armed per tab, as tabs are taken, because a browser can be shared with
another reader and their passwords are not ours to ask for.

## Reading the browser's own windows

Not everything a browser puts in front of a person is a page. Chrome's "Add
extension?" confirmation is a native dialog: no document, no frame, no target.
Nothing in CDP describes it — `Target.getTargets({filter:[{}]})` with every
type rather than the default subset, plus live `Target.targetCreated` across a
whole install, shows nothing appearing. That is not a rule about browser UI:
the omnibox popup turns up as `browser_ui:chrome://omnibox-popup.top-chrome/`.
That particular dialog is simply not WebUI.

It is, though, a dialog the browser already describes to assistive technology,
because a blind person pressing "Add to Chrome" has to be able to answer it
too. On Linux that description is AT-SPI, which is plain D-Bus method calls —
`GetChildren`, the `Name` property, `GetRoleName`, and `DoAction` to press
something. `src/dbus.js` is the client, hand-written like the other two
protocols here; `src/atspi.js` is what is asked of it.

Two things have to be true, and both are checked rather than assumed:

- **The browser must have been started with platform accessibility on.**
  `--force-renderer-accessibility` does it, and `basic` — the cheapest of its
  three values — is enough. Without it AT-SPI shows the application and the
  window frame and nothing inside either, because
  `AXPlatformNodeAuraLinux::CreateAtkObject()` refuses to build a node for
  anything that is not a top-level window unless `AXMode::kNativeAPIs` is set.
  Nothing else turns it on. Not the `ACCESSIBILITY_ENABLED` environment
  variable that `AtkUtilAuraLinux::ShouldEnableAccessibility()` reads; not
  setting `ScreenReaderEnabled` on `org.a11y.Status`; not registering as an
  AT-SPI event listener the way a screen reader does; not CDP's own
  `Accessibility.enable`, which is about a renderer and not about the browser.
  Chrome's remaining path is `DiscoverOrca()`, which scans `/proc` for an Orca
  process — not something to imitate.
- **There must be an accessibility bus.** A desktop has one, run by
  at-spi2-core, and it is used exactly as it is. A bare terminal — which is
  where this program is most at home, with the browser under Xvfb — has
  neither it nor the session bus it would live on, so one is provided:
  `org.a11y.Bus` is claimed *only if nobody owns it*, and what it hands out is
  the session bus itself, since an accessibility bus is an ordinary bus and
  the separate one a desktop runs is for isolation rather than for a different
  protocol. With no session bus at all, `dbus-daemon` is started for the
  browser and taken down with it. It is given a configuration written here
  rather than the machine's session config, because that config makes the
  desktop's services — portals, dconf, GVfs, a keyring — activatable, and
  D-Bus's `StartServiceByName` blocks until the service has started or failed.
  A browser that asks for a launcher which cannot come up on a terminal waits
  out the activation timeout before sending its first request. With no service
  directories the ask is refused immediately. A run can ask for that private
  bus even where a session bus does exist, with `TAWB_A11Y_BUS=private`, so a
  test never starts a desktop service that outlives it; the test suites set
  it. The socket path stays on the
  daemon's command line as well, because the browser registry proves a
  companion daemon is ours by finding it there before signalling it. The name
  is released when the reader ends.
  If `--keep-browser` leaves the browser alive, its private daemon and address
  are recorded with the browser instead: ending the daemon makes Chromium
  exit, and a later reader also needs that same address to inspect native
  windows. Browser cleanup and sweeping therefore take down the browser and
  its bus together. Verified against a browser with at-spi2-core's daemons not
  running at all,
  which registered with ours and described its windows through it.

  at-spi2-registryd is not needed either way: applications are found by asking
  the bus what is connected to it and asking each of those for its own tree,
  and identified by pid rather than by the registry's desktop listing.

The application is identified by its process, not by its name: the bus knows
the pid behind every connection, and a browser we started leads a process
group of its own, so `GetConnectionUnixProcessID` and that group name it
exactly. A desktop with three browsers open is the ordinary case, and reading
somebody else's dialog would be worse than reading none. A browser reached
with `--connect` has no pid of ours to match, so there the application name is
all there is to go on.

A dialog is a top-level of the application, beside the window rather than
inside it, which is why finding one is a single `GetChildren` and not a search.
Reading one drops the empty panels a views dialog nests — four of them, each
answering with the name of what it wraps — so what comes back is the few lines
the dialog actually says and the buttons it offers.

### Where each engine puts one

Chromium hangs its confirmation off the application, beside the window rather
than inside it. Firefox hangs its install doorhanger off the browser window.
So both places are watched — the application's children, and each window's —
which is one level of looking rather than a search of a tree with a whole
browser's chrome in it.

The two engines also differ on how accessibility gets turned on. Chromium
needs the startup flag and will describe nothing without it. Firefox turns it
on by itself as soon as a bus says it is wanted, so nothing is passed to it at
all — and that means Firefox's dialogs can be answered even in a browser
reached with `--connect`, which Chromium's cannot.

A dialog is more than lines and buttons where the engine offers more. Firefox's
doorhanger carries "Allow extension to run in private windows"; that arrives as
a check box, is shown as `[ ]` or `[x]`, and Enter on it ticks it and leaves the
question up, because it is part of the question rather than an answer to it.
Its state is read back from the browser afterwards rather than assumed.

### Answering one

A dialog is offered to the reader as a buffer of its own, the way the
browser's lists are: the lines it says, then the buttons it offers as lines to
move to and press. Enter presses the one under the cursor. That shape is
deliberate — a permission list is the reason the question is being asked, and
a yes/no on the status line would put the answer in front of the reader before
the question had been read.

Escape presses nothing at all. It used to press whichever button the dialog
had focused, on the grounds that this was the browser's own safe answer — and
on Chrome's extension prompt it is, since that focuses Cancel. Then the
save-password prompt arrived, which focuses **Save**: escaping would have
saved a password the reader was trying to walk away from. A key that means
"leave this alone" has to leave it alone, so the question stays open and
`Alt+Q` goes back to it, re-read rather than replayed in case the browser has
changed what it says.

A dialog's controls are written in the same vocabulary as a page's, because a
dialog is not a different kind of thing from a page and a reader who has
learned one should not have to learn the other: `[*Name]` is something you
press, `[Name: value]` holds a value, and a chooser's rows are the options of a
list box, so they read `[*name]` rather than as bare words with no sign that
they can be opened.

A chooser also leads with its controls — the name it is saving under, the rows
of its list, the two answers — and puts its prose after them. That is the one
dialog where the words are incidental: read first, they are the Places list,
the file-type filter and the whole Other Locations panel, which is a screenful
before the reader reaches anything they can use.

Which button a dialog has focused is still worth knowing, and it is still
read — it is why driving these dialogs with synthetic keystrokes is a bad
idea. Pressing Return at Chrome's install prompt with xdotool dismisses it and
installs nothing, which from the outside looks exactly like an install that
silently failed.

A dialog is read for what it is *about*, not only for what it says. Chrome's
"Save password?" holds the credential in two entries, so a reading that took
only names said "Username" twice and never said whose password was being
saved. Controls that hold a value are read through the Text interface, which
is also how the password arrives already masked — the browser masks it, and
what the reader hears is what is on the screen:

```
Save password?
Passwords are saved to Password Manager on this device.
Username: reader
Password: ••••••••••••••
Never
No thanks
Save
```

### The chooser a browser borrows

A file or folder chooser is the same thing again, with one difference that
matters: its buttons are not all answers. `Home`, `Up Path`, a breadcrumb and
`Create Folder` navigate, and the chooser stays open afterwards. So a press
that leaves the dialog up is not a refusal to be reported and walked away
from — the chooser is read again and keeps the keyboard, and only a press that
actually dismisses it returns the reader to the page.

A chooser also offers more than buttons, and what it offers is why the walk
is pruned rather than exhaustive. GTK's save dialog holds a listing of every
file in the directory — a row, then a cell per column, then whatever the cell
wraps — and the buttons that answer the dialog come *after* it. Walking the
inside of each cell spent the whole node budget on the listing and never
reached Save, which from the reader's side was a save dialog with no answers
on it and no way to name the file. So a named cell is read and not walked into,
an unnamed one is the row wrapper and is, and a table stops after a hundred
and fifty rows: a listing longer than that is one to type a path into.

- its **folder rows** are table cells whose first action is `activate`, so a
  row a reader stands on can be opened rather than merely described. Only the
  name column is offered; offering the size and date cells would put three
  lines in front of the reader for every one file.
- its **location field** is an `EditableText`. Activating it opens a line
  prompt of this program's own, initialized with the path the chooser already
  holds, and `Ctrl+L` empties it for a path typed from the root. Enter hands
  the text to the chooser and presses the field's own `activate`; the reader is
  told whether the chooser took it and stays where they are if it did not.
- its **`show_location` action** is offered as a line of its own, because GTK
  only reveals the location field once that action has been activated.

A field with no name of its own takes the name of a label beside it, which is
how GTK names the save dialog's `Name` box: a blank entry whose next sibling is
the word `Name:`.

The field has no name of its own — the filler around it is called
`Location Layer` — so the name of the nearest named ancestor is what the field
is called. A GTK path bar keeps several of these stacked and shows one, and
the hidden ones are neither focused nor showing, which is how they are left
out rather than put in front of the reader as blank lines.

#### Which chooser a browser raises

Firefox uses `GtkFileChooserNative`, and GTK delegates that to the desktop
portal whenever the session bus has one. Under Xvfb it must not: the portal
frontend takes the request (its `OpenFile` arrives with `directory=true` and
the current folder, which is visible in `dbus-monitor`), its GTK backend cannot
start on the browser's private display, and it answers "other error" without
ever drawing anything. GTK does not fall back after that answer. So the
launching profile manages `widget.use-xdg-desktop-portal.file-picker` and keeps
file and folder choosers in Firefox's own GTK process, where they are readable —
and that preference is specific to the file picker, so microphone, camera and
screen sharing still go through the portal.

Chromium is not the same case. This build contains only
`select_file_dialog_linux_portal.cc`: there is no GTK chooser to fall back to,
`GTK_USE_PORTAL=0` changes nothing, and the socket it opens is described by the
portal protocol rather than by AT-SPI. On a desktop whose portal backend can
start, the chooser is a separate application and is watched separately (below).
On a machine where it cannot, `chrome://settings/downloads` → `Change` produces
no chooser at all, and no amount of accessibility reading will find one.

### A chooser nobody drew: the portal this program answers

On a bus this program made there is no portal on it, and both browsers ask
`org.freedesktop.portal.FileChooser` rather than drawing a chooser. So the
name is claimed there and answered from the terminal. It is a frontend rather
than a backend: the callers only ever speak to
`org.freedesktop.portal.Desktop`, and no backend is consulted.

Three properties of the protocol are not this program's to choose:

- the request path is built by the *client*, as
  `/org/freedesktop/portal/desktop/request/<sender>/<handle_token>`, the sender
  having lost its leading colon and gained underscores for dots. The client
  subscribes to `Response` there *before* calling. A different path is a signal
  nobody is listening for, which from outside is a chooser that never appears;
- the call returns that path immediately and the answer arrives later as
  `Response(u, a{sv})` carrying `uris`, because a person choosing a file takes
  longer than a method call should;
- cancellation is response code 1. Escape has to send it, or the browser waits
  for ever;
- a request has exactly one answer. A client that sends `Close` while the
  reader is still choosing has already been answered with code 1, so the
  chosen path is dropped rather than sent as a second `Response` on the same
  path. Found with the Flatpak sandbox test described below, where the portal
  log showed a `portal.closed` and then a `portal.responded` carrying a path.

The name is claimed **while the bus is being made**, not when the reader is
ready, because Chromium asks the bus once at startup whether a portal exists
and never asks again — a name claimed after that answer leaves it with no file
dialog for the whole session. It also registers itself through
`org.freedesktop.host.portal.Registry`, and a portal that answers "unknown
method" there is one Chromium concludes is not there at all. Both were found by
watching a private bus rather than by reading the specification.

What is implemented is `FileChooser` and the request object it answers with. A
directory request becomes the folder prompt, a save becomes the file prompt
seeded from `current_name` and `current_folder`, and what goes back is a
`file://` URI — percent-encoded, because a name with a space in it is the
ordinary case and an unescaped space is a name the browser cannot open. The
browser does the write: cookies, proxy, filename rules and download history all
stay its business. Everything else on the portal answers "unknown method",
which is what a caller gets on a bus with no portal on it at all: Chromium
reads `org.freedesktop.portal.Settings` for the colour scheme, does not get it,
and falls back to the toolkit's own answer.

Verified end to end, both engines, with `TAWB_A11Y_BUS=private`: Firefox's
`Browse...` on `about:preferences#downloads` wrote
`browser.download.dir = "/tmp/tawb-dl-target"` into its profile, and Chromium's
`Change` on `chrome://settings/downloads` wrote
`download.default_directory = "/tmp/tawb-dl-chrome"`.

Two consequences worth stating. On such a bus Chromium has no `Settings`,
`NetworkMonitor`, `Inhibit` or `OpenURI`, and screen sharing, camera and
microphone through the portal are unavailable — which is why this is the
deterministic/headless mode and not the default. And a kept browser
(`--keep-browser`) loses its chooser with the reader that was answering it,
because the prompt is that reader's keyboard.

The live ticker runs on a clock rather than on the reader's keystrokes, so it
has to be told when a prompt holds the terminal. A rebuild under a prompt
repaints the page and moves the cursor to the reader's place on it, and because
the prompt's own words live on the status row they survive the repaint — the
visible result is a caret in the wrong place rather than anything obviously
rebuilt. That is what a save prompt looked like when it first worked in the
Crystal runtime: the words were right and the cursor was on line five of the
page. Any mode that has taken the keyboard for itself holds the ticker off, and
the pulse that arrived meanwhile is applied by the next tick after it closes.

### The status row and the message buffer

The row holds one string, `statusMsg`, and shows `linkTarget || statusMsg`: the
address of the link under the cursor, or a message, or nothing. Links are not
messages — they are what the cursor is standing on, and moving back
regenerates them.

The row is about **now**. A message is written there so the reader hears it the
moment it happens, and it is taken off by the next keystroke, before that
keystroke is handled — `beginKeystroke`, which is a boundary rather than a
general "input happened" hook, because a handler can note input more than once
while carrying out one key and a message written in the middle of that is the
answer to this keystroke. Without it, a message came back every time the cursor
left a link, because the row falls back to `statusMsg` on a line with nothing
to say — a line number from three keystrokes ago, offered as though it were
current.

Nothing is lost by clearing the row: everything written through `set_status` is
also kept, newest first, in `state.messages`, a hundred of them, and `M` opens
them as a list the way the address screens do. Enter and Escape both leave it,
because there is nothing behind a message to open. A page that repeats itself —
a live region saying the same thing every second — does not fill the buffer
with one sentence, because the newest entry is not duplicated.

The words a screen puts on the row about *itself* are not messages: a list's
`2 messages.` or `5 entries — /: filter.` is painted with `paint_row`,
which neither records it nor leaves it behind when the list closes. Prompt
hints are not written at all: the prompt itself writes the same row a line
later, so a hint would be replaced before it could be read.

### Choosing which portal answers

`--portal system` (the default, and `TAWB_PORTAL`) is the machine's own portal,
and it is left alone even when this program made the bus. `--portal tawb`
answers the file chooser here instead, on the terminal.

The two cannot coexist: both want `org.freedesktop.portal.Desktop`, and D-Bus
allows one owner. So `--portal tawb` puts the browser on a session bus this
program owns, which is the same thing `TAWB_A11Y_BUS=private` does — and with
it the browser loses the desktop portal's other services: `Settings`,
`Documents`, `OpenURI`, notifications, screen sharing, camera and microphone.
That is why it is opt-in rather than the default, and why a desktop reader who
is happy with the GTK chooser should leave it alone.

A machine with no portal at all is the one case where `system` and `tawb`
agree: there is nothing to leave alone, so the chooser is answered here.

**Flatpak.** The portal works for a Flatpak browser as it is, which is not what
was expected before it was tried. Verified against a real Flatpak sandbox,
org.mozilla.firefox's own, inside an Ubuntu container;
`containers/flatpak-portal/run.sh` reproduces the whole test from a machine
with no flatpak installed.

A Flatpak browser does not connect to the bus this program made. `flatpak run`
starts an `xdg-dbus-proxy` for the sandbox, and the sandboxed browser talks to
the proxy, at `/run/flatpak/bus`. The proxy connects to the bus named by
`DBUS_SESSION_BUS_ADDRESS` in `flatpak run`'s own environment. That environment
is the environment this program gives the browser process, so the bus the proxy
connects to is the bus this program made.

Every part of the FileChooser exchange crosses the proxy:
`org.freedesktop.host.portal.Registry.Register`, the `version` property,
`OpenFile`, `SaveFile`, the request path a client computed for itself,
cancellation as response code 1, `Close` sent by the client, and — the part
that was in doubt — the broadcast `Response` signal, which the proxy forwards
to a client that subscribed with an ordinary AddMatch rather than by becoming a
monitor. `org.freedesktop.portal.Desktop` does not appear in
org.mozilla.firefox's declared session bus policy and the exchange works
anyway, so flatpak allows the portal names itself rather than per application.

Flatpak makes a second proxy for the accessibility bus, at
`/run/flatpak/at-spi-bus`, and sets `AT_SPI_BUS_ADDRESS` in the sandbox to
point at that second proxy. Flatpak finds the accessibility bus by calling
`org.a11y.Bus.GetAddress` on the session bus, which this program answers, so
the second proxy also connects to the bus this program made. Calls cross that
second proxy *inward* as well: a reader outside the sandbox can call
`org.a11y.atspi.Accessible` at `/org/a11y/atspi/accessible/root` on the
sandboxed application's own connection, which is exactly how atspi.js reads a
browser. A sandboxed browser is therefore readable, not only askable.

`org.a11y.Bus.GetAddress` is refused for a sandboxed caller rather than
answered. The address is a socket path, and this program's path —
`/tmp/tawb-a11y-<pid>-<random>.sock` — does not exist inside the sandbox: a
caller that follows the specification connects to it and gets ENOENT, which it
reports as no accessibility bus at all. The path that would work is the proxy
flatpak put in the caller's `AT_SPI_BUS_ADDRESS`, and this program cannot name
it: the caller on the bus is the proxy, and the proxy's own mount namespace
does not contain the sandbox's `/run/flatpak` — measured, both halves. So a
sandboxed caller is told that in the error instead of being sent somewhere that
is not there. GTK and at-spi2 read `AT_SPI_BUS_ADDRESS` before they ask, so
nothing that works stops working. `flatpak run` asks the same question from
outside the sandbox and still gets the real address, which is the bus its proxy
then connects to.

**A chosen path, for a filesystem that is not ours.** The chooser answers with
a path, and a Flatpak browser's filesystem is its own: `/tmp/outside/x` here is
not `/tmp/outside/x` in the sandbox, and a browser handed that URI finds
nothing and reports nothing. The real portals answer this with the *document
portal*, a FUSE filesystem that re-exports one chosen file or directory at a
path the sandbox can see, and so does this program — with the real
`xdg-document-portal`, started on the bus this program made. See flatpak.js.
It is a separate binary from the file chooser frontend in the same package, so
starting it does not put a second chooser on the bus to compete with this one;
flatpak *recommends* xdg-desktop-portal, so an Ubuntu machine with flatpak on
it has the document portal already.

Three measurements shape how the export is done:

- `flatpak run` binds the document portal's mount into the sandbox **at
  launch**. A sandbox started before the portal was running has a dangling
  `/run/user/<uid>/doc` for its whole life, and starting the portal afterwards
  does not reach it. So the document portal is started with the portal name,
  before the browser, and only when the browser about to start is a Flatpak
  one — `openAccessibilityBus({ documents: true })`.
- The export is done by `flatpak document-export` and not by calling
  `org.freedesktop.portal.Documents` here, because every method that adds a
  document takes a file descriptor and Node cannot send one over a unix socket:
  there is no SCM_RIGHTS in `net`. The command does the descriptor passing and
  prints the exported path.
- A save exports the *parent directory* with write, and puts the name back on
  the end. Two reasons, either sufficient: `flatpak document-export --noexist`
  segfaults in flatpak 1.14.6, parsing an `AddFull` reply from an `AddNamed`
  call; and a download is written as `name.part` and renamed, which needs the
  directory rather than the name.

A file is exported read-only. A directory is exported with write and delete,
because a directory is chosen in order to put something in it. Every export is
`--transient`, so the grants go away when the document portal stops rather than
accumulating in the reader's document store — which is also why a kept browser
keeps the document portal running: the paths it was already given would
otherwise read as empty. An export that fails cancels the request instead of
answering with the raw path, because a browser told "here is your file" that
then cannot find one fails with nothing to see.

Verified in the real org.mozilla.firefox sandbox, against a file and a folder
under `/tmp/outside`, which flatpak grants that application nothing for: a
read-only file at `/run/user/0/doc/<id>/a file.txt` that the sandbox could open,
a writable folder, and a save target whose parent the sandbox could write. The
`.part`-then-rename sequence was run inside the sandbox and the result appeared
on the real host path.

**Starting one.** A Flatpak browser is used when no browser is installed the
ordinary way: `findFirefox` looks for `org.mozilla.firefox` and
`io.gitlab.librewolf-community` after the names on PATH, and
`findBrowserExecutable` for `org.chromium.Chromium` and `com.google.Chrome`.
PATH wins, because a browser installed the ordinary way is the reader's own and
is not inside a sandbox that has to be reasoned about. Ubuntu is why the
flatpak case exists at all: Ubuntu's own Firefox is a Snap and its Chromium is
Snap-only, so the reader who refused the Snap has the Flatpak one.

What a launch has to do differently:

- The launcher in `exports/bin` is found, not run. `flatpak run` has to be
  built by hand, because that is the only place the sandbox's environment and
  the directories it may see can be given — see `runCommand` in flatpak.js.
- The two bus addresses are **not** passed with `--env`. flatpak makes an
  `xdg-dbus-proxy` for the session bus and another for the accessibility bus,
  reads the session bus from its own environment, finds the accessibility bus
  by asking `org.a11y.Bus` on it — which this program answers — and sets the
  sandbox's own two addresses to its proxies. An `--env` naming this program's
  socket would replace a working proxy path with a path the sandbox cannot
  open. Everything else the browser has to be told does need `--env`: flatpak
  passes nothing else through. Measured both ways.
- The profile goes in `~/.var/app/<app id>/tawb/…`, which is the one directory
  that is the same path inside the sandbox and outside it. A profile anywhere
  else is refused before the launch, exactly as a Snap's is: pointed at a
  directory it may not write, the browser explains itself in a window on a
  virtual screen and the launcher waits out the whole timeout.
- The version is read from `<install>/app/<app id>/current/active/files/lib/…/
  platform.ini`. A Flatpak install has no `platform.ini` beside its launcher,
  and asking the launcher for `--version` would start a whole sandbox to read
  one string.
- Xvfb wraps `flatpak run` rather than the browser.
- The remote debugging port needs nothing special: a port opened inside the
  sandbox is reachable at `127.0.0.1` outside it, because a flatpak browser
  shares the network namespace. Measured.

And the thing that could have sunk it and did not: `applicationFor({ pid })`
finds a Flatpak browser unchanged. The bus reports the **proxy's** pid for a
sandboxed connection, not the browser's — but the proxy is in the process group
of the `flatpak run` this program started, and that function already matches on
the process group. Verified against the real browser: `launchFirefox` started
org.mozilla.firefox under Xvfb, its remote debugging port opened, the
automation flag was cleared through Marionette as usual, and the accessibility
bus had one application on it called `Firefox` — found by pid. Real Firefox also
asked the portal for `org.freedesktop.portal.Settings.ReadAll` and
`OpenURI.SchemeSupported` on the way up, and carried on when it got "unknown
method" for both.

Not verified: a real Flatpak Firefox's own `Browse...` going through the
chooser to a document-portal path. The exchange was verified with a real
sandbox and a real document portal, and the launch was verified with the real
browser, but the two have not been joined up by pressing the button.

`flatpak run` needs a *system* bus and refuses to start an application without
one. With `/run/dbus/system_bus_socket` absent, `flatpak run` fails with
"Could not connect: No such file or directory" and launches nothing at all. A
desktop always has a system bus. A container does not, which is why
`containers/flatpak-portal/run.sh` starts one. With no
`DBUS_SESSION_BUS_ADDRESS` in its environment `flatpak run` does start the
application, and the application gets no session bus, no portal and no
accessibility bus — which is the broken state this portal exists to prevent.

And on a bus this program made, a Flatpak browser still has no `Settings`,
`Documents`, `OpenURI` and no notifications, exactly as a browser that is not
sandboxed does not.

### A chooser the browser did not draw

A browser that delegated the chooser to a portal has drawn nothing: the chooser
belongs to `xdg-desktop-portal-gtk` (or gnome, or kde), a different
application on the same accessibility bus. A watch rooted at the browser can
never see it.

So a bounded watch of the whole desktop is armed instead, and only around an
action that can raise one: a button on an `about:` or `chrome:` page, or the
explicit Alt-click download. It is armed rather than polled forever, and it
takes an inventory first, so a chooser that was already open — somebody else's —
is not claimed. Ten seconds is the budget. Portal prompts and the browser's own
prompts share one terminal through a gate, so two questions cannot fight over
it.

A press is checked rather than trusted. The accessibility action answers "yes,
pressed" whether or not anything happened, so after pressing, the dialog is
looked for again: if it is still there, the reader is told the press did not
take rather than told their answer went in. That is not hypothetical.
Chromium discards input arriving within about half a second of a dialog
appearing — its protection against clickjacking — and discards it silently,
which is exactly what a test pressing the instant it hears will see, and what
a reader reading the question never will.

What else arrives this way, on Chromium: a site's permission request, with
all four of the browser's own answers ("Allow while visiting the site",
"Allow this time", "Never allow", "Close"), and a page's own `alert` box,
which is a modal that stops the page's script until somebody answers it —
before this, a page that had quietly stopped for no reason a reader could
discover. Firefox's page dialogs do not appear, because the WebDriver session
attached to it dismisses them before anything else sees them; its install
doorhanger is not dismissed that way, which is the one this feature is for.

One question at a time. The watch does not go looking for another while a
reader is answering one, a dialog is offered once rather than once per poll,
and one that goes away by itself — dismissed in the browser, or answered by
somebody else — is forgotten rather than pressed.

Finding one is a poll rather than an event: `GetChildren` on the application
every half second, which is a single round trip on a unix socket, and nothing
else is asked unless the answer changed. AT-SPI's event signals would be
cheaper still, but applications emit them only when the registry says
something is listening, and not depending on the registry daemon is worth more
than the round trip.

### Adding an extension, end to end

The reader goes to the Chrome Web Store and presses "Add to Chrome" — an
ordinary page button, activated the way any other is. The store calls
`chrome.webstorePrivate.beginInstallWithManifest3`, Chrome raises its consent
dialog, and that dialog arrives on the terminal with its own heading and its
own permission list. Enter on "Add extension" presses Chrome's button; Chrome
downloads the signed CRX and installs it.

What that gets, and what the shortcuts do not: this is a real Web Store
install. It survives a restart, `from_webstore` is true in the profile, and it
updates like any other extension. `Extensions.loadUnpacked` over CDP works
and raises no prompt at all, but it takes a directory, it is gone at the next
launch, and it never asks the reader anything — which is the whole objection
to it. The consent is not an obstacle in front of the feature, it *is* the
feature.

Firefox reaches the same place by its own road. The reader presses "Add to
Firefox" on addons.mozilla.org, the page calls
`navigator.mozAddonManager.createInstall(...).install()`, and Firefox raises
the panel it would raise for anybody — permissions, data collection, the
private-windows option, Cancel and Add. Answering it installs the signed
`.xpi` into the profile. Note what is *not* used: `AddonManager
.installTemporaryAddon()` works from the privileged agent already installed at
startup and raises no prompt at all, and it is the wrong answer for the same
reason `Extensions.loadUnpacked` is — a temporary add-on is gone at the next
launch, and nobody was asked.

There is no way to make Chrome answer that dialog by itself, and this was
checked before the accessibility route was built. The auto-confirm is
`extensions::ScopedTestDialogAutoConfirm`, a process-global set by a C++
scoped object in `extension_dialog_auto_confirm.cc`; it reads no switch, no
environment variable, no preference and no policy, and the webstore path
guards each branch of it with `CHECK_IS_TEST()`, so a release browser would
abort rather than honour it. Chrome's own tests link the browser into the test
binary and flip that global — there is no external client, and ChromeDriver
never presses the button either. `ExtensionInstallForcelist` installs without
any prompt at all, from a policy file under `/etc/chromium/policies/managed`
that needs root, which is not answering the question, it is deleting it.

## Passwords the browser remembers

The browser's own password manager is the one worth using: it is where the
reader's passwords already are, it is encrypted with the profile, and nothing
here ever holds a password of theirs. Three things had to be dealt with.

**Firefox has it turned off.** The remote agent's recommended preferences set
`signon.autofillForms` and `signon.rememberSignons` to false — "so that tests
that include forms are not influenced by the presence of the persistent
doorhanger notification", which is right for a test suite and wrong for a
person: the browser never offers to remember a password and never fills one
in, with nothing on screen to explain why. Setting them in `user.js` is
enough, because the agent applies its preferences only where the user has
none (`if (!Services.prefs.prefHasUserValue(k))`, in
remote/shared/RecommendedPreferences.sys.mjs). These are Firefox's own
defaults, not new behaviour. Autofill over plain http stays off, as it is in
an ordinary Firefox.

**A filled field reads as empty.** Both engines fill a saved sign-in visually
and keep the value from page script until a person interacts with the page —
which is what stops a hostile page reading a credential the reader never meant
to give it. So the DOM says the field is empty, and a reader would type a
password they did not need to type. `:autofill` is what a page is allowed to
know, and both engines answer it, so a field the browser filled reads as
`[Password: filled by the browser]`.

**And a filled form will not send itself.** The same protection applies to
submission: a form sent by `element.click()` — no mouse, no key, no user
activation — arrives at the server with those fields empty, and neither the
page nor the reader is told. Measured directly: fields reporting `:autofill`,
and `username=&password=` at the other end. So a button that would send a form
holding an autofilled field is pressed the way a person presses it, at real
coordinates, and the credentials arrive. Where that press cannot be placed —
covered, or off a screen it cannot be brought onto — the default action is
used anyway and the reader is told the password may not have gone with it,
which beats an unexplained refusal.

Which sign-ins Chrome actually fills is Chrome's own business: its classifier
reads the form and the words around it, and it will decline to fill a form it
has decided is a sign-up. tawb reports what the browser did rather than
second-guessing it.

The prompts themselves need nothing of their own. "Save password?" is a native
dialog like any other, so it arrives through the machinery above with its
buttons and — since it holds the credential in two entries — the username and
the masked password it is about to keep.

## Attaching a file

A file input is the one control that cannot be pressed. Pressing one asks the
desktop for a chooser, and that chooser is not the browser's own window: it is
the XDG portal's, in another process, so it is not even in the accessibility
tree the browser publishes — the machinery above cannot see it. Worse, on a
machine with no portal, which is a terminal with the browser under Xvfb,
nothing appears at all. Chromium's log says so plainly: `components/dbus/xdg/
request.cc — Request ended`. Before this, pressing a file input in tawb
reported "no visible change", which was exactly true and completely useless.

Both engines hand the chooser over instead, and that is the whole design:

| | Chromium | Firefox |
| --- | --- | --- |
| hand the chooser over | `Page.setInterceptFileChooserDialog`, then `Page.fileChooserOpened {mode, backendNodeId}` | `input.fileDialogOpened {element, multiple}` — the dialog is suppressed by the WebDriver session anyway |
| give an input its files | `DOM.setFileInputFiles` | `input.setFiles` |
| cancel | `DOM.setFileInputFiles` with none | `input.setFiles` with none |

Nothing is ever drawn, which is what makes this safe: a reader who escapes the
prompt leaves no window anywhere, and the page simply gets no files, which is
what cancelling a chooser has always meant.

**Cancelling is not the same as walking away, and the difference is Firefox's.**
Chromium tolerates a chooser that is never answered — the page goes on, and the
next chooser still arrives. Firefox holds the dialog it did not draw until the
session answers and raises no other meanwhile, so a reader who escaped would
find that uploading had quietly stopped working in that tab. So both are
answered explicitly, with an empty list, and the empty answer fires no `change`
on the page. There is a second Firefox quirk behind it: asked again within
about a second of a cancelled dialog it raises nothing at all, though the
page's own click handler runs. That is the same class of machine-speed artefact
as Chromium discarding a press that lands too soon after a dialog appears, and
a reader typing a path is never near it.

Armed per tab, as tabs are taken, for the reason the password prompt is: a
chooser raised in a tab another reader is reading is not ours to answer — and
an intercepted chooser we do not answer is one the browser has stopped drawing
for them.

### The prompt

What the reader gets is a path, on the status line, with Tab completion — and
a terminal is better at that than any file dialog: this is a person who knows
their own filesystem and has a keyboard. Completion goes as far as the
candidates agree and no further, a directory completes with its separator so
the next Tab carries on inside it, and an ambiguous prefix lists what it
matched rather than choosing. `~` is expanded, and a relative path is relative
to where tawb was started, which is where the reader was standing when they
typed the command.

A path that will not work is refused here rather than passed on, because the
engines are no help about it: Chromium accepts a path that does not exist
without complaint and the page ends up with a file that is not there. So it
must exist, not be a directory, and be readable.

An input marked `multiple` asks until an empty line, and says how many it has
so far. What the reader is told afterwards is the file's name and size, since
"attached" on its own does not say whether the right thing was attached.

Two routes end at the same prompt. The ordinary one needs no chooser at all:
the reader pressed Enter on the input, so the element is already in hand and
the files go straight to it. The handover is for the case with no control to
press — the "Upload" button that clicks a hidden input, which is most of the
upload widgets on the web. Note that tawb's own activation (`element.click()`,
the element's default action) opens no chooser on either engine, because it
carries no user activation; the handover fires for the real click behind `m`.

## When a site's certificate is refused

A bad certificate — self-signed, expired, issued for another name — is not a
page that fails to arrive. Both engines answer it by rendering a warning of
their own, and that warning is the whole of what a sighted person gets,
including the way past it. So it is read like any other page:

```
Privacy error
[AX] chrome-error://chromewebdata/

# Your connection is not private
Attackers might be trying to steal your information from 127.0.0.1 ...
{Learn more about this warning}
[*net::ERR_CERT_AUTHORITY_INVALID, collapsed]
[*Back to safety]
[*Advanced, collapsed]

https://127.0.0.1:8443/ was refused — ERR_CERT_AUTHORITY_INVALID. ...
```

`Tab` to `[*Advanced]` and press `Enter`: it expands to the explanation and a
`{Proceed to … (unsafe)}` link, and activating that loads the site. Firefox
words it differently — *"Be careful. Something doesn't look right"*, then
`[*Proceed to … (Risky)]` — and behaves the same. Nothing here bypasses
anything on the reader's behalf; the browser's own controls do it, because
they are ordinary page controls.

The status line names the engine's own code for the fault —
`ERR_CERT_AUTHORITY_INVALID`, `MOZILLA_PKIX_ERROR_SELF_SIGNED_CERT` — since
the page itself does not always spell out which of the several possible
problems it hit.

Firefox's page also carries `{View the site's certificate}`. Open it with `m`,
the real click, rather than `Enter`: it opens Firefox's own certificate viewer
in a new tab, and Firefox honours that only for a click carrying user
activation — `Enter` reports *"no visible change"* and nothing opens. The
viewer is then read like any other page, and says everything a graphical
browser shows:

```
Followed a new tab — tab 3 of 3: Certificate for localhost

## Validity
Not Before Tue, 25 Aug 2026 07:36:02 GMT Not After Wed, 25 Aug 2027 ...
## Subject Alt Names
DNS Name localhost IP Address 127.0.0.1
## Public Key Info
Algorithm RSA Key Size 2048 Exponent 65537 Modulus ...
```

Chromium's warning has no equivalent. There a certificate is inspected through
the padlock in browser chrome, which is not part of the page and is not
reachable from here — so on Chromium the warning's own explanation of what is
wrong with the certificate is as far as it goes.

An accepted certificate is remembered by the browser profile, so a site let
through once loads directly next time rather than asking again.

This applies to every navigation that the engine refuses outright, not only
to certificates: a refused connection and a name that does not resolve land
on the same kind of page. Before this, such a navigation threw — it killed
the session outright when it was the address TAWB started with, and from the
address bar it left the reader on the previous page with a fragment of a
stack trace on the status line and no way to go on.

## If an action cannot complete

Activation is bounded at six seconds. Some controls genuinely cannot be
reached — a bot-check widget inside a cross-origin frame, for instance —
and rather than freeze, it gives up and tells you. Cloudflare's
"Performing security verification" pages are the common case; there is no
way in from here, so use the address bar to go somewhere else.

## Hovering

`Alt+M` moves the browser's own pointer onto the element the line under the
cursor came from, and leaves it there. Nothing is pressed.

Hovering is not a convenience. A dropdown's contents do not exist until the
pointer is over the item above them, so for a reader the submenu is not a thing
that is hard to reach — it is a thing that is not in the accessibility tree at
all. There is nothing to move to, nothing for `Enter` to activate, and nothing
for `m` to refuse. A sighted user sweeps a pointer along a menu bar to find out
what is in it, and `Alt+M` is that sweep, one line at a time.

It goes through `prepareRealClick`, the same reachability check `m` uses, for
the same reasons: the element has to be somewhere on screen a pointer could
be, and whatever is painted over it would receive the hover instead. A reader
can see neither, so both are reported rather than inferred from a menu that
did not open.

`core.hover` resolves the line to an element and asks the driver to move the
pointer to it. Chromium dispatches one `Input.dispatchMouseEvent` of type
`mouseMoved`; Firefox performs one WebDriver `pointerMove` with the element as
its origin. Firefox does not call `input.releaseActions` afterwards, unlike
`realClick`: there is no button held down to release, and releasing the
sequence is what would take the pointer back off the element. The pointer has
to stay there, because that is what keeps the menu open while the reader reads
it.

The page is read again 600ms after the pointer arrives, since a menu that
slides or fades open is not finished when the hover returns. A slower one is
picked up by live updates, which are watching the page anyway.

`Alt+M` is deliberately a separate key from `m` rather than a smarter `m`. A
click is a decision and a hover is a question, and a reader asking what is
behind a menu item has not agreed to press it.

The pointer is aimed at the viewport coordinates `prepareRealClick` returned,
not at the element, which is the opposite of what `realClick` does on Firefox
and is deliberate. An element-origin WebDriver move leaves the pointer on the
element without reliably leaving the document hovering it: measured against a
Joomla menu bar, `document.querySelectorAll(':hover')` came back empty after
an element-origin move and came back with the full ancestor chain after a move
to the same point in viewport coordinates.

The pointer arrives from a point three pixels outside the *menu item*, not
outside the line's own element. A dropdown listens on the item, which is
bigger than the link inside it — an `<li>` with padding around an `<a>` — and
`mouseenter` is not `mouseover`: it is refused when the pointer came from
somewhere the item already contains. A pointer that merely appears on its
target, or approaches from a point still inside the item, crosses no boundary
and the page is never told anything arrived. Pressing `Alt+M` twice on the
same line did nothing the second time until the approach point moved outside
the item.

A measurement worth keeping, because it cost a long detour: a tab TAWB is not
reading is `document.visibilityState === "hidden"` under Firefox, and Firefox
throttles `setTimeout` in a hidden document to roughly one firing per second.
A diagnostic driving `driver.context.pages()[0]` instead of the tab the reader
is on therefore measured a menu that took 3.8 seconds to open — MenuMatic
chains two timers, `setTimeout(fn, 10)` took 1831ms and `setTimeout(fn, 0)`
took 2008ms — and looked exactly like a menu that never opened. Chromium
reports every attached tab as visible and does not throttle. Any tool that
reaches into a running browser must pick the visible tab, as `tools/probe.js`
does.

## Timing log

Logging is off by default. Add `--log` when a run needs diagnosing:

```
npm start -- --log https://example.com
npm run edb -- --log
npm start -- --log --log-dir /logs       # for example, a container bind mount
```

The log is written in the user's home directory by default, or in the directory
selected by `--log-dir` or `TAWB_LOG_DIR`, as
`.tawb.YYYYMMDDhhmmss.<pid>.log`. A selected directory is created when possible. The timestamp and process id give every
session its own file, so simultaneous readers never overwrite one another.
It contains one JSON record per line, timestamped from process start:

```json
{"t":1209,"event":"snapshot","source":"ax","ms":396,"blocks":346,"frames":3}
{"t":17950,"event":"live.refresh","source":"ax","totalMs":152,"snapshotMs":151,
 "reanchorMs":1,"drawMs":0,"repainted":18,"remapExact":true,"cursor":15}
```

For a remote Firefox startup failure, `npm run diagnose:firefox -- --log-dir
/logs` launches the ordinary Firefox path with a fresh temporary profile and
writes one report containing runtime identity, WebDriver capabilities,
automation state around `session.new` — every shared-data key, the two
WebDriver services, and the process topology — browser output on a bot-check
failure, and probes from several document lifetimes. Container builds can set
`TAWB_IMAGE_REVISION` to put their own identifier in that report. `--log-dir`
is the only argument it takes and anything else is refused, because a diagnostic
whose whole purpose is retrieving a log must not silently write one where it
cannot be retrieved.

The normal log records startup phases, every page snapshot with its cost, live
refresh broken down by stage, text splices that avoided a snapshot (`live.patch`),
keypresses that took longer than 20ms, saved and restored page-history
positions, and any frame slower than 100ms with the URL responsible. It is
the fastest way to find
out why something felt slow — ad-heavy pages spawning hundreds of tracking
iframes have been the usual culprit.

## Tests

```
npm test                              # about two seconds, no browser
tools/test_crystal.sh                 # the same cases against the Crystal port too
npm run test:browser                  # a real browser and a real page (two at a time)
xvfb-run -a npm run test:browser      # with no display of your own
TWEB_TEST_BROWSER=firefox npm run test:browser
npm run test:aria-at                    # adapted ARIA-AT behavior checks
TWEB_TEST_BROWSER=firefox npm run test:aria-at
npm run test:wai-aria                   # WPT's WAI-ARIA role expectations
npm run test:wai-aria -- --browser firefox
npm run axe -- https://example.com      # page-authoring audit with axe-core
npm run axe -- --browser firefox https://example.com
npm run test:firefox-releases           # latest stable, beta, and nightly in Docker
npm run test:firefox-releases -- beta   # one channel
containers/flatpak-portal/run.sh        # the portal against a real Flatpak sandbox
```

`npm run coverage` serves `tools/content-coverage.html`: one checked-in page
carrying every kind of content the extractors, the four views, and the Lynx
interface claim to support — headings, links, buttons, every input type,
tables, lists, media, frames, open and closed shadow roots, the supported
ARIA roles and states, and the hidden and generated cases the views disagree
about. Open the printed address in TAWB and cycle the four views with `\`, or
read it with `--front-end=lynx`; `npm run compare` and `npm run dump:lines` take the
same address. `test/content_coverage.test.js` pins the page's shape without a
browser, and `test/browser/content_coverage.test.js` reads it through every
view and both interfaces on whichever engine `TWEB_TEST_BROWSER` selects.

`test:aria-at` adapts the product-independent assertions from ARIA-AT test
plans to TAWB's line interface. The upstream ARIA-AT harness is manual and
specific to JAWS, NVDA, and VoiceOver, so it cannot drive TAWB directly. Each
adapted case instead checks that navigation reaches the widget, that TAWB
conveys the expected role, name, and state, and that operating it conveys the
state change. The source test plan is named in the test file so updates can be
compared with upstream.

`test:wai-aria` runs the official web-platform-tests role expectations against
TAWB's own accessibility tree. Unlike the general `npm run wpt` report, this
focused command exits unsuccessfully when a role mismatch is found, so it is
suitable as a conformance gate. Elements TAWB deliberately emits through their
children rather than as their own line remain reported separately as
`unreached`; they are not silently counted as role matches.

`npm run axe -- <url>` injects axe-core into the rendered page through TAWB's
own Chromium or Firefox driver, prints each violation and affected selector,
and exits unsuccessfully when violations are found. `--tags=wcag2a,wcag2aa`
limits an audit to selected axe rule tags. This checks the page author's HTML
and ARIA, not whether TAWB represented it correctly; use it alongside the
ARIA-AT and WAI-ARIA checks rather than as a replacement for them.

`containers/flatpak-portal/run.sh` is the Flatpak test, and it exists because
no development machine here has flatpak on it. Its last step starts the real
org.mozilla.firefox through `launchFirefox` as a non-root user and waits for
the remote debugging port, so the command line, the profile location, the
sandbox environment and the display are all checked against the real browser. The script builds an Ubuntu
image with flatpak, bubblewrap and `xdg-dbus-proxy`, installs
org.mozilla.firefox from Flathub into a Docker volume that a second run
reuses, starts a system bus for `flatpak run` to proxy, starts this program's
own private bus and portal outside the sandbox, and then runs two probes
inside the real org.mozilla.firefox sandbox: `portal_client.js`, which asks
for a file, a folder and a save, cancels one and closes another exactly as
Chromium and GTK do; and `a11y_app.js`, which joins the accessibility bus and
is read from outside by `a11y_reader.js`. The sandboxed probes are this
program's own D-Bus client rather than Firefox, because the question is what
the sandbox's proxy carries and not what Firefox does with what it carried.
The container is privileged: bubblewrap needs user namespaces and the runtime
store needs FUSE. See the Flatpak part of the portal section for what the test
established.

The Firefox release matrix uses Mozilla's current official Linux archives, not
the distribution package, and changes a download cache key on every run. Its
channels run sequentially so three browsers never compete for memory. Each run
has cgroup limits of 1536 MB RAM with no additional swap, 256 MB `/dev/shm`,
256 processes, and two CPUs; `TAWB_FIREFOX_MEMORY`,
`TAWB_FIREFOX_SHM_SIZE`, `TAWB_FIREFOX_PIDS_LIMIT`, and `TAWB_FIREFOX_CPUS`
override them. Reports go below `firefox-diagnostics/` unless
`TAWB_FIREFOX_LOG_DIR` names another directory.

The fast suite is everything that can be decided without a browser, which is
more than it sounds: what html the edbrowse server produces from a page's
tokens, what its urls promise, and the rules the core keeps about a reader's
place and about what is worth telling them.

Those last ones are the reason there is a suite at all. A dozen of them encode
decisions that took real pages to discover — the near one of two identical
lines wins, a place that has changed four times in ten seconds is a clock and
not news, a text patch may not touch the block the reader is standing on —
and every one of them looks like an arbitrary choice until the page that
forced it turns up again. They are exactly the rules a later change undoes by
accident.

The routing tests carry something else worth having: the stub page in them is
the complete list of what the edbrowse server asks of a browser, written as
something that has to keep working. It answers each extractor by name and
throws on any it does not know, so a new call into the page cannot be added
without the contract being updated to say so.

`tools/authserve.js` is the other server the browser suite uses: it asks for
a password, in basic and in digest, and verifies the digest response
properly — nonce, client nonce, request counter and all — so an answer the
engine computed wrongly is refused exactly as a real server refuses it. It
also serves a public page whose image is protected, which is how a challenge
arrives for an origin that is not the one being read.

`test/browser/library.test.js` is there for the same reason: what the reader's
bookmarks, history and downloads amount to is entirely the browser answering,
and there is nothing to stub that would prove anything. It starts a browser on
a fresh profile, visits a page, fetches a file, and asks whether the browser
hands them back.

The browser suite reads `tools/testpage.html` through the whole stack, and
checks the things that only a real browser can answer: that a sixty-entry
select arrives with sixty entries, that the collision pair is intact, that a
field with no form around it is still submittable, and that following a
control answers a redirect rather than a page.

## Versioning and releases

`version.yml` is the one source of the release version. `package.json`,
`package-lock.json` and `shard.yml` carry the same number because their tools
require it, and `tools/version.py` is the only thing that writes those copies:

```
make show-version            # print version.yml's version
make check-version           # verify the manifests agree
make version                 # patch bump, commit and tag
make version 1.2.3           # explicit version, commit and tag
make version VERSION=1.2.3   # the same, without the positional Make goal
make release                 # publish the tagged HEAD on GitHub
```

`tawb --version` prints what the executable was built from. On the commit a
release was tagged at that is the version alone, `1.2.7`; anywhere else it
names the commit and when that commit was made,
`1.2.7 +abcd (2026-10-03 08:51:00)`. The date is the commit's, not the build's,
and a bare `crystal build` records the same summary as a release build.

`tawb --update` reads
`https://api.github.com/repos/bmmcginty/tawb/releases/latest`, compares its
`tag_name` with the embedded version, and reports the running executable's
canonical path as writable or not. It checks the release before deciding
whether it can update, so a read-only installation still learns that a newer
release exists and exits non-zero. When an update exists and the path is
writable, it downloads the matching `tawb-<tag>-linux-<machine>` asset, verifies
GitHub's `sha256:` digest, preserves the old mode, and atomically renames a
temporary file over the canonical destination. Symlinks stay symlinks. Any
failure removes the temporary file and leaves the old binary in place.
`TAWB_UPDATE_API` overrides the API URL for the tests; it is not part of the
normal user interface.

A version command refuses to run if any tracked file has uncommitted changes,
or if `crystal/` or `src/` contains an untracked file. Untracked scratch files
elsewhere in the checkout do not block it. It then changes only `version.yml`,
`package.json`, `package-lock.json` and `shard.yml`, commits them as
`Release vX.Y.Z`, and creates the annotated tag `vX.Y.Z`. The tag and commit
remain local; push them when they are ready:

```
git push origin HEAD --follow-tags
```

`make release` requires the version tag to point at `HEAD`, the working tree
to be clean, the tag to exist on `origin`, the GitHub CLI to be authenticated,
and no release of that name to exist. It builds the static `bin/tawb` with
`tools/build_crystal.sh`, setting `TAWB_RELEASE_BUILD=1` so only that operator
build passes Crystal's `--release`. Ordinary, test and browser-test builds use
the same script without it, because an optimized rebuild is too slow for the
suites. The release step attaches that binary to the release. The Crystal
executable embeds its JavaScript assets at compile time, so the binary is the
whole program.

## Serving the browser to edbrowse

edbrowse renders html, tables, lists and forms better than a line list does,
and it is an editor as well as a browser. What it cannot do is run a page.
So `npm run edb` starts the same browser — ordinary, attached to, never
automation-launched — and serves its tabs to edbrowse as html over loopback
http:

```
npm run edb                       # or: npm run edb -- --browser firefox
```

It prints a tab list address and writes `~/.local/share/tawb/edb.json`
so the entry-point plugin can find it. The native build serves the same
thing: `tawb --front-end edb` (or `bin/tawb edb`) writes the same
record, answers the same routes, and produces the same html —
`test/edb_crystal.test.js` compares the html as strings and
`test/edb_routes_crystal.test.js` compares the whole of every answer. **The edbrowse side of this — the
plugin, the `.ebrc` shortcuts, two patches to edbrowse itself, and the
long-form study `edb.txt` — is its own repository, at
[`../edbrowse-plugin`](../edbrowse-plugin).** Install from there; what
follows is what this half provides.

Every page served begins with an address field, so `i=timeanddate.com` then
`i*` on line 1 goes there from anywhere in the buffer, with nothing to
remember and no scheme to type: a host with a dot gets https, localhost gets
http, and something with no host in it gets an offer to search rather than
being quietly sent to a search engine.

The line below it says which site you are really on and links to the other
four representations (`ax`, `text`, `inspect`, `source` — the reader's own
line lists) and to the tab list. `Shift+F4` has no meaning here; the tab list has a close link per
tab.

Everything that acts on a page answers a redirect back to the tab's own
address, and every response says no-cache, so `rf` is a refresh rather than a
repeat of the click that got you there. Element ids name descriptors — a path
through the document, the tag, the accessible name, the position in document
order — resolved in the page, so a link in a buffer from ten minutes ago
still means what it said.

The browser is yours to close, and closing it does not end the session: the
next page asked for starts another one the same way, and the tab you were
reading is offered back by name on the page that says what happened.

What does not survive the trip: live updating and immediate announcements.
edbrowse has no way to be told anything by an idle buffer, so `rf` is the
whole story.

## The native Crystal port

`crystal/` is a second implementation of everything on the terminal side of
the browser, built so a release can be copied to a Linux machine with no Node
and no runtime to extract. `tools/build_crystal.sh` writes
`bin/tawb` and refuses an output with an ELF interpreter or any
`DT_NEEDED` entry, because a static executable that quietly acquired a
dynamic dependency is not the thing being shipped.

What the native reader does today: it reads pages interactively through
Firefox and through Chromium, in the ordinary interface and in the Lynx one,
it writes `--dump` output through either, it edits its own key bindings with
`--keyboard`, it reads and answers the browser's own windows over the
accessibility bus, and it serves the same browser to edbrowse with
`--front-end edb`. It is the packaged `tawb` command; the Node implementation
remains in the tree as the differential reference. The proof required before
that reference and the Node runtime can be retired is tracked in
`docs/crystal-javascript-parity-plan.md`; a named test or matching asset is not
by itself treated as complete parity there.

Two things in the native build are hand-written where the standard library
would have done, and for the same reason the protocols are: a dependency the
static build does not otherwise carry. `crystal/src/tawb/dbus.cr` speaks the
D-Bus wire format over `UNIXSocket` rather than linking `libdbus`, and the
edbrowse server answers http over `TCPServer` rather than through
`HTTP::Server`.

HTTP is different now that the build can supply its dependencies. When the
Crystal source requires an HTTP client, TLS, compression, or OpenSSL,
`tools/build_crystal.sh` runs `tools/build_deps.sh`. That reads
`tools/deps.yml`, verifies the pinned source archives, and builds static
OpenSSL and zlib under `build/deps` before the Crystal link. OpenSSL is built
without dynamic provider modules and with configuration autoloading disabled,
so the shipped static binary cannot load a provider or `openssl.cnf` from the
machine that built it. The libraries are cached under a path that includes the
dependency revision; `TAWB_DEPS_DIR` moves the cache,
`TAWB_DEPS_REBUILD=1` rebuilds it, and `TAWB_WITH_HTTP=1` forces the same path
for a build that has not added the require yet. The first build needs network
access, a C compiler, Perl, Make, and `pkg-config`.

The update check does not use `getaddrinfo`. A static glibc program cannot give
a `dlopen`ed NSS module a working general-dynamic TLS block, and
`libnss_resolve.so.2` dereferences one while resolving `api.github.com`.
`crystal/src/tawb/update.cr` therefore uses `res_search` directly and parses the
DNS answer itself, then connects to the returned address and performs TLS with
the original hostname for SNI and certificate verification. This keeps the
update check independent of `/etc/nsswitch.conf` and avoids loading any NSS
module.

`crystal/src/tawb/engine.cr` is where the two engines meet. JavaScript gets
that seam for nothing — a page is whatever answers `url()`, which is what
`src/driver.js` says in prose — while a typed port has to name it, and names
it as a union of the two engines' own types rather than as an interface they
both include: an `Array(FirefoxDriver::Frame)` is not an array of an
interface, so every method that answers with frames would have to build a
different array than it has. The operations where the engines genuinely
differ are not in the union at all; they live on the engine classes, exactly
as `src/driver.js` has them.

All four views are extracted natively. AX and INSPECT share the accessibility
extraction — INSPECT is derived from the exact items AX uses rather than
walking a second tree and trying to align the two afterwards — while PAGE and
SOURCE are page-side walks carried over as assets, with `views.cr` holding
the small half that turns their entries into blocks. The place-keeping either
side of a switch is ported too, so `\` cycles all four and keeps the reader
where they were.

### What stays JavaScript

The code that runs *inside the page* cannot be ported, only carried: an
extractor, a click, or a field read is a function the browser evaluates.
Those live in `crystal/assets/` as text, generated from their JavaScript
originals by `tools/update_crystal_assets.js`, and
`test/crystal_assets.test.js` fails when an asset drifts from the function it
was generated from. Both runtimes therefore put the same bytes in front of
the page. Adding one means adding it to the generator and to that test, in
the same shape — a generated-from header line, then the function source.

`Actions.asset_source` strips the header for the wire; `Fields` and `Core`
read the file whole. `{{ read_file(...) }}` embeds it at compile time, so the
executable carries no asset files of its own.

### The conformance protocol

The native modules are not tested on their own. `bin/tawb
--conformance <operation>` reads one JSON payload on standard input and
writes one `{ok, value}` answer, and `test/crystal_impl.js` wraps each
operation as a second implementation of the module the JavaScript tests
already drive. A ported test file states its assertions once; the ordinary
`npm test` runs them against JavaScript, and `tools/test_crystal.sh` runs the
same cases against both and then asserts that the two answered identically.
The original Node implementation remains the independent reference.

`Tawb::Conformance.dispatch` is the operation table. Most operations are a
scripted scenario: a list of steps in, a list of observations out, with the
JavaScript side running the same steps in process. `reader.draw` is the
largest — a reader state, a scripted page, a scripted core
(`Reader::CoreState`, which answers what a rescan finds, where an anchor
restores to, what an activation changed) and a list of per-keystroke
operations. Everything the reader cannot answer for itself is an interface
the loop binds to the real browser and the harness binds to a script:
`Reader::PageEnv`, `CoreEnv`, `TabEnv`, `LibraryEnv`, `CredentialEnv`, and
`Place::Elements`.

Adding a ported module is therefore four pieces: the Crystal module, a
conformance operation for it, an implementation pair in
`test/crystal_impl.js`, and a test file that runs its script through both and
compares. Where a scripted answer has to stand in for the page — the element
a place was taken on, the field being typed into — the scripted side must
count the same things the real one does, or the differential compares two
different questions.

### Running it

```
tools/build_crystal.sh                  # bin/tawb
tools/build_deps.sh                     # static OpenSSL/zlib for HTTP builds
tools/test_crystal.sh                   # every ported specification, both runtimes
tools/test_crystal.sh test/place_crystal.test.js
tools/test_crystal_browser.sh           # the differentials that need a real browser
```

The browser differentials (`test/browser/crystal_*.test.js`,
`test/browser/live_crystal.test.js`) are the ones no script can settle: what
a real accessibility tree extracts to, what a real field reads back, what a
real mutation observer reports. They run one at a time.

A run may be scoped. `tools/test_crystal.sh` forwards whatever it is given
to `node --test`, so a file name narrows it to that file. The browser script
accepts file names the same way, and both accept node's own options, which
narrow whatever files are chosen:

```
tools/test_crystal_browser.sh test/browser/crystal_dump.test.js
tools/test_crystal_browser.sh --test-name-pattern='the dump'
tools/test_crystal_browser.sh --test-shard=1/3
```

Each run builds the binary unless `TAWB_SKIP_BUILD=1` is set, which keeps
the one the last build wrote. A scoped run that has not touched the Crystal
source does not need the static build, which costs about a minute.

Both scripts run the suite under `tools/run_isolated.sh`. It puts the run in
a PID namespace of its own, so the kernel takes every process the run started
down with the namespace's init — including a browser that detached itself and
a helper some session bus started — and a guardian outside the namespace
removes the run's temporary directory, which the namespace cannot. A kernel
or container that refuses the nested namespace falls back to the guardian
sweeping by the run directory, and `TAWB_NO_NAMESPACE=1` asks for that
fallback directly.

`test/browser/crystal_interactive.test.js` is the end of that line: both
readers in a tmux pane, each started for itself and launching its own
Firefox, compared on the rendered screen and on the terminal cursor — which
is what a screen reader follows — and then on whether a launched browser goes
when the reader does and a kept one stays. A tmux pane is the smallest thing
that is a terminal, and the pane is the only channel; nothing about either
reader's internals is read. It is also what found the detached-spawn
difference that `crystal/src/tawb/detach.cr` exists to settle.

## If this is ever rewritten or embedded elsewhere

[`PORTING.md`](PORTING.md) is the seam: which ~970 lines must stay JavaScript
because they run inside the page, what the two protocol clients amount to
call by call, which parts are policy that took real pages to discover and
should be copied rather than re-derived, and what changes if this becomes a
backend something else drives instead of a program that owns a terminal.

## Known rough edges

- Snapshots can spike to a couple of seconds in the first moments after an
  ad-heavy page loads, then settle to roughly 150ms. Input takes priority
  over refreshes, so it should not block you.
- A change that adds or removes anything still costs a whole-page snapshot,
  so a page that appends to a list every second stays as expensive as it
  ever was. Only replaced text takes the cheap path.
- A password challenge raised inside a cross-origin iframe on Chromium is
  not answered here: site isolation makes that frame its own target, and the
  interception is on the tab's. It behaves as it did before any of this
  existed — a dialog nobody can see. The same goes for a challenge in a tab
  this session has not taken.
- Some sites gate particular endpoints behind bot checks. These now pass,
  because the browser is a real one, but a challenge that demands
  interaction may still need a sighted pass in the same profile — the
  clearance cookie is then reused.
