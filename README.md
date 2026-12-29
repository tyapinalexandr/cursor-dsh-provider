# Grok Build

English | [Русский](README.ru.md) | [中文](README.zh.md)

Exposes Grok Build models in DeepSeek Harness and DeepSeek Desktop as the `cursor`
LLM provider, through the official `@cursor/sdk` and your own API key.
DSH keeps the agent loop, the attached tools and their permission prompts;
Cursor is the model runtime behind the route.

Only model calls leave the app: the transcript and the tool results you would
send to any provider travel to Cursor unchanged. Cursor's own agent tools stay
off, apart from the server-side web search and fetch described below.

## What it does

On activation the Host half:

1. resolves the API key: the key saved on the plugin page first, then DSH
   credentials under `refs:`, then the launch environment variable named by
   `apiKeyEnv` (default `CURSOR_API_KEY`),
2. reads the live model catalog from Cursor when a key is present, and
   publishes it to the plugin page as `liveCatalog` / `liveCatalogStatus`, with
   `liveCatalogError` carrying the reason when a fetch fails,
3. registers the `cursor` route with its model discovery, so chat pickers and
   Settings → Models → Grok Build list the account's own models.

Starting without a key is not an error: the catalog then holds the one
fallback model `default` (`Cursor Default`). The first turn stops with
`MISSING_CREDENTIAL` before anything reaches Cursor, naming where to put the
key.

Model ids are Cursor's own. The alias `auto` resolves to `default`, and
`auto-smart` (Cursor Router) is a separate entry that needs Cursor's
`optimize_for` parameter, defaulting to `balanced` when the catalog offers it.

## One agent per session

Every DSH session gets one Cursor agent, and later turns continue on it: only
new transcript messages are sent, plus a note about any tool that appeared
mid-session. The agent is dropped and rebuilt from the full transcript when

- the model or its parameters change,
- the transcript no longer matches what the agent has seen,
- the session has been idle for 20 minutes (60 while a DSH tool call still
  waits for its result). A model call that is still running is not idle and
  is not cancelled by this timer,
- the previous run failed.

The first message on a fresh agent carries the whole transcript, so a long
session pays for its history again. Cursor keeps its own copy of that history
for as long as the agent lives.

Cursor sometimes hands back the id of an earlier call (a retried step reuses
it), and DSH treats a repeated id as a protocol violation and refuses to open
the session (`PTC dispatch repeats subCallId`). The plugin checks
each id against the transcript history before handing it to DSH: the first use
keeps Cursor's id, a repeat gets a `-dupN` suffix, and the tool result is
matched on that id. The rename shows up in the debug log as `renamed repeated
tool call id`.

Cursor normally makes the model call `GetDynamicTools` before it can call a host
tool with `CallDynamicTool`. On a long chat Cursor's automatic compaction can
replay the opening prompt after that lookup instead of continuing with its
result, so the model repeats tool discovery and never calls a DSH tool. The
first message therefore includes compact parameter signatures for the current
host tools and tells the model to call `CallDynamicTool` directly; tools added
mid-session get their signatures in the update note. If the same prompt is
replayed twice, or six tool-request rounds pass without a host tool call, the
turn stops with an error instead of resending the conversation indefinitely.
Start a new chat (or compact the chat, if your setup provides `/compact`) to
free a very long history.

## Web tools

Cursor's server-side **webSearch** and **webFetch** are on by default. In that
mode the plugin does not pass DSH's own `web_search` / `web_fetch` to the
model, so one web implementation answers, and its calls are not shown in the
DSH transcript.

`DSH_CURSOR_WEB_TOOLS` set to `off`, `0`, `false` or `no` before the process
starts passes `tools: ["mcp"]` only and puts DSH's `web_search` / `web_fetch`
back in the tool list. Auxiliary model calls — the ones a session title, a
compaction or a similar purpose asks for — never get Cursor's web tools in
either mode.

The flag is read once at plugin load, and every `Agent.create` and
`Agent.resume` passes the current list. Only the first-message note of a
session that already sent before the restart can stay stale.

## Where to find it

**Settings → Models → Grok Build** decides which models the pickers show, and
every chat's model picker lists them under the `cursor` provider.

**Plugins → Grok Build** holds the settings card: the API key field,
the model allowlist (**Models shown in Desktop**), and per-model context and
speed. Save applies immediately. The key field is write-only and shows only
whether a key is stored there, so DSH credentials or the environment can still
supply one.

After saving, the card shows **“Loading model catalog…”** while the key is
checked against Cursor. If Cursor rejects the request, the card keeps an
explicit error with the reason (for example `Invalid User API Key (HTTP 401)`)
and does not present the `Cursor Default` fallback as a live catalog. Replacing
the key drops the cached catalog, so the list refreshes immediately instead of
waiting for the one-minute retry.

Context is `max`, `min` or an offered tier such as `300k`; a tier the account
cannot use steps down to the next smaller one, and a rejected `Fast` request
steps down to normal speed for that model.

## Configuration

| Setting | Default | Meaning |
| --- | --- | --- |
| `apiKeyEnv` (row config) | `CURSOR_API_KEY` | Credential and launch-environment name read when the plugin page holds no key. |
| `context` (row config) | `max` | Context tier for every model without a per-model override: `max`, `min`, or an offered value such as `300k`. Unknown values pick the smallest tier. |
| `cwd` (row config) | session directory | Working directory handed to the Cursor agent. |
| `DSH_CURSOR_CONTEXT` | unset | Overrides the `context` row config for the whole process. |
| `DSH_CURSOR_CWD` | unset | Overrides `cwd` and the session directory. |
| `DSH_CURSOR_PREWARM` | off | `1`, `true`, `yes` or `on` warms the SDK once per process in a temporary directory, so the first real turn opens faster. |
| `DSH_CURSOR_WEB_TOOLS` | on | `off`, `0`, `false` or `no` switch to DSH's own web tools. Read once at load. |
| `DSH_CURSOR_DEBUG` | off | Any non-empty value writes one `turnSummary` JSON line per finished turn to stderr and to the log file. `0` also counts as on. |
| `DSH_CURSOR_DEBUG_FILE` | `~/.cursor-dsh-provider/debug.log` | Absolute path for that log; a relative path or one starting with `~` falls back to the default with one warning. |
| `DSH_CURSOR_COST` | off | Exactly `1` adds Cursor's billed cost to `turnSummary` through `agent.getUsage()`. Needs `DSH_CURSOR_DEBUG`. |
| `DSH_CURSOR_RESUME` | off | Exactly `1` stores an agent id per session, so a restart resumes instead of resending the transcript. Read once at load. |
| `DSH_CURSOR_STATE_DIR` | `~/.cursor-dsh-provider/state` | Absolute directory for those records; a relative path falls back to the default. |
| `DSH_CURSOR_RESUME_TTL_HOURS` | `24` | How long a resume record stays usable. |

`turnSummary` carries the session-key prefix, the model id, whether the agent
was reused and why, the message counts, the token buckets with an `exact` or
`estimated` source each, and the turn duration. Prompts, responses, tool
arguments and keys are never logged.

## Installation

Install from the DSH Plugins page, from a plugin index, or as the dependency
`cursor-dsh-provider` (npm, or `git+https://github.com/tyapinalexandr/cursor-dsh-provider.git`).
The repository carries the built `lib/`, so installing from git needs no build step.

## Requirements and side effects

- A Cursor API key from [cursor.com/dashboard](https://cursor.com/dashboard) →
  **API Keys**: personal or service account. A Team Admin key does not work
  for the SDK.
- DSH `>=0.2.1-rc.5 <0.5.0-0` (the `engines` field, checked on 0.4.0-rc.2) and the bundled `@cursor/sdk`
  `1.6.1`, a runtime dependency of this package.
- The bundle patch inserts the `llm-cursor` row. Overriding that id in a
  profile's own `cordis.patch.yml` replaces the whole `config`, so repeat every
  field you want to keep.
- Cursor's built-in tools other than web search and fetch stay off. The model
  sees the DSH tools as MCP tools, and those keep DSH's permission prompts.
- The plugin creates `~/.cursor-dsh-provider` with mode `0700`; log and resume
  files are `0600`. The debug log rotates at 5 MiB to `debug.log.1`, and after
  the first write error file logging stays off until restart.
- Resume records hold the Cursor agent id and transcript fingerprints, never
  prompt text. At most 1024 are kept, the oldest dropped first, and expired
  ones are purged hourly.
- Opening an agent retries a rate limit, a 502/503/504 or a locked SDK store
  with bounded backoff: 180 seconds of total waiting for rate limits, 30
  seconds for gateway errors, 5 seconds for a busy store.
- Queries run on your Cursor account, so every turn is billed there.

## Limitations

- Usage arrives once per run, summed over every model call in it. After a
  server-side web step the token buckets are reported as `estimated`, and the
  per-turn overhead calibration is skipped rather than learned from that sum.
- `agent.getUsage()` answers 403 `feature_unavailable` until Cursor enables
  local usage for the account, so `DSH_CURSOR_COST=1` reports that status
  instead of a number.
- Cursor approves its own web calls: DSH permissions and the sandbox do not
  apply, dialog context can reach a search query or a URL without a DSH
  prompt, a fetched page can inject instructions, and the call never appears
  in the transcript. Results are lost when the agent is recreated.
- A fresh agent resends the whole transcript, so the turn that rebuilds it
  costs more, and Cursor keeps its own copy of that history for the life of
  the agent.
- Without `DSH_CURSOR_RESUME=1` a restart rebuilds from the transcript; with
  it, a record is reused only within the TTL and only while the model,
  parameters, system prompt and tool set still match.
- An empty allowlist shows the whole live catalog, but a non-empty one still
  leaves the keyless fallback `default` selectable.

## License

MIT. Copyright (c) 2026 tyapinalexandr.
