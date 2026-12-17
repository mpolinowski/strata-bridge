# strata-bridge

A tiny local proxy that gives [Strata](https://strata.ai)'s hosted models a
**stable API endpoint** — so agent harnesses like
[opencode](https://opencode.ai) and [Hermes](https://github.com/hermes-agent)
( or any other OpenAI-compatible client) can use them **without any config
edits, ever**.

## Why this exists

When you use a Strata model inside another tool, you normally point that tool
at Strata's local API server. There's a catch: **Strata generates a brand-new
API key — and re-picks a port — every time it loads a model.** That happens
on every app restart, not just the first run. The key is generated in the
app's code (`randomBytes(32)` on each model load) and there is no setting to
pin it.

The result without this bridge:

1. Set up opencode/Hermes against `http://127.0.0.1:<port>/v1` with the key
   from `~/.strata/data/native-instances/<id>.json`.
2. Restart Strata.
3. Everything breaks with `401 authentication_error`.
4. Find the new instance file, copy the new key, edit both configs. Repeat
   forever.

With strata-bridge:

1. Install the bridge once (it runs as a systemd user service).
2. Point your harness at `http://127.0.0.1:18600/v1` with any placeholder
   key.
3. Restart Strata as often as you like. The bridge finds the live model
   server, reads its current key and port **per request**, and authenticates
   on your behalf. Your configs never change again.

## Requirements

- Linux with **systemd user services**
- **Node.js ≥ 18** (the bridge has zero npm dependencies)
- The **Strata app** at least once, with a model set up in it. After that the
  bridge can also start the model itself (`--autostart`, see below) — the app
  does not need to stay open.

## Install

```sh
git clone <this repo> && cd strata-bridge
./install.sh                     # default port 18600
./install.sh --port 19000        # or any port you prefer
./install.sh --autostart         # also start the model on first use (Ollama-style)
./install.sh --autostart=my-profile   # ...pinning a specific Strata profile
```

The installer copies `proxy.mjs` to `~/.config/strata-bridge/`, writes
`~/.config/systemd/user/strata-bridge.service`, and starts it. It never
touches your harness configs.

Then apply the two snippets it prints (also in `config/`):

### opencode

Merge `config/opencode-provider.json` into the `"provider"` object of
`~/.config/opencode/opencode.json`. Use the model:

```sh
opencode run -m strata/qwen4-35b-a3b-balanced "hello"
```

### Hermes

Merge `config/hermes-provider.yaml` under the `providers:` key of
`~/.hermes/config.yaml`. Select it with `hermes model`, or per-run:

```sh
hermes --provider strata -m qwen4-35b-a3b-balanced -z "hello"
```

### Any other OpenAI-compatible client

```
base URL: http://127.0.0.1:18600/v1
API key:  anything (e.g. "strata-bridge-local")
```

The model id to use is whatever `curl http://127.0.0.1:18600/v1/models`
reports (Strata names it after the model, e.g. `qwen4-35b-a3b-balanced`).

## Verify

```sh
curl http://127.0.0.1:18600/v1/models        # lists the loaded model
```

If no model server is running (and autostart is off), you get a readable
`503` telling you what to do — not a cryptic auth error.

## Lazy loading (Ollama-style)

Installed with `--autostart`, the bridge behaves like Ollama's server:

- **Nothing is loaded at login.** The bridge itself is a tiny always-on
  proxy; the model stays out of VRAM until it is actually used.
- **The first request starts the model.** It goes through Strata's own
  `runtime start`, exactly as if you had run it from a terminal — the model
  loads headless, with no app window needed. The request waits while the
  model loads (typically a few minutes; the bridge gives up after 30).
- **It then stays loaded.** The instance is managed by Strata and survives
  bridge restarts, harness disconnects, and Strata app restarts — until
  something explicitly stops it or the machine reboots. After a reboot the
  first request simply starts it again.
- **If you load the model in the Strata app anyway,** the bridge notices
  within seconds and proxies to it. **One caveat — profiles:** Strata only
  refuses a second instance of the same *profile*, not of the same *model*.
  If the bridge's autostart is up under its own auto-detected profile while
  the app loads under its own (`app-1`), you get two engines for one model,
  and on a GPU that fits a single engine the second dies with `out of
  memory`. Pin the bridge to the app's profile (`./install.sh
  --autostart=app-1`) so the two share one instance. Note: the desktop app
  must be the one to *start* the instance — a bridge-launched instance is
  not visible to the desktop's UI (it polls `models list`, which reports
  `backend: null` for anything it didn't start itself).

To stop a headless instance (e.g. to hand VRAM back to the Strata app):

```sh
strata runtime stop --profile qwen4-35b-a3b-balanced
```

(If `strata` is not on your PATH, run
`~/.local/share/strata/components/control/<version>/python/bin/python3.12
~/.local/share/strata/components/control/<version>/strata.py runtime stop
--profile qwen4-35b-a3b-balanced` with the newest `<version>`.)

Notes:

- The profile is auto-detected from the model installed by Strata setup;
  `--autostart=PROFILE` pins it explicitly. On first use the bridge creates
  the saved Strata profile from your installed model config — a one-time,
  harmless addition under `~/.config/strata/profiles/`.
- Harnesses with short request timeouts may time out while a cold model
  loads; the load continues in the background and the next request succeeds.
  (opencode's shipped timeout is already generous.)
- The model server Strata starts binds to `127.0.0.1` only, and runs
  keyless on loopback — same trust model as the app's own server, plus the
  bridge's loopback-only listener in front of it.
- **If another service intercepts the model's port,** autostart fails in a
  confusing way: the server starts and the model loads, but Strata's
  readiness probe then gets an unexpected reply (e.g. `probe_http_404`)
  and the instance stops. On one machine a Weaviate database living in a
  network namespace silently intercepted `127.0.0.1:8080` (the default
  port) — nothing showed in `ss`, the bind succeeded, yet every connection
  reached Weaviate. If this happens, give the saved profile a different
  port: edit `~/.config/strata/profiles/<profile>.json` and set
  `"overrides": { "port": 18601 }` (any free port works; the bridge
  discovers whatever port the instance ends up on).

## Day-to-day

```sh
systemctl --user status strata-bridge        # is it up?
systemctl --user restart strata-bridge       # after editing proxy.mjs
journalctl --user -u strata-bridge -f        # logs
./uninstall.sh                               # remove everything
```

## FAQ

**Why not just paste the key into the configs each time?**
Because Strata mints a new one on every model load — that's the whole
problem this repo solves.

**Can I make Strata keep one fixed key?**
Not with the app as shipped: key generation is hardcoded and the AppImage is
read-only. The bridge achieves the same outcome from the outside.

**Is my key exposed anywhere?**
No. The bridge binds to loopback only, reads the key from Strata's own
`0600`-protected instance files, and never logs it. The placeholder key in
your harness config is not a secret — the bridge replaces it.

**What if I run several Strata models at once?**
The bridge forwards to the most recently loaded instance. See
[AGENTS.md](AGENTS.md#multi-instance-behaviour) for details.

**Do I still have to open the Strata app to use my models?**
No — not with `--autostart`. The first harness request starts the model
headless via Strata's own runtime, and it stays loaded afterwards (see
[Lazy loading](#lazy-loading-ollama-style)). The app remains useful for
setup, tuning, and stopping instances. If autostart is off, the old flow
applies: open Strata, load the model, and the bridge picks it up.

## License

[MIT](LICENSE)

## Technical details

See [AGENTS.md](AGENTS.md) for the full specification: resolution algorithm,
failure modes, harness integration notes, and the upstream Strata behaviour
this works around.