---
name: report
description: "Checkpoint and update the current Antigravity CLI conversation's Streams Session and Stream record now, honoring any optional user instructions."
---

# Streams report

Record or refresh the durable Streams Session (and, when automatic, Stream) progress for this Antigravity CLI conversation. Honor any extra instructions the user passed after `/streams:report`.

## Steps

1. **Identify this conversation**: use the real ID as `agy/<conversation-id>` (never invent or reuse another session's ID).
2. **Read current persisted state** before writing:
   ```sh
   streams config get naming --json
   streams session show agy/<conversation-id> --json
   ```
   If enrolled, also run `streams stream show <host_id>/<stream_id> --json`.
3. **If unenrolled**:
   - Inspect open local Streams (`streams stream list --local --json`) and, if `HC_TERMINAL_ID` is set, check `hc get "$HC_TERMINAL_ID" --json` for a pre-bound `streams.stream` label.
   - Pick the matching Stream (or create one with `streams stream create --title "<Title>" --title-mode automatic --json`).
   - Enroll this session:
     ```sh
     streams session create agy/<conversation-id> --stream <stream_key> --title "<Lane>" --title-mode automatic --directory "$PWD" --json
     ```
   - If `HC_TERMINAL_ID` is set, update Herdr labels:
     ```sh
     hc label "$HC_TERMINAL_ID" streams.session=<session_key> streams.stream=<stream_key>
     ```
   - Re-read the created Session and Stream records.
4. **Update the Session with `before` guards**:
   - Pipe `{"changes": {...}, "before": {...}}` into:
     ```sh
     streams session edit agy/<conversation-id> --input - --json
     ```
   - Include `before` values from the persisted record for every unit you change.
   - Set `status` (`active`, `waiting`, `blocked`, `parked`, or `done`; only set `closed` if the user explicitly asked), `recap` (`{ text, short }`), `next` (`{ text, short }` or `null`), and any new or updated `references` (never restore `dropped` references and never overwrite manual reference `name`/`purpose`/`role`).
   - Only change `title` if `!session.title.manual` and `naming.session == "automatic"` (unless the user explicitly requested a title change).
   - If the CLI exits with code `3` (`not_written`), report which units were skipped rather than blindly retrying.
5. **Update automatic Stream fields when appropriate**:
   - Only if `stream.title.manual == false` (with `naming.stream == "automatic"`) or `stream.goal` is absent/automatic and genuinely improved, run `streams stream edit <stream_key> --input - --json` with matching `before` checks.
6. **Confirm concisely** what was saved (Stream, Session title, status, recap, next).
