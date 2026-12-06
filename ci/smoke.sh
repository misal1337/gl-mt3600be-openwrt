#!/bin/bash
# Smoke test of our web and backend packages on a real OpenWrt, before the
# firmware goes anywhere near a router: boots OpenWrt 25.12.6 x86-64 in
# QEMU, installs our architecture-independent packages (Cortex UI and the
# cortex-* backends) with their dependencies from the release feeds, then
#   - every rpcd ucode object we ship must be on ubus, and its status call
#     must answer (catches plugins that fail to load: "not installed" pages);
#   - logread must not show ucode/rpcd errors;
#   - LuCI pages must render without "Unable to compile" / "Error loading
#     theme", in the Cortex look and in the classic (LuCI button) look.
# (cortex-chanai and cortex-speedtest need a Beryl kernel module: not tested here)
# Usage: ci/smoke.sh <dir with our .apk files>
set -uo pipefail

VER=25.12.6
PKGS=$(cd "$1" && pwd)
W=${SMOKE_WORK:-$(pwd)/smoke}
IMG=$W/openwrt.img
SSHP=2222 HTTPP=8080
fail=0

mkdir -p "$W" && cd "$W" || exit 1
log() { printf '\n=== %s\n' "$*"; }
bad() { echo "FAIL: $*"; fail=1; }

log "image"
f=openwrt-$VER-x86-64-generic-ext4-combined.img.gz
curl -fsSL --retry 3 -o "$f" "https://downloads.openwrt.org/releases/$VER/targets/x86/64/$f" || exit 1
gunzip -c "$f" > "$IMG" 2>/dev/null; [ -s "$IMG" ] || exit 1

log "prepare rootfs (ssh key, DHCP on the QEMU network, our packages)"
ssh-keygen -q -t ed25519 -N '' -f "$W/key" <<<y >/dev/null
LOOP=$(sudo losetup -fP --show "$IMG")
mkdir -p "$W/root"
sudo mount "${LOOP}p2" "$W/root" || exit 1
sudo install -D -m 600 "$W/key.pub" "$W/root/etc/dropbear/authorized_keys"
sudo tee "$W/root/etc/uci-defaults/99-smoke" >/dev/null <<'EOF'
uci set network.lan.proto=dhcp
uci -q delete network.lan.ipaddr
uci -q delete network.lan.netmask
uci set dhcp.lan.ignore=1
uci commit
EOF
sudo mkdir -p "$W/root/root/pkgs"
for p in luci-theme-cortex luci-app-cortex cortex-update cortex-repeater cortex-tailscale cortex-latency cortex-clientid; do
	sudo cp "$PKGS"/$p-[0-9]*.apk "$W/root/root/pkgs/" || bad "no package $p"
done
sudo umount "$W/root"; sudo losetup -d "$LOOP"

log "boot"
KVM=; [ -w /dev/kvm ] && KVM="-enable-kvm -cpu host"
qemu-system-x86_64 $KVM -m 1024 -smp 2 -nographic -no-reboot \
	-drive file="$IMG",format=raw,if=virtio \
	-netdev user,id=n0,hostfwd=tcp:127.0.0.1:$SSHP-:22,hostfwd=tcp:127.0.0.1:$HTTPP-:80 \
	-device virtio-net-pci,netdev=n0 >"$W/console.log" 2>&1 &
QPID=$!
trap 'kill $QPID 2>/dev/null' EXIT

S() { ssh -q -i "$W/key" -p $SSHP -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 root@127.0.0.1 "$@"; }
for i in $(seq 1 90); do S true 2>/dev/null && break; sleep 3; done
S true || { tail -n 60 "$W/console.log"; echo "FAIL: OpenWrt did not come up"; exit 1; }

log "install"
S 'apk update >/dev/null && apk add luci luci-theme-bootstrap >/dev/null && apk add --allow-untrusted /root/pkgs/*.apk' 2>&1 | tail -n 25 ||
	bad "package install"
S '/etc/init.d/rpcd restart; sleep 3; /etc/init.d/uhttpd restart; sleep 1'

log "rpcd objects"
S 'for f in /usr/share/rpcd/ucode/*.uc; do
	for o in $(grep -o "^return { *'"'"'[a-z0-9._-]*'"'"'" "$f" | grep -o "'"'"'[^'"'"']*'"'"'" | tr -d "'"'"'"); do
		ubus list "$o" >/dev/null 2>&1 && echo "ok   $o" || echo "MISSING $o ($f)"
	done
done' | tee "$W/objects.txt"
grep -q MISSING "$W/objects.txt" && bad "rpcd objects did not load (see above)"

for o in cortex.update cortex.repeater cortex.tailscale; do
	out=$(S "ubus call $o status" 2>&1)
	echo "$out" | head -c 300 >/dev/null
	echo "$out" | grep -q '^{' && echo "ok   $o status" || { bad "$o status: $(echo "$out" | head -n 5)"; }
done
S 'ubus call cortex.update status' | grep -q '"installed"' || bad "cortex.update status has no 'installed'"

log "log"
S 'logread' > "$W/logread.txt"
grep -i -E "ucode|rpcd|syntax|exception|reference error|type error" "$W/logread.txt" | grep -v -i "rpcd: .*started\|Starting" | tail -n 30 | tee "$W/logerr.txt"
grep -q -i -E "syntax error|exception|reference error|type error|unable to" "$W/logerr.txt" && bad "errors in the log"

log "LuCI pages"
U=http://127.0.0.1:$HTTPP/cgi-bin/luci
curl -s -c "$W/jar" -o /dev/null -d 'luci_username=root&luci_password=' "$U/"
for page in admin admin/settings/updates admin/settings/vpn admin/settings/repeater admin/settings/internet \
	admin/settings/management admin/settings/terminal admin/services/tailscale admin/network/amneziawg admin/status/overview; do
	for look in cortex classic; do
		ck=; [ $look = classic ] && ck="-b cortex_classic=1"
		code=$(curl -s -b "$W/jar" $ck -o "$W/page.html" -w '%{http_code}' "$U/$page")
		if grep -q -E "Unable to compile|Error loading theme|Syntax error|Runtime error" "$W/page.html"; then
			bad "$page ($look): $(grep -o -E '(Unable to compile|Syntax error|Runtime error)[^<]{0,160}' "$W/page.html" | head -n 2)"
		elif [ "$code" != 200 ] && [ "$code" != 404 ]; then
			bad "$page ($look): HTTP $code"
		else
			echo "ok   $page ($look) $code"
		fi
	done
done

[ $fail = 0 ] && echo "smoke: ok" || { echo "smoke: FAILED"; exit 1; }
