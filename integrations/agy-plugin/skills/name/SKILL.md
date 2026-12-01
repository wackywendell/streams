---
name: name
description: "Set a manual title or switch automatic/manual title mode for the current Streams Session or its Stream."
---

# Streams name

Rename the current Streams Session or its parent Stream, or switch its title mode between `automatic` and `manual`.

## Steps

1. **Read the current Session**:
   ```sh
   streams session show agy/<conversation-id> --json
   ```
   - Use this conversation's real ID (`agy/$ANTIGRAVITY_CONVERSATION_ID`, or the conversation ID in context).
   - If not enrolled (`not-found`), tell the user and offer to enroll first (e.g. via `/streams:report`).
2. **Parse the user's request** (matching Pi's `/streams name`):
   - `<title>` or `session <title>` — set a manual Session title:
     ```sh
     streams session edit agy/<conversation-id> --title "<title>" --json
     ```
   - `stream <title>` — set a manual Stream title:
     ```sh
     streams stream edit <host_id>/<stream_id> --title "<title>" --json
     ```
   - `automatic` / `manual`, `session automatic|manual`, or `stream automatic|manual` — switch only the title mode without changing the text:
     ```sh
     streams session edit agy/<conversation-id> --title-mode automatic|manual --json
     # or
     streams stream edit <host_id>/<stream_id> --title-mode automatic|manual --json
     ```
   - If no arguments were provided, show the current Session and Stream titles (including whether each is `manual` or `automatic`) and ask what to change.
3. **Report the result concisely** (target, title text, and `manual`/`automatic` mode).
