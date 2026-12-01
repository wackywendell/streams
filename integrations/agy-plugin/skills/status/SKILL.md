---
name: status
description: "Show the current Antigravity CLI conversation's Streams Session and Stream status, or list active local Streams when unenrolled."
---

# Streams status

Inspect the durable Streams record for this Antigravity CLI conversation without modifying it.

## Steps

1. Use this conversation's real ID (`agy/$ANTIGRAVITY_CONVERSATION_ID`, or the conversation ID in context). Never invent an ID or copy another session's ID.
2. Run:
   ```sh
   streams session show agy/<conversation-id> --json
   ```
3. **If enrolled:**
   - Also read its parent Stream:
     ```sh
     streams stream show <host_id>/<stream_id> --json
     ```
   - Summarize concisely:
     - **Stream**: title (and whether manual), status, goal.
     - **Session**: title (and whether manual), status, `recap`, `next`, active references, and artifacts.
4. **If not enrolled (`not-found`):**
   - State that `agy/<conversation-id>` is not enrolled yet.
   - Run `streams stream list --local --json` and show recent open local Streams (excluding `done`/`closed` unless relevant to the current repo).
   - Offer to enroll this conversation into a matching Stream or create a new one (or use `/streams:report`).
