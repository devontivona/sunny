#!/usr/bin/env bash
# Idempotent install of the `sunny-boxes` systemd user service: friends' sandboxes and the apps they
# publish (src/boxes). Installs and enables it, but does NOT start or restart it.
#
#   start / deploy:  systemctl --user restart sunny-boxes   (apps wake on their next visit)
#   logs:            journalctl --user -u sunny-boxes -f
#   look around:     npm run cli -- boxes status
#
# Settings: SUNNY_HOME, SUNNY_BOXES_PORT (the tunnel sends *.snny.ai there), SUNNY_BOXES_MEMORY.
set -euo pipefail

REPO_DIR="${SUNNY_REPO_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
NODE_BIN="${SUNNY_NODE_BIN:-$(dirname "$(command -v node)")}"
HOME_DIR="${SUNNY_HOME:-${HOME}/.sunny}"
UNIT_DIR="${SUNNY_UNIT_DIR:-${HOME}/.config/systemd/user}"
UNIT_FILE="${UNIT_DIR}/sunny-boxes.service"

[ -x "${NODE_BIN}/node" ] || { echo "error: no node in ${NODE_BIN}" >&2; exit 1; }
[ -d "${REPO_DIR}/node_modules/microsandbox" ] || { echo "error: run npm ci in ${REPO_DIR} first" >&2; exit 1; }
if [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
  echo "warning: no access to /dev/kvm, so no sandbox will start. Fix: sudo usermod -aG kvm ${USER}, then reboot" >&2
elif ! id -nG "${USER}" | grep -qw kvm; then
  echo "warning: ${USER}'s access to /dev/kvm may not last a reboot. Fix: sudo usermod -aG kvm ${USER}, then reboot" >&2
fi

# At most 60% of the cores, leaving the first ones to everything else.
TOTAL=$(nproc --all)
COUNT=$((TOTAL * 6 / 10))
[ "${COUNT}" -ge 1 ] || COUNT=1
CORES="$((TOTAL - COUNT))-$((TOTAL - 1))"
if ! grep -qw cpu "/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers" 2>/dev/null; then
  cat >&2 <<EOF
note: CPUQuota and CPUWeight have no effect here, because systemd does not give user units the cpu
controller. CPUAffinity still keeps friends to cores ${CORES}. To turn the others on as well:
  sudo mkdir -p /etc/systemd/system/user@.service.d
  printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee /etc/systemd/system/user@.service.d/delegate.conf
  sudo systemctl daemon-reload   # takes effect after the next reboot
EOF
fi

# microsandbox wants no folder above its own to be writable by others.
mkdir -p "${HOME_DIR}"
chmod go-w "${HOME_DIR}"
mkdir -p -m 700 "${HOME_DIR}/boxes"

mkdir -p "${UNIT_DIR}"
sed \
  -e "s|@REPO@|${REPO_DIR}|g" \
  -e "s|@NODE_BIN@|${NODE_BIN}|g" \
  -e "s|@SUNNY_HOME@|${HOME_DIR}|g" \
  -e "s|@PORT@|${SUNNY_BOXES_PORT:-8790}|g" \
  -e "s|@MEMORY@|${SUNNY_BOXES_MEMORY:-12G}|g" \
  -e "s|@CPU_PERCENT@|$((COUNT * 100))|g" \
  -e "s|@CORES@|${CORES}|g" \
  "${REPO_DIR}/deploy/sunny-boxes.service" > "${UNIT_FILE}"

if [ -n "${SUNNY_UNIT_DIR:-}" ]; then
  echo "wrote ${UNIT_FILE} (not installed)"
  exit 0
fi
systemctl --user daemon-reload
systemctl --user enable sunny-boxes.service
echo "unit installed + enabled (not started): ${UNIT_FILE}"
echo "next: systemctl --user start sunny-boxes && npm run cli -- boxes status"
