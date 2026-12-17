#!/usr/bin/env bash
# strata-bridge installer — sets up the bridge as a systemd user service.
#
# Usage:
#   ./install.sh [--port PORT] [--autostart[=PROFILE]]
#
# What it does:
#   1. Finds a real Node.js binary (>= 18), shim-aware (mise / nvm / PATH).
#   2. Copies proxy.mjs to ~/.config/strata-bridge/.
#   3. Writes ~/.config/systemd/user/strata-bridge.service and enables it.
#   4. Prints the config snippets for opencode and hermes.
#
# With --autostart the bridge also starts the model on first use, Ollama-
# style: the first request after boot waits while Strata loads the model
# (a few minutes), then it stays loaded. --autostart=PROFILE pins which
# Strata profile to start; without a value it is auto-detected.
#
# It never touches your harness configs — apply the snippets yourself (or
# re-run install.sh after editing proxy.mjs to refresh the service).

set -euo pipefail

PORT=18600
AUTOSTART=0
AUTOSTART_PROFILE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --autostart) AUTOSTART=1; shift ;;
    --autostart=*) AUTOSTART=1; AUTOSTART_PROFILE="${1#--autostart=}"; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$HOME/.config/strata-bridge"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/strata-bridge.service"

err() { echo "error: $*" >&2; exit 1; }

# --- 1. Find a real node binary -------------------------------------------------
# systemd user services do not inherit the interactive shell's PATH, so a
# version-manager shim (mise/nvm) in PATH is not usable. Resolve the real one.
NODE_BIN=""
if command -v node >/dev/null 2>&1; then
  raw="$(command -v node)"
  case "$raw" in
    */shims/*)
      # mise shim: ask mise for the resolved binary
      if command -v mise >/dev/null 2>&1; then
        NODE_BIN="$(mise which node 2>/dev/null || true)"
      fi
      ;;
    *)
      NODE_BIN="$(readlink -f "$raw" 2>/dev/null || echo "$raw")"
      ;;
  esac
fi
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  # nvm fallback: newest installed version
  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    NODE_BIN="$(ls -d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -1 || true)"
  fi
fi
[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || err "Node.js >= 18 not found. Install it (e.g. 'mise use node@22' or your distro package) and re-run."

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[[ "$NODE_MAJOR" -ge 18 ]] || err "Node.js >= 18 required (found $NODE_BIN reporting major $NODE_MAJOR)."

# --- 2. Install the proxy -------------------------------------------------------
mkdir -p "$APP_DIR"
cp "$REPO_DIR/proxy.mjs" "$APP_DIR/proxy.mjs"
[[ -f "$REPO_DIR/README.md" ]] && cp "$REPO_DIR/README.md" "$APP_DIR/README.md"
chmod 0644 "$APP_DIR/proxy.mjs" "$APP_DIR/README.md" 2>/dev/null || true

# --- 3. Write and enable the systemd user unit ----------------------------------
mkdir -p "$UNIT_DIR"
# Escape sed replacement specials so odd paths cannot break the unit file.
esc() { printf '%s' "$1" | sed -e 's/[&\\]/\\&/g' -e 's/|/\\|/g'; }
sed -e "s|__NODE__|$(esc "$NODE_BIN")|g" \
    -e "s|__HOME__|$(esc "$HOME")|g" \
    -e "s|__PORT__|$PORT|g" \
    -e "s|__AUTOSTART__|$([ "$AUTOSTART" = 1 ] && echo 1 || echo 0)|g" \
    -e "s|__PROFILE__|$(esc "$AUTOSTART_PROFILE")|g" \
    -e "s|__DOCS__|file://$APP_DIR/README.md|g" \
    "$REPO_DIR/strata-bridge.service.template" > "$UNIT"
chmod 0644 "$UNIT"

systemctl --user daemon-reload
systemctl --user enable --now strata-bridge.service >/dev/null 2>&1 || true
systemctl --user restart strata-bridge.service
sleep 1

if systemctl --user is-active --quiet strata-bridge.service; then
  echo "strata-bridge is running on http://127.0.0.1:$PORT"
else
  echo "strata-bridge failed to start. Logs:" >&2
  systemctl --user status strata-bridge.service --no-pager >&2 || true
  journalctl --user -u strata-bridge.service -n 20 --no-pager >&2 || true
  exit 1
fi

# Soft check: is a Strata model actually loaded? (503 until then is expected.)
# With autostart we deliberately don't probe through the bridge: hitting it
# would trigger a model load, and the point is to load only on real harness
# use. Checking the process table instead is side-effect free.
if [[ "$AUTOSTART" == 1 ]]; then
  if pgrep -f 'serve\.server' >/dev/null 2>&1; then
    echo "Note: a Strata model server is already running — the bridge serves it."
    echo "      Autostart only kicks in when nothing is loaded (e.g. after reboot)."
  else
    echo "Note: autostart is ON — nothing is loaded now; the first harness request"
    echo "      will start the model (a few minutes) and it will stay loaded."
  fi
elif command -v curl >/dev/null 2>&1; then
  code="$(curl -s -o /dev/null -w '%{http_code}' -m 10 "http://127.0.0.1:$PORT/v1/models" || echo 000)"
  case "$code" in
    200) echo "Strata model server detected — the bridge is already serving it." ;;
    503) echo "Note: no Strata model is loaded right now (bridge answers 503)."
         echo "      Open the Strata app and load your model; the bridge picks it up automatically." ;;
    *)   echo "Note: could not reach the bridge's upstream check (HTTP $code); verify with:"
         echo "      curl http://127.0.0.1:$PORT/v1/models" ;;
  esac
fi

# --- 4. Print harness snippets ---------------------------------------------------
cat <<EOF

------------------------------------------------------------------------
Next step: point your harnesses at the bridge (once, and never again).

OpenAI-compatible clients in general:
  base URL:  http://127.0.0.1:$PORT/v1
  API key:   anything (the bridge replaces the Authorization header)

opencode (~/.config/opencode/opencode.json — merge into "provider"):
$(cat "$REPO_DIR/config/opencode-provider.json" | sed 's/^/  /')

hermes (~/.hermes/config.yaml — merge under "providers:"):
$(cat "$REPO_DIR/config/hermes-provider.yaml" | sed 's/^/  /')

Replace the port in the snippets above if you installed with --port.
------------------------------------------------------------------------
EOF