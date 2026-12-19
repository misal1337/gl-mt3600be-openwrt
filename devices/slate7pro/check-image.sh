#!/bin/bash
# IB=<Image Builder> check-image.sh <sysupgrade.bin>: the finished image is one
# the Slate 7 Pro can start: its own device tree and the right kernel inside,
# marked for this router only.
set -euo pipefail
IMG=$(realpath "$1"); HB=$IB/staging_dir/host/bin
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
bad() { echo "Slate 7 Pro image: $*"; exit 1; }
tar -C "$T" -xf "$IMG" 2>/dev/null || true
D=$T/sysupgrade-glinet_gl-be10000
[ -s "$D/kernel" ] && [ -s "$D/root" ] || { find "$T" | head; bad "no kernel or root in it"; }
"$HB/mkimage" -l "$D/kernel" | tee "$T/list"
grep -q 'Load Address: *0x48000000' "$T/list" || bad "wrong load address"
grep -q 'Load Address: *0x4ff00000' "$T/list" || bad "wrong address of the device tree"
grep -aq 'glinet,gl-be10000' "$D/kernel" || bad "not its device tree"
! grep -aq 'glinet,gl-mt3600be' "$D/kernel" || bad "the Beryl 7's device tree"
[ "$(head -c 4 "$D/root")" = hsqs ] || bad "the root is no squashfs"
# the metadata at the end: for this router, no other
M=$(tail -c 2000 "$IMG" | tr -d '\0' | grep -ao '"supported_devices": *\[[^]]*\]' | tail -n 1)
echo "$M"
[ "$(echo "$M" | tr -d ' ')" = '"supported_devices":["glinet,gl-be10000"]' ] || bad "marked for other routers"
[ "$(stat -c %s "$IMG")" -lt 200000000 ] || bad "too big"
echo "Slate 7 Pro image: checked"
