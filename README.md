# Antigravity CLI Connector

This Gety custom connector indexes local Antigravity CLI (`agy`) conversation
transcripts as searchable markdown documents.

## Scope

- Creates one `agy_cli:session` document per indexable Antigravity CLI
  conversation under `~/.gemini/antigravity-cli/brain/<conversation-id>/`.
- Prefers `.system_generated/logs/transcript_full.jsonl` so long user prompts
  and assistant answers are never truncated, falling back to `transcript.jsonl`
  when needed.
- Enriches each conversation with its title from
  `~/.gemini/antigravity-cli/annotations/<conversation-id>.pbtxt` and
  `~/.gemini/antigravity-cli/conversation_summaries.db` (copied safely to the
  session temporary directory before reading so WAL files and live locks never
  interfere with `agy`).
- Falls back to the first user prompt when no title exists.
- Adds a `## Session` block with Session ID, Workspace roots, Model, and (for
  subagents) Parent Session and Agent name.
- Indexes user prompts (unwrapping `<USER_REQUEST>` tags and dropping injected
  metadata) and visible `Antigravity CLI` responses.
- Never indexes internal `thinking` traces or `GENERIC` tool outputs.
- Skips prompt-only conversations that do not yet have a visible assistant
  response.
- Can include brief tool call summaries via `include_tool_calls` (off by
  default).
- Can include spawned subagent conversations via `include_subagents` (off by
  default).
- Runs inside Gety's 0.7.0+ sandbox with least-privilege `permissions.read`
  entries scoped only to the required Antigravity CLI paths under `~`.
- Tracks transcript file fingerprints and metadata fingerprints in connector
  state so unchanged transcripts are never re-read, while `/rename` title
  updates and deleted conversations reconcile incrementally.

## Permissions

The connector declares read-only sandbox access to:

- `~/.gemini/antigravity-cli/brain`
- `~/.gemini/antigravity-cli/annotations`
- `~/.gemini/antigravity-cli/conversation_summaries.db` (plus optional SQLite
  `-wal`, `-shm`, and `-journal` sidecars)

No network, environment variable, or subprocess execution permissions are
requested.

## Files

- `manifest.json` declares connector metadata, sandbox permissions, config form,
  and `dist/main.js` runtime entry.
- `package.json` mirrors `manifest.json` in its `gety` field via
  `deno task sync`.
- `assets/antigravity.svg` is the connector icon shown in Gety.
- `src/index.ts` contains the connector poll loop and incremental state logic.
- `src/agy_log.ts` contains Antigravity CLI scanning, SQLite summary reading,
  `.pbtxt` annotation parsing, JSONL streaming, and markdown rendering.
- `src/index.test.ts` contains unit and integration tests.
- `dist/main.js` and `dist/main.js.map` are the bundled outputs loaded by Gety.
- `vendor/gety-deno/` contains Gety's SDK and host runner for type-checking and
  sandboxed local runs.

## Build and Verify

```bash
deno task verify
deno task build
```

If Deno is not on your global `PATH`, use the Deno binary bundled with Gety (for
example `%LOCALAPPDATA%\Gety\deno.exe` on Windows).

`deno task verify` syncs `package.json`, formats code, runs lint fixes,
generates `src/gen/manifest.d.ts`, type-checks all sources, runs tests, and
bundles `dist/main.js`.

## Local Sandboxed Runner

```bash
cp .env.example .env
deno task runner -- --reset-state
```

`dev/runner.ts` launches the connector in a separate Deno process with the exact
sandbox flags derived from `manifest.json`, matching Gety's runtime contract.
Snapshots are written under `dev/runs/<timestamp>/`.

## Install In Gety

1. Open Gety, then go to Settings -> Connectors.
2. Click **Install from local folder** and select this `gety-agy-cli-connector`
   folder.
3. Review the read-only `~/.gemini/antigravity-cli/...` permissions and click
   **Allow**.
4. Configure whether tool call summaries or subagent sessions should be indexed,
   then click **Install**.

After editing code under `src/`, run `deno task build`, then click More actions
(...) -> **Restart** in Gety. After editing `manifest.json`, delete and
reinstall the connector from the local folder so Gety re-reads the manifest.
