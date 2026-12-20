#!/bin/bash
# Factory reset test on a real OpenWrt settings overlay: the x86-64 squashfs
# image keeps its settings in rootfs_data like the Beryl 7's UBI volume, and
# jffs2reset, mount_root and preinit are the same code. Boots it in QEMU
# (reboots allowed) and runs, from this source tree:
#   1. neophoenix-reset essentials: settings back to the defaults, the
#      Tailscale login, its program and the SSL certificates kept;
#      again with a nearly full flash: the same without the program;
#   2. neophoenix-reset all: nothing kept;
#   3. sysupgrade -f with neophoenix-essentials' archive (the firmware
#      file's "preserve Tailscale, ZeroTier and SSL certificates").
# A fresh OpenWrt has no root password: SSH logs in without one.
# Usage: ci/reset-test.sh
set -uo pipefail

VER=${OPENWRT:-25.12-SNAPSHOT}
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=${RESET_WORK:-$(pwd)/reset}
IMG=$W/openwrt.img
SSHP=2223
fail=0

mkdir -p "$W" && cd "$W" || exit 1
log() { printf '\n=== %s\n' "$*"; }
bad() { echo "FAIL: $*"; fail=1; }

log "image"
case $VER in
snapshot) f=openwrt-x86-64-generic-squashfs-combined.img.gz; D=snapshots ;;
# the branch build's file name carries its revision
*-SNAPSHOT) D=releases/$VER
	f=$(curl -fsSL --http1.1 --retry 8 --retry-all-errors --retry-delay 5 "https://downloads.openwrt.org/$D/targets/x86/64/sha256sums" | grep -o 'openwrt-[^ ]*-x86-64-generic-squashfs-combined.img.gz' | head -n1) ;;
*) f=openwrt-$VER-x86-64-generic-squashfs-combined.img.gz; D=releases/$VER ;;
esac
[ -n "$f" ] || { echo "no x86-64 image in sha256sums" >&2; exit 1; }
curl -fsSL --http1.1 --retry 8 --retry-all-errors --retry-delay 5 -o "$f" "https://downloads.openwrt.org/$D/targets/x86/64/$f" || exit 1
gunzip -c "$f" > "$IMG" 2>/dev/null; [ -s "$IMG" ] || exit 1

log "boot"
KVM=; [ -w /dev/kvm ] && KVM="-enable-kvm -cpu host"
# the LAN is 192.168.1.1 on the first NIC: QEMU's user network is that subnet
qemu-system-x86_64 $KVM -m 1024 -smp 2 -nographic \
	-drive file="$IMG",format=raw,if=virtio \
	-netdev user,id=n0,net=192.168.1.0/24,host=192.168.1.2,dhcpstart=192.168.1.100,hostfwd=tcp:127.0.0.1:$SSHP-192.168.1.1:22 \
	-device virtio-net-pci,netdev=n0 >"$W/console.log" 2>&1 &
QPID=$!
trap 'kill $QPID 2>/dev/null' EXIT

S() { sshpass -p '' ssh -q -p $SSHP -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 \
	-o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive root@127.0.0.1 "$@"; }
up() { for i in $(seq 1 80); do S true 2>/dev/null && return 0; sleep 3; done; tail -n 40 "$W/console.log"; return 1; }
# the router goes down, then comes back
cycle() {
	local i
	for i in $(seq 1 40); do S true 2>/dev/null || break; sleep 2; done
	S true 2>/dev/null && { bad "$1: the router did not restart"; return 1; }
	up || { bad "$1: the router did not come back"; return 1; }
	# the boot finished: uci-defaults ran (they are deleted after they ran)
	for i in $(seq 1 30); do [ "$(S 'ls /etc/uci-defaults 2>/dev/null | wc -l')" = 0 ] && break; sleep 2; done
}
put() { # copy the scripts (a reset removes them: they are not in the image)
	S 'mkdir -p /usr/libexec; cat > /usr/libexec/neophoenix-essentials; chmod 755 /usr/libexec/neophoenix-essentials' < "$TOP/packages/cortex-update/files/neophoenix-essentials"
	S 'cat > /usr/libexec/neophoenix-reset; chmod 755 /usr/libexec/neophoenix-reset' < "$TOP/packages/cortex-update/files/neophoenix-reset"
}
# a router with settings, a Tailscale login and a certificate the web server uses
setup() {
	S 'uci set system.@system[0].hostname=resettest; uci commit system; touch /etc/smoke-marker
		mkdir -p /etc/tailscale /etc/ssl/acme /etc/acme/example.org_ecc
		echo "state-'"$1"'" > /etc/tailscale/tailscaled.state
		printf "config tailscale main\n\toption installed 1\n" > /etc/config/cortex-tailscale
		for p in tailscale tailscaled; do dd if=/dev/urandom of=/usr/sbin/$p bs=1M count=4 2>/dev/null; chmod 755 /usr/sbin/$p; done
		mkdir -p -m 700 /etc/neophoenix-zerotier; echo "zt-'"$1"'" > /etc/neophoenix-zerotier/identity.secret
		[ -f /etc/config/neophoenix ] || touch /etc/config/neophoenix
		uci set neophoenix.zerotier=zerotier; uci set neophoenix.zerotier.network=0123456789abcdef; uci set neophoenix.zerotier.lan=1; uci set neophoenix.zerotier.allowed="10.9.0.0/16 10.8.0.0/16"; uci commit neophoenix
		printf "config service myname\n\toption lookup_host r.example.org\n" > /etc/config/ddns
		echo KEY > /etc/ssl/acme/example.org.key; echo CRT > /etc/ssl/acme/example.org.fullchain.crt
		echo ACC > /etc/acme/example.org_ecc/example.org.conf
		[ -f /etc/config/uhttpd ] || { touch /etc/config/uhttpd; uci set uhttpd.main=uhttpd; }
		uci set uhttpd.main.cert=/etc/ssl/acme/example.org.fullchain.crt; uci set uhttpd.main.key="/etc/ssl/acme/example.org.key"; uci commit uhttpd'
}
state() {
	S 'echo "host=$(uci -q get system.@system[0].hostname) marker=$([ -e /etc/smoke-marker ] && echo yes || echo no)"
		echo "ts=$(cat /etc/tailscale/tailscaled.state 2>/dev/null) tsconf=$(uci -q get cortex-tailscale.main.installed)"
		echo "zt=$(cat /etc/neophoenix-zerotier/identity.secret 2>/dev/null) ztconf=$(uci -q get neophoenix.zerotier.network)/$(uci -q get neophoenix.zerotier.lan)/$(uci -q get neophoenix.zerotier.allowed)"
		echo "ddns=$(uci -q get ddns.myname.lookup_host)"
		echo "key=$(cat /etc/ssl/acme/example.org.key 2>/dev/null) acme=$(cat /etc/acme/example.org_ecc/example.org.conf 2>/dev/null)"
		echo "webcert=$(uci -q get uhttpd.main.cert) tgz=$([ -e /sysupgrade.tgz ] && echo left || echo gone)"
		echo "modes=$(ls -ld /etc /etc/config /etc/uci-defaults | cut -c1-10 | tr "\n" " ")"
		echo "program=$(cat /usr/sbin/tailscale /usr/sbin/tailscaled 2>/dev/null | sha256sum | cut -c1-64) $(ls -l /usr/sbin/tailscaled 2>/dev/null | cut -c1-10) usr=$(ls -ld /usr /usr/sbin | cut -c1-10 | tr "\n" " ")"
		echo "romweb=$([ -f /rom/etc/config/uhttpd ] && echo yes || echo no)"'
}

up || { echo "FAIL: OpenWrt did not come up (or SSH needs a password)"; exit 1; }
S 'mount | grep -E " /overlay | / "; cat /proc/mtd 2>/dev/null; df -h /overlay | tail -n1'

log "1. Factory Reset (preserve Tailscale, ZeroTier and SSL certificates)"
put; setup one
S '/usr/libexec/neophoenix-essentials /tmp/e.tgz && tar -tzf /tmp/e.tgz | sort && echo "--- uci-defaults:" && tar -xzOf /tmp/e.tgz etc/uci-defaults/98-neophoenix-kept-certs'
PROG=$(S 'cat /usr/sbin/tailscale /usr/sbin/tailscaled | sha256sum | cut -c1-64')
# umask 077 as from the web page (rpcd): /etc must still not come back as 0700
S 'umask 077; setsid /usr/libexec/neophoenix-reset essentials </dev/null >/dev/null 2>&1 &'
cycle "reset essentials" && { state | tee "$W/r1.txt"
	grep -q "host=OpenWrt marker=no" "$W/r1.txt" || bad "reset essentials: the settings were not reset"
	grep -q "zt=zt-one ztconf=0123456789abcdef/1/10.9.0.0/16 10.8.0.0/16" "$W/r1.txt" || bad "reset essentials: ZeroTier is gone"
	grep -q "ts=state-one tsconf=1" "$W/r1.txt" || bad "reset essentials: the Tailscale login is gone"
	grep -q "ddns=r.example.org" "$W/r1.txt" || bad "reset essentials: Dynamic DNS is gone"
	grep -q "key=KEY acme=ACC" "$W/r1.txt" || bad "reset essentials: the certificates are gone"
	grep -q "modes=drwxr-xr-x drwxr-xr-x drwxr-xr-x" "$W/r1.txt" || bad "reset essentials: /etc came back with the wrong mode"
	grep -q "program=$PROG -rwxr-xr-x usr=drwxr-xr-x drwxr-xr-x" "$W/r1.txt" || bad "reset essentials: the Tailscale program is gone or damaged"
	grep -q "tgz=gone" "$W/r1.txt" || bad "reset essentials: /sysupgrade.tgz was left behind"
	! grep -q "romweb=yes" "$W/r1.txt" || grep -q "webcert=/etc/ssl/acme/example.org.fullchain.crt" "$W/r1.txt" ||
		bad "reset essentials: the web server does not use the kept certificate"; }

log "1b. The same without room for the Tailscale program"
put; setup full
S 'f=$(df -k /overlay | awk "NR==2 {print \$4}"); dd if=/dev/urandom of=/etc/fill bs=1M count=$((f / 1024 - 12)) 2>/dev/null; sync; df -h /overlay | tail -n1
	umask 077; setsid /usr/libexec/neophoenix-reset essentials </dev/null >/dev/null 2>&1 &'
cycle "reset essentials, full" && { state | tee "$W/r1b.txt"
	grep -q "host=OpenWrt marker=no" "$W/r1b.txt" || bad "reset essentials, full: the settings were not reset"
	grep -q "zt=zt-full ztconf=0123456789abcdef/1/10.9.0.0/16 10.8.0.0/16" "$W/r1b.txt" || bad "reset essentials, full: ZeroTier is gone"
	grep -q "ts=state-full tsconf=1" "$W/r1b.txt" || bad "reset essentials, full: the Tailscale login is gone"
	grep -q "ddns=r.example.org" "$W/r1b.txt" || bad "reset essentials, full: Dynamic DNS is gone"
	grep -q "key=KEY acme=ACC" "$W/r1b.txt" || bad "reset essentials, full: the certificates are gone"
	[ "$(S 'ls /usr/sbin/tailscale /usr/sbin/tailscaled 2>/dev/null | wc -l')" = 0 ] || bad "reset essentials, full: half a Tailscale program was left"; }

log "1c. Only ZeroTier ticked"
put; setup zt
S 'umask 077; setsid /usr/libexec/neophoenix-reset essentials zerotier </dev/null >/dev/null 2>&1 &'
cycle "reset, only ZeroTier" && { state | tee "$W/r1c.txt"
	grep -q "host=OpenWrt marker=no" "$W/r1c.txt" || bad "reset, only ZeroTier: the settings were not reset"
	grep -q "zt=zt-zt ztconf=0123456789abcdef/1/10.9.0.0/16 10.8.0.0/16" "$W/r1c.txt" || bad "reset, only ZeroTier: ZeroTier is gone"
	grep -q "ts= " "$W/r1c.txt" || bad "reset, only ZeroTier: the Tailscale login was kept"
	! grep -q "ddns=r.example.org" "$W/r1c.txt" || bad "reset, only ZeroTier: Dynamic DNS was kept"
	grep -q "key= acme=$" "$W/r1c.txt" || bad "reset, only ZeroTier: the certificates were kept"; }

log "2. Factory Reset (clear all settings)"
put; setup two
S 'umask 077; setsid /usr/libexec/neophoenix-reset all </dev/null >/dev/null 2>&1 &'
cycle "reset all" && { state | tee "$W/r2.txt"
	grep -q "host=OpenWrt marker=no" "$W/r2.txt" || bad "reset all: the settings were not reset"
	grep -q "zt= ztconf=//$" "$W/r2.txt" || bad "reset all: ZeroTier was kept"
	grep -q "ts= " "$W/r2.txt" || bad "reset all: the Tailscale login was kept"
	[ "$(S 'ls /usr/sbin/tailscale /usr/sbin/tailscaled 2>/dev/null | wc -l')" = 0 ] || bad "reset all: the Tailscale program was kept"
	grep -q "key= acme=$" "$W/r2.txt" || bad "reset all: the certificates were kept"; }

log "3. Upgrade (preserve Tailscale, ZeroTier and SSL certificates): sysupgrade -f"
put; setup three
S 'cat > /tmp/fw.img.gz' < "$W/$f"
S 'umask 077; /usr/libexec/neophoenix-essentials /tmp/e.tgz && sysupgrade -T /tmp/fw.img.gz && (setsid sysupgrade -v -f /tmp/e.tgz /tmp/fw.img.gz </dev/null >/dev/null 2>&1 &)'
cycle "upgrade essentials" && { state | tee "$W/r3.txt"
	grep -q "host=OpenWrt marker=no" "$W/r3.txt" || bad "upgrade essentials: the settings were kept"
	grep -q "zt=zt-three ztconf=0123456789abcdef/1/10.9.0.0/16 10.8.0.0/16" "$W/r3.txt" || bad "upgrade essentials: ZeroTier is gone"
	grep -q "ts=state-three tsconf=1" "$W/r3.txt" || bad "upgrade essentials: the Tailscale login is gone"
	grep -q "modes=drwxr-xr-x drwxr-xr-x drwxr-xr-x" "$W/r3.txt" || bad "upgrade essentials: /etc came back with the wrong mode"
	grep -q "ddns=r.example.org" "$W/r3.txt" || bad "upgrade essentials: Dynamic DNS is gone"
	grep -q "key=KEY acme=ACC" "$W/r3.txt" || bad "upgrade essentials: the certificates are gone"; }

log "result"
[ $fail = 0 ] && echo "reset test passed" || { echo "reset test FAILED"; tail -n 60 "$W/console.log"; }
exit $fail
