# TAWB

TAWB (pronounced “taub”) is a terminal interface to the modern web. It opens a
real Chrome, Chromium, or Firefox browser, then presents each page as a linear,
keyboard-driven list of headings, links, controls, and text.

It is intended primarily for blind Linux users who already use a terminal with
a screen reader or braille display. The terminal cursor marks the current
reading position, so TAWB does not provide speech itself: Orca, Speakup, a
terminal screen reader, or a braille setup can read it in the usual way.

Unlike traditional text browsers, TAWB does not attempt to implement today's
web platform. The installed browser handles JavaScript, cookies, media,
authentication, extensions, and the rest of the modern browser environment.
TAWB supplies a text interface to what that browser loads.

## Why use TAWB?

TAWB is useful when you want:

- a terminal-first way to read and operate JavaScript-heavy websites;
- one predictable line of content at a time, with no visual layout to decode;
- keyboard navigation by heading, link, button, field, paragraph, or text;
- access through a screen reader, braille display, the Linux console, or SSH;
- alternatives when a site's accessibility information is incomplete or
  incorrect;
- browser features such as persistent logins, password filling, bookmarks,
  history, downloads, tabs, file uploads, and extension dialogs;
- key bindings you can change without rebuilding your browser, screen reader,
  desktop, or accessibility libraries.

The last point is central to the project. TAWB reads pages through browser
control protocols and page content rather than requiring the entire desktop
accessibility stack to define the reading experience. It still uses Linux
AT-SPI when available for browser-owned windows, such as permission and
extension-installation dialogs, but ordinary page reading and navigation do
not depend on that route alone.

## Requirements

TAWB currently targets Linux. To run it you need:

- Chrome, Chromium, Firefox, Firefox ESR, or LibreWolf;
- a terminal that reports its key sequences correctly through `$TERM`;
- `xvfb-run` if no graphical `$DISPLAY` is available.

On Debian and Ubuntu, `xvfb-run` is supplied by the `xvfb` package. Browser
package names vary by distribution.

A browser installed with flatpak is used when no browser is installed the
ordinary way. TAWB looks for `org.mozilla.firefox` and
`io.gitlab.librewolf-community` with `--browser firefox`, and for
`org.chromium.Chromium` and `com.google.Chrome` with `--browser chromium`. A
browser on `PATH` is always preferred. Ubuntu is why this exists: Ubuntu's own
Firefox is a Snap and its Chromium is Snap-only, so a flatpak browser is often
the one a reader actually has. The packaged `tawb` command is a static
executable and does not need Node.js or another language runtime.

### Native static executable

The native Crystal implementation reads pages interactively through Firefox
and Chromium, in the ordinary and the Lynx interface, produces `--dump` output
through either, edits its own key bindings with `--keyboard`, reads and answers
the browser's own windows over the accessibility bus, and serves the same
browser to edbrowse with `--front-end edb`. It is the packaged `tawb` command.

Building from source requires Crystal 1.21 or newer:

```sh
tools/build_crystal.sh
```

The build writes `bin/tawb` and rejects an output that has an ELF
interpreter or any `DT_NEEDED` entries. Development and test builds are
unoptimized; only `make release` asks `tools/build_crystal.sh` for a
`--release` binary. When the source uses an HTTP client, the build also
compiles the pinned static OpenSSL and zlib from `tools/deps.yml`; the first
such build needs a C compiler, Perl, Make, and network access, and later builds
reuse the cache under `build/deps`. See `tools/build_deps.sh` and set
`TAWB_DEPS_DIR` to put that cache elsewhere.

Its browser-backed commands are:

```sh
# Read a page in the terminal, through either engine.
bin/tawb --browser firefox https://example.com
bin/tawb --browser chromium https://example.com
# The same page in the Lynx interface.
bin/tawb --front-end=lynx https://example.com
# Write the page as plain text and exit.
bin/tawb --dump https://example.com
```

Run the existing Node specifications against both implementations with:

```sh
tools/test_crystal.sh
# Or one ported specification:
tools/test_crystal.sh test/address.test.js
# Differential test through real Chromium:
tools/test_crystal_browser.sh
```

Each ported test file contains one set of assertions. The ordinary test command
runs those assertions against JavaScript; `tools/test_crystal.sh` adds the
Crystal implementation to the same cases through a private JSON conformance
protocol. This keeps the original JavaScript implementation as an independent
reference for the native command. The external Chrome, Chromium, Firefox,
Firefox ESR, or LibreWolf browser remains intentionally outside the static
executable.

## Quick start

Clone the repository and start with Chromium, the default engine:

```sh
git clone https://github.com/bmmcginty/tawb.git
cd tawb
tools/build_crystal.sh
install -Dm755 bin/tawb ~/.local/bin/tawb
cd /where/you/keep/files
tawb https://example.com
```

The `tawb` command keeps the directory where it was invoked as its working
directory, so relative paths in an upload prompt begin there rather than in the
source checkout. `npm start -- https://example.com` remains available when
working in the checkout.

Use Firefox instead:

```sh
tawb --browser firefox https://example.com
# From the source checkout:
npm run firefox -- https://example.com
```

You may omit the scheme or enter search terms:

```sh
tawb wikipedia.org
tawb "linux braille displays"
```

With no address, TAWB opens Google. Searches entered in the address bar use
DuckDuckGo by default; see [Search configuration](#search-configuration) to
change that.

TAWB starts an ordinary, visible browser. If `$DISPLAY` is unset, it runs the
browser on a 1280×1024 virtual X display using `xvfb-run`. It does not use the
browser's headless mode because some sites treat headless or automation-launched
browsers differently.

Each browser is given a display of its own. Where `xvfb-run` offers
`--auto-display`, TAWB uses it, so that the X server picks its own display
number and two browsers starting at the same moment cannot be handed the same
one. An older `xvfb-run` without that option falls back to `--auto-servernum`.

## First steps

When a page opens, the terminal contains the page title, the current view and
address, a short key reminder, and the page itself. Moving onto a link shows
where that link goes on the status line at the bottom, the way a graphical
browser shows it in the corner of the window; `u` turns that off and on again
if you would rather not hear an address on every link. Start with these keys:

| Key | Action |
| --- | --- |
| `↓` / `↑` or `j` / `k` | Read the next or previous line |
| `Tab` / `Shift+Tab` | Move to the next or previous control |
| `Enter` | Follow a link, press a button, or edit a field |
| `Ctrl+L` | Enter an address or search terms |
| `/` / `?` | Find text forward or backward |
| `Alt+-` / `Alt++` | Go back or forward |
| `Ctrl+T` | Open a new tab |
| `>` / `<` | Move between tabs |
| `\` | Switch to another page view |
| `r` | Rescan TAWB's view without reloading the page |
| `F5` | Reload the page in the browser |
| `Alt+R` | Filter the page through the configured text reader, or leave it |
| `Alt+?` | Open keyboard help and change bindings |
| `:` | Run any keyboard-wizard action by name |
| `Alt+K` / `Ctrl+\\` | Toggle webpage keyboard mode |
| `q` | Quit |

Useful single-letter navigation keys are `h` for headings, `l` for links, `b`
for buttons, `f` for form fields, `p` for paragraphs, and `n` for non-link
text. Uppercase moves backward where available.

Press `Enter` on a text field or an HTML `contenteditable` region to edit it.
TAWB follows the browser's caret through nested rich text as you type, move, or
delete. In a `textarea`, `Enter` inserts a line break rather than submitting
the form, which is what the browser does; a one-line `input` still submits.
While editing, `Tab` or `Shift+Tab` moves to the next or previous control and
continues editing automatically when that control is another text field.
Buttons, links, and select-only controls remain in forms mode without being
activated; press `Enter` to activate one or keep moving with `Tab`.
Press `Escape` to return to browsing. Pressing `Enter` on a native select opens
its choices; select-only ARIA
comboboxes are activated rather than treated as text fields. Press `m` when a
site requires a real pointer click, for example to grant user activation to a
media control or open a file chooser. If the innermost target of a control has
no DOM click method of its own — an SVG icon, for example — TAWB presses that
control with a trusted pointer click automatically. It does the same for
controls inside a media player's application widget, because playback requires
user activation and a player ignores an untrusted click.

Press `Alt+R` to send the live page HTML through the configured text-reader
command and read the HTML it returns. The browser page remains loaded beneath
the filtered view, so pressing `Alt+R` again returns without reloading it.
Reader views belong to their tabs and survive switching between tabs; following
a link or otherwise navigating leaves the filtered view. Scripts in returned
HTML are never run.

For rdrview, put this in `$XDG_CONFIG_HOME/tawb/settings` (normally
`~/.config/tawb/settings`):

```text
--reader-command 'rdrview -H -u {url}'
```

TAWB sends the current, JavaScript-rendered DOM on standard input. `-H` makes
rdrview return HTML, while `-u {url}` supplies the base address without asking
rdrview to download the page again. The command is split into arguments and
executed directly, not through a shell. `{url}` and `{title}` are replaced in
individual arguments, and the same values are available as `TAWB_PAGE_URL` and
`TAWB_PAGE_TITLE`. Set `TAWB_READER_COMMAND` instead if preferred. With no
reader command, `Alt+R` reports how to configure one.

Press `Alt+M` to put the pointer on the line under the cursor without pressing
anything, the way a sighted user rests a mouse on a menu to see what is in it.
A dropdown menu is what this is for: the items under a menu like "Members" are
often not in the page at all until the pointer is over the menu itself, so
there is nothing for TAWB to show and nothing for `Enter` or `m` to act on.
Hover the menu, and the items appear as ordinary lines you can move to and
activate. Nothing is pressed, so asking what is behind a menu never commits
you to following it.

Press `Alt+K` to enter webpage keyboard mode. In that separate mode, keys are
sent as trusted browser input instead of running TAWB commands: for example,
Instagram Reels accepts `Space` to play or pause, `m` to mute or unmute, and
the arrow or page keys to scroll in either direction. Even `Escape`, `Ctrl+L`,
and `q` go to the webpage while this mode is active. Press `Alt+K` again to
return to reading. `Ctrl+\\` is a one-byte alternative that remains reliable
when a slow SSH connection separates an Alt key's two bytes. Both bindings can
be changed in the keyboard wizard. Leaving is immediate; any page changes are
rescanned through normal live updating after you pause, or with `r` when live
updates are disabled.

Custom ARIA sliders appear as fields with their current value. Press `Enter`
on one to start control mode, use arrows, Home, End, Page Up or Page Down, and
press `Escape` to stop. If a site advertises a slider but ignores those
standard keyboard commands, TAWB uses trusted pointer input on the visible
track and verifies that its value changed. Independently focusable controls
remain reachable even when a site incorrectly nests them inside another
button or field.

All browse and editing bindings are configurable. Press `Alt+?` to open the
keyboard wizard. Its actions are grouped in sections; press `/` and type to
filter them by name, action or current key. Press `Enter` or `Esc` to browse
the filtered results. The configured movement keys, including `j` and `k`,
move between rows, `Enter` replaces, `Alt+A` adds, and `Esc` leaves. TAWB
stores the result in
`$XDG_CONFIG_HOME/tawb/keys.json`, or `~/.config/tawb/keys.json` when
`XDG_CONFIG_HOME` is not set.

Press `:` while reading to run any action listed in that keyboard screen,
including one that has no key bound. Type its name, or part of it, and press
`Tab` to complete the shared prefix; `Enter` runs it and `Esc` cancels. The
names are the ones the keyboard screen shows, so Lynx sessions use names such
as `NEXT_LINK` and the default interface uses labels such as `Next link`.

## Lynx interface

Readers coming from Lynx can select a separate first-party interface while
keeping Chrome or Firefox as the web engine:

```sh
npm start -- --front-end=lynx https://example.com
# Or persist it in TAWB's settings file:
TAWB_FRONT_END=lynx npm start -- https://example.com
```

`--front-end` chooses the program: `default` and `lynx` are the full-screen
reader, and `edb` is the edbrowse bridge described above. It can also be set
with `TAWB_FRONT_END` or in the settings file.

The interface asks an installed Lynx for its effective `LYNXKEYMAP:` and
`LYNXEDITMAP:` and for its options. This respects Lynx defaults, `LYNX_CFG`,
included configuration files, `.lynxrc`, vi or Emacs movement, and the
selected line editor. Use a particular binary or configuration with:

```sh
npm start -- --front-end=lynx \
  --lynx-executable=/usr/bin/lynx \
  --lynx-config="$HOME/lynx.cfg"
```

That import happens once. The first Lynx run writes what it found into TAWB's
own files, and every run after that reads those without running Lynx or
opening its configuration, so the keymap does not move under you between runs.
When the Lynx side changes and you want it again:

```sh
npm start -- --front-end=lynx --lynx-reimport https://example.com
```

`--lynx-reimport` imports again and overwrites what TAWB held. Changes you made
in TAWB's keyboard wizard are overwritten too; a first import, by contrast,
keeps preferences you had already saved.

`TAWB_LYNX` can name the executable as well. If Lynx is unavailable, TAWB uses
a built-in standard Lynx map and writes nothing, so it will import for real
once Lynx is installed. It imports only interaction settings; cookies,
credentials, proxies, user agents, viewers, printers, and executable commands
remain with Lynx or the graphical browser and are never run by the adapter.

The common Lynx commands include:

| Key | Action |
| --- | --- |
| Up / Down | Previous / next link or form control |
| Tab / Shift+Tab | Next / previous link, skipping form fields |
| `<` / `>` | Link on the previous / next row |
| `(` / `)` | Up / down half a screen |
| `^` / `$` | First / last link or form control |
| Right / Enter | Activate the current item |
| Left | Go back |
| Space / `b` | Next / previous screen |
| `g` / `G` | Enter a new address / edit the current address |
| `E` | Edit the address of the link under the cursor |
| `q` / `Q` | Quit, asking first / quit without asking |
| `/`, `n`, `N` | Find / next match / previous match |
| `l` / `A` | List references by name / by address |
| `a` / `v` | Add a bookmark / view bookmarks |
| `V` | Links followed in this session |
| `p` | Printing options — save the displayed page to a file |
| `Backspace` / `Ctrl+H` | Documents held in this session |
| `Alt+D` | Remove the selected bookmark while viewing bookmarks |
| `=` | Information about the current document and selected item (j/k move; / filters) |
| `o`, `O` | Lynx options menu |
| `h`, `H`, `?` | Lynx help |
| `F1` | Help for the control under the cursor |
| `k`, `K` | Lynx-profile keymap and keyboard bindings |
| `:` | Run any keyboard-wizard action by name |
| `m`, `M` | Return to the main screen |
| `x`, `X` | Reload without using the browser cache |
| `z`, `Z` | Stop a load in progress |
| `Ctrl+O` | Cycle the page views |
| `Ctrl+\` | Toggle direct-to-webpage keyboard mode |
| `Ctrl+Y` / `Ctrl+]` | Click / hover the line under the cursor |
| `Ctrl+_` | Return to a question the browser asked |
| `Ctrl+T` / `;` | Toggle TAWB tracing / view its trace log |
| `\\` | Toggle source and presentation |

`p` opens Lynx's Printing Options screen. TAWB offers the one option that
belongs to this interface without another program: Save to a local file. It
writes the page exactly as the current view displays it, with Lynx's margins
and markers, and asks before replacing an existing file. Lynx's mail, screen,
and printer choices are not offered.

Links and controls use Lynx-like terminal forms and the current control is
shown in reverse video. Prose and inline links from one HTML block reflow
on shared terminal rows, while each link still activates its exact browser
element. Table captions and aligned rows follow Lynx's text conventions.
Checkboxes appear as `[ ]` or `[X]`, radios as `( )` or `(*)`, selects in
brackets, and text entries as underscore fields. Lynx link/field numbering
preferences and left/right marker placement are honored.
Typing a number opens the familiar status-line prompt; Enter follows a link,
while `g` moves to it without activation. Numbering a form control moves to it
without pressing or submitting it.

Text fields normally enter editing as soon as navigation reaches them. Lynx's
`TEXTFIELDS_NEED_ACTIVATION` setting changes that to explicit activation.
Imported line-editor bindings apply in fields and TAWB prompts, including
Lynx's one-command escape. Up, Down, Tab, or Shift-Tab moves out to another
control.

Lynx's `SHOW_CURSOR` setting is honored too. With it off — Lynx's own default
— the terminal cursor stays at the bottom-right and the current link is shown
in reverse video, as in Lynx; with it on, the cursor sits on the current item,
which is what braille displays and screen readers follow. Lynx's documentation
recommends that setting for speech and braille interfaces, and a `.lynxrc`
that has it on is imported the same way.

Press `o` for the classic Lynx options menu. Its capital-letter commands change
the settings TAWB can safely implement: `S` changes search case, `@` changes
cursor visibility, and `K` changes link and field numbering. Choosing an option
only offers the change — any key moves the value and RETURN keeps it, exactly
as Lynx does — and `q`, Escape or Left leaves it alone. `r` returns with the
choices in effect for this session, Left or Escape cancels them, and `>`
saves them to `$XDG_CONFIG_HOME/tawb/settings.lynx.json` (or
`~/.config/tawb/settings.lynx.json`). The file keeps every value below its
`lynx` key and is never read by the default interface. Browser-owned options
remain visible but cannot be changed, so an unavailable Lynx facility is named
rather than silently becoming a different browser setting. What is compared
against a real Lynx, and where the two still differ, is written down in
`docs/lynx-parity.md`.

Lynx-specific key overrides are saved to `keys-lynx.json`, keyed by Lynx's own
function names — `LIST`, `NEXT_LINK`, `DOWN_LINK` — with TAWB's extensions under
a `TAWB_` prefix. A file written before that, keyed by TAWB action id, is read
and rewritten in the new shape when it is next saved. Ordinary TAWB bindings
remain in the existing version-1 `keys.json`. Enabling the interface therefore
requires no migration and never rewrites the user's normal key configuration.
The keyboard screen names each row by its Lynx function and lists imported Lynx
functions that have no safe TAWB equivalent, rather than silently assigning them
different behavior.

The display intentionally still uses TAWB's semantic extraction. Old parser
toggles, shell commands, external programs, and advanced number expressions
have no equivalent; browser-backed activation and TAWB's safety boundaries
remain in force.

## Four ways to read a page

Press backslash (`\`) to cycle through four views:

| View | Purpose |
| --- | --- |
| `AX` | A semantic accessibility view and the best default for most pages |
| `PAGE` | Visible page content derived from the DOM, useful when accessibility markup is wrong |
| `INSPECT` | Semantic items alongside the elements that produced them |
| `SOURCE` | The page's live HTML, including shadow DOM where the browser exposes it |

These alternatives are an escape hatch. If a control is missing from the AX
view, it may still be available in PAGE or SOURCE. INSPECT can reveal whether
a misleading name or role came from the site. Switching views attempts to keep
you on the same element rather than the same line number.

PAGE view also reports pictures a stylesheet paints, which no accessibility
tree carries. A site whose dropdown menus are marked only by a small triangle
beside the menu item reads like this, and `Alt+M` then hovers the line the way
a sighted user moves the pointer to it:

```
{About Us} (image: s5 menu arrow)
{Concerts} (image: s5 menu arrow)
{Links}
```

A picture with nothing to attach to gets a line of its own, `(image: welsh
harpist)`, named by its file because the page wrote no alt text. An `alt=""`
attribute or `aria-hidden="true"` is the page declaring a picture decorative,
and PAGE view obeys the declaration and says nothing.

This does not make every inaccessible website accessible automatically. It
does make failures inspectable and often provides another route to the
content or control.

### Diagnostic visual orders

Document order is predictable, but CSS can put a product card beside its
heading while leaving the card after the reviews in the DOM. Two diagnostic
orders re-linearize the same page without changing the view. Press `:` and run
one by name:

| Command | What it does |
| --- | --- |
| `layout-container` | Reorders items only within the flex, grid, table and CSS-column containers that place them |
| `layout-rectangle` | Orders every placeable line by its rendered row and inline position |
| `layout-default` | Returns to ordinary document order and stops collecting geometry |

These are commands, not keys and not a fifth view: they do not join the
backslash cycle. The chosen order survives a rescan, a live update, and a
switch between AX, PAGE, INSPECT and SOURCE. Changing order rebuilds the view
and keeps you on the same element rather than the same line number.

Container order is conservative and will leave an arrangement alone when CSS
does not expose a clear group. Rectangle order is deliberately aggressive and
can interleave newspaper columns or a sidebar with the article, which is why it
is diagnostic rather than the default. The exact rules, fallbacks and limits
are in `docs/layout-order-contract.md`.

## Live pages

TAWB briefly freezes its page buffer while you navigate. About 2.5 seconds
after you stop pressing keys, updates resume. This prevents advertisements,
feeds, clocks, and other live content from moving the current line while it is
being read.

ARIA live announcements are delivered immediately, even while you are
pressing keys, and one that has just been announced stays on the status row
for a few seconds so it can be heard before the next keystroke clears it.
Simple text changes that do not reflow the page may also be updated in place.
Press `r` for an immediate refresh, or `L` to disable or enable automatic
updates.

At the end of a feed, press Down again. TAWB scrolls the browser, waits for
more content, and adds any newly loaded items.

## Browser data and prompts

TAWB uses a persistent browser profile, so cookies and logins survive between
runs. It also exposes the browser's own data rather than maintaining separate
copies:

| Key | Browser feature |
| --- | --- |
| `Ctrl+O` | Bookmarks |
| `Ctrl+D` | Bookmark the current page |
| `Alt+H` | History |
| `Alt+J` | Downloads |
| `Alt+D` | Download the link under the cursor, or remove the selected bookmark while the bookmarks list is open |

Every list uses the same explicit filter. Move with `j` and `k`, then press
`/` to open the filter input. While it is open every printable character is
filter text, including letters that are commands while reading a page; `q` is
a letter there, not Quit. `Backspace` erases, `Ctrl+U` clears, and the row the
reader was on stays selected while the filter narrows the list. Press `Enter`
or `Escape` to keep the narrowed rows and return to movement, then `Enter` on
the selected entry to open it or `Escape` to return to the page. Out on a page,
`Alt+D` uses the browser's own download manager, so authenticated requests,
filenames, and download history behave as they do for an Alt-click in the
graphical browser. Inside the bookmarks list it removes the selected bookmark
instead, after asking. The list keeps its place: the bookmark that takes the
removed one's place is selected, or the one before it when the last entry was
removed. Plain letters are reserved for moving through the page, so every
command that acts on something carries `Alt` or `Ctrl`.

The select chooser, information, help and trace-log pages follow the same
rule: `j` and `k` move, and `/` opens the filter input.

The browser's password manager remains responsible for saved credentials.
TAWB can present its save-password prompt and identifies fields the browser
has filled. Password values are not copied into TAWB.

Browser-owned questions—such as extension installation, site permissions, and
JavaScript alerts—are shown in the terminal when the browser and Linux
accessibility bus expose them. Move to an answer and press `Enter`. `Escape`
leaves the question unanswered; `Alt+Q` returns to it later.

Pressing `Enter` on a file control opens a terminal path prompt. `Tab` completes
file names, `Enter` attaches the file, and `Escape` cancels.

## Print a page without the terminal interface

`--dump` opens one address or local HTML file, writes it as plain text, and
exits. Which text follows the front end: the ordinary one writes each AX block
as it reads, and `--front-end=lynx` writes the same Lynx presentation the
full-screen reader shows — named headings, numbered links, joined prose and
laid-out table columns. It writes no terminal controls, headings of its own,
line numbers, or startup progress, so it can be used by programs expecting a
text filter:

```sh
tawb --dump message.html
tawb --dump https://example.com
tawb --front-end=lynx --dump https://example.com
```

A Lynx dump uses the preferences TAWB has already saved, but never runs Lynx
or writes configuration; the import is done by an interactive or `--keyboard`
Lynx run. In an interactive Lynx session, `p` saves the page as it is currently
displayed instead; `--dump` is for non-interactive use.

`--dump` and `--keyboard` are flags on a reader front end, not front ends of
their own, and cannot be combined with each other. The `edb` front end has
neither a keymap nor a reading buffer, so it refuses both.

For example, use it as a Mutt HTML autoviewer with this `mailcap` entry:

```mailcap
text/html; tawb --dump %s; copiousoutput
```

Add `--keep-browser` to make repeated previews rejoin the same browser more
quickly. The temporary page used for each preview is still closed after it is
read. `--dump` uses an ordinary browser: scripts run and remote resources may
be fetched, just as they are during an interactive TAWB session.

## Common options

`tawb --help` prints the options and exits. The same options can be given on
the command line, in the settings file, or, where noted, in the environment.

### Updating

`tawb --update` asks GitHub for the latest release and compares it with
the version embedded in the running binary. It always reports the running
binary's path and whether that path and its directory are writable, even when
no update exists or the binary cannot be replaced.

If a newer release exists and the binary is writable, TAWB downloads the asset
for this machine, verifies its published SHA-256 digest, and replaces only the
canonical destination binary. A symlink used to launch TAWB is left in place.
The replacement is written through a temporary file in the destination
directory and removed if any step fails. A read-only binary is still checked
for updates, then reported and left unchanged with a non-zero exit status.
Network, download, checksum, and replacement failures also exit non-zero.

### Defaults for every run

Put command-line options in `$XDG_CONFIG_HOME/tawb/settings`, or
`~/.config/tawb/settings` when `XDG_CONFIG_HOME` is not set. The file accepts
the same option syntax as the command line, including quotes, escapes, blank
lines, and comments beginning with `#`. For example, this selects Firefox and
leaves it running so later sessions can rejoin it quickly:

```text
--browser firefox
--keep-browser
```

Command-line options are applied after these defaults and therefore take
precedence. Use `--no-keep-browser` for a single run that should close a browser
even when the settings file contains `--keep-browser`. Executable settings such
as `--reader-command` use the same quoting rules but do not expand `~`, shell
variables, globs, or command substitutions; use a command on `PATH` or an
absolute path.

### Keep or select a profile

TAWB creates its default profile under the XDG data directory, normally
`~/.local/share/tawb/`. Choose another profile with:

```sh
npm start -- --profile ~/browser-profiles/tawb https://example.com
```

Chrome and Firefox use separate default profile directories. Snap-packaged
browsers can access only paths allowed by Snap confinement, and a Flatpak
browser can write only its own data directory under `~/.var/app/<app id>/`;
TAWB chooses a reachable default automatically for both, and refuses a
`--profile` the browser could not open rather than letting the launch time
out.

Leave a browser running for a faster next start:

```sh
npm start -- --keep-browser https://example.com
```

### Attach to an existing browser

For Chromium, start the browser with a remote debugging port, then attach:

```sh
chromium --remote-debugging-port=9222
npm start -- --connect 9222
```

Attaching has limitations. In particular, Chromium's native dialogs may be
unavailable unless accessibility was enabled when the browser started, and
Firefox cannot add its bookmarks, history, and downloads agent to an arbitrary
already-running instance. An instance previously started with `--keep-browser`
retains that agent and makes all three lists available when TAWB rejoins it.

### Search configuration

Set a search URL template with `%s` where the encoded query belongs:

```sh
npm start -- --search 'https://www.google.com/search?q=%s'
export TAWB_SEARCH='https://html.duckduckgo.com/html/?q=%s'
```

### Link addresses

The status line says where the link under the cursor goes. `u` switches that
off and on while reading. Put `--no-link-address` in the settings file to
start with it off every time:

```sh
npm start -- --no-link-address
```

`U` shortens a link that stays on the site you are reading to its path alone,
so a link from `/a/b/c` to `/b` is announced as `/b` rather than repeating the
host every time. Links that leave the site keep their full address. Put
`--short-links` in the settings file to start with the short form every time:

```sh
npm start -- --short-links
```

### The alternate screen

By default the interactive interface uses the terminal's alternate screen, so
the screen you came from — a shell, another full-screen program, or the editor
you opened TAWB from — is restored exactly as it was when TAWB exits. Terminal
scrollback is not used while TAWB runs, because every page is re-readable
inside TAWB itself. To keep the session on the ordinary screen instead:

```sh
npm start -- --no-alt-screen
```

Put `--no-alt-screen` in the settings file to make it the default.
`--dump` never uses the alternate screen, since it writes no terminal controls
at all.

### Closing the tab a session opened

TAWB opens a tab for the page it reads. An interactive session normally leaves
that tab in the browser, and a browser kept with `--keep-browser` keeps it too.
When the page came from a file something else is about to delete — an HTML
attachment opened from a mail client, say — ask for the tab to be closed on
exit:

```sh
npm start -- --close-initial-tab-on-exit --keep-browser message.html
```

The tab is closed on an ordinary quit and on Ctrl-C. A tab that already existed
in a running browser is never touched. With `--keep-browser`, if the session's
tab is the last one open it is navigated to `about:blank` rather than closed,
because closing the last tab would shut the browser down and undo the point of
keeping it. Put `--close-initial-tab-on-exit` in the settings file to make it
the default; `--no-close-initial-tab-on-exit` overrides that for one run.

### Unicode on a physical Linux console

Speakup can receive many Unicode characters as they are first written, but
screen review on a physical virtual console is limited by the loaded console
font, and supplementary code points cannot pass through Speakup's 16-bit text
buffers. To keep webpage text stable when it is reviewed later, represent every
non-ASCII page character with an ASCII Unicode escape:

```sh
npm start -- --escape-unicode https://example.com
```

For example, `é`, `中`, and `😀` are displayed as `\u00E9`, `\u4E2D`, and
`\U0001F600`. This applies to all four page views, page titles, text shown while
editing a webpage field, live announcements, and page text repeated on the
status line. Browser interaction and submitted field values retain their
original Unicode. Put `--escape-unicode` in the settings file to enable it for
every run; `--no-escape-unicode` overrides that setting for one run.

Typographic punctuation is written in ASCII unless `--unicode full` asks for
the page's own characters. Smart quotes become `'` or `"`, en dashes become
`-`, em dashes become `--`, an ellipsis becomes `...`, and the other common
symbols in the punctuation table are spelled the same way. Unmapped symbols,
CJK punctuation and emoji are left alone. `--escape-unicode` applies after this
substitution, so text that is still non-ASCII is escaped as before.

```sh
npm start -- --unicode full https://example.com
```

### Diagnostic logging

TAWB does not create a diagnostic log by default. Add `--log` when
investigating a problem:

```sh
npm start -- --log https://example.com
```

The log is written to your home directory with a name such as
`~/.tawb.20260827140509.1234.log`. Choose another directory with `--log-dir`
or `TAWB_LOG_DIR`; TAWB creates it when possible. This is useful for a directory
mounted out of a container:

```sh
docker run -v "$PWD/tawb-logs:/logs" IMAGE npm start -- --log --log-dir /logs
```

Logs may contain addresses and other browsing details; inspect them before
sharing.

For a Firefox startup problem on a machine that cannot be inspected directly,
create a self-contained report with a fresh temporary profile:

```sh
npm run diagnose:firefox -- --log-dir /logs
```

Note the `--` before `--log-dir`: without it, `npm run` keeps the argument for
itself and the diagnostic never sees it. `--log-dir` is the only argument the
diagnostic takes, and anything else is refused rather than ignored, so a
mistyped flag cannot leave the report inside a container you cannot reach. The
diagnostic always writes a log, so it has no `--log` of its own.

The report records the OS and runtime, Firefox's WebDriver capabilities,
automation state around session creation, bounded browser output on a bot
check failure, and `navigator.webdriver` from several document lifetimes. Set
`TAWB_IMAGE_REVISION` in a container image to include its build identifier.

To check TAWB against Mozilla's newest stable, beta, and nightly Linux builds
in fresh containers, run:

```sh
npm run test:firefox-releases
# Or test selected channels:
npm run test:firefox-releases -- stable nightly
```

The channels run sequentially. Each container is limited by default to 1536 MB
of RAM with no additional swap, 256 MB of shared memory, 256 processes, and two
CPUs. Override those bounds with `TAWB_FIREFOX_MEMORY`,
`TAWB_FIREFOX_SHM_SIZE`, `TAWB_FIREFOX_PIDS_LIMIT`, and `TAWB_FIREFOX_CPUS`.
Logs are written below `firefox-diagnostics/`, or `TAWB_FIREFOX_LOG_DIR` when
set. The browser download is deliberately refreshed on every invocation so an
old Docker layer cannot masquerade as the latest release.

If Firefox was downgraded — the installed Firefox is older than the Firefox
that last used the profile — TAWB refuses to launch and names both versions.
Firefox itself will not open such a profile: it shows a warning window and
waits, which on a machine with no display is a browser that never finishes
starting. Install the newer Firefox again, move the profile aside so a new one
is made, or run Firefox once yourself with `--allow-downgrade -profile <dir>`,
which keeps the profile and can lose what the newer Firefox saved in it.

If a browser is unusually slow to create its profile, increase the startup
timeout. `--browser-timeout` takes seconds and applies to one run;
`TAWB_BROWSER_TIMEOUT` sets the default for a machine or a container image:

```sh
npm start -- --browser-timeout 120 https://example.com
TAWB_BROWSER_TIMEOUT=120 npm start -- https://example.com
```

Do not run TAWB as root. Modern browsers require their security sandbox and
normally refuse this mode of operation as root.

## Comparison with alternatives

### Lynx, ELinks, and w3m

Traditional text browsers are smaller, faster, easy to use over slow SSH
connections, and excellent for documents and simple forms. They can run
without a graphical browser or virtual display.

TAWB is much heavier because a complete desktop browser runs behind it. In
return, the browser—not TAWB—implements modern JavaScript and web APIs. Sites
that require client-side rendering, browser storage, complex authentication,
media controls, or modern component frameworks are therefore more likely to
work.

### edbrowse

edbrowse combines a line-oriented browser with an editor and is especially
powerful for users who prefer command-driven workflows. It is mature, compact,
and does not require a full graphical browser for every task.

TAWB instead offers immediate cursor navigation in a full-screen terminal and
delegates current web-platform behavior to Chrome or Firefox. It will consume
more memory and CPU, but avoids having to reproduce every browser API as sites
adopt it. An experimental edbrowse backend is also present for users interested
in combining the approaches; its integration details are documented in
`README-dev.md`. Run it as a front end, or through its own entry point — both
are the same program:

```sh
npm start -- --front-end edb
npm run edb -- --port 8080
```

### A graphical browser with Orca or another screen reader

A conventional browser and desktop screen reader provide the most integrated
and widely tested experience, including browser chrome, desktop dialogs, and
platform accessibility conventions. TAWB is not a replacement for every part
of that stack.

TAWB's advantage is control: a terminal-native linear buffer, configurable
bindings, low dependence on desktop UI conventions for page reading, and
multiple views when the site's accessibility tree fails. Its disadvantages are
a younger and less polished interface, fewer browser-chrome features, and the
need to understand terminal key behavior.

### Browser-backed terminal interfaces and automation tools

Projects such as Browsh also use a real browser, often aiming to reproduce the
visual page in character cells. TAWB instead presents semantic lines designed
for speech, braille, and direct keyboard navigation; it is not a visual text
rendering of the page.

Many automation tools launch a special headless or instrumented browser. That
is convenient for testing, but some bot-detection systems reject it. TAWB
starts a normal headed browser and attaches to it. This improves compatibility,
but requires a display or Xvfb and uses roughly the resources of an ordinary
browser.

## Limitations

Before choosing TAWB, be aware that:

- it is Linux-focused and currently distributed as source rather than as a
  system package;
- it uses substantially more memory and CPU than a traditional text browser;
- a graphical display or Xvfb is required even though the user interface is in
  the terminal;
- no alternative view can recover information that a site never provides or
  make every custom control operable;
- CAPTCHAs, bot protection, canvas-only applications, drag-and-drop interfaces,
  and browser-specific UI can still be difficult;
- native browser dialogs depend partly on Linux D-Bus and AT-SPI availability;
- terminal emulators disagree about some modified and function-key sequences,
  although bindings can be changed in the keyboard wizard;
- Firefox and Chromium expose different browser internals, so a few profile and
  attached-browser features differ between engines.

For implementation details, design decisions, tests, and the edbrowse backend,
see `README-dev.md` and `PORTING.md`.

## Getting help

Report public issues at https://github.com/bmmcginty/tawb/issues or email
`git@bmcginty.us`.

Private problem URLs are welcome by email. The maintainer will keep the details
of emailed reports confidential and will not judge anyone's browsing habits.
