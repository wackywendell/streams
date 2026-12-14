# Herdr UI design for Streams

This document defines the user experience and component boundaries for the Streams integration in `herdr-app`, targeting the format-5 entity CLI (`docs/cli-by-entity.md`) and session-owned references (`docs/session-references.md`). The design separates live workspace navigation in the left sidebar and tab bar from durable work inspection in the right panel. It restructures the right panel into three views (`Session`, `Stream`, and `All`) matching the Streams data model, adds folding, read-only preview of unopened work, and scoped record actions, and keeps open work discoverable after the terminal harness becomes idle.

## Terms

Each term below keeps one meaning throughout this document.

- A Stream is a durable catalog record representing one shared body of work, with a title, a goal, a short goal, and a derived work status computed from its member Sessions.
- A Session is a durable catalog record representing one agent conversation belonging to a Stream, with a title, a work status, a state, a recap, remaining work, a references map, and an artifacts map.
- A Reference is a saved `Document`, `Pr`, `Issue`, or `Link` entry owned by a Session in its `references` map.
- An Artifact is an immutable, read-only file saved under a Session in its `artifacts` map, displayed alongside References in `Session`.
- A Space is a `herdr-app` workspace in the left sidebar, containing one or more Tabs.
- A Tab is one tab in the top bar of a Space, hosting one or more terminal panes.
- Enrolled describes a local terminal running a live Pi agent whose `streams.session` label names a saved Session on this host. An enrolled Tab hosts at least one enrolled terminal.
- Primary agent terminal is the focused enrolled terminal inside a Tab, or the first enrolled terminal in Tab order when no enrolled pane is focused.
- The coordinator is the in-mod state controller inside `mods/streams` that calls the public `streams` CLI, reconciles terminal labels, opens Sessions, and publishes shared state.
- Work status is the durable catalog status (`active`, `waiting`, `blocked`, `parked`, `done`, or `closed`). Sessions store `status` directly; Streams derive `status` as the highest member Session status under `active > waiting > blocked > parked > done > closed`, or `active` when a Stream has no Sessions.
- Harness status is the live turn state reported by `herdr-app` for a running agent (`working`, `blocked`, `done`, or `idle`).
- Openness is whether a Session or Stream currently has a live enrolled terminal pane in `herdr-app`. A record with no live pane is unopened; the word `closed` refers strictly to the `closed` work status.

## Purpose

A user working across several Streams needs two distinct views of their work. The left sidebar and top tab bar answer what is open right now and where to switch next. The right panel answers what each piece of work is about, what remains, what references belong to it, and what other Streams exist whether open or unopened.

Today, two gaps break that workflow. First, harness status clears when a user views a finished agent turn, so an open Session whose work status is still `active` moves into the idle group and loses visibility. Second, the right panel blends Stream and Session fields into one view, renders openness and work status as competing badges side by side, prevents enrolled Tabs from reaching the full Streams list, and provides minimal actions on references and sessions.

This design gives each surface one clear responsibility. Enrolled Tabs display a compact work status glyph, and the left sidebar adds a folded `Active idle` section for open Sessions in other Spaces that are idle in the harness while still in progress in Streams. The right panel splits into `Session`, `Stream`, and `All`, separates openness from work status visually, supports symmetric read-only inspection of unopened Streams and Sessions, and adds folding, reference dropping, terminal closing, and status updates through the public entity CLI.

## Assumptions

The design relies on the following conditions.

- Single-user desktop `herdr-app` runs locally alongside `herdr-core` (`hc`) and the format-5 `streams` CLI (`docs/cli-by-entity.md`, `docs/session-references.md`).
- `mods/streams` mounts into `herdr-app` layout slots as defined in [herdr-app mod packaging](herdr-app-mod-packaging.md). Tab bar and left sidebar chrome mods live outside `mods/streams` and stay orthogonal to Streams by reading generic terminal marks from shared state; layouts with unmodified consumers render ordinary Herdr chrome.
- The public `streams` CLI is the sole reader and writer of catalog records, and `mods/streams` uses public entity commands (`stream`, `session`, `artifact`, `config`) with no custom integration RPC layer.
- `mods/streams` is the sole writer of `terminal.marks` in `herdr-app` shared state, and other mods treat that key as read-only by convention.
- Herdr's Space mods (`spaces`, `jj-spaces`, `worktree`, and `jj-workspace`) own git worktree and jj workspace creation and deletion.

## Guarantees

Users and mod authors can observe seven guarantees from this design.

1. Single status grammar. Every Stream or Session row in the right panel shows at most one work status badge. Openness appears through icon treatment or secondary count text, so two status badges never appear side by side on one row.
2. Quiet work stays discoverable. Each enrolled Tab displays the work status glyph of its primary agent terminal, and the left sidebar's folded `Active idle` section lists every open Session in another Space whose harness status is `idle` while its work status is `active`, `waiting`, or `blocked`.
3. Consistent drill-down navigation. Clicking any Stream in `All` always displays `Stream`; clicking any Session in `Stream` always displays `Session`. When the clicked Stream or Session has a live enrolled pane, `herdr-app` focuses that pane without launching new terminals. When it is unopened, the right panel previews it in place without launching terminals.
4. Clear detached preview state. Whenever `Stream` or `Session` displays a record that differs from the active Tab's record, a top context bar identifies the preview state, names whether the record is unopened, and provides navigation back (`← All` or `← Stream`, plus `Back to current` whenever the active Tab is enrolled, and a `Resume` button when previewing an unopened Session). External Tab changes, external Space changes, or returning to the active Tab clear the preview override.
5. Explicit, scoped actions. `Drop` writes `dropped` to a Session's `Document`, `Pr`, `Issue`, or `Link` Reference via `streams session edit --drop-reference` so automatic reporting leaves it dropped; `Artifact` rows provide read-only open and copy actions only. `Close terminal` closes only the live pane from the UI without deleting or closing the Session record (normal agent shutdown hooks may mark an `active` Session `parked`). Status actions write only valid Session statuses so derived Stream status remains truthful.
6. Clear worktree boundary. Streams UI actions leave git worktrees and jj workspaces intact, keeping checkout cleanup in Herdr's Space menu.
7. No duplicate CLI calls across mods. Tab bar and left sidebar mods read Streams status from shared state published by `mods/streams` and never invoke the `streams` CLI themselves.

## Alternatives considered

Three alternatives were evaluated and rejected during design.

- Keep a single blended right-panel view. Showing Stream goals, current Session progress, References, and sibling Sessions in one scrollable panel hides full recaps during active work and mixes Session-owned References with Stream-level navigation. Splitting into `Session`, `Stream`, and `All` matches the format-5 records one to one.
- Ship forked `tabs` and `agents` mods inside the `streams` package. Forked chrome mods break composition with other layout packages such as `jj-tabs`, violating [herdr-app mod packaging](herdr-app-mod-packaging.md). Publishing generic `terminal.marks` to shared state preserves single-writer ownership while keeping any tab bar or sidebar mod orthogonal to Streams.
- Launch terminals on primary click for unopened Sessions. Making primary click on unopened Sessions in `Stream` call `session resume` prevents read-only inspection of recaps and references on finished or parked work and risks reactivating parked Sessions accidentally. Opening an unopened Session in read-only `Session` preview on primary click, paired with a hover `▶` Resume button and a `Resume` button in the preview header, keeps both inspection and resuming one click away.

## Implementation

### Pieces

The design spans four pieces across `herdr-app` mods and the coordinator in `integrations/herdr-app/state.js`, requiring no Rust CLI changes beyond the format-5 entity CLI.

#### 1. Host-wide observation and shared publication

`mods/streams` stays mounted in `pane.header.content` (`role = "frame"`, `reveal = "always"` in `integrations/herdr-app/layouts/streams.json`), so the coordinator observes local terminals continuously even while the right panel is hidden. On each observation cycle, `runningSessionTerminals` identifies every local live enrolled terminal across all Spaces from `streams.session` labels and live Pi agent state. The coordinator extends its observation key and refresh pass to keep all three datasets fresh regardless of whether the active Tab is enrolled.

- Active or previewed record details via `streams session show KEY --json` and `streams stream show KEY --json`.
- Off-tab live enrolled Sessions (any terminal in `runningSessionTerminals` whose Session is not already in the active Stream's `sessions`) in one batched `streams session list --key KEY... --all --fields key,stream_id,title,status,state --json` call.
- Local host Streams via `streams stream list --local --all --json --fields key,title,goal,status,active_sessions,total_sessions,last_activity_ms`, fetched on refresh notices and when viewing `All`.

Each cycle prunes exited or unenrolled terminals from `coordinator.frames` against `runningSessionTerminals`. After refreshing, the coordinator translates each enrolled terminal's work status into a generic mark and writes `terminal.marks` to `herdr-app` shared state, keyed by local terminal address.

```json
{
  "term-abc": {
    "symbol": "●",
    "color": "ansi2",
    "attention": true,
    "label": "Active",
    "source": "streams"
  }
}
```

Participating tab bar mods read `shared("terminal.marks")` for each Tab's primary agent terminal and draw its `{ symbol, color }` glyph beside the Tab label without referencing Streams concepts. Participating left sidebar agent views (including Focused mode) read the same map to draw glyphs on idle rows and collect open terminals in other Spaces whose harness status is `idle` while `attention` is `true`. Those entries appear inside a dedicated `Active idle` section that starts folded and displays its count in the header; clicking an entry focuses its pane.

#### 2. Right panel navigation and views

The right panel header holds a three-way segmented switcher (`Session`, `Stream`, `All`) alongside a compact refresh icon button (`Refresh` tooltip). Each view maps directly to one record level. The user's preferred view (`preferredView`, defaulting to `Session`) changes only on explicit clicks in the panel (switcher buttons, Stream or Session rows, the Stream breadcrumb, or preview navigation buttons), and never resets on external Tab or Space switches. On each Tab, the panel shows the closest available view at or below `preferredView` (`Session` falls back to the Space's Stream, and `Stream` falls back to `All`). When an unenrolled Tab sits in a Space with live enrolled siblings, the Space's Stream resolves to the last-focused Stream in that Space (or the first live enrolled Stream in layout order), so opening a new Tab in an active Space falls back to `Stream` while keeping `preferredView` at `Session` and snaps back to `Session` as soon as the Tab enrolls or focus returns to an enrolled Tab. In a new Space with no enrolled Tabs, both `Session` and `Stream` are disabled with short tooltips (`Tab not enrolled`, `No stream in space`) and the panel falls back to `All`. Detached preview overrides (`previewStreamKey` and `previewSessionKey`) remain separate from `preferredView` and clear automatically on external Tab or Space switches.

- `Session` displays the active Tab's enrolled Session, or an unopened Session opened for preview from `Stream` via `streams session show KEY --json`. When displaying a previewed unopened Session, a top context bar identifies it as unopened and provides `← Stream`, a `Resume` button, and `Back to current` (whenever the current Tab or Space has a Stream). A compact Stream breadcrumb (`≋ Stream title`) sits at the top and switches to `Stream` on click, accompanied on the right by a compact `@host` chip whenever the Session belongs to a different host than the active Space. Below it appear the Session title (double-click to rename inline when writable), its status dropdown pill (`<icon> <status> ▾`, opening an anchored status picker popover directly; read-only without a caret when on an offline or unlinked foreign host), and the full `state`, `recap`, and `remaining` fields (or a muted `Waiting for first checkpoint…` hint on an open active Session before its first checkpoint). A collapsible `References` section follows, starting expanded when populated and holding this Session's non-dropped `references` and its `artifacts`; unavailable or missing references show an inline warning icon beside the title whose tooltip gives the reason, and each card floats its `⋮` button at the top-right on hover with matching title padding so `↗` and warning icons stay reachable. `Session` omits sibling session lists because sibling Sessions belong to the Stream record. On an unenrolled Tab with no previewed Session, the `Session` switcher segment is disabled with tooltip `Tab not enrolled`.
- `Stream` displays the active Tab's Stream or an unopened Stream previewed from `All` via `streams stream show KEY --json`. When the displayed Stream differs from the active Tab's Stream, a top context bar identifies the detached preview and provides `← All` (plus a compact `@host` chip when the Stream belongs to a different host than the active Space) on the left and `Back to current` on the right (or only `← All` when the active Tab is unenrolled). The body shows the Stream title (double-click to rename inline when writable), its read-only derived work status badge (tooltip `Derived from sessions`), a `⋮` menu (including `Rename…` and `Copy stream ID`), its full `goal`, and a collapsible `Sessions` roster starting expanded with a `↕ Recent` / `↕ A–Z` sort toggle (defaulting to recency). Within the roster, Sessions are partitioned by openness first and then archive into three foldable sections (`Open`, default open, containing every Session with a live terminal regardless of status so finished open tabs remain visible; `Not open`, default open, containing unopened `active`, `waiting`, `blocked`, and `parked` Sessions; and `Done & closed`, default closed, automatically expanded if it is the only non-empty section). Open Sessions display their full-opacity harness icon and unopened Sessions appear muted with an outline marker. On each Session card, Line 1 aligns the clickable status badge flush right (read-only when the owning host is offline or unlinked) so it never shifts on hover, while Line 2 displays the short state alongside relative age at rest and swaps that trailing age slot for hover `×` (Close terminal) or `▶` (Resume) beside `⋮` on hover. For open Sessions, "Recent" ordering and displayed age blend catalog `updated_at_ms` with Herdr's live `AgentInfo.since` (`max(updated_at_ms, agent.since)`); whenever `agent.since` is fresher than the last catalog checkpoint, a subtle accent dot and tooltip (`Live agent activity … (catalog saved …)`) distinguish live activity from catalog writes (also shown beside the Session header status pill). Clicking any Session row opens `Session` (focusing its live pane if open, or opening the read-only preview with the unopened header if unopened).
- `All` displays every local Stream on the host from any Tab (with a host-scope toggle to browse all synced hosts). Its toolbar provides text search and a `↕ Recent` / `↕ A–Z` sort toggle (defaulting to recency). Streams are partitioned into the same three foldable sections as `Stream` (`Open`, default open, for any Stream with at least one open enrolled terminal; `Not open`, default open, for unopened `active`, `waiting`, `blocked`, and `parked` Streams; and `Done & closed`, default closed, automatically expanded while a search query is active or when it is the only non-empty section). The active Tab's or Space's current Stream row carries a selected highlight. Each row shows `≋`, the Stream title, one derived work status badge, and relative age on the top line. The second line shows `active_sessions`, openness derived from live enrolled terminals (`M open` or `none open`), and the Stream's short goal, such as `2 active · 1 open · short goal` or `2 active · none open · short goal`. Clicking a row switches the panel to `Stream`; if the Stream already has an open enrolled pane, the coordinator focuses that pane via `pane.focus`, preferring the target Space's active Tab when enrolled in that Stream and otherwise selecting the first live enrolled pane in layout order.

In the pane header (`frame` role), the enrolled Session chip (`· ● <Session title>`) appears only on multi-pane split tabs where the tab bar cannot label every pane. Single-pane tabs leave the Session name and status to the tab bar so the pane header displays only the program icon, program name, working directory, and pane controls.

Each view (`Session`, `Stream`, `All`) owns an independent scroll handle, and section fold state (`References` in `Session`, `Sessions` in `Stream`) persists locally in the view instance across Tab switches. Any external Tab or Space focus change clears the preview override so the right panel tracks the newly focused Tab.

#### 3. Right panel interactions and menus

Row menus use Herdr's native popover overlay (`⋮` button and right-click on rows) so secondary actions stay out of the way during scanning. Actions are segmented by target kind to match format-5 record rules.

| Surface | Primary click | Hover / menu actions |
| --- | --- | --- |
| `Document` reference row (`Session`) | Open in configured viewer (`session document read` or `view`) | Open in editor (`session document view`), Copy path, Drop |
| `Pr`, `Issue`, or `Link` reference row (`Session`) | Open in browser | Copy URL, Drop |
| `Artifact` row (`Session`) | Open in read-only viewer (`artifact read` or `view`; refreshes in place in native mode or focuses existing pane) | Open in editor (`artifact view --mode editor` on read-only temp copy), Copy artifact key |
| Open `Session` row (`Stream`) | Focus live pane and open `Session` | Hover `×` button and menu `Switch to`, `Rename…`, `Move to stream…`, `Close terminal`, Set status (`Active`, `Waiting`, `Blocked`, `Parked`, `Done`, `Closed`) |
| Unopened `Session` row (`Stream`) | Preview read-only in `Session` | Hover `▶` button and menu `Resume`, `Inspect`, `Rename…`, `Move to stream…`, Set status (`Active`, `Waiting`, `Blocked`, `Parked`, `Done`, `Closed`) |
| `Session` header (`Session`) | Status dropdown pill (`<icon> <status> ▾`) opens status picker; breadcrumb `Move…` button opens Move-to-Stream picker; double-click title to rename inline | `⋮` menu (`Rename…`, `Move to stream…`, `Close terminal` or `Resume`, `Copy session ID`), `Resume` button (in unopened preview bar), Set status (`Active`, `Waiting`, `Blocked`, `Parked`, `Done`, `Closed`), Space-mismatch strip (`Go to space`) when live tab sits outside its Stream's primary Space |
| `Stream` header (`Stream`) | Double-click title to rename inline | `Rename…`, Open all active sessions, Park all, Close all, Copy stream ID, Delete empty stream |

Action execution uses existing format-5 CLI commands directly from the coordinator.

- `Drop` runs `streams session edit SESSION_KEY --drop-reference REF_KEY` on `Document`, `Pr`, `Issue`, and `Link` References. `Artifact` rows omit `Drop` (permanent removal uses `artifact delete`), while supporting read-only `Open in editor` via a temporary `0o444` copy so catalog storage is never written by an editor.
- Command palette entries (`mod.json` `"palette"`) expose `Streams: Toggle panel` (`streams.toggle`), `Streams: Refresh` (`streams.refresh`), and `Streams: Move session to stream…` (`streams.move`), handled once per invocation across shown `sidebar`/`frame` copies via `nextCommand()`. `streams.move` ensures the Streams panel is shown and opens the Move popover for the focused enrolled Session (or previewed Session in `Session` view) without changing `preferredView`.
- `Rename…` (and double-clicking a `Session` or `Stream` header title) opens an inline text input (`Enter` saves, `Esc` cancels) that runs `streams session edit KEY --title TITLE` or `streams stream edit KEY --title TITLE`, marking the title manual so automatic checkpoints preserve it.
- `Move to stream…` (from a `Stream` Session row, the `Session` view breadcrumb `Move…` button or `⋮` menu, or `streams.move` in the command palette) opens a searchable popover listing other Streams on the same host along with live Space context (`same space`, open count, Space name when different from Stream title, and a muted folder-mismatch hint when the target Space's folder differs from the Session's directory). Typing any title also offers `+ Create "<title>"` (`Create & Move`), which runs `streams stream create --title TITLE --json` on the owning host before moving. Confirming runs `streams session edit SESSION_KEY --stream TARGET_STREAM`, updates `streams.stream` on any live terminal running that Session, and refreshes both the source and target Streams. Moving a Session leaves any live terminal's process directory, Herdr Space placement, and saved worktree directory untouched, preserving Guarantee 6; when a live tab sits outside its Stream's primary Space, `Session` view surfaces a quiet Space-mismatch strip with `Go to space`.
- `Set status` on a Session runs `streams session edit SESSION_KEY --status STATUS` for any of the six statuses (`active`, `waiting`, `blocked`, `parked`, `done`, `closed`), greying out the Session's current status.
- `Stream` header bulk actions reflect that format-5 Stream status is purely derived from member Sessions, preventing invalid Stream-level overrides. `Open all active sessions` invokes `openWork` with explicit `sessions` filtering to `status === "active"` only (avoiding launching `parked` Sessions) and is greyed out when no `active` Sessions exist. `Park all` is enabled when any member Session is `active`, `waiting`, or `blocked` (greyed out otherwise) and runs `streams session edit KEY --status parked` on each of those Sessions so the Stream derives `parked`. `Close all` is enabled when any member Session is neither `done` nor `closed` (greyed out otherwise) and runs `streams session edit KEY --status closed` on each open member Session. `Delete empty stream` is enabled only when the Stream has zero member Sessions and runs `streams stream delete KEY --json`.
- `Resume` invokes `openWork` for that single Session (`hc run ... streams session resume KEY`).
- `Close terminal` calls `pane.close` for that Session's live pane.

Sidebar dropdowns and context menus render through GPUI's native `Popover` component inside the sidebar view, anchored directly to their trigger buttons so clicking an open trigger toggles the menu closed cleanly, supporting `↑`/`↓` (`j`/`k` in action menus, arrow keys in the searchable Move popover), `Enter`, and `Esc` keyboard navigation, and executing actions directly on the sidebar's task context. Ephemeral sidebar interactions (open menu, inline rename, Move popover) share one mutually exclusive interaction state that resets automatically on external Tab or Space switches. While refreshes or catalog writes are in flight, the panel enforces per-key exclusion through a unified `pending` map and surfaces pending indicators (spinning refresh icon, muted pending status pill, inline bulk-action label, spinning resume icon, and muted moving/renaming states) so local and remote SSH operations provide immediate feedback. After any catalog write succeeds (or partially succeeds on a bulk action), the coordinator advances `readGeneration` and bumps the owning machine's cache epoch so older background reads cannot overwrite fresh state, runs a targeted authoritative refresh (`streams session show` for the touched Session when applicable and `streams stream show` for affected Streams) into the normalized `sessions` and `streams` maps, republishes `terminal.marks`, and wakes mounted views via role-scoped in-module waiters (waking pane headers only when frame-visible metadata changed). The coordinator tracks background `readError` and user-triggered `actionError` separately so routine observation refreshes never erase an unread action error. CLI errors are parsed from structured JSON on both `stdout` and `stderr`; when `Resume` fails because a Session's saved folder no longer exists, the banner explains the missing path and repository URL and offers a `Copy command` button with the ready-to-edit `streams session edit --directory` command. Every failed action pins an error banner directly beneath the panel header (above the scroll region) and sends a native Herdr error toast via `notify()`.

#### 4. Coordinator and modular UI structure under `integrations/herdr-app/`

`integrations/herdr-app/state.js` owns the coordinator and pure helpers, while `main.js` is a thin `View` lifecycle shell delegating to role and view modules (`runtime.js`, `ui.js`, `popovers.js`, `frame.js`, `viewer.js`, `sidebar.js`, `view_all.js`, `view_stream.js`, `view_session.js`). Four core mechanisms implement this design on top of the format-5 entity CLI without adding Rust commands or RPC envelopes.

1. Normalized store, synchronous live indexing, and per-record version tokens. Keep canonical `sessions`, `streams`, and per-`(machine, scope)` `lists` maps in the coordinator, derive active enrollment and Space Stream fallback synchronously via `indexLive` and `syncContext` before each render, stamp cached records with per-session/stream/list version tokens derived from epochs and `streams.saved` labels, discover host identity via `streams catalog label --json`, batch off-tab live enrolled Sessions (`session list --key ...`), and publish generic `terminal.marks` to `herdr-app` shared state.
2. Separate view preference, detached previews, and role-scoped view wakeups. Store `preferredView` (`session`, `stream`, or `all`, persisted only on explicit `setView` clicks) independently from `previewStreamKey` / `previewSessionKey`, fetch `session show KEY --json` when previewing an unopened Session, clear preview overrides synchronously on external Tab or Space changes, and wake only sidebar waiters for sidebar-local UI updates (waking pane frames only when frame-visible metadata changes).
3. Focus-only navigation for open records. Clicking an open Stream in `All` or an open Session in `Stream` focuses an observed live enrolled pane via `pane.focus` while landing on `Stream` or `Session` respectively, without running `openWork`.
4. Entity CLI mutations, unified pending guards, and persistent error surfacing. Wire `dropReference` (`session edit --drop-reference`), `setSessionStatus` (`session edit --status`), `renameSession` / `renameStream` (`session|stream edit --title`), `moveSessionToStream` (`session edit --stream` plus live `streams.stream` relabel), `parkAllSessions`, `closeAllSessions`, `deleteStream`, and active-only `openAllActiveSessions` directly onto `this.exec(this.streamsBin, ...)`, enforcing per-key in-flight exclusion via `pending` and reporting failures through `actionError` (pinned banner with `Copy` and `×` controls) and Herdr's native `notify()` toast.

### Architecture diagram

```text
+-------------------------------------------------------------------------+
| herdr-app window                                                        |
|                                                                         |
| +--------------------+ +----------------------------------------------+ |
| | Left sidebar       | | Tab bar                                      | |
| |                    | | [ Tab A * ] [ Tab B v ] [ Tab C o ]          | |
| | Spaces             | |   (reads shared terminal.marks)              | |
| |  - space-1         | +----------------------------------------------+ |
| |  - space-2         | | Main terminal pane    | Right panel          | |
| |                    | |                       | [Session|Stream|All] | |
| | Agents / Focused   | |                       |                      | |
| |  - Needs you       | |                       | Session              | |
| |  - Working         | |                       |  Stream link         | |
| |  > Active idle (2) | |                       |  State/Recap/Rem     | |
| |    (reads shared)  | |                       |  v References [...]  | |
| +--------------------+ +-----------------------+----------------------+ |
+--------------------------------------------------------------|----------+
                                                               |
                                    writes shared              | public entity
                                    terminal.marks             | CLI commands
                                           ^                   v
                                    +--------------+    +--------------+
                                    | mods/streams |<-->| streams CLI  |
                                    | coordinator  |    | (format 5)   |
                                    +--------------+    +--------------+
```

In this layout, `mods/streams` owns all calls to the format-5 `streams` CLI, renders the three-view right panel, and publishes generic terminal marks into shared state for participating tab bar and left sidebar mods to read.

### Walkthrough

Suppose a user is working on two Streams, `Billing API` in Space 1 and `Herdr UI` in Space 2.

1. In Space 1, an agent on `Billing API` finishes a design phase and stops. The harness marks it `done`. The user switches to Space 1, reads the reply, and switches back to Space 2 to answer a blocked agent on `Herdr UI`. Viewing Space 1 cleared the harness `done` badge, so `Billing API` is now `idle` in Herdr while its Session work status remains `active` in Streams.
2. Twenty minutes later, the user finishes the turn in Space 2 and checks what else is open. In the left sidebar's Focused view, the folded `Active idle (1)` section shows `Billing API · Design phase`. Clicking it focuses Space 1.
3. In Space 1's tab bar, the `Design phase` Tab displays the `active` glyph while a finished sibling Tab displays `✓`.
4. The right panel follows the active Tab and opens on `Session`. The user reads the full recap, remaining work, and the already-expanded `References` list, clicks a PR to open it, and opens the `⋮` menu on an outdated scratch note to click `Drop`. The coordinator runs `streams session edit KEY --drop-reference REF_KEY`, the catalog saves the drop, and the reference disappears from the list.
5. Next, the user clicks `All` in the right panel to check unopened work. The list shows `Docs cleanup` with `● waiting` on the right and `1 active · none open` on the subtitle line. Clicking `Docs cleanup` switches the right panel to `Stream` for `Docs cleanup` without launching any terminals, showing the top context bar `← All` and `Back to current (Billing API)`.
6. Clicking the unopened Session row inside `Docs cleanup` opens a read-only preview in `Session` showing an unopened preview header with `← Stream`, `Resume`, and `Back to current`, along with the Session's recap and references (without launching a terminal). After confirming no action is needed yet, the user clicks `Back to current`, returning the panel to `Billing API`.

## Failures

Each failure case names the guarantee it tests and explains how the system behaves.

- Unenrolled active Tab (tests Guarantees 3 and 4). When the active Tab has no enrolled Session, the right panel defaults to `All` and mutes the `Session` switcher segment. Clicking an unopened Stream opens `Stream` with only `← All` in its top bar, and clicking one of its Sessions opens a read-only `Session` preview with `← Stream` and `Resume` (no `Back to current` button because no current Session exists).
- Write or resume action fails or times out (tests Guarantee 5). If `Resume`, `Drop`, `Rename`, `Move to stream`, `Set status`, `Park all`, `Close all`, or opening a reference returns a non-zero exit code from `streams` or `hc`, the coordinator keeps the cached view unchanged, displays a pinned error banner beneath the panel header with `Copy` and `×` controls, and posts an error toast via Herdr's `notify()`. Background refreshes update only `readError` and leave `actionError` visible until dismissed or replaced by a later action. When `Resume` fails because a Session's saved worktree directory was deleted, the error names the Session, missing path, and saved repository URL without switching Spaces. For bulk Stream actions (`Park all`, `Close all`), any Sessions that succeeded before an error remain saved, the banner names the failing Session, and a fresh refresh displays the exact saved state.
- `streams` CLI unavailable at startup (tests Guarantee 7). `mods/streams` leaves `terminal.marks` empty and shows the error message inside the right panel. Participating tab bar and left sidebar mods observe an empty map and draw ordinary Herdr chrome without spawning subprocesses or showing broken status glyphs.
- External Tab or Space switch during detached preview (tests Guarantee 4). If the user previews unopened Stream B or one of its Sessions while in Space A and then switches to Space C via a shortcut or the left sidebar, `syncContext` detects the active Tab or Space change synchronously before render and clears the preview override. The right panel follows Space C's active Tab automatically.
- Closing a terminal that already exited (tests Guarantee 5). If the user opens a Session row's menu while its terminal is exiting and clicks `Close terminal`, `pane.close` is a harmless no-op on the missing pane and the saved Session record stays intact. The next observation updates the row's openness marker to unopened.
- Stale `streams.session` label on a terminal (tests Guarantees 2 and 7). If a terminal carries a `streams.session` label whose Session no longer exists, `session show` returns `not-found`; the coordinator records that key in `staleSessionKeys` (cleared on manual refresh) and excludes that terminal from enrollment, pane header pills, and `terminal.marks` without surfacing a false badge or error banner.
