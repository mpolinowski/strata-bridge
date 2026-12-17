#!/usr/bin/env bash
# strata-bridge uninstaller — stops and removes the bridge.
# Harness configs are NOT touched; the manual revert steps are printed.

set -euo pipefail

APP_DIR="$HOME/.config/strata-bridge"
UNIT="$HOME/.config/systemd/user/strata-bridge.service"

systemctl --user disable --now strata-bridge.service >/dev/null 2>&1 || true
rm -f "$UNIT"
rm -rf "$APP_DIR"
systemctl --user daemon-reload >/dev/null 2>&1 || true

echo "strata-bridge removed."
echo
echo "To revert your harness configs (optional):"
echo "  - opencode: remove the \"strata\" provider block from ~/.config/opencode/opencode.json"
echo "  - hermes:   remove the \"strata\" provider block from ~/.hermes/config.yaml"
echo "              (and restore any base_url/api_key you had set there directly)"