#!/usr/bin/env bash
set -euo pipefail

UUID="stage-manager@klectr.dev"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SCRIPT_DIR}/${UUID}"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

mkdir -p "$(dirname "${DEST_DIR}")"
rm -rf "${DEST_DIR}"
ln -s "${SRC_DIR}" "${DEST_DIR}"

echo "Linked ${SRC_DIR} -> ${DEST_DIR}"
echo ""
echo "To test safely in a nested Wayland session (requires mutter-devkit):"
echo "  dbus-run-session -- gnome-shell --devkit --wayland"
echo "  (then inside the nested session or via GNOME Extensions, enable '${UUID}')"
echo ""
echo "Or enable on your current session (after logging out/in once so GNOME discovers the new UUID):"
echo "  gnome-extensions enable ${UUID}"
