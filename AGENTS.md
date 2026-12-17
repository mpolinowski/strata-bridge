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
   recently loaded instance. See §8 for caveats.
4. If no candidate: cache cleared, return `null` → caller answers `503`.
5. Key acquisition: if the cached entry matches `(pid, configPath, port,
   mtimeMs)` and holds a non-empty key, reuse it (no file read). Otherwise
   `JSON.parse` the config file and take `.api_key`.

The 2 s cache bounds `/proc` scanning under sustained traffic; the mtime
check bounds staleness of the key.

### 401 retry

If the upstream responds `401` (stale key — e.g. Strata restarted inside
the cache window), the bridge drains the response, force-resolves the
backend, and **retries the request exactly once** with the fresh key. This
requires the request body to be buffered (§5), which is affordable because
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
  - `503 service_unavailable` — no live Strata server found (message tells
    the user to open the app and load the model);
  - `502` — upstream connection error (includes the port it tried);
  - `413` — request body over 256 MiB.
- **No timeouts** are imposed on upstream responses; long generations and
  long SSE streams pass through. `clientError` (malformed HTTP from the
  client) gets a bare `400` and connection close.

## 5. What the bridge does NOT do

- It does not start, stop, or supervise Strata. If Strata is closed, the
  bridge returns `503` until the app loads a model.
- It does not validate or transform model ids; Strata's `/v1/models` is the
  source of truth.
- It does not log requests, keys, or bodies (stdout goes to journald; the
  only line printed at startup is the listen address).
- It does not persist anything to disk.

## 6. Deployment

### Files

| Path | Purpose |
|---|---|
| `proxy.mjs` | the bridge (Node, zero dependencies) |
| `strata-bridge.service.template` | systemd unit template (`__NODE__`, `__HOME__`, `__PORT__`, `__DOCS__` placeholders) |
| `install.sh` | resolves Node, installs proxy + unit, enables/starts service, prints harness snippets |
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
- Post-install it probes `GET /v1/models` through the bridge and reports
  whether a Strata model is currently loaded (`503` = not loaded yet, which
  is normal and self-heals when the user loads one).
- It never modifies harness configs; snippets are printed for manual merge.

### Service

`~/.config/systemd/user/strata-bridge.service`:

- `Type=simple`, `Restart=on-failure`, `RestartSec=2`,
  `WantedBy=default.target` (starts at user login).
- `Environment=STRATA_BRIDGE_PORT=<port>` is baked into the unit at install
  time.

Operational commands:

```sh
systemctl --user status strata-bridge
systemctl --user restart strata-bridge      # after editing the installed proxy.mjs
journalctl --user -u strata-bridge -f
```

## 7. Harness integration specifics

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

## 8. Multi-instance behaviour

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

## 9. Failure modes & troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `503` "no Strata model server is running" | Strata closed or model not loaded | Open Strata, load the model; the bridge picks it up within ~2 s |
| `502` "cannot reach Strata server" | Instance file/port raced a restart | Usually self-heals on retry; check `systemctl --user restart strata-bridge` if persistent |
| Bridge service fails to start | Port `18600` already taken | `./install.sh --port <free port>` and update harness base URLs |
| `401` from harness despite bridge | Bridge running an old `proxy.mjs` after repo update | Re-run `./install.sh` (copies the new proxy and restarts) |
| Harness shows model but generation hangs | Strata engine still loading (can take minutes for large models) | Wait; Strata's `/health` reports `loaded: true` when ready |
| Node version errors in `journalctl` | Unit points at a removed Node install | Re-run `./install.sh` (re-resolves the binary) |

Debug one-shot:

```sh
STRATA_BRIDGE_PORT=18699 node proxy.mjs &     # run manually
curl -v http://127.0.0.1:18699/v1/models
```

## 10. Upstream dependencies & version caveats

The bridge depends on two observable Strata implementation details, both
observed in **Strata 0.2.32** (AppImage), control component **0.1.82**,
engine **0.1.81-linux-x86_64-cuda-cuda13**:

1. The serve process is launched as a Python process whose cmdline contains
   `serve.server` plus `--config <path>` and `--port <n>`.
2. The instance config JSON contains an `api_key` field (hex string).

If a future Strata version renames the module, moves key material out of
the instance JSON, or switches to a different server implementation, the
resolution step (§3) must be updated. Detection aid: `curl
http://127.0.0.1:<strata port>/health` still works and reports
`"api_key": true/false`, which can be used to sanity-check assumptions.

## 11. Security notes

- Bind address defaults to `127.0.0.1`; exposing it on a LAN would turn the
  bridge into an unauthenticated passthrough to the model (Strata's own key
  check is bypassed by design, since the bridge injects the real key). Do
  not set `STRATA_BRIDGE_HOST` to a non-loopback address.
- Strata's instance files are `0600`; the bridge runs as the same user and
  reads them without escalation.
- The placeholder key recommended in harness configs carries no privilege;
  treat it as a label, not a credential.

## 12. Testing checklist

When modifying `proxy.mjs`, verify at minimum:

1. `curl http://127.0.0.1:18600/v1/models` → 200 with the loaded model.
2. Non-streaming chat completion → 200 with content.
3. Streaming completion (`"stream": true`) → SSE chunks arrive incrementally.
4. Strata closed → `503` with the documented message.
5. (Best-effort) restart Strata mid-session → next request succeeds without
   config changes (exercises the 401 retry and/or fresh resolution).