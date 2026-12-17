# AGENTS.md — strata-bridge technical specification

Detailed reference for agents and developers working on or integrating with
strata-bridge. User-facing usage lives in [README.md](README.md).

## 1. Problem statement

Strata (the desktop app) serves its loaded models through an
OpenAI-compatible HTTP server (`serve.server`, a Python component). Two
properties of that server make direct integration with external harnesses
fragile:

1. **The API key is regenerated on every model load.** The desktop app's
   instance launcher (`host/server/native-control.mjs`, observed in
   Strata 0.2.32) does, unconditionally, on each load:

   ```js
   const key = randomBytes(32).toString('hex');
   cfg.api_key = key;
   cfg.port = await freePort(args.port);
   ```

   It then writes a **new** instance config file
   (`~/.strata/data/native-instances/<new-uuid>.json`, mode `0600`) and
   starts a new server process against it. Older instance files remain on
   disk but belong to dead processes.

2. **The port is re-selected per load** via `freePort()`. In practice it is
   usually stable (the previous process releases the port), but it is not
   guaranteed — anything else holding the port shifts the new instance
   elsewhere.

There is no supported way to pin either value:

- `serve/runconfig.py`'s editable-settings list (`EDITABLE`) deliberately
  excludes "the network and security keys (host, api_key, cors_origins,
  trusted_origins, allowed_hosts)".
- The AppImage is mounted read-only and is replaced on every app update, so
  patching the bundle is not a durable fix.

Consequence: any harness configured with the key/port hardcoded in its
config breaks with `401` after every Strata restart, and the operator must
hand-edit every harness config each time.

## 2. Solution architecture

strata-bridge is a dependency-free Node.js reverse proxy that sits between
harnesses and Strata:

```
harness (opencode / hermes / any OpenAI client)
   │  base_url: http://127.0.0.1:18600/v1   (static, key: placeholder)
   ▼
strata-bridge  (systemd user service, loopback-only)
   │  per request: resolve live backend, inject Authorization
   ▼
Strata serve.server  (127.0.0.1:<dynamic port>, key: <dynamic>)
```

Design decisions:

- **Resolution by process table, not by file scanning.** The bridge finds
  the *live* server by scanning `/proc/*/cmdline` for a process whose
  command line contains `serve.server`, then parses its `--config <path>`
  and `--port <n>` arguments. This is exact: stale instance files left by
  previous runs are ignored by construction (their processes are gone).
- **Credential injection, not credential storage.** The bridge never stores
  the key; it re-reads the instance JSON (named by the live process's
  `--config` argument) whenever that file's mtime changes. The key lives
  only in memory for the duration of a request batch.
- **Single component for all harnesses.** Hermes natively supports a
  `key_cmd` provider field (a command that mints the API key on demand),
  which would solve the key problem for Hermes alone — but not the port
  problem, and nothing equivalent exists for opencode. One proxy covering
  both key and port, uniformly, was preferred over per-harness hacks.

## 3. Resolution algorithm (`proxy.mjs`)

`resolveBackend(force)`:

1. If the cache is fresher than `RESCAN_MS` (2000 ms) and holds a port,
   return it.
2. Otherwise scan `/proc/[0-9]+/cmdline` (NUL-separated argv). For each
   process whose cmdline contains `serve.server`:
   - extract `--config` (path) and `--port` (int); skip if either missing;
   - `stat()` the config path; skip on error (file gone).
3. If multiple candidates survive (up to 8 native instances can run), pick
   the one whose config file has the **newest mtime** — i.e. the most
   recently loaded instance. See §9 for caveats.
4. If no candidate: cache cleared, return `null` → caller answers `503`, or
   engages autostart when enabled (§5).
5. Key acquisition: if the cached entry matches `(pid, configPath, port,
   mtimeMs)` and holds a non-empty key, reuse it (no file read). Otherwise
   `JSON.parse` the config file and take `.api_key`.

The 2 s cache bounds `/proc` scanning under sustained traffic; the mtime
check bounds staleness of the key.

### 401 retry

If the upstream responds `401` (stale key — e.g. Strata restarted inside
the cache window), the bridge drains the response, force-resolves the
backend, and **retries the request exactly once** with the fresh key. This
requires the request body to be buffered (§4), which is affordable because
OpenAI-style request bodies are JSON documents.

## 4. HTTP semantics

- **Listener:** `http.createServer`, bound to `STRATA_BRIDGE_HOST`
  (default `127.0.0.1` — do not expose beyond loopback) on
  `STRATA_BRIDGE_PORT` (default `18600`).
- **Passthrough:** every method and path is forwarded verbatim
  (`/v1/models`, `/v1/chat/completions`, `/health`, …). Responses —
  including SSE streams — are piped through without buffering, so
  `stream: true` completions behave identically to a direct connection.
- **Headers:** client headers are copied, except:
  - `host` → rewritten to `127.0.0.1:<backend port>`;
  - `authorization` → **replaced** with `Bearer <live key>` (or removed if
    no key could be read);
  - `connection` → dropped;
  - `content-length` → recomputed after buffering.
- **Body buffering:** request bodies are buffered up to
  `MAX_BODY_BYTES` (256 MiB) to enable the 401 retry; oversize requests get
  `413`. Response direction is never buffered.
- **Error responses** (JSON, OpenAI-style `{"error":{message,type}}`):
  - `503 service_unavailable` — no live Strata server found. Without
    autostart the message tells the user to load a model; with autostart it
    means the on-demand start failed or timed out (check the journal);
  - `502` — upstream connection error (includes the port it tried);
  - `413` — request body over 256 MiB.
- **No timeouts** are imposed on upstream responses; long generations and
  long SSE streams pass through. `clientError` (malformed HTTP from the
  client) gets a bare `400` and connection close.
- With autostart enabled (§5), a request arriving while no server is running
  **blocks** while the model loads (bounded by `START_WAIT_MS`), then is
  proxied normally.

## 5. Autostart (lazy loading)

With `STRATA_BRIDGE_AUTOSTART=1` the bridge behaves like Ollama's server:
nothing is loaded at login, and the first request starts the model.
`STRATA_BRIDGE_PROFILE` pins the profile; when unset it is auto-detected.

Flow (`ensureBackend()` → `autostart(profile)`):

1. Every request first tries normal resolution (§3). Autostart only engages
   when no live server is found — an already-loaded instance (app or
   headless) short-circuits everything.
2. Profile selection: `STRATA_BRIDGE_PROFILE`, else the `model_name` of the
   unique `strata-*.json` under `~/.local/share/strata/install/` (written by
   Strata setup). Zero or several matches → autostart stays off for that
   request (`503`).
3. Strata's CLI is resolved from the newest
   `~/.local/share/strata/components/control/<version>/strata.py`, run with
   the bundled interpreter (`python/bin/python3*`), falling back to
   `python3` from PATH.
4. If no saved profile exists at
   `~/.config/strata/profiles/<profile>.json`, one is created from the
   installed run config: `strata profile create <profile> --from-config
   <runconfig>`. The desktop app keeps its own profiles — e.g. `app-1` —
   in the same store. Auto-detection (step 2) never selects them: it
   derives the profile name from the install config's `model_name`. To make
   the bridge and the app share a single instance instead of running two
   engines, pin `STRATA_BRIDGE_PROFILE` to the app's profile — see §5.1.
5. `strata runtime start --profile <profile> --wait <seconds> --output json`
   is spawned with piped stdio. Strata itself spawns a **detached owner
   host** (`strata_control.runtime --host <profile>`), which keeps the
   engine alive independently of both the CLI child and the bridge. On a
   non-zero exit both streams are folded into one log line (the JSON
   stdout carries `state`/`reason`/`detail`; stderr is often empty).
6. Polling every 3 s until `START_WAIT_MS` (30 min): force-resolve the
   backend (§3) and `GET /health`; ready when the JSON reports `loaded:
   true` (or `status: "ok"` with a model). All requests arriving during the
   wait share one in-flight promise (single-flight), so concurrent harness
   calls trigger exactly one load.
7. Failure handling: each launch attempt gets `ATTEMPT_WAIT_MS` (4 min) of
   patience. `runtime start` exiting non-zero with nothing coming up does
   **not** fail fast — the bridge retries the launch up to
   `LAUNCH_ATTEMPTS` (3) times, because one attempt can be raced by
   something outside the bridge (observed 2026-12-17: a headless instance loaded fully, then its owner stopped it after the
   readiness probe hit a hijacked port — see the guard below — while the
   operator's manual Strata restart brought its app instance up moments
   later). Only after the attempts
   (or the deadline) run out does the request get its `503`. The promise is
   reset on every outcome, so a later request starts autostart over.

Guards and interactions:

- If `~/.local/state/strata/runtime/<profile>.json` reports a live
  `host_pid`, the bridge does **not** spawn a second `runtime start` (Strata
  would refuse with "already has a live managed runtime"); it waits for that
  instance to come up (bounded, 4 min per wait, then re-evaluates — a dying
  owner host must not stall the whole 30-min budget).
- A bridge restart mid-load is safe: the owner host is detached, and the
  restarted bridge discovers the server through §3 like any other instance.
- The headless server binds `127.0.0.1` (Strata's default) and runs keyless
  on loopback (the run config carries no `api_key`), so the bridge simply
  omits the Authorization header. `serve/server.py` accepts requests
  without a key only when none is configured — this path does exactly that.
- All autostart activity is logged to stdout (journald) with an `autostart:`
  prefix. Nothing sensitive is logged; a headless instance has no API key.
- **Port hijack is a real failure mode** (observed 2026-12-17): the run
  config default port 8080 was being intercepted on this machine by a
  Weaviate process in a separate network namespace (localhost DNAT; nothing
  visible in `ss`, binding the port succeeds, yet every connection —
  including Strata readiness probes — reaches Weaviate, which 404s
  `/v1/telemetry`). The probe failure (`probe_http_404`) makes the owner
  stop the instance, so the model appears to load and then die. Fix: give
  the saved profile a `"port"` override on a free port (e.g. 18601) in
  `~/.config/strata/profiles/<profile>.json`; `port` is one of Strata's
  `OVERRIDE_KEYS`. The bridge logs a hint when `runtime start` fails with
  `probe_http_*`.
- Stopping a headless instance is Strata's job, not the bridge's:
  `strata runtime stop --profile <profile>`.

### 5.1 Sharing one instance with the Strata app

A GPU that fits a single engine of the model can run only one instance of
it. The desktop app and the bridge choose profiles independently: the app
owns `app-1` (and similar), while the bridge's auto-detected profile is
named after the model (e.g. `qwen4-35b-a3b-balanced`). Strata does **not**
dedupe across profiles — if both start an engine for the same model, the
second allocation fails (`native dense arena alloc: out of memory`, engine
exit 1) and the model never becomes ready. This is exactly what happens
when the bridge's autostart loads first and the app then tries to load.

Point both at the **same** profile and Strata's one-owner-per-profile lock
yields a single engine:

- Pin the bridge to the app's profile. Fresh install:
  `./install.sh --autostart=app-1` (bakes `STRATA_BRIDGE_PROFILE=app-1`
  into the unit). Existing install: add a drop-in
  `~/.config/systemd/user/strata-bridge.service.d/profile.conf`:

  ```ini
  [Service]
  Environment=STRATA_BRIDGE_PROFILE=app-1
  ```

  List the app's profiles with `ls ~/.config/strata/profiles/`.
- Whichever side loads first owns the instance; the other attaches. The
  desktop, the bridge's autostart, and every harness then share one engine.
- Caveat: a desktop profile's `source_config` references a
  `~/.strata/data/native-instances/<uuid>.json` file. If Strata removes
  that file (cleanup/update), `runtime start --profile <p>` fails on the
  missing file even though the desktop still loads (it inlines its launch
  config). Repoint `source_config` in the profile JSON at a surviving
  instance to restore the bridge's CLI path (§10).

## 6. What the bridge does NOT do

- It does not stop, unload, or supervise Strata instances. With autostart
  off (§5), a missing server yields `503` until something loads one.
- It does not validate or transform model ids; Strata's `/v1/models` is the
  source of truth.
- It does not log requests, keys, or bodies (stdout goes to journald; the
  only line printed at startup is the listen address).
- It does not persist anything to disk.

## 7. Deployment

### Files

| Path | Purpose |
|---|---|
| `proxy.mjs` | the bridge (Node, zero dependencies) |
| `strata-bridge.service.template` | systemd unit template (`__NODE__`, `__HOME__`, `__PORT__`, `__AUTOSTART__`, `__PROFILE__`, `__DOCS__` placeholders) |
| `install.sh` | resolves Node, installs proxy + unit, enables/starts service, prints harness snippets; `--autostart[=PROFILE]` enables lazy loading (§5) |
| `uninstall.sh` | disables service, removes `~/.config/strata-bridge` and the unit |
| `config/opencode-provider.json` | provider block to merge into opencode's `"provider"` |
| `config/hermes-provider.yaml` | provider block to merge into Hermes' `providers:` |

### Installer behaviour (`install.sh`)

- Node resolution order: plain `PATH` (realpath'd) → mise shim
  (`mise which node`) → newest `~/.nvm/versions/node/*/bin/node`. The unit
  receives the **resolved absolute binary path**, because systemd user
  services do not inherit the interactive shell's PATH and version-manager
  shims break there.
- `sed` replacement values are escaped (`&`, `\`, `|`) before substitution.
- Idempotent: re-running refreshes `proxy.mjs`, rewrites the unit, and
  restarts the service.
- `--autostart` bakes `STRATA_BRIDGE_AUTOSTART=1` (and optionally
  `STRATA_BRIDGE_PROFILE`) into the unit; without it both are empty and
  autostart stays off.
- Post-install it probes `GET /v1/models` through the bridge and reports
  whether a Strata model is currently loaded (`503` = not loaded yet, which
  is normal and self-heals when the user loads one). With `--autostart` the
  probe is skipped on purpose: hitting the bridge would trigger a model
  load, defeating the lazy-load point.
- It never modifies harness configs; snippets are printed for manual merge.

### Service

`~/.config/systemd/user/strata-bridge.service`:

- `Type=simple`, `Restart=on-failure`, `RestartSec=2`,
  `WantedBy=default.target` (starts at user login).
- `Environment=STRATA_BRIDGE_PORT=<port>` is baked into the unit at install
  time, plus `STRATA_BRIDGE_AUTOSTART` / `STRATA_BRIDGE_PROFILE` when
  installed with `--autostart`.
- The bridge restarting does **not** stop a headless model instance: the
  owner host Strata spawns for it is detached (§5).

Operational commands:

```sh
systemctl --user status strata-bridge
systemctl --user restart strata-bridge      # after editing the installed proxy.mjs
journalctl --user -u strata-bridge -f
```

## 8. Harness integration specifics

### opencode (verified on v2.5.1)

Custom provider using the bundled `@ai-sdk/openai-compatible` SDK. The
`apiKey` value is irrelevant to Strata (the bridge replaces the header) but
must be present/non-empty for the SDK. `headerTimeout: 900000` avoids
opencode's default timeout killing long local generations. Model limits
(`context: 131072`) should match what Strata's `/v1/models` reports.

### Hermes (verified against hermes-agent checkout, `_config_version: 59`)

Two places in `~/.hermes/config.yaml` may carry the endpoint:

1. the top-level `model:` section (default route), and
2. the `providers:` map (per-provider entry).

Both should point at the bridge. Provider entries accept `api_key` inline
(see `hermes_cli/config_providers.py`: fields include `api_key`, `key_env`,
`api_key_env`, `key_cmd`); a placeholder value is fine.

**Alternative considered:** Hermes' `key_cmd` mints a key by running a
command when credentials are needed. Rejected as the primary mechanism
because (a) it does not cover port changes, (b) token reuse/caching semantics
could serve a stale key after a Strata restart, and (c) it would leave
opencode unsolved anyway.

### Other clients

Anything speaking OpenAI chat-completions works: set base URL to the bridge,
API key to any string. Vision input works (Strata's server accepts image
content for vision-capable models); the bridge is content-agnostic.

## 9. Multi-instance behaviour

Strata supports up to 8 concurrent native instances. The bridge forwards to
the instance whose config file was written most recently (latest load).
Limitations:

- There is no per-request model→instance routing at the bridge level;
  Strata's own server for the chosen instance answers only its own model
  ids. If a harness requests an id the chosen instance does not serve,
  Strata returns its normal "unknown model" error.
- If you routinely run several models and want the bridge to route per
  model id, the resolution step would need to query each candidate
  `/v1/models` and match on the requested model — not implemented; the
  single-model case (the overwhelmingly common one) is what this targets.

## 10. Failure modes & troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `503` "no Strata model server is running" | Strata closed or model not loaded | Open Strata, load the model; the bridge picks it up within ~2 s |
| `503` despite `--autostart` | On-demand start failed, timed out, or profile/run config missing | `journalctl --user -u strata-bridge` — lines prefixed `autostart:` say which step failed; verify `strata profile list` and that a `strata-*.json` exists under `~/.local/share/strata/install/` |
| `runtime start` fails with `probe_http_404` (autostart) | Another service answers on the model port (e.g. a database with localhost DNAT — nothing shows in `ss`) | Find what really answers on the port, then set a `port` override in the saved profile (see §5 guards) |
| First request very slow after boot | Model loading cold (normal with autostart) | Wait; subsequent requests are immediate. opencode's `headerTimeout` (900 s) covers it |
| `502` "cannot reach Strata server" | Instance file/port raced a restart | Usually self-heals on retry; check `systemctl --user restart strata-bridge` if persistent |
| Bridge service fails to start | Port `18600` already taken | `./install.sh --port <free port>` and update harness base URLs |
| `401` from harness despite bridge | Bridge running an old `proxy.mjs` after repo update | Re-run `./install.sh` (copies the new proxy and restarts) |
| Harness shows model but generation hangs | Strata engine still loading (can take minutes for large models) | Wait; Strata's `/health` reports `loaded: true` when ready |
| Node version errors in `journalctl` | Unit points at a removed Node install | Re-run `./install.sh` (re-resolves the binary) |
| Desktop app engine dies on load (`EngineDied`, `out of memory`) while a bridge instance is up | Bridge and app each started an engine for the same model under different profiles; the GPU fits one | Share one profile — pin `STRATA_BRIDGE_PROFILE` to the app's profile (§5.1), then stop the duplicate instance |
| `runtime start --profile <p>` fails: source/instance file not found | The profile's `source_config` points at a deleted `~/.strata/data/native-instances/<uuid>.json` | Repoint `source_config` in `~/.config/strata/profiles/<p>.json` at a surviving instance file |

Debug one-shot:

```sh
STRATA_BRIDGE_PORT=18699 node proxy.mjs &     # run manually
curl -v http://127.0.0.1:18699/v1/models
```

## 11. Upstream dependencies & version caveats

The bridge depends on observable Strata implementation details, all
observed in **Strata 0.2.32** (AppImage), control component **0.1.83**,
engine **0.1.83-linux-x86_64-cuda-cuda13**. Re-verified after a
`strata update` on 2026-12-17 moved control 0.1.82→0.1.83 and engine +
shape engine 0.1.81→0.1.83: bridge resolution, autostart, and completions
all worked through the update with no bridge-side changes.
The observable details relied on:

1. The serve process is launched as a Python process whose cmdline contains
   `serve.server` plus `--config <path>` and `--port <n>`. (This also holds
   for headless instances started by `strata runtime start` — verified.)
2. The instance config JSON contains an `api_key` field (hex string) when
   the instance was started by the desktop app. Headless/CLI instances have
   no key; the server then accepts unauthenticated loopback requests.
3. Autostart additionally uses the control component's CLI surface:
   `strata.py profile create <name> --from-config <json>`, `strata.py
   runtime start --profile <name> [--wait N] [--output json]`, the saved
   profile store `~/.config/strata/profiles/<name>.json`, the runtime state
   file `~/.local/state/strata/runtime/<name>.json` (field `host_pid`), and
   `/health` reporting `loaded`. The owner host it spawns is detached
   (`start_new_session=True`) and survives the CLI exiting.

If a future Strata version renames the module, moves key material out of
the instance JSON, or switches to a different server implementation, the
resolution step (§3) must be updated. Detection aid: `curl
http://127.0.0.1:<strata port>/health` still works and reports
`"api_key": true/false`, which can be used to sanity-check assumptions.

### Strata updates are bridge-side no-ops

`strata update` (engine + shape engine + control) requires no changes to
strata-bridge, verified on 2026-12-17 (0.1.81→0.1.83 engine/shape,
0.1.82→0.1.83 control):

- The systemd unit runs `proxy.mjs` and does **not** pin a control
  version. Autostart resolves the Strata CLI from the *newest*
  `components/control/<version>/` folder (§5 step 3), and live-backend
  resolution is per-request (§3), so a control update is picked up
  automatically. Do not go looking for a version pin in the unit — there
  isn't one.
- A running model keeps the **old** engine until it is restarted. The
  updater's `--start-again` reloads it; otherwise the bridge's autostart
  does on the first request. The first autostart attempt after the swap
  may exit non-zero (`helper program ... stopped by itself`) and succeed
  on retry — that is normal retry behavior, not breakage.
- Post-update verification: `GET /v1/models` through the bridge → 200,
  one chat completion round-trip, and the control CLI's
  `strata.py components engines` showing the new version `in use` for
  both the base engine and the shape engine.

The full update procedure (signed feed, disruptive-update warning,
rollback via `strata.py components rollback`) lives in the Hermes skill
`strata-headless-update`.

## 12. Security notes

- Bind address defaults to `127.0.0.1`; exposing it on a LAN would turn the
  bridge into an unauthenticated passthrough to the model (Strata's own key
  check is bypassed by design, since the bridge injects the real key). Do
  not set `STRATA_BRIDGE_HOST` to a non-loopback address.
- Strata's instance files are `0600`; the bridge runs as the same user and
  reads them without escalation.
- The placeholder key recommended in harness configs carries no privilege;
  treat it as a label, not a credential.

## 13. Testing checklist

When modifying `proxy.mjs`, verify at minimum:

1. `curl http://127.0.0.1:18600/v1/models` → 200 with the loaded model.
2. Non-streaming chat completion → 200 with content.
3. Streaming completion (`"stream": true`) → SSE chunks arrive incrementally.
4. Strata closed → `503` with the documented message.
5. (Best-effort) restart Strata mid-session → next request succeeds without
   config changes (exercises the 401 retry and/or fresh resolution).
6. Autostart on, no server running → first request blocks while the model
   loads, then answers; concurrent requests share the single load (check
   `journalctl` for one `autostart:` start sequence, and that
   `~/.local/state/strata/runtime/` gains exactly one entry).
7. Autostart on, server already running → request served immediately, no
   spawn (no new runtime state entries, no `runtime start` in the journal).
8. Autostart on, Strata control component missing → clean `503` and a
   logged reason, no crash.