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
- The **Strata app** with at least one model loaded (the bridge answers `503`
  with a clear message until then)

## Install

```sh
git clone <this repo> && cd strata-bridge
./install.sh            # default port 18600
./install.sh --port 19000   # or any port you prefer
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

If Strata is not running, you get a readable `503` telling you to open the
app — not a cryptic auth error.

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

**Can I load the model straight from opencode/Hermes, without Strata?**
No — and the bridge doesn't try to. The model engine runs inside the Strata
app; the bridge only proxies to it. So the one-time-per-boot flow stays:
open Strata, load the model, and from then on every harness can use it with
zero config changes — even across Strata restarts, which used to break the
key every time. If Strata is closed, the bridge answers with a clear `503`
instead of a cryptic auth error.

## License

[MIT](LICENSE)

## Technical details

See [AGENTS.md](AGENTS.md) for the full specification: resolution algorithm,
failure modes, harness integration notes, and the upstream Strata behaviour
this works around.