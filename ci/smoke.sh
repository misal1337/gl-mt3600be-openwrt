#!/bin/bash
# Smoke test of our web and backend packages on a real OpenWrt, before the
# firmware goes anywhere near a router: boots OpenWrt 25.12.6 x86-64 in
# QEMU, installs our architecture-independent packages (Cortex UI and the
# cortex-* backends) with their dependencies from the release feeds, then
#   - every rpcd ucode object we ship must be on ubus, and its status call
#     must answer (catches plugins that fail to load: "not installed" pages);
#   - logread must not show ucode/rpcd errors;
#   - LuCI pages must render without "Unable to compile" / "Error loading
#     theme", with and without Blur IPs.
# (cortex-chanai and cortex-speedtest need a Beryl kernel module: not tested here)
# Usage: ci/smoke.sh <dir with our .apk files>
set -uo pipefail

VER=${OPENWRT:-25.12.7}
PKGS=$(cd "$1" && pwd)
TOP=$(cd "$(dirname "$0")/.." && pwd)
W=${SMOKE_WORK:-$(pwd)/smoke}
IMG=$W/openwrt.img
SSHP=2222 HTTPP=8080
fail=0

mkdir -p "$W" && cd "$W" || exit 1
log() { printf '\n=== %s\n' "$*"; }
bad() { echo "FAIL: $*"; fail=1; }

log "image"
case $VER in
snapshot) f=openwrt-x86-64-generic-ext4-combined.img.gz; D=snapshots ;;
# the branch build's file name carries its revision
*-SNAPSHOT) D=releases/$VER
	f=$(curl -fsSL --http1.1 --retry 8 --retry-all-errors --retry-delay 5 "https://downloads.openwrt.org/$D/targets/x86/64/sha256sums" | grep -o 'openwrt-[^ ]*-x86-64-generic-ext4-combined.img.gz' | head -n1) ;;
*) f=openwrt-$VER-x86-64-generic-ext4-combined.img.gz; D=releases/$VER ;;
esac
[ -n "$f" ] || { echo "no x86-64 image in sha256sums" >&2; exit 1; }
curl -fsSL --http1.1 --retry 8 --retry-all-errors --retry-delay 5 -o "$f" "https://downloads.openwrt.org/$D/targets/x86/64/$f" || exit 1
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
	-device virtio-net-pci,netdev=n0 \
	-device qemu-xhci,id=xhci -netdev user,id=n1,net=10.0.3.0/24,hostfwd=tcp:127.0.0.1:8088-:8080 -monitor unix:"$W/mon",server,nowait \
	>"$W/console.log" 2>&1 &
QPID=$!
trap 'kill $QPID 2>/dev/null' EXIT

S() { ssh -q -i "$W/key" -p $SSHP -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 root@127.0.0.1 "$@"; }
for i in $(seq 1 90); do S true 2>/dev/null && break; sleep 3; done
S true || { tail -n 60 "$W/console.log"; echo "FAIL: OpenWrt did not come up"; exit 1; }

log "install"
# (a download that breaks off is tried again, and said: apk fix puts a half-written package right)
S 'for i in 1 2 3 4; do
	apk update >/dev/null && apk add luci luci-theme-bootstrap >/dev/null && apk add --allow-untrusted /root/pkgs/*.apk && exit 0
	echo "install, try $i failed"; sleep 10; apk fix >/dev/null 2>&1
done; exit 1' 2>&1 | tail -n 25 ||
	bad "package install"
# OVERLAY=1: put the repository's current ucode, templates and web files
# over the installed ones, to check source changes without a firmware build
if [ -n "${OVERLAY:-}" ]; then
	log "overlay current source"
	T=$TOP; O=$W/overlay; rm -rf "$O"; mkdir -p "$O/usr/share/ucode" "$O/usr/share/rpcd/ucode" "$O/www"
	for d in "$T"/packages/*/files/lib; do [ -d "$d" ] && cp -r "$d"/. "$O/usr/share/ucode/"; done
	for f in "$T"/packages/*/files/rpcd-*.uc; do [ -f "$f" ] && cp "$f" "$O/usr/share/rpcd/ucode/$(basename "${f#*/rpcd-}")"; done
	for d in "$T"/packages/*/root; do [ -d "$d" ] && cp -r "$d"/. "$O/"; done
	for d in "$T"/packages/*/htdocs; do [ -d "$d" ] && cp -r "$d"/. "$O/www/"; done
	for d in "$T"/packages/*/ucode; do [ -d "$d" ] && cp -r "$d"/. "$O/usr/share/ucode/luci/"; done
	# the packages' own programs, and the image's files (programs and hooks, not
	# its first-boot settings)
	mkdir -p "$O/usr/sbin" "$O/usr/libexec" "$O/www/cgi-bin" "$O/etc/init.d" "$O/etc/hotplug.d"
	for p in clientid latency speedtest update; do
		install -m 755 "$T/packages/cortex-$p/files/cortex-$p.uc" "$O/usr/sbin/cortex-$p"
		install -m 755 "$T/packages/cortex-$p/files/cortex-$p.init" "$O/etc/init.d/cortex-$p"
	done
	install -m 755 "$T/packages/cortex-update/files/cortex-resume.cgi" "$O/www/cgi-bin/cortex-resume"
	for d in usr/sbin usr/libexec etc/init.d etc/hotplug.d; do [ -d "$T/files/$d" ] && cp -r "$T/files/$d"/. "$O/$d/"; done
	find "$O" -type f ! -name "*.png" ! -name "*.webp" ! -name "*.jpg" ! -name "*.ico" ! -name "*.gz" -exec sed -i 's/\r$//' {} +
	tar -C "$O" -cf - . | S 'tar -C / -xf -' && echo "overlaid $(find "$O" -type f | wc -l) files"
	# what installing the packages does besides the files
	S '/etc/init.d/neophoenix-vpnboot enable'
	S 'sh' < "$T/packages/cortex-tailscale/files/uci-defaults"
	S 'sh' < "$T/packages/luci-app-cortex/root/etc/uci-defaults/93_neophoenix-blocks"
	S 'sh' < "$T/files/etc/uci-defaults/34-beryl7-logsize"
	S 'for i in clientid latency speedtest update; do /etc/init.d/cortex-$i restart; done; /etc/init.d/rpcd restart; sleep 3' >/dev/null 2>&1
else
	# a firmware build: its packages as they are, with the files that are in the
	# image but in no package (programs and hooks, not its first-boot settings)
	log "the image's own files"
	O=$W/imgfiles; rm -rf "$O"; mkdir -p "$O"
	(cd "$TOP/files" && tar -cf - usr/sbin usr/libexec etc/init.d etc/hotplug.d) | tar -C "$O" -xf -
	find "$O" -type f -exec sed -i 's/\r$//' {} +
	tar -C "$O" -cf - . | S 'tar -C / -xf -' && echo "$(find "$O" -type f | wc -l) files"
	S 'sh' < "$TOP/files/etc/uci-defaults/34-beryl7-logsize"
fi

log "programs and services of our packages are executable"
S 'for f in /etc/init.d/cortex-* /etc/init.d/neophoenix-* /usr/sbin/cortex-* /usr/sbin/neophoenix-* /usr/libexec/cortex-* /usr/libexec/neophoenix-*; do [ -e "$f" ] && { [ -x "$f" ] && echo "ok   $f" || echo "NOTEXEC $f"; }; done' | tee "$W/exec.txt"
grep -q "^NOTEXEC" "$W/exec.txt" && bad "not executable (git mode 100644?): $(grep '^NOTEXEC' "$W/exec.txt" | cut -d' ' -f2 | tr '\n' ' ')"

log "repeater stability settings (62-cortex-repeater-stable)"
[ -n "${OVERLAY:-}" ] && S 'sh' < "$TOP/packages/cortex-repeater/files/uci-defaults-stable"
S 'echo "netcheck=$(uci -q get travelmate.global.trm_netcheck) quality=$(uci -q get travelmate.global.trm_minquality) retry=$(uci -q get travelmate.global.trm_maxretry) done=$(uci -q get travelmate.global.cortex_stable)"' | tee "$W/trm.txt"
grep -q "netcheck=0 quality=20 retry=10 done=1" "$W/trm.txt" || bad "repeater: travelmate still drops uplinks on a failed Internet check"

log "repeater priorities (65-cortex-repeater-priority): travelmate's own f_main with made-up networks"
tar -C "$TOP/packages/cortex-repeater" -cf - files tests | S 'rm -rf /tmp/npp; mkdir /tmp/npp && tar -C /tmp/npp -xf - && sh /tmp/npp/tests/priority.sh /usr/lib/travelmate-functions.sh && sh /tmp/npp/tests/bands.sh && { [ ! -f /usr/share/ucode/wifi/supplicant.uc ] || grep -q NeoPhoenix /usr/share/ucode/wifi/supplicant.uc; } && grep -q neophoenix-join /usr/lib/travelmate-functions.sh && { [ ! -f /usr/share/hostap/hostapd.uc ] || grep -q "NeoPhoenix: 6 GHz" /usr/share/hostap/hostapd.uc; } && [ -x /usr/sbin/neophoenix-join ]; echo "exit=$?"; rm -rf /tmp/npp' | tee "$W/prio.txt"
grep -q "^exit=0" "$W/prio.txt" || bad "repeater priorities: $(grep FAIL "$W/prio.txt" | head -n 2 | tr '\n' ' ')"

log "ucode modules (each one imported as the router does)"
S 'cd /usr/share/ucode && for f in $(find cortex -name "*.uc"); do
	m=$(echo "${f%.uc}" | tr / .)
	printf "import * as m from \"%s\";\n" "$m" > /tmp/imp.uc
	out=$(ucode /tmp/imp.uc 2>&1) && echo "ok   $m" || { echo "$out" | grep -q -E "Unable to resolve path for module .(nl80211|rtnl|socket|uloop|zlib|struct|digest|resolv|io|log)." && echo "skip $m (native module not installed here)" && continue; echo "BAD  $m"; echo "$out" | head -n 25; }
done
for f in /usr/share/rpcd/ucode/*.uc; do out=$(ucode -c -o /dev/null "$f" 2>&1) && echo "ok   $f" || { echo "BAD  $f"; echo "$out" | head -n 25; }; done' | tee "$W/modules.txt"
grep -q "^BAD" "$W/modules.txt" && bad "ucode modules do not load (see above)"

S 'logger -t smoke MARK; for s in /etc/init.d/cortex-*; do [ -x "$s" ] && "$s" restart; done 2>/dev/null; /etc/init.d/rpcd restart; sleep 3; /etc/init.d/uhttpd restart; sleep 2; sleep 3'

log "The traffic history over a reboot: Flows on the flash, not in a backup; turned off it is gone (3.18)"
S 'sh -s' <<'KEEP' | tee "$W/keep.txt"
ubus call cortex.apps flows_set '{"on":true}' >/dev/null; mkdir -p -m 700 /tmp/neophoenix-keep; n=$(date +%s); t="$n $n o 192.168.8.9 1.1.1.1 6 443 5 1 2 x - wan -"
printf '{"v":1,"why":["route"]}\nF %s\n%s\n' ${#t} "$t" > /tmp/neophoenix-keep/flows; /etc/init.d/cortex-apps restart; sleep 4
ubus call cortex.apps flows | grep -q "192.168.8.9 1.1.1.1" && echo KEEP_LOADED
neophoenix-keep save; gzip -dc /etc/neophoenix-keep/flows.gz | grep -q "192.168.8.9 1.1.1.1" && echo KEEP_SAVED
sysupgrade -l | grep -q neophoenix-keep/ || echo KEEP_NOT_IN_BACKUP
# the list an update would take along: a copy of sysupgrade that only lists, with an image named
sed 's/^include \/lib\/upgrade$/IMAGE=x; &/' /sbin/sysupgrade > /tmp/su-list; sh /tmp/su-list -l | grep -q etc/neophoenix-keep/flows.gz && echo KEEP_IN_UPDATE; rm -f /tmp/su-list
ubus call cortex.apps flows_set '{"on":false}' >/dev/null; [ ! -e /etc/neophoenix-keep/flows.gz ] && echo KEEP_GONE
ls /etc/rc.d | grep -q S59neophoenix-keep && ls /etc/rc.d | grep -q K09neophoenix-keep && echo KEEP_ORDER
KEEP
for t in KEEP_LOADED KEEP_SAVED KEEP_NOT_IN_BACKUP KEEP_IN_UPDATE KEEP_GONE KEEP_ORDER; do grep -q "^$t$" "$W/keep.txt" || bad "traffic history: no $t"; done

log "Top Apps: a DNS answer to a device, then traffic for it (cortex-apps)"
S 'cat > /tmp/apps-send.uc; ubus call cortex.apps flows; ubus call cortex.apps flows_set "{\"on\":true}"; nft list table inet np_blocked >/dev/null 2>&1 && echo BLOCKED-NOTED; sleep 1; pidof nft >/dev/null && echo TRACE-ON; ucode /tmp/apps-send.uc; sleep 1; ubus call cortex.apps status "{\"ubus_rpc_session\":\"x\"}"; echo FLOWS; ubus call cortex.apps flows "{\"ubus_rpc_session\":\"x\"}"; ubus call cortex.apps flows_set "{\"on\":false}"; ubus call cortex.apps flows; nft list table inet np_blocked >/dev/null 2>&1 || echo BLOCKED-GONE; sleep 1; pidof nft >/dev/null || echo TRACE-OFF; /etc/init.d/cortex-apps restart' < "$TOP/ci/apps-send.uc" | tee "$W/apps.txt"
for x in YouTube JioHotstar; do grep -q "\"name\": \"$x\"" "$W/apps.txt" || bad "Top Apps: $x not recognised"; done
grep -q '203.0.113.9 17 443 50001 1000 10 youtube r1.googlevideo.com' "$W/apps.txt" || bad "Flows: a connection is not listed with its name"
[ "$(grep -c '"on": false' "$W/apps.txt")" = 3 ] || bad "Flows: not off by default, or not turned off again"
[ "$(grep -c "^BLOCKED-" "$W/apps.txt")" = 2 ] || bad "Flows: the firewall does not note blocked connections, or still does when off"
[ "$(grep -c "^TRACE-" "$W/apps.txt")" = 2 ] || bad "Flows: why a connection was blocked is not followed, or still is when off"

log "IPv6: DHCPv6 on a new router; an upgrade keeps Passthrough (beryl7-ip6mode)"
S 'cat > /usr/sbin/beryl7-ip6mode; chmod +x /usr/sbin/beryl7-ip6mode' < "$TOP/files/usr/sbin/beryl7-ip6mode"
S 'uci -q get network.wan6 >/dev/null || { uci set network.wan6=interface; uci set network.wan6.proto=dhcpv6; uci set network.wan6.device=@wan; uci commit network; }  # the x86 VM has no WAN of its own
	uci -q delete dhcp.lan.cortex_v6default; /usr/sbin/beryl7-ip6mode default; st() { echo "$1 pass=$(uci -q get network.wan6.cortex_v6pass) master=$(uci -q get dhcp.wan6.master) wra=$(uci -q get dhcp.wan6.ra) lra=$(uci -q get dhcp.lan.ra) l6=$(uci -q get dhcp.lan.dhcpv6) ndp=$(uci -q get dhcp.lan.ndp) def=$(uci -q get dhcp.lan.ra_default)"; }; st new
	relay() { uci set network.wan6.cortex_v6pass=1; uci -q get dhcp.wan6 >/dev/null || uci set dhcp.wan6=dhcp; uci set dhcp.wan6.interface=wan6; uci set dhcp.wan6.ignore=1; uci set dhcp.wan6.master=1; for k in ra dhcpv6 ndp; do uci set dhcp.wan6.$k=relay; uci set dhcp.lan.$k=relay; done; uci commit; }
	relay; uci set dhcp.lan.cortex_v6default=1; uci commit; /usr/sbin/beryl7-ip6mode default; st old
	relay; for k in ra dhcpv6; do uci set dhcp.lan.$k=server; done; uci delete dhcp.lan.ndp; uci set dhcp.lan.cortex_v6default=1; uci commit; /usr/sbin/beryl7-ip6mode default; st half
	relay; /usr/sbin/beryl7-ip6mode default; st chosen' | tee "$W/ip6.txt"
for x in new half; do grep -q "^$x pass= master= wra= lra=server l6=server ndp= def=1$" "$W/ip6.txt" || bad "IPv6 default ($x router): not DHCPv6"; done
grep -q "^old pass=1 master=1 wra=relay lra=relay l6=relay ndp=relay" "$W/ip6.txt" || bad "IPv6: an upgrade turned Passthrough off"
grep -q "^chosen pass=1 master=1 wra=relay lra=relay l6=relay ndp=relay" "$W/ip6.txt" || bad "IPv6: a Passthrough chosen by the owner did not stay"
S 'uci set network.smk=interface; uci set network.smk.proto=pppoe; o=$(uci -q get network.wan6.device); uci set network.wan6.device=@smk
	st() { echo "$1 ra=$(uci -q get dhcp.lan.ra) l6=$(uci -q get dhcp.lan.dhcpv6) master=$(uci -q get dhcp.wan6.master) auto=$(uci -q get dhcp.lan.cortex_v6auto)"; }
	uci commit network; beryl7-ip6mode sync; st ppp
	uci delete network.smk; uci set network.wan6.device="$o"; uci commit network; beryl7-ip6mode sync; st eth' | tee "$W/ip6ppp.txt"
grep -q "^ppp ra=server l6=server master= auto=1" "$W/ip6ppp.txt" && grep -q "^eth ra=relay l6=relay master=1 auto=$" "$W/ip6ppp.txt" || bad "IPv6 Passthrough on a PPPoE line: the LAN does not hand out the delegated prefix"

log "USB Internet: plug an emulated USB network adapter (RNDIS / CDC-ECM, like a tethered phone) into the VM"
S 'apk add kmod-usb3 kmod-usb-net-cdc-ether kmod-usb-net-rndis >/dev/null 2>&1 || apk add kmod-usb-xhci-hcd kmod-usb-net-cdc-ether kmod-usb-net-rndis >/dev/null; mkdir -p /etc/hotplug.d/net' 2>&1 | tail -n 5
S 'cat > /etc/hotplug.d/net/30-beryl7-usbwan' < "$TOP/files/etc/hotplug.d/net/30-beryl7-usbwan"
python3 - "$W/mon" <<'EOF'
import socket, sys, time
s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); time.sleep(0.5); s.recv(4096)
s.sendall(b"device_add usb-net,netdev=n1,id=u1,bus=xhci.0\n"); time.sleep(1); print(s.recv(4096).decode(errors="replace").strip())
EOF
ok=
for i in $(seq 1 20); do
	sleep 3
	st=$(S 'ifstatus usb 2>/dev/null' 2>/dev/null)
	echo "$st" | grep -q '"address": "10\.0\.3\.' && { ok=1; break; }
done
S 'logread -e usbwan; uci -q show network.usb; uci -q show firewall | grep -E "network=.*usb"; ip -4 route | grep -E "10\.0\.3|default"'
[ -n "$ok" ] && echo "ok   usb tethering: interface usb has an address over the USB adapter" || bad "USB tethering: no 'usb' interface with an address"

# The repeater scan (two mac80211_hwsim radios, one the hotel AP) was dropped:
# the CI VM's virtual radios fail with "Not supported (-95)", so it failed on
# every run and said nothing about the firmware. The repeater is tested on the
# Beryl itself.

log "rpcd objects"
S 'for f in /usr/share/rpcd/ucode/*.uc; do
	for o in $(grep -o "^return { *'"'"'[a-z0-9._-]*'"'"'" "$f" | grep -o "'"'"'[^'"'"']*'"'"'" | tr -d "'"'"'"); do
		ubus list "$o" >/dev/null 2>&1 && echo "ok   $o" || echo "MISSING $o ($f)"
	done
done' | tee "$W/objects.txt"
grep -q MISSING "$W/objects.txt" && bad "rpcd objects did not load (see above)"

log "Connection History (Logs): read, then Clear History empties it"
S 'mkdir -p /tmp/cortex && echo "1797000000 wan down link" >> /tmp/cortex/wanlog
   n1=$(ubus call cortex.extra wanlog | jsonfilter -e "@.events[*].event" | wc -l)
   ok=$(ubus call cortex.extra wanlog_clear | jsonfilter -e "@.ok")
   n2=$(ubus call cortex.extra wanlog | jsonfilter -e "@.events[*].event" | wc -l)
   echo "before=$n1 ok=$ok after=$n2"' | tee "$W/wanlog.txt"
grep -q "ok=true after=0" "$W/wanlog.txt" && ! grep -q "before=0 " "$W/wanlog.txt" || bad "Connection History: wanlog_clear did not empty the list"
# the ISP lookup reports each connection (UniFi shows every WAN's ISP) and its helper parses
S 'ubus call cortex.isp status; sleep 1; /usr/libexec/cortex-isp 1 lo=lo; grep -q "\"lo\"" /tmp/cortex/isp.json && echo HELPER_OK; cat /tmp/cortex/isp.json' > "$W/isp.txt" 2>&1; cat "$W/isp.txt"
grep -q '"wans"' "$W/isp.txt" || bad "cortex.isp status has no per-connection ISP (wans)"
grep -q HELPER_OK "$W/isp.txt" || bad "cortex-isp helper wrote no per-connection answer"
# the dashboard's VPN switch: its calls answer (no VPN in the VM: nothing to
# turn off, a bad name refused) and the server lookup's helper runs and
# stores its answer (no Internet in the VM: a failure, but stored)
log "Dashboard VPN switch: vpn, vpn_off, cortex.isp server"
S 'ubus call cortex.extra vpn | grep -q "\"running\"" && echo VPN_OK
   echo "off=$(ubus call cortex.extra vpn_off "{\"kind\":\"wireguard\",\"name\":\"nope\"}" | jsonfilter -e "@.ok")"
   echo "bad=$(ubus call cortex.extra vpn_off "{\"kind\":\"x\",\"name\":\"a;b\"}" | jsonfilter -e "@.error")"
   echo "addr=$(ubus call cortex.isp server "{\"addr\":\"1.2.3.4;x\"}" | jsonfilter -e "@.error")"
   /usr/libexec/cortex-isp server 192.0.2.1; grep -q "\"192.0.2.1\"" /tmp/cortex/isp-servers.json && echo SERVER_OK
   ubus call cortex.extra vpn_lights | grep -q "\"dead\"" && echo LIGHTS_OK
   /usr/sbin/neophoenix-vpnguard tswan && echo TSWAN_OK
   echo "via_wan=$(ubus call cortex.tailscale status | jsonfilter -e "@.via_wan")"' | tee "$W/vpnsw.txt"
grep -q VPN_OK "$W/vpnsw.txt" || bad "cortex.extra vpn did not answer"
grep -q "off=false" "$W/vpnsw.txt" || bad "vpn_off turned off a VPN that is not running"
grep -q "bad=invalid VPN" "$W/vpnsw.txt" || bad "vpn_off took a bad VPN name"
grep -q "addr=invalid address" "$W/vpnsw.txt" || bad "cortex.isp server took a bad address"
grep -q SERVER_OK "$W/vpnsw.txt" || bad "cortex-isp server stored no answer"
grep -q LIGHTS_OK "$W/vpnsw.txt" || bad "cortex.extra vpn_lights did not answer"
grep -q TSWAN_OK "$W/vpnsw.txt" || bad "neophoenix-vpnguard tswan failed"
# a fresh install has it on; OVERLAY installs over an older build (an update: off)
if [ -n "${OVERLAY:-}" ]; then
	grep -qE "via_wan=(true|false)" "$W/vpnsw.txt" || bad "Tailscale always via the WAN: no setting"
else
	grep -q "via_wan=true" "$W/vpnsw.txt" || bad "Tailscale always via the WAN is not on after a fresh install"
fi

for o in cortex.update cortex.repeater cortex.tailscale; do
	out=$(S "ubus call $o status" 2>&1)
	echo "$out" | head -c 300 >/dev/null
	echo "$out" | grep -q '^{' && echo "ok   $o status" || { bad "$o status: $(echo "$out" | head -n 5)"; }
done
S 'ubus call cortex.update status' | grep -q '"installed"' || bad "cortex.update status has no 'installed'"

log "ZeroTier: joining, the ranges it may use, leaving (a network's answers made up)"
# (a download that fails is tried again, and said: without it every value below is empty)
S 'for i in 1 2 3 4; do apk add zerotier ip-full >/tmp/zt.apk 2>&1 && break; sleep 8; done; [ -x /usr/bin/zerotier-one ] || { echo "zerotier was not downloaded:"; tail -n 5 /tmp/zt.apk; }'
S 'cat > /tmp/zt.sh' <<'ZT'
rm -f /usr/bin/zerotier-cli
cat > /usr/bin/zerotier-cli <<'X'
#!/bin/sh
case "$*" in *info*) echo '{"address":"d6058e309a","online":true,"version":"1.16.2"}';; *) cat /tmp/zt.net;; esac
X
chmod +x /usr/bin/zerotier-cli
net() { echo "[{\"id\":\"1234567890abcdef\",\"name\":\"t\",\"status\":\"OK\",\"type\":\"PRIVATE\",\"assignedAddresses\":[\"$1\"],\"routes\":[{\"target\":\"$2\",\"via\":null},{\"target\":\"0.0.0.0/0\",\"via\":\"172.28.0.1\"}]}]" > /tmp/zt.net; }
st() { jsonfilter -i /var/run/neophoenix/zerotier.json -e '@.state'; }
LAN=$(ip -4 -o addr show br-lan | awk '{print $4}' | head -n1)
echo "bad=$(ubus call cortex.zerotier join '{"network":"xyz","lan":false}' | jsonfilter -e '@.ok')"
net 172.28.5.5/16 172.28.0.0/16
ubus call cortex.zerotier join '{"network":"1234567890abcdef","lan":true}' >/dev/null; sleep 14
echo "up=$(st) allowed=$(uci -q get neophoenix.zerotier.allowed) conf=$(head -n1 /var/lib/zerotier-one/networks.d/*.local.conf)"
ip rule show pref 985 | grep -q "to 172.28.0.0/16 lookup main" && echo RULE
uci show firewall | grep -q "src='zerotier'" && echo LANIN
net "$LAN" "$(ip -4 route show dev br-lan proto kernel | awk '{print $1}' | head -n1)"; sleep 45
echo "clash=$(st) held=$(jsonfilter -i /var/run/neophoenix/clash.json -e '@.clashes[0].held') allowed=$(uci -q get neophoenix.zerotier.allowed)"
ubus call cortex.zerotier leave >/dev/null; sleep 6
echo "left=$(uci show firewall | grep -c zerotier) rules=$(ip rule show pref 985 | wc -l) run=$(pidof zerotier-one | wc -w)"
ZT
S 'sh /tmp/zt.sh' 2>/dev/null | tee "$W/zt.txt"
grep -q "^bad=false" "$W/zt.txt" || bad "ZeroTier: a wrong Network ID was taken"
grep -q "^up=up allowed=172.28.0.0/16 conf=allowManaged=172.28.0.0/16" "$W/zt.txt" || bad "ZeroTier: a free range was not used"
grep -q "^RULE" "$W/zt.txt" || bad "ZeroTier: no routing rule for its range"
grep -q "^LANIN" "$W/zt.txt" || bad "ZeroTier: the LAN access was not set"
grep -q "^clash=clash held=true allowed=$" "$W/zt.txt" || bad "ZeroTier: the LAN's own range was not refused"
grep -q "^left=0 rules=0 run=0" "$W/zt.txt" || bad "ZeroTier: something stayed after leaving"

log "Same addresses: the LAN stays reachable"
# a device of Tailscale's name brings the LAN's range in its table, which comes first
S 'L=$(ip -4 route show dev br-lan proto kernel | awk "{print \$1}" | head -n1); ip tuntap add tailscale0 mode tun; ip link set tailscale0 up
   ip route add $L dev tailscale0 table 52; /usr/sbin/neophoenix-clash; echo "wins=$(jsonfilter -i /var/run/neophoenix/clash.json -e "@.clashes[0].wins")"
   ip rule show pref 984 | grep -q "to $L lookup 97" && echo KEPT
   ip route del $L dev tailscale0 table 52; ip link del tailscale0; /usr/sbin/neophoenix-clash
   echo "after=$(ip rule show pref 984 | wc -l) clashes=$(jsonfilter -i /var/run/neophoenix/clash.json -e "@.clashes[0].wins")"' | tee "$W/clash.txt"
grep -q "^wins=lan" "$W/clash.txt" && grep -q "^KEPT" "$W/clash.txt" || bad "same addresses: the LAN was not kept"
grep -q "^after=0 clashes=$" "$W/clash.txt" || bad "same addresses: the rule stayed"

log "OpenVPN: cortex.ovpn checks of an .ovpn, stored file"
# the router's openvpn (ours, with the netifd protocol) is aarch64: the build
# checks it is in the image (r100); here the x86 one from the feed
# (a library cut off while downloading leaves an openvpn that does not start: put right, and said)
S 'for i in 1 2 3 4; do apk add openvpn-openssl >/tmp/ov.apk 2>&1; openvpn --version 2>/dev/null | grep -q "^OpenVPN 2" && break; sleep 8; apk fix >>/tmp/ov.apk 2>&1; done; openvpn --version 2>/dev/null | grep -q "^OpenVPN 2" || tail -n 8 /tmp/ov.apk'
cat > "$W/t.ovpn" <<'OVPN'
client
dev tun
proto udp
remote vpn.example.com 1194
remote 192.0.2.7 443 tcp
auth-user-pass
redirect-gateway def1
up /tmp/evil.sh
script-security 2
<ca>
-----BEGIN CERTIFICATE-----
MIIB
-----END CERTIFICATE-----
</ca>
OVPN
J=$(node -e 'process.stdout.write(JSON.stringify({text:require("fs").readFileSync(process.argv[1],"utf8")}))' "$W/t.ovpn" 2>/dev/null || jq -Rs '{text: .}' "$W/t.ovpn")
JN=$(printf '%s' "$J" | sed 's/^{/{"name":"ovpn9",/')
S "/usr/sbin/openvpn --version | head -n 1
   ubus call cortex.ovpn status | jsonfilter -e '@.installed'
   ubus call cortex.ovpn parse '$J' | jsonfilter -e '@.ok' -e '@.auth' -e '@.all' -e '@.remotes[1].proto' -e '@.dropped[*]' | tr '\n' ' '; echo
   ubus call cortex.ovpn parse '{\"text\":\"client\\nremote a 1\\nca /etc/ca.crt\\n\"}' | jsonfilter -e '@.error'
   ubus call cortex.ovpn parse '{\"text\":\"mode server\\n\"}' | jsonfilter -e '@.error'
   ubus call cortex.ovpn save '{\"name\":\"a;b\",\"text\":\"x\"}' | jsonfilter -e '@.error'
   ubus call cortex.ovpn save '$JN' | jsonfilter -e '@.ok'
   grep -c '^dev ovpn9\$' /etc/openvpn/ovpn9.ovpn; grep -c '^up \|^script-security' /etc/openvpn/ovpn9.ovpn
   # a CBC-only list gets AES-GCM and ChaCha20 in front; one that has them stays
   ubus call cortex.ovpn save '{\"name\":\"ovpn8\",\"text\":\"client\\nremote a 1\\ndata-ciphers AES-256-CBC:AES-128-CBC\\n\"}' >/dev/null; grep '^data-ciphers ' /etc/openvpn/ovpn8.ovpn | sed 's/^/CIPH1 /'
   ubus call cortex.ovpn save '{\"name\":\"ovpn8\",\"text\":\"client\\nremote a 1\\ndata-ciphers AES-128-GCM:AES-256-CBC\\n\"}' >/dev/null; grep '^data-ciphers ' /etc/openvpn/ovpn8.ovpn | sed 's/^/CIPH2 /'; rm -f /etc/openvpn/ovpn8.ovpn
   # an import not applied yet keeps its file (2.0 deleted it, the tunnel never connected); an old one nothing uses goes
   ubus call cortex.ovpn status >/dev/null; [ -e /etc/openvpn/ovpn9.ovpn ] && echo FRESH_KEPT
   touch -d '2026-01-01 00:00:00' /etc/openvpn/ovpn9.ovpn; mkdir -p /var/run/rpcd/uci-npsmoke; echo network.ovpn9=interface > /var/run/rpcd/uci-npsmoke/network
   ubus call cortex.ovpn status >/dev/null; [ -e /etc/openvpn/ovpn9.ovpn ] && echo STAGED_KEPT
   rm -rf /var/run/rpcd/uci-npsmoke
   ubus call cortex.ovpn status >/dev/null; [ -e /etc/openvpn/ovpn9.ovpn ] || echo SWEPT" > "$W/ovpn.txt" 2>&1; cat "$W/ovpn.txt"
# what a hostile .ovpn tries: none of it may reach the stored file
cat > "$W/evil.sh" <<'EVIL'
N=0
t() { N=$((N+1)); rm -f /etc/openvpn/ovpn7.ovpn
	printf "client\nremote a 1\n$2" > /tmp/evil.in
	r=$(ucode -e 'import { readfile } from "fs"; import { connect } from "ubus"; const r = connect().call("cortex.ovpn", "save", { name: "ovpn7", text: readfile("/tmp/evil.in") }); print(r?.ok ? "ok" : r?.error ? "refused" : "NOANSWER");')
	if [ "$r" = NOANSWER ]; then echo "EVIL_BAD $1: no answer"
	elif grep -qE "$3" /etc/openvpn/ovpn7.ovpn 2>/dev/null; then echo "EVIL_BAD $1: $(grep -E "$3" /etc/openvpn/ovpn7.ovpn)"
	else echo "EVIL_OK $1 ($r)"; fi; }
L=$(printf '%0300d' 0)
t quoted '"up" /tmp/x\n"script-security" 2\n' 'up"|/tmp/x|security'
t single "'up' /tmp/x\n" '/tmp/x'
t backslash '\\\\up /tmp/x\n' '/tmp/x'
t dashes '----up /tmp/x\n' '/tmp/x'
t updown 'dns-updown /tmp/x\n' '/tmp/x'
t engine 'engine /tmp/x\nproviders /tmp/x\n' '/tmp/x'
t blockend '<ca>\nAA\n</ca> x\nup /tmp/x\n</ca>\n' '/tmp/x'
t longline "verify-x509-name ${L}up /tmp/x\n" '/tmp/x'
t proxyfile 'http-proxy 192.0.2.1 80 /etc/shadow basic\nsocks-proxy 192.0.2.1 80 /etc/shadow\n' shadow
t inconn '<connection>\nremote b 2\nhttp-proxy 192.0.2.1 80 /etc/shadow basic\nup /tmp/x\n</connection>\n' 'shadow|/tmp/x'
t otherblock '<up>\n/tmp/x\n</up>\n' '/tmp/x'
# and an ordinary file keeps what it needs
printf 'client\nremote a 1\nremote-cert-tls server\nverify-x509-name "CN=a b" subject\ncompress\ntls-auth ta.key 1\n<tls-auth>\nAA\n</tls-auth>\n<connection>\nremote b 2 tcp\n</connection>\n' > /tmp/evil.in
ucode -e 'import { readfile } from "fs"; import { connect } from "ubus"; connect().call("cortex.ovpn", "save", { name: "ovpn7", text: readfile("/tmp/evil.in") });'
for l in 'remote-cert-tls server' 'verify-x509-name "CN=a b" subject' compress 'key-direction 1' '<tls-auth>' AA '</tls-auth>' '<connection>' 'remote b 2 tcp' '</connection>'; do
	grep -qxF -- "$l" /etc/openvpn/ovpn7.ovpn || echo "EVIL_BAD ordinary file lost: $l"; done
rm -f /etc/openvpn/ovpn7.ovpn /tmp/evil.in; echo "EVIL_DONE $N"
EVIL
S 'sh -s' < "$W/evil.sh" > "$W/evil.txt" 2>&1; cat "$W/evil.txt"
grep -q '^EVIL_DONE 11$' "$W/evil.txt" || bad "cortex.ovpn: the hostile files were not all tried"
! grep -q '^EVIL_BAD' "$W/evil.txt" || bad "cortex.ovpn: $(grep '^EVIL_BAD' "$W/evil.txt" | tr '\n' ' ')"
grep -q "^OpenVPN 2\." "$W/ovpn.txt" || bad "openvpn did not install"
grep -q "^true$" "$W/ovpn.txt" || bad "cortex.ovpn status: not installed"
grep -q "^true true true tcp .*script-security.*up\|^true true true tcp .*up.*script-security" "$W/ovpn.txt" || bad "cortex.ovpn parse: wrong answer"
grep -q "names a file on another computer" "$W/ovpn.txt" || bad "cortex.ovpn took a file outside the configuration"
grep -q "server configuration" "$W/ovpn.txt" || bad "cortex.ovpn took a server configuration"
grep -q "^invalid name$" "$W/ovpn.txt" || bad "cortex.ovpn save took a bad name"
grep -q FRESH_KEPT "$W/ovpn.txt" || bad "cortex.ovpn deleted a file just imported"
grep -q STAGED_KEPT "$W/ovpn.txt" || bad "cortex.ovpn deleted the file of a tunnel with a staged change"
grep -q SWEPT "$W/ovpn.txt" || bad "cortex.ovpn kept the file of an unconfigured tunnel"
grep -q "^CIPH1 data-ciphers AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305:AES-256-CBC:AES-128-CBC$" "$W/ovpn.txt" || bad "cortex.ovpn: a CBC-only cipher list did not get AES-GCM first"
grep -q "^CIPH2 data-ciphers AES-128-GCM:AES-256-CBC$" "$W/ovpn.txt" || bad "cortex.ovpn changed a cipher list that has AES-GCM"

log "cortex.extra: LEDs, certificates, MTU detection (answers, never hangs)"
S 'apk add iputils-ping >/dev/null 2>&1; ubus call cortex.extra leds; ubus call cortex.extra certs; ubus -t 40 call cortex.extra mtu_probe "{\"iface\":\"wan\"}"' 2>&1 | tee "$W/extra.txt" | head -c 1500; echo
[ "$(grep -c '^{' "$W/extra.txt")" -ge 3 ] || bad "cortex.extra did not answer all three calls"

log "kept over a firmware update: certificates, DDNS, the terminal certificate, markers, Tailscale"
# the image's own keep list and the packages that keep DDNS and certificates
S 'mkdir -p /lib/upgrade/keep.d; cat > /lib/upgrade/keep.d/beryl7' < "$TOP/files/lib/upgrade/keep.d/beryl7"
S 'apk add ddns-scripts acme-common >/dev/null 2>&1; true'
S 'mkdir -p /etc/ssl/acme /etc/acme/ca /etc/tailscale; touch /etc/ssl/acme/np.example.com.fullchain.crt /etc/ssl/acme/np.example.com.key /etc/acme/ca/account.key /etc/tailscale/tailscaled.state /etc/beryl7-mobile-done; [ -f /etc/ttyd.crt ] || touch /etc/ttyd.crt /etc/ttyd.key; sysupgrade -l' > "$W/keep.txt" 2>&1
for f in /etc/config/ddns /etc/config/acme /etc/ssl/acme/np.example.com.fullchain.crt /etc/ssl/acme/np.example.com.key /etc/acme/ca/account.key /etc/ttyd.crt /etc/ttyd.key /etc/tailscale/tailscaled.state /etc/beryl7-mobile-done /etc/config/cortex-update; do
	grep -qx "$f" "$W/keep.txt" || bad "not kept over a firmware update: $f"
done
S 'rm -f /etc/ssl/acme/np.example.com.* /etc/acme/ca/account.key /etc/beryl7-mobile-done'

log "upstream IPv6 fix refuses a bad address and leaves no password file; Tailscale keep reports no keep area in the VM"
S 'ubus call cortex.extra upstream6 "{\"action\":\"status\",\"host\":\"1.2.3.4;reboot\",\"user\":\"root\",\"password\":\"x\"}"' > "$W/u6.txt" 2>&1; cat "$W/u6.txt"
grep -q '"ok": false' "$W/u6.txt" || bad "upstream6 accepted a bad address"
S 'ls /var/run/cortex-upstream6.pw 2>/dev/null' | grep -q . && bad "upstream6 left the password file"
S '/usr/libexec/cortex-tailscale-keep status' | grep -qx unsupported || bad "tailscale keep should be unsupported off the Beryl"
log "LuCI's flash page installs no firmware; backup, restore and reset stay"
S 'mkdir -p /tmp/fl && cd /tmp/fl && cp /www/luci-static/resources/view/system/flash.js /usr/share/rpcd/acl.d/luci-mod-system.json .; cat > s.sh' < "$TOP/packages/luci-app-cortex/root/etc/uci-defaults/99_neophoenix-flash"
S 'cd /tmp/fl; sh s.sh /tmp/fl; sh s.sh /tmp/fl; echo "button off=$(grep -c "if(false){o=ss.option(form.Button,.sysupgrade" flash.js) install=$(grep "sbin/sysupgrade .*firmware.bin" luci-mod-system.json | grep -vc -e --test) test=$(grep -c "sysupgrade --test /tmp/firmware.bin" luci-mod-system.json) restore=$(grep -c "restore-backup" luci-mod-system.json) reset=$(grep -c "handleFirstboot" flash.js)"; jsonfilter -i luci-mod-system.json -e "@[\"luci-mod-system-flash\"].description"; rm -rf /tmp/fl' > "$W/fl.txt" 2>&1; cat "$W/fl.txt"
grep -q "^button off=1 install=0 test=1 restore=1 reset=[1-9]" "$W/fl.txt" && grep -q "Grant access" "$W/fl.txt" && ! grep -q "can still\|could not" "$W/fl.txt" || bad "LuCI's flash page: firmware install not removed cleanly"
log "SSL renewal N days before expiry: acme.sh's next renewal time moves to the certificate's end minus 5 days"
S 'for i in 1 2 3 4; do apk add openssl-util >/dev/null 2>&1; openssl version >/dev/null 2>&1 && break; sleep 8; done; mkdir -p /etc/acme/rn.example.com_ecc; cd /etc/acme/rn.example.com_ecc
	openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 20 -subj /CN=rn.example.com -keyout /tmp/rn.key -out rn.example.com.cer 2>/dev/null
	printf "Le_Domain=%s\nLe_NextRenewTime=%s\n" rn.example.com 1 > rn.example.com.conf
	uci -q batch <<EOB
set acme.np_rn=cert
set acme.np_rn.enabled=1
add_list acme.np_rn.domains=rn.example.com
set acme.np_rn.cortex_renew_before=5
commit acme
EOB
	/usr/libexec/neophoenix-acme-renew
	end=$(openssl x509 -enddate -noout -in rn.example.com.cer | sed "s/notAfter=//; s/ GMT//")
	echo "want=$(( $(date -u -D "%b %d %H:%M:%S %Y" -d "$end" +%s) - 5 * 86400 ))"; grep "^Le_NextRenewTime=\|^Le_RenewalDays=" rn.example.com.conf
	grep -q neophoenix-acme-renew /etc/crontabs/root && echo cron=yes' > "$W/rn.txt" 2>&1; cat "$W/rn.txt"
want=$(sed -n 's/^want=//p' "$W/rn.txt")
grep -q "^Le_NextRenewTime='$want'" "$W/rn.txt" || bad "acme renew: next renewal is not 5 days before expiry"
grep -q "^Le_RenewalDays='15'" "$W/rn.txt" || bad "acme renew: renewal days not lifetime - 5"
grep -q "cron=yes" "$W/rn.txt" || bad "acme renew: no nightly cron entry"
S 'uci -q delete acme.np_rn; uci commit acme; rm -rf /etc/acme/rn.example.com_ecc /tmp/rn.key'

log "own client picture: a small PNG is stored under /www/cortex-icons and listed; oversize or non-pictures are refused; removing deletes it"
S 'sh -s' > "$W/img.txt" 2>&1 <<'EOS'
M=02:00:00:00:00:aa
# a 1x1 transparent PNG
PNG=iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==
ubus call cortex.clientid set_image "{\"mac\":\"$M\",\"data\":\"$PNG\"}"
ls /www/cortex-icons/
ubus call cortex.clientid list | grep -o '"image": "/cortex-icons/[^"]*"' | head -n 1
ubus call cortex.clientid set_image "{\"mac\":\"$M\",\"data\":\"aGVsbG8=\"}"
BIG=$(ucode -e "let s = 'x'; while (length(s) < 30000) s += s; print(b64enc(s));")  # the image has no base64 tool
ubus call cortex.clientid set_image "{\"mac\":\"$M\",\"data\":\"$BIG\"}"
ubus call cortex.clientid del_image "{\"mac\":\"$M\"}"
echo "left=$(ls /www/cortex-icons/ | wc -l)"
EOS
cat "$W/img.txt" | cut -c1-200
grep -q '^0200000000aa-[0-9a-f]*.png$' "$W/img.txt" || bad "set_image stored no PNG file"
grep -q '"image": "/cortex-icons/0200000000aa-' "$W/img.txt" || bad "the client list does not carry the uploaded picture"
grep -q 'Only WebP and PNG' "$W/img.txt" || bad "set_image accepted a file that is no picture"
# every picture the pages load must come with an image type: uhttpd sends
# unknown extensions (.webp) as application/octet-stream, and download
# managers then grab the file instead of the page showing it
S 'for f in $(find /www/luci-static -type f -name "*.webp"); do echo "WEBP $f"; done
	for u in /luci-static/resources/cortex/router-front.png /luci-static/cortex/router.png /luci-static/cortex/logo.svg; do
		echo "$u $(curl -sI "http://127.0.0.1$u" | tr -d "" | sed -n "s/^[Cc]ontent-[Tt]ype: //p")"; done' > "$W/mime.txt" 2>&1; cat "$W/mime.txt"
grep -q "^WEBP" "$W/mime.txt" && bad "a .webp file is served (application/octet-stream)"
grep -v "^WEBP" "$W/mime.txt" | grep -qv " image/" && bad "a picture is not served with an image type"
grep -q 'larger than 20 KB' "$W/img.txt" || bad "set_image accepted more than 20 KB"
grep -q '^left=0$' "$W/img.txt" || bad "del_image left the file behind"

log "VPN kill switch: an enabled full-tunnel WireGuard client with the switch on blocks LAN -> WAN forwarding; off removes it"
S 'uci -q batch <<EOB
set network.kstest=interface
set network.kstest.proto=wireguard
set network.kstest.cortex_killswitch=1
add network wireguard_kstest
set network.@wireguard_kstest[-1].allowed_ips=0.0.0.0/0
set network.@wireguard_kstest[-1].route_allowed_ips=1
commit network
EOB
/usr/sbin/neophoenix-killswitch apply; nft list table inet neophoenix_ks' > "$W/ks.txt" 2>&1; cat "$W/ks.txt"
grep -q 'kill switch: kstest' "$W/ks.txt" || bad "kill switch: no full-tunnel reject rule"
grep -q 'oifname @ok return' "$W/ks.txt" && grep -q '"br-lan' "$W/ks.txt" || bad "kill switch: the LAN is not among the devices allowed out"
# a connection that comes up later must be blocked from its first packet: no list of WANs
S 'w=$(ifstatus wan | jsonfilter -q -e "@.l3_device" -e "@.device" | head -n1); [ -n "$w" ] && nft list set inet neophoenix_ks ok | grep -q "\"$w\"" && echo WANOK' | grep -q WANOK && bad "kill switch: the WAN is among the devices allowed out"
S 'uci set network.kstest.disabled=1; uci commit network; /usr/sbin/neophoenix-killswitch apply; nft list table inet neophoenix_ks 2>&1' | grep -q 'kill switch' && bad "kill switch stays on for a disabled tunnel"
S 'uci -q delete network.kstest; while uci -q delete network.@wireguard_kstest[0]; do :; done; uci commit network; /usr/sbin/neophoenix-killswitch apply'

log "VPN server client Internet Only: its addresses are rejected towards anything but the Internet and the router (DNS aside); All Access removes it"
S 'uci -q batch <<EOB
set network.vatest=interface
set network.vatest.proto=wireguard
add network wireguard_vatest
add_list network.@wireguard_vatest[-1].allowed_ips=192.168.77.2/32
add_list network.@wireguard_vatest[-1].allowed_ips=2001:db8:77::f:0:2/128
set network.@wireguard_vatest[-1].cortex_access=internet
commit network
EOB
/usr/sbin/neophoenix-vpnaccess apply; nft list table inet neophoenix_vpnacc' > "$W/va.txt" 2>&1; cat "$W/va.txt"
grep -q 'Error' "$W/va.txt" && bad "Internet Only: nft refused the rules"
grep -q 'set clients4 .*' "$W/va.txt" && grep -q '192.168.77.2' "$W/va.txt" && grep -q '2001:db8:77::f:0:2' "$W/va.txt" || bad "Internet Only: the client's addresses are not in the sets"
grep -q 'oifname != @uplinks .*reject' "$W/va.txt" || bad "Internet Only: no forward reject"
grep -q 'dport 53 return' "$W/va.txt" || bad "Internet Only: DNS to the router not let through"
S 'uci -q delete network.@wireguard_vatest[-1].cortex_access; uci commit network; /usr/sbin/neophoenix-vpnaccess apply; nft list table inet neophoenix_vpnacc 2>&1' | grep -q 'Internet Only' && bad "Internet Only: the rules stay for an All Access client"
S 'uci -q delete network.vatest; while uci -q delete network.@wireguard_vatest[0]; do :; done; uci commit network; /usr/sbin/neophoenix-vpnaccess apply'

log "VPN server clients: added, changed and deleted ones are loaded by a normal save"
S 'ip link add wgprobe type wireguard 2>/dev/null && ip link del wgprobe && command -v wg >/dev/null || { echo SKIP; exit 0; }
uci -q batch <<EOB
set network.wptest=interface
set network.wptest.proto=wireguard
set network.wptest.private_key=$(wg genkey)
set network.wptest.listen_port=51998
add_list network.wptest.addresses=192.168.98.1/24
commit network
EOB
reload_config; sleep 8
uci add network wireguard_wptest >/dev/null; uci set network.@wireguard_wptest[-1].public_key=$(wg genkey | wg pubkey)
uci add_list network.@wireguard_wptest[-1].allowed_ips=192.168.98.2/32; uci commit network; reload_config; sleep 8
echo "added=$(wg show wptest allowed-ips | cut -f2)"
uci add_list network.@wireguard_wptest[-1].allowed_ips=fd98::2/128; uci commit network; reload_config; sleep 8
echo "changed=$(wg show wptest allowed-ips | cut -f2)"
uci delete network.@wireguard_wptest[0]; uci commit network; reload_config; sleep 8
echo "deleted=$(wg show wptest peers | wc -l)"
uci delete network.wptest; uci commit network; reload_config' > "$W/wp.txt" 2>&1; cat "$W/wp.txt"
if ! grep -q SKIP "$W/wp.txt"; then
	grep -q '^added=192.168.98.2/32$' "$W/wp.txt" || bad "VPN server: a new client is not loaded"
	grep -q '^changed=192.168.98.2/32 fd98::2/128$' "$W/wp.txt" || bad "VPN server: a changed client is not loaded"
	grep -q '^deleted=0$' "$W/wp.txt" || bad "VPN server: a deleted client can still connect"
fi

log "VPN without IPv6: DNS a device sends to an IPv6 server is answered by the router (device address not in the router's network, as with Passthrough)"
# (cron off until the VPN DNS test is done: the minute check sees no real VPN
# here and takes the test's rules and servers away)
S '/etc/init.d/cron stop; apk add ip-full kmod-veth >/dev/null 2>&1; modprobe veth 2>/dev/null
ip netns add npc && ip link add npt0 type veth peer name npt1 && ip link set npt1 netns npc || { echo SKIP; exit 0; }
ip link set npt0 up; ip -6 addr add fd77::1/64 dev npt0 nodad; ip -6 route add 2001:db8:99::2/128 dev npt0
ip netns exec npc ip link set lo up; ip netns exec npc ip link set npt1 up; ip netns exec npc ip -6 addr add 2001:db8:99::2/64 dev npt1 nodad
L=$(ip -6 -o addr show dev npt0 scope link | sed "s/.*inet6 //;s,/.*,,"); ip netns exec npc ip -6 route add default via $L dev npt1
nft insert rule inet fw4 input iifname npt0 accept
uci add dhcp domain >/dev/null; uci set dhcp.@domain[-1].name=np.smoke; uci set dhcp.@domain[-1].ip=192.0.2.7; uci commit dhcp; /etc/init.d/dnsmasq restart; sleep 4
grep -h local-service /var/etc/dnsmasq.conf.*
q() { ip netns exec npc nslookup -type=a np.smoke 2606:4700:4700::1111 2>&1 | grep -c 192.0.2.7; }
echo "before=$(q)"
echo "direct=$(ip netns exec npc nslookup -type=a np.smoke fd77::1 2>&1 | grep -c 192.0.2.7)"
sed -n "/^v6_dns() {/,/^}/p;/^v6_load() {/,/^}/p" /usr/lib/neophoenix/vpnguard-v6.sh > /tmp/v6dns.sh; . /tmp/v6dns.sh
v6_load eth9 "$(v6_dns eth9 wg9)" && v6_load eth9 "$(v6_dns eth9 wg9)" && echo LOADED; v6_load eth9 "" wg9 && echo "nat6=$(nft list table inet np_vpn6 | grep -c "oifname .wg9. masquerade")"; v6_load eth9 "$(v6_dns eth9 wg9)" "" && echo "nonat=$(nft list table inet np_vpn6 | grep -c masquerade)"; nft list table inet np_vpn6; echo "chains=$(nft list table inet np_vpn6 | grep -c "chain v6")"
ip link add npt2 type veth peer name npt3; ip link set npt3 up; ip link set npt2 up; ip -6 addr add 2001:db8:77::1/64 dev npt2 nodad
v6_load eth9 "$(v6_dns eth9 wg9)"; echo "own=$(ip netns exec npc nslookup -type=a np.smoke 2001:db8:77::53 2>&1 | grep -c 192.0.2.7)"; ip link del npt2
st() { echo "state $1: input-rule=$(nft list chain inet fw4 input | grep -c npt0) table=$(nft list table inet np_vpn6 2>/dev/null | grep -c "chain v6") listen=$(netstat -lnu | grep -c "fd77::1:53") dnsmasq=$(pgrep dnsmasq | head -n1) route=$(ip -6 route show dev npt0 | grep -c 2001:db8:99::2)"; }
# a firewall reload (an interface of the VM coming up late) drops the rule for the test device
st before; nft list chain inet fw4 input | grep -q npt0 || nft insert rule inet fw4 input iifname npt0 accept; echo "after=$(q)"; st after; logread | grep -E "firewall|dnsmasq.*(started|exiting)|neophoenix" | tail -n 12; s=$(cut -d. -f1 /proc/uptime); q >/dev/null; echo "took=$(($(cut -d. -f1 /proc/uptime) - s))"
nft delete table inet np_vpn6; ip netns del npc; ip link del npt0 2>/dev/null; uci delete dhcp.@domain[-1]; uci commit dhcp; /etc/init.d/dnsmasq restart; /etc/init.d/firewall restart >/dev/null 2>&1; sleep 2' > "$W/v6dns.txt" 2>&1; cat "$W/v6dns.txt"
if ! grep -q '^SKIP' "$W/v6dns.txt"; then
	grep -q '^before=0$' "$W/v6dns.txt" || bad "IPv6 DNS: the test device reached the server without the rules"
	grep -q '^LOADED$' "$W/v6dns.txt" || bad "IPv6 DNS: nft refused the rules"
	grep -q '^nat6=1$' "$W/v6dns.txt" || bad "VPN IPv6: a tunnel that carries it is not masqueraded"
	grep -q '^nonat=0$' "$W/v6dns.txt" || bad "VPN IPv6: the block is refused without an IPv6 tunnel"
	grep -q '^chains=3$' "$W/v6dns.txt" || bad "IPv6 DNS: a reload did not leave exactly the block and the two DNS chains"
	grep -q '^own=0$' "$W/v6dns.txt" || bad "IPv6 DNS: a DNS server in another own network was taken over"
	grep -q '^after=1$' "$W/v6dns.txt" || bad "IPv6 DNS: the router does not answer for a blocked IPv6 server"
	grep -q '^took=[01]$' "$W/v6dns.txt" || bad "IPv6 DNS: the answer is slow"
fi

log "the router's Internet address (Dynamic DNS name) opens from the LAN: the answer goes back where the connection came from"
S 'ip netns add npd && ip link add npu0 type veth peer name npu1 && ip link set npu1 netns npd && ip link add npl0 type veth peer name npl1 && ip link set npl1 netns npd || { echo SKIP; exit 0; }
for i in npu0 npl0; do ip link set $i up; done; for i in lo npu1 npl1; do ip netns exec npd ip link set $i up; done
ip -6 addr add 2001:db8:50::1/64 dev npu0 nodad; ip -6 addr add 2001:db8:60::1/64 dev npl0 nodad; ip netns exec npd ip -6 addr add 2001:db8:60::2/64 dev npl1 nodad
ip netns exec npd ip -6 route add default via 2001:db8:60::1 dev npl1
ip -6 route add default via 2001:db8:50::99 dev npu0 table 249; ip -6 rule add from 2001:db8:50::1 lookup 249 pref 900
g() { nft list chain inet fw4 input | grep -q npl0 || nft insert rule inet fw4 input iifname npl0 accept; ip netns exec npd curl -gs --max-time 4 -o /dev/null -w "%{http_code}" "http://[2001:db8:50::1]/"; }
# (the uplink of the VM has the fix on already)
nft delete table ip6 np_v6back 2>/dev/null; for p in 898 899; do while ip -6 rule del pref $p 2>/dev/null; do :; done; done
echo "before=$(g)"
mkdir -p /tmp/v6r; echo 249 > /tmp/v6r/v6src-npup; RUN=/tmp/v6r
sed -n "/^v6back() {/,/^}/p" /etc/hotplug.d/iface/35-neophoenix-v6src > /tmp/v6back.sh
ubus() { case "$3" in *.npup) echo "{\"l3_device\":\"npu0\"}" ;; *) command ubus "$@" ;; esac; }
. /tmp/v6back.sh; v6back; nft list table ip6 np_v6back; ip -6 rule | grep -E "^89[89]:"
echo "after=$(g)"; rm -f /tmp/v6r/*; v6back; nft list table ip6 np_v6back >/dev/null 2>&1 && echo LEFT; ip -6 rule | grep -cE "^89[89]:"
ip -6 rule del pref 900 from 2001:db8:50::1; ip -6 route flush table 249; ip netns del npd; ip link del npu0 2>/dev/null; ip link del npl0 2>/dev/null
for i in $(uci -q show network | sed -n "s/^network\.\([^.]*\)\.proto=.dhcpv6.$/\1/p"); do ACTION=ifupdate INTERFACE=$i sh /etc/hotplug.d/iface/35-neophoenix-v6src; done' > "$W/v6back.txt" 2>&1; cat "$W/v6back.txt"
if ! grep -q '^SKIP' "$W/v6back.txt"; then
	grep -q '^before=000' "$W/v6back.txt" || bad "Internet address from the LAN: it already opened without the fix (the test proves nothing)"
	grep -qE '^after=(200|30[0-9]|403)' "$W/v6back.txt" || bad "Internet address from the LAN: no answer"
	grep -q '^LEFT' "$W/v6back.txt" && bad "Internet address from the LAN: the marking stayed without an uplink"
fi

log "after an update: Encrypted DNS that was on starts again, Ad Blocking fetches its lists again"
S 'cp -p /etc/config/dhcp /tmp/dhcp.sm; apk add https-dns-proxy >/dev/null 2>&1; H=/etc/init.d/https-dns-proxy; [ -x $H ] || { echo SKIP; exit 0; }
$H stop >/dev/null 2>&1; $H disable; uci set cortex.doh=doh; uci -q delete cortex.doh.enabled; uci commit cortex
/etc/init.d/cortex-doh start; $H enabled && echo UNSET_ON
uci set cortex.doh.enabled=1; uci commit cortex; $H stop >/dev/null 2>&1; $H disable
/etc/init.d/cortex-doh start; $H enabled && echo DOH_ENABLED
ubus call service event "{\"type\":\"interface.smoke.up\",\"data\":{}}"; sleep 12; pgrep https-dns-proxy >/dev/null && echo DOH_RUNS
A=$(pidof https-dns-proxy); /usr/libexec/neophoenix-dohrestart; sleep 3; B=$(pidof https-dns-proxy); [ -n "$B" ] && [ "$A" != "$B" ] && uci -q show dhcp | grep -q "127.0.0.1#5053" && echo DOH_REOPENED
echo connecting > /var/run/neophoenix-dnsguard; ubus call cortex.dns status | grep -q "\"connecting\": true" && echo DOH_CONNECTING; echo ok > /var/run/neophoenix-dnsguard
uci set cortex.doh.enabled=0; uci commit cortex; /etc/init.d/cortex-doh reload; sleep 3; $H enabled && echo OFF_ENABLED; pgrep https-dns-proxy >/dev/null && echo OFF_RUNS
# DNS over TLS: a stubby per server, dnsmasq asks only them; off: nothing left
for i in 1 2 3 4; do apk add stubby >/dev/null 2>&1 && break; sleep 8; done; [ -x /etc/init.d/stubby ] && { /etc/init.d/stubby stop; /etc/init.d/stubby disable; } >/dev/null 2>&1
if [ -x /usr/sbin/stubby ]; then
uci set cortex.doh.enabled=1; uci set cortex.doh.proto=dot; uci commit cortex; /etc/init.d/cortex-doh reload; n=0
# (a slow test machine: up to 30 s, and how long it took)
while [ $n -lt 30 ] && ! pidof stubby >/dev/null; do sleep 1; n=$((n+1)); done; echo "DOT_AFTER=${n}s"; sleep 4
echo "DOT_PROCS=$(pidof stubby | wc -w)"; uci -q show dhcp | grep -q "127.0.0.1#5453" && echo DOT_DNSMASQ
ubus call cortex.dns status | grep -q "\"proto\": \"dot\"" && echo DOT_SHOWN
uci set cortex.doh.enabled=0; uci commit cortex; /etc/init.d/cortex-doh reload; sleep 3
pidof stubby >/dev/null && echo DOT_LEFT; uci -q show dhcp | grep -qE "127.0.0.1#54|dot_backup" && echo DOT_LEFT; apk del stubby >/dev/null 2>&1
uci -q delete cortex.doh.proto; uci commit cortex
else echo DOT_NOSTUBBY; fi
apk del https-dns-proxy >/dev/null 2>&1; cp -p /tmp/dhcp.sm /etc/config/dhcp; /etc/init.d/dnsmasq restart; sleep 3; nslookup openwrt.org 127.0.0.1 2>&1 | tail -n 3
[ -e /etc/init.d/adblock-fast ] && echo HAVE_AB
printf "config adblock-fast config\n\toption enabled 1\n" > /etc/config/adblock-fast
printf "#!/bin/sh\necho \$1 >> /tmp/ab.calls\n" > /etc/init.d/adblock-fast; chmod 755 /etc/init.d/adblock-fast
ubus call service set "{\"name\":\"adblock-fast\",\"instances\":{},\"data\":{\"status\":\"statusFail\"}}"; ubus -S call service list "{\"name\":\"adblock-fast\"}"
/etc/init.d/neophoenix-dnsguard restart; sleep 100; /usr/sbin/neophoenix-dnsguard status; echo; echo "calls=$(grep -c "^dl" /tmp/ab.calls)"
ubus call service delete "{\"name\":\"adblock-fast\"}"; rm -f /etc/init.d/adblock-fast /etc/config/adblock-fast /tmp/ab.calls; /etc/init.d/neophoenix-dnsguard restart; sleep 2' > "$W/updon.txt" 2>&1; cat "$W/updon.txt"
if ! grep -q '^SKIP' "$W/updon.txt"; then
	grep -q '^UNSET_ON' "$W/updon.txt" && bad "Encrypted DNS: turned on though the switch was never used"
	for t in DOH_ENABLED DOH_RUNS DOH_REOPENED DOH_CONNECTING 'calls=1$'; do grep -qE "^$t" "$W/updon.txt" || bad "after an update: no '$t'"; done
	grep -qE '^OFF_(ENABLED|RUNS)' "$W/updon.txt" && bad "Encrypted DNS: off left it on"
	for t in 'DOT_PROCS=[1-9]' DOT_DNSMASQ DOT_SHOWN; do grep -qE "^$t" "$W/updon.txt" || bad "DNS over TLS: no '$t'"; done
	grep -q '^DOT_LEFT' "$W/updon.txt" && bad "DNS over TLS: off left something behind"
fi

log "Exit node: the LAN stays reachable, remote access is answered by its WAN, IPv6 is translated"
S 'sed -n "/^ts_lan() {/,/^}/p; /^wan4_back() {/,/^}/p" /usr/sbin/neophoenix-vpnguard /usr/lib/neophoenix/vpnguard-ts.sh > /tmp/tl.sh
log() { echo "log: $*"; }; WAN4=/tmp/tl.wan4; . /tmp/tl.sh
tailscale() { [ "$1" = debug ] && echo "{\"ExitNodeAllowLANAccess\":$AL}" || echo "SET $*" >> /tmp/tl.set; }
rm -f /tmp/tl.set; AL=true; ts_lan; [ -f /tmp/tl.set ] && echo TOUCHED; AL=false; ts_lan; grep -q -- "--exit-node-allow-lan-access=true" /tmp/tl.set && echo HEALED
wan4_back "tailscale exit-node"; echo "rules=$(ip rule | grep -c "^988:")"; wan4_back ""; echo "left=$(ip rule | grep -c "^988:")"
echo "masq6=$(uci show firewall | grep -c "masq6=.1.")"; rm -f /tmp/tl.*' > "$W/tslan.txt" 2>&1; cat "$W/tslan.txt"
grep -q '^TOUCHED' "$W/tslan.txt" && bad "exit node: LAN access set though it was on"
for t in 'HEALED' 'rules=[1-9]' 'left=0$' 'masq6=[1-9]'; do grep -qE "^$t" "$W/tslan.txt" || bad "exit node: no '$t'"; done

log "Restart: Route All off, kept for the VPN chosen and with the Kill Switch; Site-to-Site untouched"
S '[ -L /etc/rc.d/S18neophoenix-vpnboot ] && echo ENABLED
cp /etc/config/network /tmp/net.sav; uci -q get neophoenix.vpn >/dev/null || uci set neophoenix.vpn=vpn
for n in bta btk btc bts; do uci set network.$n=interface; uci set network.$n.proto=wireguard; uci set network.p$n=wireguard_$n; uci set network.p$n.route_allowed_ips=1; uci add_list network.p$n.allowed_ips=0.0.0.0/0; done
uci delete network.pbts.allowed_ips; uci add_list network.pbts.allowed_ips=10.9.0.0/24
uci set network.btk.cortex_killswitch=1; uci set neophoenix.vpn.keep="wireguard btc"; uci commit network; uci commit neophoenix
/usr/sbin/neophoenix-vpnguard boot
for n in bta btk btc bts; do echo "$n=$(uci -q get network.$n.route_allowed_ips)/$(uci -q get network.p$n.route_allowed_ips)/$(uci -q get network.$n.disabled)"; done
echo "note=$(tr "\n" "," < /var/run/neophoenix/vpn.bootoff)"; /usr/sbin/neophoenix-vpnguard status | jsonfilter -e "@.boot_off[0].name" | sed "s/^/json=/"
/usr/sbin/neophoenix-vpnguard keep off; echo "keep=$(uci -q get neophoenix.vpn.keep)"; /usr/sbin/neophoenix-vpnguard keep on || echo NOVPN
cp /tmp/net.sav /etc/config/network; rm -f /tmp/net.sav /var/run/neophoenix/vpn.bootoff' > "$W/vpnboot.txt" 2>&1; cat "$W/vpnboot.txt"
for t in 'ENABLED' 'bta=0/0/$' 'btk=/1/$' 'btc=/1/$' 'bts=/1/$' 'note=wireguard bta,$' 'json=bta$' 'keep=$' 'NOVPN'; do grep -qE "^$t" "$W/vpnboot.txt" || bad "Route All after a restart: no '$t'"; done

log "AmneziaWG: five tunnels, no configuration twice"
S 'ubus list cortex.awg >/dev/null 2>&1 || { echo SKIP; exit 0; }
cp /etc/config/network /tmp/net.sav
for i in 0 1 2 3 4 5; do
	t="[Interface]\nPrivateKey = KEY$i=\nAddress = 10.77.$i.2/32\nJc = 4\n\n[Peer]\nPublicKey = P=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 192.0.2.1:5182$i\n"
	echo "save$i=$(ubus call cortex.awg save "{\"name\":\"smk$i\",\"text\":\"$t\"}" | jsonfilter -e "@.ok" -e "@.error" | tr "\n" " ")"
	[ $i = 1 ] && echo "again=$(ubus call cortex.awg save "{\"name\":\"smk9\",\"text\":\"$t\"}" | jsonfilter -e "@.ok" -e "@.error" | tr "\n" " ")"
	[ $i = 5 ] || { uci set network.smk$i=interface; uci set network.smk$i.proto=amneziawg; uci set network.smk$i.disabled=1; uci commit network; }
	[ $i = 1 ] && echo "twice=$(ubus call cortex.awg save "{\"name\":\"smk9\",\"text\":\"$t\"}" | jsonfilter -e "@.ok" -e "@.error" | tr "\n" " ")"
done
cp /tmp/net.sav /etc/config/network; rm -f /tmp/net.sav /etc/amneziawg/smk*.conf' > "$W/awg5.txt" 2>&1; cat "$W/awg5.txt"
grep -q '^SKIP' "$W/awg5.txt" || for t in 'save0=true' 'save4=true' 'save5=false .*most' 'again=true' 'twice=false .*already imported'; do grep -qE "^$t" "$W/awg5.txt" || bad "AmneziaWG tunnels: no '$t'"; done

log "WireGuard: the server's route is the Primary's, also while another tunnel is the default"
S 'mkdir -p /lib/netifd/proto; cat > /lib/netifd/proto/wireguard.sh; chmod 755 /lib/netifd/proto/wireguard.sh' < "$TOP/files/lib/netifd/proto/wireguard.sh"
S 'ip link add npwg type dummy 2>/dev/null && ip link set npwg up && ip route add default dev npwg metric 0 || { echo SKIP; exit 0; }
sed -n "/^wg_hostroute() {/,/^}/p" /lib/netifd/proto/wireguard.sh > /tmp/wh.sh; . /tmp/wh.sh
P=$(cat /var/run/neophoenix/primary 2>/dev/null); D=$(ubus -S call network.interface.$P status | jsonfilter -e "@.l3_device"); echo "primary=$P dev=$D"
wg_hostroute 192.0.2.9 && wg_hostroute 192.0.2.9 && echo "route=$(ip route show 192.0.2.9 | grep -c " dev $D ") of $(ip route show 192.0.2.9 | grep -c " dev ") blocked=$(ip route show 192.0.2.9 | grep -c ^unreachable)"; ip route show 192.0.2.9
ip route add 192.0.2.10/32 dev npwg; wg_hostroute 192.0.2.10; echo "moved=$(ip route show 192.0.2.10 | grep -c " dev $D ") left=$(ip route show 192.0.2.10 | grep -c npwg)"
ip addr add 198.51.100.1/24 dev npwg; wg_hostroute 198.51.100.50 && echo TOOK; echo "local=$(ip route show 198.51.100.50 | grep -c .)"
for a in 192.0.2.9 192.0.2.10; do while ip route del $a 2>/dev/null; do :; done; done; ip link del npwg' > "$W/wgroute.txt" 2>&1; cat "$W/wgroute.txt"
grep -q '^SKIP' "$W/wgroute.txt" || for t in 'route=1 of 1 blocked=1' 'moved=1 left=0' 'local=0'; do grep -q "^$t" "$W/wgroute.txt" || bad "WireGuard server route: no '$t'"; done

log "VPN: DNS through the tunnel while it carries all traffic, the connections' own servers again after"
S 'sed -n "/^vpn_dns() {/,/^}/p" /usr/lib/neophoenix/vpnguard-dns.sh > /tmp/vd.sh
log() { echo "log: $*"; }
ubus() { [ "$1" = -S ] || { command ubus "$@"; return; }; case "$3" in *.wgt) echo "{\"l3_device\":\"wgt\"$VD}" ;; *) command ubus "$@" ;; esac; }
. /tmp/vd.sh
uci set network.wgt=interface; uci set network.wgt.proto=none; uci set network.wgtp=wireguard_wgt; uci set network.wgtp.endpoint_host=vpn.np.smoke; uci commit network
F=$(sed -n "s/^conf-dir=//p" /var/etc/dnsmasq.conf.* | head -n1)/neophoenix-vpndns.conf
cat /tmp/resolv.conf.d/resolv.conf.auto
vpn_dns "wireguard wgt"; sleep 3; cat "$F"; echo "norm=$(grep -c "^server=1.1.1.1@wgt" "$F") nores=$(grep -c "^no-resolv" "$F") ep=$(grep -c "^server=/vpn.np.smoke/.*@" "$F")"
pgrep dnsmasq >/dev/null && echo RUNNING; logread | grep "using nameserver" | tail -n 4
VD=",\"dns-server\":[\"10.2.0.1\"]"; vpn_dns "wireguard wgt"; echo "own=$(grep -c "^server=10.2.0.1@wgt" "$F") pub=$(grep -c "^server=1.1.1.1" "$F")"
P=$(pgrep dnsmasq | head -n1); sleep 2; P=$(pgrep dnsmasq | head -n1); vpn_dns "wireguard wgt"; [ "$P" = "$(pgrep dnsmasq | head -n1)" ] && echo SAME
VD=; uci set network.wgt.cortex_provider=proton; uci add_list network.wgt.cortex_dns=10.2.0.1; uci add_list network.wgt.cortex_dns=2a07:b944::2:1; vpn_dns "wireguard wgt"; echo "pro=$(grep -c "^server=10.2.0.1@wgt" "$F") pub=$(grep -c "^server=1.1.1.1" "$F")"
tailscale() { echo "{\"CorpDNS\":$TD}"; }; TD=true; vpn_dns "tailscale exit-node"; echo "tson=$(grep -c "^server=100.100.100.100@tailscale0" "$F") other=$(grep "^server=" "$F" | grep -vc 100.100.100.100)"
TD=false; vpn_dns "tailscale exit-node"; echo "tsoff=$(grep -c "^server=1.1.1.1@tailscale0" "$F") magic=$(grep -c 100.100.100.100 "$F")"
rm -f "$F"; mkdir -p /tmp/vdc; mv /var/etc/dnsmasq.conf.* /tmp/vdc/; (sleep 3; mv /tmp/vdc/* /var/etc/) & vpn_dns "wireguard wgt"; echo "restarting=$(grep -c "^server=10.2.0.1@wgt" "$F")"
vpn_dns ""; sleep 3; [ -f "$F" ] && echo LEFT; nslookup openwrt.org 127.0.0.1 >/dev/null 2>&1 && echo RESOLVES
uci delete network.wgtp; uci delete network.wgt; uci commit network; /etc/init.d/cron start' > "$W/vpndns.txt" 2>&1; cat "$W/vpndns.txt"
for t in 'norm=1 nores=1 ep=[1-9]' RUNNING 'own=1 pub=0' 'pro=1 pub=0' 'tson=1 other=0' 'tsoff=1 magic=0' 'restarting=1' SAME RESOLVES; do grep -qE "^$t" "$W/vpndns.txt" || bad "VPN DNS: no '$t'"; done
grep -q '^LEFT' "$W/vpndns.txt" && bad "VPN DNS: the tunnel's servers stayed after the VPN"

log "Advanced (LuCI) > Dynamic DNS: no user name where the provider takes none"
S 'cat > /tmp/dt.sh' < "$TOP/files/etc/uci-defaults/36-neophoenix-ddns-token"
S 'apk add luci-app-ddns >/dev/null 2>&1; F=/www/luci-static/resources/view/ddns/overview.js; cp $F /tmp/ov.js && sh /tmp/dt.sh /tmp/ov.js && cp /tmp/ov.js /tmp/ov2.js && sh /tmp/dt.sh /tmp/ov2.js && cmp /tmp/ov.js /tmp/ov2.js && echo "function x(){}" > /tmp/other.js && sh /tmp/dt.sh /tmp/other.js && [ "$(cat /tmp/other.js)" = "function x(){}" ] && cat /tmp/ov.js; rm -f /tmp/dt.sh /tmp/ov.js /tmp/ov2.js /tmp/other.js' > "$W/ddnspage.js" 2>/dev/null
node "$TOP/ci/ddns-luci-test.js" "$W/ddnspage.js" || bad "Advanced (LuCI) > Dynamic DNS: the token form"

log "Dynamic DNS samples: one on a fresh router, none next to a real entry"
S 'cat > /tmp/ds.sh' < "$TOP/files/etc/uci-defaults/31-neophoenix-ddns-samples"
S 'cp -p /etc/config/ddns /tmp/ddns.sm 2>/dev/null; e() { printf "config service $1\n\toption lookup_host $2\n\toption domain $2\n\toption enabled $3\n"; }
n() { uci show ddns | grep -c =service; }
{ e a yourhost.example.com 0; e b yourhost.example.com 0; } > /etc/config/ddns; sh /tmp/ds.sh; echo "fresh=$(n)"; sh /tmp/ds.sh; echo "again=$(n)"
{ e a yourhost.example.com 0; e b r.example.org 1; e c r2.example.org 0; } > /etc/config/ddns; sh /tmp/ds.sh; echo "real=$(n) $(uci -q get ddns.a)"
rm -f /etc/config/ddns /tmp/ds.sh; [ -f /tmp/ddns.sm ] && mv /tmp/ddns.sm /etc/config/ddns; true' > "$W/ddsamples.txt" 2>&1; cat "$W/ddsamples.txt"
for t in 'fresh=1' 'again=1' 'real=2 *'; do grep -qx "$t" "$W/ddsamples.txt" || bad "Dynamic DNS samples: no '$t'"; done

log "setup wizard: opens on a fresh NeoPhoenix, not on one that was set up"
S 'cat > /tmp/su.sh' < "$TOP/packages/luci-app-cortex/root/etc/uci-defaults/82_luci-cortex-setup"
S 'R=/tmp/su; U=$(command -v uci)
t() { rm -rf $R; mkdir -p $R/bin $R/etc/config $R/etc/dropbear $R/s; printf "#!/bin/sh\nexec $U -c $R/etc/config -t $R/s \"\$@\"\n" > $R/bin/uci; chmod 755 $R/bin/uci
	echo "root:$2:1:0:99999:7:::" > $R/etc/shadow
	printf "config system\n\toption hostname $3\n" > $R/etc/config/system; printf "config interface lan\n\tlist ipaddr 192.168.8.1/24\n" > $R/etc/config/network
	printf "config wifi-device radio0\nconfig wifi-iface w0\n\toption device radio0\n\toption ssid \"$4\"\n\toption encryption $5\n\toption disabled 0\n" > $R/etc/config/wireless
	PATH=$R/bin:$PATH CORTEX_SETUP_ROOT=$R sh /tmp/su.sh; echo "$1=$($R/bin/uci -q get cortex.setup.done)"; }
t fresh "" Beryl7 "Beryl 2.4G" none; t freshax "" BerylAX "Beryl 5.0G" none; t pass x Beryl7 "Beryl 2.4G" none; t name "" mine "Beryl 2.4G" none; t wifi "" Beryl7 Home none; t key "" Beryl7 "Beryl 2.4G" psk2; rm -rf $R /tmp/su.sh' > "$W/wizard.txt" 2>&1; cat "$W/wizard.txt"
for t in 'fresh=' 'freshax=' 'pass=1' 'name=1' 'wifi=1' 'key=1'; do grep -qx "$t" "$W/wizard.txt" || bad "setup wizard: no '$t'"; done

log "Tailscale comes back after an update: a first failed try is repeated"
# the current installer (the overlay does not carry this package's files)
S 'mkdir -p /tmp/tsr; cat > /tmp/tsr/i' < "$TOP/packages/cortex-tailscale/files/installer.sh"
S 'grep -q reason=reinstall /etc/init.d/tailscale && echo INITD; uci set cortex-tailscale.main.installed=1
sed -i "s,/usr/sbin/tailscale,/tmp/tsr/tailscale,g; s,sleep 20,sleep 1,; s,sleep 300,sleep 1,; s,/var/run/cortex-tailscale,/tmp/tsr/run,g" /tmp/tsr/i
sed -i "s,^do_install() {,do_install() { echo x >> /tmp/tsr/tries; [ \$(wc -l < /tmp/tsr/tries) -ge 3 ] || { state failed \"Cannot reach\"; return 1; }; touch /tmp/tsr/tailscaled; chmod 755 /tmp/tsr/tailscaled; return 0," /tmp/tsr/i
sed -i "s,curl -fsS --max-time 10 -o /dev/null \"\$FEED/\" 2>/dev/null,true," /tmp/tsr/i; chmod 755 /tmp/tsr/i
/tmp/tsr/i install --background --reason=reinstall; /tmp/tsr/i install --background --reason=reinstall; sleep 8; echo "tries=$(wc -l < /tmp/tsr/tries)"; flock -n /tmp/tsr/run.lock.re true || echo STILL; uci revert cortex-tailscale; rm -rf /tmp/tsr' > "$W/tsre.txt" 2>&1; cat "$W/tsre.txt"
grep -q '^INITD' "$W/tsre.txt" || bad "Tailscale: the service does not ask for the repeated reinstall"
grep -q '^tries=3$' "$W/tsre.txt" || bad "Tailscale: the reinstall after an update is not repeated until it works"
grep -q '^STILL' "$W/tsre.txt" && bad "Tailscale: the reinstall loop did not end"

log "own certificate upload: a matching certificate and key for a Dynamic DNS name are installed, kept off acme.sh and exportable"
S 'apk add openssl-util >/dev/null 2>&1; uci -q set ddns.np_t=service; uci set ddns.np_t.lookup_host=np.example.com; uci commit ddns
	cd /tmp && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=np.example.com -addext subjectAltName=DNS:np.example.com -keyout t.key -out t.crt 2>/dev/null
	ucode -e "import {readfile} from \"fs\"; print(sprintf(\"%J\", { domain: \"np.example.com\", cert: readfile(\"/tmp/t.crt\"), key: readfile(\"/tmp/t.key\"), web: false }))" > /tmp/ci.json
	ubus call cortex.extra cert_import "$(cat /tmp/ci.json)"; ls -l /etc/ssl/acme/np.example.com.*; uci show acme | grep np_m_
	ubus call cortex.extra cert_export "{\"domain\":\"np.example.com\"}" | grep -c BEGIN' > "$W/ci.txt" 2>&1; cat "$W/ci.txt"
grep -q '"ok": true' "$W/ci.txt" || bad "cert_import refused a matching certificate"
grep -q "acme.np_m_np_example_com.cortex_manual='1'" "$W/ci.txt" || bad "cert_import made no manual acme section"
grep -q "acme.np_m_np_example_com.enabled='0'" "$W/ci.txt" || bad "the uploaded certificate is not kept away from acme.sh"
grep -q '^-rw-------.*np.example.com.key' "$W/ci.txt" || bad "the uploaded key is not private (0600)"
S 'uci -q delete acme.np_m_np_example_com; uci commit acme; uci -q delete ddns.np_t; uci commit ddns; rm -f /etc/ssl/acme/np.example.com.* /tmp/t.crt /tmp/t.key /tmp/ci.json'

log "client list: neighbours of the LAN, none of an Internet connection"
S 'W=$(ubus call network.interface.wan status | jsonfilter -e "@.l3_device"); [ -n "$W" ] || { echo NOWAN; exit 0; }
ip neigh replace 203.0.113.9 lladdr 02:aa:00:00:00:01 dev $W nud reachable; ip neigh replace 192.0.2.99 lladdr 02:aa:00:00:00:02 dev br-lan nud reachable
ubus call cortex.extra hints > /tmp/hn; grep -q 02:AA:00:00:00:02 /tmp/hn && echo LANSEEN; grep -q 02:AA:00:00:00:01 /tmp/hn || echo WANHID
ip neigh del 203.0.113.9 dev $W; ip neigh del 192.0.2.99 dev br-lan' | tee "$W/hn.txt"
grep -q NOWAN "$W/hn.txt" || { grep -q LANSEEN "$W/hn.txt" && grep -q WANHID "$W/hn.txt"; } || bad "client list: wrong neighbours"

log "a device's uploaded picture is served"
pic=$(S 'ubus call cortex.clientid set_image "{\"mac\":\"02:00:00:00:00:0a\",\"data\":\"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==\"}"' | sed -n 's/.*"image": "\(.*\)".*/\1/p')
[ -n "$pic" ] && [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$HTTPP$pic")" = 200 ] && echo "ok   $pic" || bad "an uploaded device picture is not served ($pic)"
S 'ubus call cortex.clientid del_image "{\"mac\":\"02:00:00:00:00:0a\"}"' >/dev/null

log "certificate export refuses unknown names; firmware from file refuses a missing or wrong image"
S 'ubus call cortex.extra cert_export "{\"domain\":\"../../etc/shadow\"}"' > "$W/cx.txt" 2>&1; cat "$W/cx.txt"
grep -q '"ok": false' "$W/cx.txt" || bad "cert_export answered for a name that is not configured"
S 'rm -f /tmp/firmware.bin; ubus call cortex.update file_check' > "$W/fc.txt" 2>&1; cat "$W/fc.txt"
grep -q 'no uploaded image' "$W/fc.txt" || bad "file_check without an upload"
S 'head -c 4096 /dev/urandom > /tmp/firmware.bin; ubus call cortex.update file_check; rm -f /tmp/firmware.bin' > "$W/fc2.txt" 2>&1; cat "$W/fc2.txt"
grep -q '"ok": false' "$W/fc2.txt" && grep -q 'sha256' "$W/fc2.txt" || bad "file_check accepted a random file"
# the pass to stay signed in is not used up before the restart: the install packs that file
S 'mkdir -p /etc/cortex-update; T=$(head -c 32 /dev/urandom | hexdump -ve "1/1 \"%02x\""); P=/etc/cortex-update/resume.json
   put() { echo "{\"token\":\"$T\",\"username\":\"root\",\"acls\":{},\"t\":$(date +%s),\"boot\":\"$1\"}" > $P; }
   put "$(cat /proc/sys/kernel/random/boot_id)"; ubus call cortex.update resume "{\"token\":\"$T\"}" | grep -q "not restarted" && [ -e $P ] && echo KEPT
   REQUEST_METHOD=GET /www/cgi-bin/cortex-resume | grep -q "^Status: 503" && echo WAITS
   put other; REQUEST_METHOD=GET /www/cgi-bin/cortex-resume | grep -q "^Status: 303" && echo READY
   ubus call cortex.update resume "{\"token\":\"$T\"}" | grep -q "\"sid\"" && [ ! -e $P ] && echo USED' | tee "$W/resume.txt"
for x in KEPT WAITS READY USED; do grep -q "^$x" "$W/resume.txt" || bad "update: the pass to stay signed in: $x failed"; done
S 'ubus call cortex.update file_install "{\"sha256\":\"x\"}"' > "$W/fi.txt" 2>&1; cat "$W/fi.txt"
grep -q '"ok": false' "$W/fi.txt" || bad "file_install without a checked image"

# pbr is left out: it never got in here (its tests below bring a stub config).
# mwan3 goes in last, by itself: it starts at once with its stock settings and
# from then on the VM cannot download; pbr came after it, and the four tries
# took 9 minutes of every run
log "v0.3 features: packages (mwan3, conntrack, ksmbd, minidlna, lighttpd WebDAV)"
S 'lim() { t=$1; shift; "$@" & p=$!; ( sleep $t; kill $p ) >/dev/null 2>&1 & k=$!; wait $p; rc=$?; kill $k 2>/dev/null; return $rc; }
	for n in 1 2 3 4; do
		lim 120 apk add curl conntrack ksmbd-server minidlna lighttpd lighttpd-mod-webdav lighttpd-mod-auth lighttpd-mod-authn_file >/tmp/apk.log 2>&1 &&
			lim 120 apk add mwan3 >/tmp/apk.log 2>&1 && break
		echo "apk add, try $n:"; tail -n 5 /tmp/apk.log; ip route show default; nslookup downloads.openwrt.org 2>&1 | tail -n 3; sleep 10; lim 60 apk update 2>&1 | tail -n 2
	done
	/etc/init.d/lighttpd stop 2>/dev/null; /etc/init.d/lighttpd disable 2>/dev/null
	rm -f /etc/config/neophoenix; sh /rom/etc/uci-defaults/85_luci-cortex-tools 2>/dev/null || sh /etc/uci-defaults/85_luci-cortex-tools 2>/dev/null
	ls /usr/lib/lua 2>/dev/null >/dev/null; ls /usr/share/rpcd/ucode/cortex-tools.uc /usr/sbin/neophoenix-tools /etc/init.d/neophoenix-tools /etc/rc.button/BTN_0' 2>&1 | tail -n 60
S '[ -f /etc/config/neophoenix ] || { touch /etc/config/neophoenix; uci set neophoenix.reboot=schedule; uci set neophoenix.leds=schedule; uci set neophoenix.switch=switch; uci set neophoenix.dmz=dmz; uci commit neophoenix; }
	uci -q get neophoenix.multiwan >/dev/null || { uci set neophoenix.multiwan=multiwan; uci set neophoenix.share=share; uci commit neophoenix; }
	/etc/init.d/rpcd restart; sleep 3; ubus call cortex.tools status' > "$W/tools.txt" 2>&1; head -c 1500 "$W/tools.txt"; echo
grep -q '"mode": "router"' "$W/tools.txt" || bad "cortex.tools status did not answer"
grep -q '"mwan3": true' "$W/tools.txt" || bad "cortex.tools: mwan3 not seen as installed"

log "schedules: a restart time and LED night mode write their cron lines; off removes them (the minute tick stays: Multi-WAN is always on)"
S 'uci set neophoenix.reboot.enabled=1; uci set neophoenix.reboot.time=04:05; uci add_list neophoenix.reboot.days=1; uci add_list neophoenix.reboot.days=3
	uci set neophoenix.leds.enabled=1; uci set neophoenix.leds.off=22:00; uci set neophoenix.leds.on=07:00; uci commit neophoenix
	/usr/sbin/neophoenix-tools apply; grep neophoenix /etc/crontabs/root' > "$W/cron.txt" 2>&1; cat "$W/cron.txt"
grep -q '^5 4 \* \* 1,3 /usr/sbin/neophoenix-tools reboot' "$W/cron.txt" || bad "scheduled restart: no cron line (5 4 * * 1,3)"
grep -q '^\* \* \* \* \* /usr/sbin/neophoenix-tools tick' "$W/cron.txt" || bad "LED night mode: no per-minute tick"
S 'uci set neophoenix.reboot.enabled=0; uci set neophoenix.leds.enabled=0; uci commit neophoenix; /usr/sbin/neophoenix-tools apply; echo "left=$(grep "# neophoenix$" /etc/crontabs/root | grep -vc "neophoenix-tools tick")"; cat /etc/crontabs/root; uci show neophoenix | grep -E "enabled|=parental"' > "$W/cron2.txt" 2>&1; cat "$W/cron2.txt"
grep -q '^left=0$' "$W/cron2.txt" || bad "schedules off left cron lines behind"
S 'up=$(cut -d. -f1 /proc/uptime); [ $up -lt 900 ] && /usr/sbin/neophoenix-tools reboot && logread | grep -q "scheduled restart skipped" && echo guarded' | grep -q guarded || echo "(uptime over 15 min: restart guard not tested)"

log "Parental Controls: a paused device is in the blocked set, a rule outside its hours is not, removing the rules removes the table"
S 'uci set neophoenix.pc1=parental; uci set neophoenix.pc1.name=Test; uci add_list neophoenix.pc1.mac=02:00:00:00:00:01; uci set neophoenix.pc1.always=1
	uci set neophoenix.pc2=parental; uci add_list neophoenix.pc2.mac=02:00:00:00:00:02
	h=$(( ($(date +%H | sed "s/^0//") + 2) % 24 )); uci set neophoenix.pc2.start=$(printf %02d $h):00; uci set neophoenix.pc2.stop=$(printf %02d $(( (h + 1) % 24 ))):00
	uci commit neophoenix; /usr/sbin/neophoenix-tools apply; nft list table inet neophoenix_pc; ubus call cortex.tools status | grep -A3 blocked' > "$W/pc.txt" 2>&1; cat "$W/pc.txt"
grep -q '02:00:00:00:00:01' "$W/pc.txt" || bad "parental: the paused device is not blocked"
grep -q '02:00:00:00:00:02' "$W/pc.txt" && bad "parental: a device is blocked outside its hours"
grep -q 'Parental Controls' "$W/pc.txt" || bad "parental: no reject rule"
S 'uci -q delete neophoenix.pc1; uci -q delete neophoenix.pc2; uci commit neophoenix; /usr/sbin/neophoenix-tools apply; nft list table inet neophoenix_pc 2>&1' | grep -q 'blocked' && bad "parental: table left behind without rules"

log "DMZ: on adds a DNAT table that keeps the router's own ports (Tailscale); off removes it"
S 'uci set neophoenix.dmz.enabled=1; uci set neophoenix.dmz.ip=192.168.1.50; uci commit neophoenix; /usr/sbin/neophoenix-tools dmz; nft list table inet neophoenix_dmz' > "$W/dmz.txt" 2>&1; cat "$W/dmz.txt"
grep -q 'dnat ip to 192.168.1.50' "$W/dmz.txt" || bad "DMZ: no DNAT rule"
grep -q 'udp . 41641' "$W/dmz.txt" || bad "DMZ: Tailscale's port not kept by the router"
S 'uci set neophoenix.dmz.enabled=0; uci commit neophoenix; /usr/sbin/neophoenix-tools dmz; nft list table inet neophoenix_dmz 2>&1' | grep -q dnat && bad "DMZ: off left the table"
# CVE-2026-98432 mitigation: TCP with IPv4 options dropped first in fw4 input
S 'fw4 reload >/dev/null 2>&1; nft list chain inet fw4 input' > "$W/ipopts.txt" 2>&1
grep -q "ip hdrlength != 5" "$W/ipopts.txt" || bad "fw4 input: the TCP IP-options drop (CVE-2026-98432) is not loaded"

log "side switch: released with action LEDs = LEDs forced off, pressed = back"
S 'uci set neophoenix.switch.action=leds; uci commit neophoenix; ACTION=released sh /etc/rc.button/BTN_0; ls /var/run/neophoenix/; ACTION=pressed sh /etc/rc.button/BTN_0; ls /var/run/neophoenix/ | grep -c switch-leds-off; uci set neophoenix.switch.action=none; uci commit neophoenix' > "$W/sw.txt" 2>&1; cat "$W/sw.txt"
grep -q '^switch-leds-off$' "$W/sw.txt" || bad "switch: released did not force the LEDs off"
tail -n 1 "$W/sw.txt" | grep -q '^0$' || bad "switch: pressed did not bring the LEDs back"

log "side switch: action Repeater = the repeater off and on, our own networks untouched"
S 'nets() { uci show wireless 2>/dev/null | grep -v "trm_" | md5sum; }; [ -f /etc/config/travelmate ] && ubus list cortex.repeater || { echo SKIP; exit 0; }
	was=$(uci -q get travelmate.global.trm_enabled); uci set travelmate.global.trm_enabled=1; uci commit travelmate; n=$(nets)
	uci set neophoenix.switch.action=repeater; uci commit neophoenix
	ACTION=released sh /etc/rc.button/BTN_0; sleep 6; echo "off=$(uci -q get travelmate.global.trm_enabled)"
	ACTION=pressed sh /etc/rc.button/BTN_0; sleep 6; echo "on=$(uci -q get travelmate.global.trm_enabled)"
	[ "$n" = "$(nets)" ] && echo NETS_SAME
	uci set neophoenix.switch.action=none; uci commit neophoenix; uci set travelmate.global.trm_enabled=${was:-0}; uci commit travelmate; /etc/init.d/travelmate stop' > "$W/swr.txt" 2>&1; cat "$W/swr.txt"
grep -q '^SKIP$' "$W/swr.txt" || for x in off=0 on=1 NETS_SAME; do grep -qx "$x" "$W/swr.txt" || bad "switch: repeater, no $x"; done

log "Multi-WAN: on writes mwan3's config and starts it, off stops it"
S 'uci -q get network.wan >/dev/null || { uci set network.wan=interface; uci set network.wan.proto=none; uci set network.wan.device=eth9; uci set network.wan.np_smoke=1; uci commit network; }  # the x86 VM has no WAN of its own
	uci set neophoenix.multiwan.enabled=1; uci set neophoenix.multiwan.mode=failover; uci add_list neophoenix.multiwan.order=wan
	uci set neophoenix.multiwan.lb_wan=weighted; uci set neophoenix.multiwan.weight_wan=99; uci commit neophoenix
	/usr/sbin/neophoenix-tools apply; sleep 3; cat /etc/config/mwan3; /etc/init.d/mwan3 enabled && echo MWAN_ENABLED; uci get network.wan.metric' > "$W/mw.txt" 2>&1; head -n 40 "$W/mw.txt"
grep -q "config interface 'wan'" "$W/mw.txt" || bad "Multi-WAN: mwan3 config has no wan interface"
grep -q "option use_policy 'np_policy'" "$W/mw.txt" || bad "Multi-WAN: no default rule"
grep -q "config rule 'np_tailscale'" "$W/mw.txt" || bad "Multi-WAN: Tailscale (100.64.0.0/10) is not kept out of mwan3's routing"
grep -q MWAN_ENABLED "$W/mw.txt" || bad "Multi-WAN: mwan3 not enabled"
# Weighted was removed (failover only, 2026-12-11): an old lb_=weighted is ignored
grep -q "option weight '99'" "$W/mw.txt" && bad "Multi-WAN: an old Weighted setting still reached mwan3 (failover only now)"
grep -q '^1$' "$W/mw.txt" || bad "Multi-WAN: the wan metric was not set"
# tailscaled (nftables mode) puts these two rules into mwan3's iptables-nft
# mangle table (seen on the Beryl): iptables can no longer read it, so every
# mwan3 update failed. tsmark must move them to our own table
S 'nft insert rule ip mangle PREROUTING ct state established,related ct mark \& 0x00ff0000 != 0x00000000 meta mark set ct mark \& 0x00ff0000
	nft insert rule ip mangle OUTPUT ct state new meta mark \& 0x00ff0000 != 0x00000000 ct mark set meta mark \& 0x00ff0000
	iptables -t mangle -S >/dev/null 2>&1 && echo "before=readable" || echo "before=broken"
	/usr/sbin/neophoenix-tools tsmark; sleep 2
	iptables -t mangle -S >/dev/null 2>&1 && echo "after=readable" || echo "after=broken"
	echo "moved=$(nft list table ip neophoenix_tsmark 2>/dev/null | grep -c 0x00ff0000) left=$(nft list table ip mangle | grep -c 0x00ff0000)"
	grep -q tsmark /etc/crontabs/root && echo ticks || crontab -l 2>/dev/null | grep tick' > "$W/tsm.txt" 2>&1; cat "$W/tsm.txt"
grep -q "after=readable" "$W/tsm.txt" || bad "Multi-WAN: mwan3's mangle table still unreadable after tsmark (Tailscale rules)"
grep -q "moved=2 left=0" "$W/tsm.txt" || bad "Multi-WAN: Tailscale's conntrack-mark rules were not moved"
S 'nft delete table ip neophoenix_tsmark 2>/dev/null; true'
# a new WAN order: the old route watcher put the Primary's default route into the
# other connection's table, and failover went back to the dead one (2.15 test)
S 'ip link add npa type bridge; ip link add npb type bridge; ip link set npa up; ip link set npb up
	ip rule add pref 1011 iif npa lookup 11; ip route add default dev npa metric 2 table 11; ip route add default dev npb metric 1 table 11
	/usr/sbin/neophoenix-tools tick >/dev/null 2>&1; echo "own=$(ip route show table 11 | grep -c "^default dev npa") other=$(ip route show table 11 | grep -c "dev npb")"
	ip rule del pref 1011; ip route flush table 11; ip link del npa; ip link del npb' > "$W/mwt.txt" 2>&1; cat "$W/mwt.txt"
grep -q "own=1 other=0" "$W/mwt.txt" || bad "Multi-WAN: another connection's default route stayed in a connection's table"
# Multi-WAN is always on (like UniFi): the old enabled=0 must not turn it off
S 'uci set neophoenix.multiwan.enabled=0; uci commit neophoenix; /usr/sbin/neophoenix-tools apply; /etc/init.d/mwan3 enabled && echo STILL' | grep -q STILL || bad "Multi-WAN: enabled=0 turned mwan3 off (it is always on)"
log "time parsing: 08:xx and 09:xx are not octal"
S 'sed -n "/^mins() {/,/^}/p" /usr/sbin/neophoenix-tools > /tmp/mins.sh; . /tmp/mins.sh; echo "m=$(mins 08:09)"' | grep -q '^m=489$' || bad "mins 08:09 is not 489 (octal)"
S '[ "$(uci -q get network.wan.np_smoke)" = 1 ] && { uci delete network.wan; uci commit network; ubus call network reload; }; true'

log "File Sharing: account, Samba share, WebDAV answers with the password and refuses without"
mkdir -p "$W" ; S 'mkdir -p /mnt/t && echo hello > /mnt/t/x.txt
	ubus call cortex.tools share_user "{\"user\":\"share\",\"password\":\"sharepass1\"}"
	uci set neophoenix.share.path=/mnt; uci set neophoenix.share.samba=1; uci set neophoenix.share.webdav=1; uci set neophoenix.share.dlna=1; uci commit neophoenix
	/usr/sbin/neophoenix-tools apply; sleep 4; uci show ksmbd.np_share; pgrep ksmbd.mountd >/dev/null && echo KSMBD_UP; pgrep minidlna >/dev/null && echo DLNA_UP
	curl -s -o /dev/null -w "auth=%{http_code}\n" -u share:sharepass1 -X PROPFIND -H "Depth: 1" http://127.0.0.1:8080/
	curl -s -o /dev/null -w "noauth=%{http_code}\n" -X PROPFIND -H "Depth: 1" http://127.0.0.1:8080/
	curl -s -u share:sharepass1 http://127.0.0.1:8080/t/x.txt; echo; echo --diag; pgrep -fa lighttpd; ls -l /etc/neophoenix/webdav.htpasswd /var/etc/neophoenix-webdav.conf; netstat -ltn 2>/dev/null | grep 8080; logread | grep -i -E "lighttpd|webdav|neophoenix" | tail -n 20' > "$W/share.txt" 2>&1; cat "$W/share.txt"
grep -q '"ok": true' "$W/share.txt" || bad "share_user failed"
grep -q "ksmbd.np_share.path='/mnt'" "$W/share.txt" || bad "Samba: no share section"
grep -q KSMBD_UP "$W/share.txt" || bad "Samba: ksmbd not running"
grep -q DLNA_UP "$W/share.txt" || bad "DLNA: minidlna not running"
grep -q 'auth=207' "$W/share.txt" || bad "WebDAV: PROPFIND with the account did not answer 207"
grep -q 'noauth=401' "$W/share.txt" || bad "WebDAV: answered without a password"
grep -q '^hello$' "$W/share.txt" || bad "WebDAV: file not served"
S 'uci set neophoenix.share.samba=0; uci set neophoenix.share.webdav=0; uci set neophoenix.share.dlna=0; uci commit neophoenix; /usr/sbin/neophoenix-tools apply; sleep 2
	pgrep -f "^/usr/sbin/lighttpd -D -f /var/etc/neophoenix-webdav" >/dev/null && echo DAV_STILL; uci -q get ksmbd.np_share && echo SMB_STILL; rm -rf /mnt/t' > "$W/share2.txt" 2>&1; cat "$W/share2.txt"
grep -q -E 'DAV_STILL|SMB_STILL' "$W/share2.txt" && bad "File Sharing: off left a service running"

log "VPN Routes + kill switch: a device a route sends over the plain WAN passes the kill switch"
S 'sh -s' > "$W/pbr.txt" 2>&1 <<'EOS'
# the VM has no WAN, and pbr may not install next to the stock dnsmasq: a stub config is enough here
[ -f /etc/config/pbr ] || printf "config pbr 'config'\n\toption enabled '0'\n" > /etc/config/pbr
uci -q get network.wan >/dev/null || { uci set network.wan=interface; uci set network.wan.proto=dhcp; uci set network.wan.device=eth9; uci set network.wan.np_smoke=1; uci commit network; }
uci -q batch <<EOB
set network.kstest=interface
set network.kstest.proto=wireguard
set network.kstest.cortex_killswitch=1
add network wireguard_kstest
set network.@wireguard_kstest[-1].allowed_ips=0.0.0.0/0
set network.@wireguard_kstest[-1].route_allowed_ips=1
commit network
EOB
uci set pbr.config.enabled=1; uci set pbr.np_t=policy; uci set pbr.np_t.name=T; uci set pbr.np_t.interface=wan; uci set pbr.np_t.src_addr="02:00:00:00:00:09 192.168.1.9"; uci commit pbr
rm -f /var/run/neophoenix-ks.sig; /usr/sbin/neophoenix-killswitch apply; nft list table inet neophoenix_ks
uci -q delete pbr.np_t; uci set pbr.config.enabled=0; uci commit pbr
uci -q delete network.kstest; while uci -q delete network.@wireguard_kstest[0]; do :; done
[ "$(uci -q get network.wan.np_smoke)" = 1 ] && uci delete network.wan
uci commit network; /usr/sbin/neophoenix-killswitch apply
EOS
cat "$W/pbr.txt"
grep -q 'ether saddr 02:00:00:00:00:09 return' "$W/pbr.txt" || grep -q 'ether saddr { 02:00:00:00:00:09 } return' "$W/pbr.txt" || bad "kill switch: no bypass for the routed device's MAC"
grep -q 'ip saddr 192.168.1.9 return' "$W/pbr.txt" || grep -q 'ip saddr { 192.168.1.9 } return' "$W/pbr.txt" || bad "kill switch: no bypass for the routed device's address"

log "the ip rule preferences in use are the ones listed in /lib/functions/neophoenix.sh"
for p in $(grep -rhoE '(pref|PREF|PREF =) ?=? ?[0-9]{3,4}' "$TOP/files" "$TOP/packages/luci-app-cortex/root" | grep -oE '[0-9]+' | sort -un); do
	case $p in 98[6-8]|99[3-8]|2001) continue ;; esac	# listed as ranges
	grep -qE "^#.*\b$p\b" "$TOP/packages/luci-app-cortex/root/lib/functions/neophoenix.sh" || bad "ip rule preference $p is not in the list"
done

log "Blocking rules hold behind a VPN, DNS restarts, Dynamic DNS lookups, removed devices, ZeroTier's own service (2.4)"
S 'sh -s' > "$W/f24.txt" 2>&1 <<'EOS'
cp /etc/config/network /tmp/net.sav; cp /etc/config/firewall /tmp/fw.sav; cp /etc/config/dhcp /tmp/dhcp.sav; cp /etc/config/ddns /tmp/ddns.sav 2>/dev/null
[ "$(uci -q get firewall.neophoenix_blocks.path)" ] && echo INCLUDE
uci -q batch <<EOB
set network.blktest=interface
set network.blktest.proto=wireguard
set firewall.blktest=rule
set firewall.blktest.name=BlkTest
set firewall.blktest.src=lan
set firewall.blktest.dest=wan
set firewall.blktest.proto=all
set firewall.blktest.src_mac=02:00:00:00:00:07
set firewall.blktest.target=DROP
commit network
commit firewall
EOB
/etc/init.d/firewall reload >/dev/null 2>&1; sleep 1
nft list chain inet fw4 drop_to_wan | grep -q '"blktest".*NeoPhoenix: by a VPN too' && echo BLOCKVPN
[ "$(nft list chain inet fw4 drop_to_wan | grep -c 'by a VPN too')" = 2 ] && echo ONCE
grep -q 02:00:00:00:00:07 /var/run/neophoenix/blocks.list && echo LISTED
/usr/libexec/neophoenix-dnsrestart; sleep 1; nslookup localhost 127.0.0.1 >/dev/null 2>&1 && echo DNSUP
if [ -f /etc/config/ddns ]; then
	uci set dhcp.@dnsmasq[0].cortex_webname=np.example.org; uci commit dhcp
	for n in a b c; do uci set ddns.np$n=service; uci set ddns.np$n.enabled=0; uci set ddns.np$n.lookup_host=np.example.org; done
	uci set ddns.npb.dns_server=9.9.9.9; uci set ddns.npc.lookup_host=other.example.org; uci commit ddns
	/usr/libexec/neophoenix-ddnsdns quick
	echo "ddns=$([ -n "$(uci -q get ddns.npa.dns_server)" ] && echo set)/$(uci -q get ddns.npb.dns_server)/$(uci -q get ddns.npc.dns_server)"
	uci set ddns.npa.lookup_host=new.example.org; uci commit ddns; /usr/libexec/neophoenix-ddnsdns; echo "ddnsback=$(uci -q get ddns.npa.dns_server)."
else echo NODDNS; fi
for f in network firewall dhcp ddns; do n=${f/network/net}; n=${n/firewall/fw}; [ -f /tmp/$n.sav ] && mv /tmp/$n.sav /etc/config/$f; done
/etc/init.d/firewall reload >/dev/null 2>&1
ubus call cortex.clientid set_alias '{"mac":"02:00:00:00:00:08","name":"NPTest"}' >/dev/null
ubus call cortex.clientid remove '{"mac":"02:00:00:00:00:08"}' | grep -q '"ok": true' && echo REMOVED
ubus call cortex.clientid list | jsonfilter -e '@.removed[*]' | grep -q 02:00:00:00:00:08 && echo HIDDEN
uci show cortex | grep -q NPTest || echo NOALIAS
grep -q neophoenix-zerotier /etc/init.d/zerotier && echo ZTSTUB
[ "$(uci -q get system.@system[0].log_size)" = 512 ] && echo LOGSIZE
/usr/sbin/neophoenix-ip6check && echo IP6CHECK
EOS
cat "$W/f24.txt"
for t in INCLUDE BLOCKVPN ONCE LISTED DNSUP REMOVED HIDDEN NOALIAS ZTSTUB LOGSIZE IP6CHECK; do grep -q "^$t$" "$W/f24.txt" || bad "2.4 fixes: no $t"; done
grep -q NODDNS "$W/f24.txt" || { grep -q '^ddns=set/9.9.9.9/$' "$W/f24.txt" && grep -q '^ddnsback=\.$' "$W/f24.txt"; } || bad "Dynamic DNS for the web page's name: wrong DNS server"

log "Routes: a device by a chosen connection, off again (2.5)"
S 'cp /etc/config/neophoenix /tmp/np.sav; /etc/init.d/neophoenix-routes enable
uci -q get network.wan >/dev/null || { uci set network.wan=interface; uci set network.wan.proto=none; uci set network.wan.device=eth9; uci set network.wan.np_smoke=1; uci commit network; }  # the x86 VM has no WAN of it
/etc/init.d/neophoenix-routes start
uci set neophoenix.t9=route; uci set neophoenix.t9.name=T9; uci set neophoenix.t9.iface=wan; uci set neophoenix.t9.strict=1; uci add_list neophoenix.t9.src=mac:02:00:00:00:00:09; uci add_list neophoenix.t9.dest=192.0.2.0/24; uci commit neophoenix; reload_config; sleep 5
nft list chain inet np_routes pre | grep -q "02:00:00:00:00:09.*192.0.2.0/24.*mark set" && echo RT_MARK; ip rule show pref 970 | grep -q "lookup 151" && echo RT_RULE; ip route show table 151 | grep -q "unreachable default" && echo RT_STRICT
uci delete neophoenix.t9; uci commit neophoenix; reload_config; sleep 5
ip rule show pref 970 | grep -q . || { nft list table inet np_routes >/dev/null 2>&1 || echo RT_OFF; }; mv /tmp/np.sav /etc/config/neophoenix
[ "$(uci -q get network.wan.np_smoke)" = 1 ] && { uci delete network.wan; uci commit network; ubus call network reload; }; true' | tee "$W/rt25.txt"
for t in RT_MARK RT_RULE RT_STRICT RT_OFF; do grep -q "^$t$" "$W/rt25.txt" || bad "routes: no $t"; done

log "Routes: IPv6 of a device chosen by its IPv4 address is refused (2.11)"
S 'apk add ip-full kmod-veth >/dev/null 2>&1; modprobe veth 2>/dev/null; sh -s' < "$TOP/ci/routes-v6-test.sh" > "$W/rt6.txt" 2>&1; cat "$W/rt6.txt"
grep -q SKIP "$W/rt6.txt" || for t in R6_BEFORE R6_LEARNED R6_REFUSED R6_KEPT R6_GONE; do grep -q "^$t$" "$W/rt6.txt" || bad "routes, IPv6 by address: no $t"; done

log "the Kill Switch and the devices' DNS"
# netifd knows the protocols that were there when it started
S 'apk add wireguard-tools kmod-wireguard >/dev/null 2>&1; ubus call network get_proto_handlers | grep -q "\"wireguard\"" || { /etc/init.d/network restart; sleep 15; }; ubus call network get_proto_handlers | grep -c "\"wireguard\""'
S 'apk add ip-full ip-bridge kmod-veth wireguard-tools kmod-wireguard >/dev/null 2>&1; modprobe veth 2>/dev/null; sh -s' < "$TOP/ci/ks-dns-test.sh" > "$W/ksdns.txt" 2>&1; cat "$W/ksdns.txt"
grep -q SKIP "$W/ksdns.txt" || for t in KS_UP KS_DOWN KS_AGAIN KS_OFF; do grep -q "^$t$" "$W/ksdns.txt" || bad "Kill Switch and DNS: no $t"; done

log "Private Internet Access with a stand-in for its servers"
S 'apk add ip-full kmod-veth wireguard-tools kmod-wireguard openssl-util curl >/dev/null 2>&1; modprobe veth 2>/dev/null; sh -s' < "$TOP/ci/pia-test.sh" > "$W/pia.txt" 2>&1; cat "$W/pia.txt"
grep -q SKIP "$W/pia.txt" || for t in PIA_REGIONS PIA_ASKS PIA_REFUSED PIA_SIGNIN PIA_PRIVATE PIA_KEY PIA_UP PIA_GUARD PIA_KS PIA_LEFT PIA_HEALED PIA_CLEAN PIA_OUT; do grep -q "^$t$" "$W/pia.txt" || bad "PIA: no $t"; done

log "the mobile modem line with other makers' modems (made-up answers)"
S 'sh -s' < "$TOP/ci/modem-test.sh" > "$W/modem.txt" 2>&1; cat "$W/modem.txt"
grep -q SKIP "$W/modem.txt" || { grep -q '^PASS' "$W/modem.txt" || bad "modem: no result"; ! grep -q '^FAIL' "$W/modem.txt" || bad "modem: $(grep '^FAIL' "$W/modem.txt" | tr '\n' ' ')"; }

log "the IPv6 check with two IPv6 connections"
log "DDNS while a VPN carries all traffic"
S 'sh -s' < "$TOP/ci/ddns-test.sh" > "$W/ddnsgate.txt" 2>&1; cat "$W/ddnsgate.txt"
grep -q '^PASS' "$W/ddnsgate.txt" || bad "DDNS and VPN: no result"; ! grep -q '^FAIL' "$W/ddnsgate.txt" || bad "DDNS and VPN: $(grep '^FAIL' "$W/ddnsgate.txt" | tr '\n' ' ')"

log "DDNS on a trip: the repeater only as the last resort"
S 'sh -s' < "$TOP/ci/ddns-repeater-test.sh" > "$W/ddnsrep.txt" 2>&1; cat "$W/ddnsrep.txt"
grep -q '^PASS' "$W/ddnsrep.txt" || bad "DDNS and repeater: no result"; ! grep -q '^FAIL' "$W/ddnsrep.txt" || bad "DDNS and repeater: $(grep '^FAIL' "$W/ddnsrep.txt" | tr '\n' ' ')"

log "an OpenVPN tunnel that is up but does not answer"
S 'sh -s' < "$TOP/ci/ovpn-again-test.sh" > "$W/ovpnagain.txt" 2>&1; cat "$W/ovpnagain.txt"
grep -q '^PASS' "$W/ovpnagain.txt" || bad "OpenVPN restart: no result"; ! grep -q '^FAIL' "$W/ovpnagain.txt" || bad "OpenVPN restart: $(grep '^FAIL' "$W/ovpnagain.txt" | tr '\n' ' ')"

log "port forwards while a VPN carries all traffic"
S 'sh -s' < "$TOP/ci/wan4back-test.sh" > "$W/w4b.txt" 2>&1; cat "$W/w4b.txt"
grep -q SKIP "$W/w4b.txt" || { grep -q '^PASS' "$W/w4b.txt" || bad "way back: no result"; ! grep -q '^FAIL' "$W/w4b.txt" || bad "way back: $(grep '^FAIL' "$W/w4b.txt" | tr '\n' ' ')"; }

log "the VLAN ID a provider answers on, PPPoE or DHCP (made-up provider)"
S 'apk add ip-full kmod-veth ucode-mod-socket >/dev/null 2>&1; sh -s' < "$TOP/ci/pppoe-test.sh" > "$W/pppoe.txt" 2>&1; cat "$W/pppoe.txt"
grep -q SKIP "$W/pppoe.txt" || { grep -q '^PASS' "$W/pppoe.txt" || bad "VLAN scan: no result"; ! grep -q '^FAIL' "$W/pppoe.txt" || bad "VLAN scan: $(grep '^FAIL' "$W/pppoe.txt" | tr '\n' ' ')"; }

log "the devices' IPv6 leaves by the Primary, without a delegated prefix too (neophoenix-nat6)"
S 'apk add ip-full kmod-veth kmod-dummy conntrack curl ucode-mod-socket kmod-wireguard wireguard-tools >/dev/null 2>&1; sh -s' < "$TOP/ci/nat6-test.sh" > "$W/nat6.txt" 2>&1; cat "$W/nat6.txt"
for x in ONLY_PRIVATE "primary1: ok isp1" "failover: ok isp2" "back: ok isp1" STEADY "healed: ok isp1" UNTOUCHED "withdrawn: preferred_lft 0sec ok isp1" "chosen2: ok isp2" "bad1: none" REFUSED_AT_ONCE "none: private refused none" "enabled: ok isp1" \
	"tailnet: tailscale0" "exitnow: tailscale0" "exitnode: tailscale0" "zerotier: tailscale0" "plain: n6up1" "exit6: refused" "exit6off: ok isp1" TAILNET_EXIT BACKNETS "vpnblock: none" "vpn6: ok isp2 tunnel" "vpn6down: none" "vpn6off: ok isp1" PASSTHROUGH_OFF "pd1: ok isp1 nat=0" "pd2: ok isp2" INBOUND; do
	grep -qx "$x" "$W/nat6.txt" || bad "IPv6 by the Primary: $x"
done
grep -q '"router":true.*"state":"ok"' "$W/nat6.txt" || bad "IPv6 check: router and device not seen as working"

log "an outage of IPv6 alone"
S 'apk add ip-full kmod-veth >/dev/null 2>&1; sh -s' < "$TOP/ci/ip6check-test.sh" > "$W/ip6check.txt" 2>&1; cat "$W/ip6check.txt"
grep -q SKIP "$W/ip6check.txt" || for t in BOTH DEADB BACK; do grep -q "^$t$" "$W/ip6check.txt" || bad "IPv6 check: no $t"; done

log "Flint 2: LAN ports as WANs with their own MAC address"
S 'cat > /tmp/portmac' < "$TOP/devices/flint2/files/etc/uci-defaults/26-neophoenix-portmac"
S 'apk add ip-full kmod-veth >/dev/null 2>&1; S=/tmp/portmac sh -s' < "$TOP/ci/portmac-test.sh" > "$W/portmac.txt" 2>&1; cat "$W/portmac.txt"
grep -q '^PASS.*own back' "$W/portmac.txt" || bad "port MAC: no result from netifd"; ! grep -q '^FAIL' "$W/portmac.txt" || bad "port MAC: $(grep '^FAIL' "$W/portmac.txt" | tr '\n' ' ')"

log "VLAN networks: DHCP through a VLAN-filtering bridge on the base's real netifd (1.5 lost the LAN here)"
S 'sh -s' < "$TOP/ci/vlan-dhcp-test.sh" > "$W/vlandhcp.txt" 2>&1; cat "$W/vlandhcp.txt"
grep -q '^L1 yes' "$W/vlandhcp.txt" || bad "VLAN DHCP test: no lease even on a plain bridge (test setup broken)"
grep -q '^L3 yes' "$W/vlandhcp.txt" || bad "VLAN layout: a network on br-x.1 gets no DHCP lease"
grep -q '^L2 no' "$W/vlandhcp.txt" || echo "note: the 1.5 layout (local_pvid) got a lease in the VM: its netifd is not 25.12's?"

log "Router Mode: Access Point and back (the VM's LAN is DHCP already, so SSH stays)"
S 'ubus call cortex.tools mode_set "{\"mode\":\"ap\"}"' > "$W/ap.txt" 2>&1; cat "$W/ap.txt"
sleep 20; for i in $(seq 1 30); do S true 2>/dev/null && break; sleep 3; done
S 'uci get network.wan.disabled; uci get network.lan_rescue.ipaddr; uci get dhcp.lan.ignore; uci get neophoenix.mode.mode; ls /etc/neophoenix/router' > "$W/ap2.txt" 2>&1; cat "$W/ap2.txt"
grep -q '"ok": true' "$W/ap.txt" || bad "mode_set ap failed"
grep -q '169.254.8.1/16' "$W/ap2.txt" || bad "AP mode: no rescue address"
grep -q '^ap$' "$W/ap2.txt" || bad "AP mode: mode not recorded"
S 'ubus call cortex.tools mode_set "{\"mode\":\"router\"}"' > "$W/rt.txt" 2>&1
sleep 20; for i in $(seq 1 30); do S true 2>/dev/null && break; sleep 3; done
S 'uci -q get network.lan_rescue || echo NO_RESCUE; uci -q get network.wan.disabled || echo WAN_ON; uci get neophoenix.mode.mode' > "$W/rt2.txt" 2>&1; cat "$W/rt.txt" "$W/rt2.txt"
grep -q NO_RESCUE "$W/rt2.txt" && grep -q WAN_ON "$W/rt2.txt" && grep -q '^router$' "$W/rt2.txt" || bad "back to Router mode did not restore the settings"

log "log"
S 'logread' | sed -n '/smoke: MARK/,$p' > "$W/logread.txt"
grep -i -E "ucode|rpcd|syntax|exception|reference error|type error" "$W/logread.txt" | grep -v -i "rpcd: .*started\|Starting\|zerotier-one.*terminate called without an active exception" | tail -n 30 | tee "$W/logerr.txt"
grep -q -i -E "syntax error|exception|reference error|type error|unable to" "$W/logerr.txt" && bad "errors in the log"

log "LuCI pages"
U=http://127.0.0.1:$HTTPP/cgi-bin/luci
curl -s -c "$W/jar" -o /dev/null -d 'luci_username=root&luci_password=' "$U/"
for page in admin admin/settings/updates admin/system/neophoenix-updates admin/settings/vpn admin/settings/repeater admin/settings/internet \
	admin/settings/management admin/settings/terminal admin/services/tailscale admin/network/amneziawg admin/status/overview \
	admin/settings/multiwan admin/settings/mode admin/settings/vpnroutes admin/settings/parental admin/settings/sharing \
	admin/status/logs/events admin/status/logs/connections; do
	for look in cortex blur; do
		ck=; [ $look = blur ] && ck="-b cx_blur=1"
		code=$(curl -s -b "$W/jar" $ck -o "$W/page.html" -w '%{http_code}' "$U/$page")
		if grep -q -E "Unable to compile|Error loading theme|Syntax error|Runtime error" "$W/page.html"; then
			bad "$page ($look): $(grep -o -E '(Unable to compile|Syntax error|Runtime error)[^<]{0,160}' "$W/page.html" | head -n 2)"
		elif [ "$code" != 200 ] && [ "$code" != 404 ]; then
			bad "$page ($look): HTTP $code"
			[ -n "${shown500:-}" ] || { shown500=1; echo "--- error:"; echo "B64 $(awk '/error500/{f=1} f' "$W/page.html" | head -c 6000 | base64 -w0)"; echo "--- uhttpd/luci log:"; S "logread | tail -n 20"; }
		else
			echo "ok   $page ($look) $code"
		fi
	done
done

if [ "${SHOT:-}" = 1 ]; then
	log "README screenshots (ci/shots.js): 1920 x 1080, Beryl 7 then Beryl AX"
	S "echo \"RELEASE='v1.4'\" > /etc/cortex-release"
	# the AmneziaWG page needs its tool; the answers are faked anyway
	S '[ -x /usr/bin/awg ] || { printf "#!/bin/sh\\nexit 0\\n" > /usr/bin/awg; chmod +x /usr/bin/awg; rm -rf /tmp/luci-indexcache*; }'
	S "printf 'shotpass1\nshotpass1\n' | passwd root >/dev/null 2>&1"
	( cd "$W" && npm init -y >/dev/null && npm i -s playwright@1 >/dev/null && npx -y playwright install --with-deps chromium >/dev/null ) || bad "playwright install failed"
	log "Port forwarding (ci/portfwd-test.js): WAN (the USB adapter) TCP 8080 -> the router's web page, made in the Policy Table, reached from outside"
	mkdir -p "$TOP/out/shots/portfwd"
	LANIP=$(S 'ifstatus lan | jsonfilter -e "@[\"ipv4-address\"][0].address"')
	S 'uci show firewall | grep -E "network=.*usb" || echo NO_USB_IN_WAN_ZONE; ifstatus usb | jsonfilter -e "@[\"ipv4-address\"][0].address"'
	pre=$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8088/)
	[ "$pre" = 000 ] && echo "ok   portfwd: closed before ($pre)" || bad "portfwd: port 8080 answers before the forward ($pre)"
	NODE_PATH="$W/node_modules" node "$TOP/ci/portfwd-test.js" "$U" shotpass1 "$LANIP" "$TOP/out/shots/portfwd" || bad "portfwd: the page"
	S 'uci show firewall | grep -A0 -E "smoke-fwd"; nft list chain inet fw4 dstnat_wan 2>&1 | grep -i dnat'
	post=000; for i in $(seq 1 10); do post=$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8088/); [ "$post" != 000 ] && break; sleep 2; done
	[ "$post" != 000 ] && echo "ok   portfwd: WAN:8080 reaches $LANIP:80 (HTTP $post)" || bad "portfwd: WAN:8080 does not reach $LANIP:80"
	S 'for s in $(uci show firewall | sed -n "s/^firewall\.\([^.]*\)\.name=.smoke-fwd.$/\1/p"); do uci delete firewall.$s; done; uci commit firewall; fw4 reload >/dev/null 2>&1'
	gone=$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8088/)
	[ "$gone" = 000 ] && echo "ok   portfwd: closed again after removing it" || bad "portfwd: still open after removing it ($gone)"

	log "Access ONU/ONT in Bridge Mode (ci/onu-test.js): Set Up, Repair and Remove through the Internet page"
	printf '#!/bin/sh\nexec ssh -q -i "%s" -p %s -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 root@127.0.0.1 "$@"\n' "$W/key" "$SSHP" > "$W/vm"; chmod +x "$W/vm"
	# the WAN: PPPoE on the USB adapter (no server, no address); QEMU's 10.0.3.2 plays the ONU
	UDEV=$(S 'ifstatus usb 2>/dev/null | jsonfilter -e "@.device"')
	if [ -z "$UDEV" ]; then bad "ONU/ONT access: no USB adapter to test on"; else
		S "cp /etc/config/network /tmp/onu-net.bak; cp /etc/config/firewall /tmp/onu-fw.bak; ifdown usb6; ifdown usb; uci -q delete network.usb; uci -q delete network.usb6; ip -4 addr flush dev $UDEV; uci set network.wan=interface; uci set network.wan.proto=pppoe; uci set network.wan.device=$UDEV; uci set network.wan.username=smoke; uci set network.wan.password=smoke; uci commit network; reload_config; /etc/init.d/rpcd reload"
		S "uci show firewall | grep -q \"network=.*'wan'\"" || bad "ONU/ONT access: the VM's wan zone has no wan network"
		mkdir -p "$TOP/out/shots/onu"
		S 'echo "before the ONU test:"; ip -4 -o addr show | grep -v " lo "; uci show network | grep -E "=interface$"'
		NODE_PATH="$W/node_modules" node "$TOP/ci/onu-test.js" "$U" shotpass1 "$W/vm" "$UDEV" "$TOP/out/shots/onu" || bad "ONU/ONT access"
		S "cp /tmp/onu-net.bak /etc/config/network; cp /tmp/onu-fw.bak /etc/config/firewall; reload_config"
	fi
	S "uci set system.@system[0].hostname=Beryl7; uci commit system; /etc/init.d/system reload"
	# the login page is drawn on the router: its model picks the photo
	S "mkdir -p /tmp/sysinfo; echo 'GL.iNet GL-MT3600BE' > /tmp/sysinfo/model; echo glinet,gl-mt3600be > /tmp/sysinfo/board_name; /etc/init.d/rpcd reload"
	NODE_PATH="$W/node_modules" node "$TOP/ci/shots.js" "$U" shotpass1 "$TOP/out/shots/beryl7" beryl7 || bad "Beryl 7 screenshots failed"
	# the Beryl AX image's own pictures (dashboard front, logo, login photo)
	tar -C "$TOP/devices/berylax/files" -cf - . | S 'tar -C / -xf -'
	S "uci set system.@system[0].hostname=BerylAX; uci commit system; /etc/init.d/system reload; rm -rf /tmp/luci-indexcache* /tmp/luci-modulecache"
	S "echo 'GL.iNet GL-MT3000' > /tmp/sysinfo/model; echo glinet,gl-mt3000 > /tmp/sysinfo/board_name; /etc/init.d/rpcd reload"
	NODE_PATH="$W/node_modules" node "$TOP/ci/shots.js" "$U" shotpass1 "$TOP/out/shots/berylax" berylax || bad "Beryl AX screenshots failed"
fi

log "remote access over IPv4 while a VPN carries all traffic (neophoenix-vpnguard wan4_back)"
S 'sed -n "/^wan4_back() {/,/^}/p" /usr/sbin/neophoenix-vpnguard > /tmp/w4.sh; . /tmp/w4.sh; WAN4=/tmp/w4.state
	ip link add w4up type bridge; ip addr add 198.51.100.2/24 dev w4up; ip link set w4up up; ip link add w4vpn type bridge; ip link set w4vpn up
	ubus() { echo "{\"l3_device\":\"w4up\",\"ipv4-address\":[{\"address\":\"198.51.100.2\",\"mask\":24}],\"route\":[{\"target\":\"0.0.0.0\",\"mask\":0,\"nexthop\":\"198.51.100.1\"}]}"; }
	uci() { case "$*" in *show*) echo "firewall.@zone[1].name='"'"'wan'"'"'" ;; *) echo wan ;; esac; }
	ip route add 203.0.113.0/24 dev w4vpn
	wan4_back "amneziawg x"; wan4_back "amneziawg x"; echo "rules=$(ip rule | grep -c "from 198.51.100.2 iif lo")"
	echo "reply: $(ip route get 192.0.2.9 from 198.51.100.2)"; echo "lan: $(ip route get 203.0.113.9 from 198.51.100.2)"
	ip link set w4up down; ip link set w4up up; wan4_back "amneziawg x"; echo "again: $(ip route get 192.0.2.9 from 198.51.100.2)"
	wan4_back ""; echo "left=$(ip rule | grep -c "from 198.51.100.2 iif lo")"; ip link del w4up; ip link del w4vpn' 2>&1 | tee "$W/w4.txt"
grep -q "^rules=3" "$W/w4.txt" && grep -q "^reply: .*via 198.51.100.1 dev w4up" "$W/w4.txt" && grep -q "^lan: .*dev w4vpn" "$W/w4.txt" &&
	grep -q "^again: .*via 198.51.100.1 dev w4up" "$W/w4.txt" && grep -q "^left=0" "$W/w4.txt" || bad "a WAN's IPv4 answers do not leave by that WAN while a VPN runs"

log "Mullvad VPN: the tunnels the page imports, against a WireGuard server of the test's own (routes, DNS, firewall, Tailscale's rule, Kill Switch)"
S 'ubus call network get_proto_handlers 2>/dev/null | grep -q "\"wireguard\"" || { apk add kmod-wireguard wireguard-tools >/dev/null 2>&1; }; apk add iptables-nft ip-full kmod-veth ucode-mod-socket >/dev/null 2>&1; true'
S 'cat > /lib/netifd/proto/wireguard.sh; chmod 755 /lib/netifd/proto/wireguard.sh' < "$TOP/files/lib/netifd/proto/wireguard.sh"
S 'ubus call network get_proto_handlers 2>/dev/null | grep -q "\"wireguard\"" || (/etc/init.d/network restart >/dev/null 2>&1 &)'; sleep 12
for i in $(seq 1 20); do S true 2>/dev/null && break; sleep 3; done
S 'sh -s' > "$W/mull.txt" 2>&1 <<'EOS'
modprobe wireguard 2>/dev/null; modprobe veth 2>/dev/null
ip link add mulsrv type wireguard 2>/dev/null && ip netns add mul && ip netns add cli || { echo SKIP; exit 0; }
for f in network firewall; do cp /etc/config/$f /tmp/mull.$f; done
/etc/init.d/cron stop
sk=$(wg genkey); ck=$(wg genkey); psrv=$(echo "$sk" | wg pubkey); pcli=$(echo "$ck" | wg pubkey)
me=$(ubus -S call network.interface.lan status | jsonfilter -e '@["ipv4-address"][0].address'); lan=$(ubus -S call network.interface.lan status | jsonfilter -e '@.l3_device')
echo "$sk" > /tmp/mull.key; wg set mulsrv listen-port 51999 private-key /tmp/mull.key peer "$pcli" allowed-ips 10.71.2.3/32,fc00:bbbb:bbbb:bb01::8:203/128
ip link set mulsrv netns mul
n="ip netns exec mul"; $n ip link set lo up; $n ip link set mulsrv up
for a in 10.64.0.1 100.64.0.7 1.1.1.1 8.8.8.8; do $n ip addr add $a/32 dev mulsrv; done
$n ip route add default dev mulsrv
$n dnsmasq -C /dev/null --no-resolv --no-hosts --user=root --bind-interfaces --listen-address=10.64.0.1 --address=/np.mull/9.9.9.77 --pid-file=/tmp/mull.pid
# (a public address: dnsmasq's rebind protection drops private and test ones)
# a device behind the router
ip link add vmc0 type veth peer name vmc1 && ip link set vmc1 netns cli && ip link set vmc0 up && { ip link set vmc0 master "$lan" 2>/dev/null || echo NOBRIDGE; }
c="ip netns exec cli"; $c ip link set lo up; $c ip link set vmc1 up; $c ip addr add "${me%.*}.77/24" dev vmc1; $c ip route add default via "$me"

# as the page writes them (cortex/vpnpro.js, create)
mk() { # name, provider, route all, endpoint's port
	uci -q batch <<-EOB
	set network.$1=interface
	set network.$1.proto=wireguard
	set network.$1.private_key=$ck
	add_list network.$1.addresses=10.71.2.3/32
	add_list network.$1.addresses=fc00:bbbb:bbbb:bb01::8:203/128
	add_list network.$1.cortex_dns=10.64.0.1
	set network.$1.cortex_provider=$2
	set network.$1.cortex_label=Sweden
	set network.p$1=wireguard_$1
	set network.p$1.public_key=$psrv
	add_list network.p$1.allowed_ips=0.0.0.0/0
	add_list network.p$1.allowed_ips=::/0
	set network.p$1.endpoint_host=$me
	set network.p$1.endpoint_port=$4
	set network.p$1.persistent_keepalive=25
	set network.p$1.route_allowed_ips=$3
	set firewall.z$1=zone
	set firewall.z$1.name=$1
	set firewall.z$1.input=REJECT
	set firewall.z$1.output=ACCEPT
	set firewall.z$1.forward=REJECT
	set firewall.z$1.masq=1
	set firewall.z$1.mtu_fix=1
	add_list firewall.z$1.network=$1
	set firewall.f$1=forwarding
	set firewall.f$1.src=lan
	set firewall.f$1.dest=$1
	EOB
	[ "$3" = 1 ] || uci set network.$1.route_allowed_ips=0
}
mk mullvad0 mullvad 1 51999
for i in 1 2 3 4; do mk mullvad$i mullvad 0 5200$i; done
mk wgc0 file 0 52009
uci commit network; uci commit firewall
# Tailscale's chain, as tailscaled makes it
iptables -N ts-input 2>/dev/null && TS=1; iptables -I INPUT 1 -j ts-input; iptables -A ts-input ! -i tailscale0 -s 100.64.0.0/10 -j DROP && echo TSRULE
ubus call network reload; sleep 6; /etc/init.d/firewall reload 2>&1 | grep -iE "warn|error|duplicate" | sed 's/^/FWMSG /'
/usr/sbin/neophoenix-vpnguard; /usr/sbin/neophoenix-wanfollow >/dev/null 2>&1
echo "up=$(for i in mullvad0 mullvad1 mullvad2 mullvad3 mullvad4 wgc0; do ubus -S call network.interface.$i status | jsonfilter -e '@.up'; done | grep -c true)"
echo "run=$(cat /var/run/neophoenix/vpn.running)"
echo "rules=$(ip rule show pref 990 | grep -c .)$(ip rule show pref 991 | grep -c .)"
echo "default=$(ip route get 1.1.1.1 | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1)"
ping -q -c 2 -W 3 1.1.1.1 >/dev/null 2>&1 && echo ROUTER_OK
$c ping -q -c 2 -W 3 1.1.1.1 >/dev/null 2>&1 && echo DEVICE_OK
ping -q -c 2 -W 3 -I mullvad0 100.64.0.7 >/dev/null 2>&1 && echo CGNAT_OK
echo "tsret=$(iptables -S ts-input | grep -cE -- '-i (mullvad|wgc)[0-9] -j RETURN')"
F=$(sed -n "s/^conf-dir=\([^,]*\).*/\1/p" /var/etc/dnsmasq.conf.* | head -n1)/neophoenix-vpndns.conf
echo "dns=$(grep -c '^server=10.64.0.1@mullvad0$' "$F") other=$(grep '^server=[0-9]' "$F" | grep -vc '^server=10.64.0.1@mullvad0$')"; for i in 1 2 3 4 5; do sleep 2; nslookup -type=a np.mull 127.0.0.1 2>/dev/null | grep -q 9.9.9.77 && { echo DNS_OK; break; }; [ $i != 5 ] || { echo "direct: $(nslookup -type=a np.mull 10.64.0.1 2>&1 | tail -n 3 | tr '\n' ' ')"; pgrep -af dnsmasq; cat "$F"; logread | grep dnsmasq | tail -n 8; }; done
$c nslookup -type=a np.mull "$me" 2>/dev/null | grep -q 9.9.9.77 && echo DNS_DEVICE_OK
echo "masq=$(nft list ruleset | grep -cE 'srcnat_(mullvad|wgc)[0-9] *\{|chain srcnat_(mullvad|wgc)[0-9]')"
# 2.13: a server that never answers is in the lights' list, the one that does is not
d=$(ubus call cortex.extra vpn_lights); echo "$d" | grep -q '"mullvad2"' && ! echo "$d" | grep -q '"mullvad0"' && echo LIGHT_DEAD_OK
# 2.13: pinned, for the end of this test
ubus call cortex.extra vpn_pins_set '{"pins":["mullvad0","wgc0"]}' >/dev/null; echo "pins=$(ubus call cortex.extra vpn_pins | jsonfilter -e '@.pins[*]' | grep -c .)"
# nothing new comes in from the tunnel
$n ping -q -c 1 -W 2 10.71.2.3 >/dev/null 2>&1; nft list chain inet fw4 input_mullvad0 | grep -q reject && echo IN_REJECT
uci set network.mullvad0.cortex_killswitch=1; uci commit network; /usr/sbin/neophoenix-killswitch apply
nft list table inet neophoenix_ks | grep -q 'kill switch: mullvad0' && nft list set inet neophoenix_ks ok | grep -q '"mullvad0"' && echo KS_OK
$c ping -q -c 2 -W 3 1.1.1.1 >/dev/null 2>&1 && echo KS_DEVICE_OK
# Route All of a second one with the same addresses: turned off, the first one keeps running
uci set network.mullvad1.route_allowed_ips=1; uci set network.pmullvad1.route_allowed_ips=1; uci commit network; ubus call network reload; sleep 5; /usr/sbin/neophoenix-vpnguard
echo "second=$(uci -q get network.mullvad1.route_allowed_ips)/$(uci -q get network.pmullvad1.route_allowed_ips) first=$(uci -q get network.pmullvad0.route_allowed_ips) run=$(cat /var/run/neophoenix/vpn.running)"; sleep 4
$c ping -q -c 2 -W 3 1.1.1.1 >/dev/null 2>&1 && echo STILL_OK
# the dashboard's switch, off
uci -q delete network.mullvad0.cortex_killswitch; uci commit network
ubus call cortex.extra vpn_off '{"kind":"wireguard","name":"mullvad0"}' >/dev/null; sleep 6; /usr/sbin/neophoenix-vpnguard
echo "off=$(ip rule show pref 991 | grep -c .)/$([ -f "$F" ] && echo left || echo gone)/$(ip route show default | grep -c mullvad)"
ping -q -c 2 -W 3 -I mullvad0 1.1.1.1 >/dev/null 2>&1 && echo TUNNEL_STAYS
# 2.13: a tunnel's public IPv6 address is not the sender by another connection, whose
# IPv6 route is for its own addresses only (as a WAN's), but is on the tunnel
ip -6 addr add 2001:db8:5::1/64 dev "$lan" nodad; ip -6 addr add 2a07:b944::2:2/128 dev mullvad1 nodad
ip -6 route add 2a07:b944:ffff::/48 from 2001:db8:5::/64 dev "$lan"; ip -6 route add 2a07:b944:eeee::/48 dev mullvad1
cat > /tmp/nps.uc <<'U'
import * as socket from 'socket';
const s = socket.connect({ address: ARGV[0], port: 9, family: socket.AF_INET6 }, null, { socktype: socket.SOCK_DGRAM });
print(s ? s.sockname()?.address : 'none', '\n');
U
src() { ucode /tmp/nps.uc "$1" 2>&1 | head -n1; }
b=$(src 2a07:b944:ffff::1); /usr/sbin/neophoenix-wanfollow vpnfw >/dev/null 2>&1
echo "v6src=$b>$(src 2a07:b944:ffff::1)/$(src 2a07:b944:eeee::1)"
ip -6 addr del 2001:db8:5::1/64 dev "$lan"; ip -6 addr del 2a07:b944::2:2/128 dev mullvad1; rm -f /tmp/nps.uc
ip -6 route del 2a07:b944:ffff::/48 from 2001:db8:5::/64 dev "$lan" 2>/dev/null; ip -6 route del 2a07:b944:eeee::/48 dev mullvad1 2>/dev/null
# all gone again
iptables -D INPUT -j ts-input; iptables -F ts-input; iptables -X ts-input
kill "$(cat /tmp/mull.pid)" 2>/dev/null
for f in network firewall; do mv /tmp/mull.$f /etc/config/$f; done
ubus call network reload; sleep 3; /etc/init.d/firewall reload >/dev/null 2>&1; /usr/sbin/neophoenix-vpnguard; /usr/sbin/neophoenix-killswitch apply
ip link del vmc0 2>/dev/null; ip netns del cli; ip netns del mul; rm -f /tmp/mull.key; /etc/init.d/cron start
echo "left=$(ip -o link | grep -cE ': (mullvad|wgc)')"
echo "pinsleft=$(ubus call cortex.extra vpn_pins | jsonfilter -e '@.pins[*]' | grep -c .)/$(grep -c mullvad /etc/cortex/vpn-pins.json)"
EOS
cat "$W/mull.txt"
if grep -q '^SKIP' "$W/mull.txt"; then echo "SKIPPED: no WireGuard in this kernel"
else
	for t in 'TSRULE' 'up=6' 'run=wireguard mullvad0' 'rules=11' 'default=mullvad0' ROUTER_OK DEVICE_OK CGNAT_OK 'tsret=6' 'dns=1 other=0' DNS_OK DNS_DEVICE_OK 'masq=[6-9]' IN_REJECT KS_OK KS_DEVICE_OK \
		LIGHT_DEAD_OK 'v6src=none>2001:db8:5::1/2a07:b944::2:2' 'pins=2' 'pinsleft=0/0' \
		'second=0/0 first=1 run=wireguard mullvad0' STILL_OK 'off=0/gone/0' TUNNEL_STAYS 'left=0'; do grep -qE "^$t\$" "$W/mull.txt" || bad "Mullvad: no '$t'"; done
	grep -q '^FWMSG' "$W/mull.txt" && bad "Mullvad: the firewall complains about the tunnels' zones"
fi

log "sign-in lock: 10 wrong passwords (last: it locks this host out, SSH too)"
[ -n "${OVERLAY:-}" ] && S 'sh; /etc/init.d/rpcd restart; /etc/init.d/neophoenix-loginguard restart; sleep 10' < "$TOP/packages/luci-app-cortex/root/etc/uci-defaults/90_neophoenix-loginguard"
code=$(curl -s -m 5 -d '{"jsonrpc":"2.0","id":1,"method":"call","params":["00000000000000000000000000000000","session","login",{"username":"root","password":"wrong"}]}' "http://127.0.0.1:$HTTPP/ubus")
echo "$code" | grep -q -- -32002 || bad "/ubus session.login still answers: $code"
# (OVERLAY: the copy of the earlier build has 10 s to go before this one is judged)
S 'p() { ubus call service list "{\"name\":\"neophoenix-loginguard\"}" | jsonfilter -e "@[*].instances[*].pid"; }
	a=$(p); /etc/init.d/neophoenix-loginguard restart; sleep 2; b=$(p); echo "old=$a new=$b"; kill -0 "$a" 2>/dev/null && echo "old still there"
	[ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ] && ! kill -0 "$a" 2>/dev/null && echo RESTART_OK' | tee "$W/lg.txt"
grep -q RESTART_OK "$W/lg.txt" || bad "neophoenix-loginguard does not stop and start within 2 seconds"
S 'pgrep -f neophoenix-loginguard >/dev/null' || bad "neophoenix-loginguard is not running"
S 'passwd -S root 2>/dev/null; printf "lockpass1\nlockpass1\n" | passwd root >/dev/null 2>&1; nft flush set inet np_login lock4; (sleep 40; nft list set inet np_login lock4 > /tmp/lock4.txt; nft flush set inet np_login lock4) >/dev/null 2>&1 </dev/null &'
for i in $(seq 1 9); do curl -s -m 15 -o /dev/null -w '%{http_code} %{time_total}s\n' -d 'luci_username=root&luci_password=wrong' "$U/"; done; sleep 3
# (no SSH here: a correct sign-in from this address clears the count)
[ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$U/")" != 000 ] || bad "sign-in locked before 10 wrong passwords"
curl -s -m 15 -o /dev/null -w '%{http_code} %{time_total}s\n' -d 'luci_username=root&luci_password=wrong' "$U/"; sleep 3
[ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$U/")" = 000 ] && echo "ok   locked after 10 wrong passwords" || { bad "sign-in not locked after 10 wrong passwords"; S 'logread | grep -iE "luci: |loginguard|Sign-in" | tail -25; ps w | grep "[l]oginguard"; nft list table inet np_login; ip route get 10.0.2.2'
	# where the service is, and each of its steps alone with a time limit
	S 'cat > /tmp/lgt.sh; sh /tmp/lgt.sh 2>&1' <<'EOF'
P=$(pgrep -f sbin/neophoenix-loginguard | head -n1)
echo "service $P: wchan $(cat /proc/$P/wchan) syscall $(cat /proc/$P/syscall)"; ls -l /proc/$P/fd | sed 's/.* \([0-9]* ->\)/\1/'
ps w | grep -E "[l]ogread|[n]ft|[i]p route|[l]ogd|[u]code"
lim() { n=$1; shift; "$@" > /tmp/lgt.out 2>&1 & p=$!; i=0; while [ $i -lt 6 ] && kill -0 $p 2>/dev/null; do sleep 1; i=$((i+1)); done
	if kill -0 $p 2>/dev/null; then echo "$n: STUCK, syscall $(cat /proc/$p/syscall) wchan $(cat /proc/$p/wchan)"; kill -9 $p; else echo "$n: done in <$((i+1))s"; fi; head -c 600 /tmp/lgt.out; echo; }
echo 'import { connect } from "ubus"; const u = connect(); for (let n in [ 3, 50, 200, 2000 ]) { const l = u.call("log", "read", { lines: n, stream: false, oneshot: true })?.log; print(n, " -> ", l ? length(l) : "NULL", " ", u.error(), "\n"); }' > /tmp/a.uc
echo 'import { popen } from "fs"; const t = popen("echo $$; exec logread -f", "r"); print("pid ", t.read("line"), "\n"); system("killall logread");' > /tmp/b.uc
echo 'import { cursor } from "uci"; import * as uloop from "uloop"; uloop.init(); const c = cursor(); c.foreach("uhttpd", "uhttpd", (s) => print(s.listen_http, "\n")); print("uci ok\n");' > /tmp/c.uc
lim "ubus log read" ucode /tmp/a.uc; lim "logread pipe" ucode /tmp/b.uc; lim "uci and uloop" ucode /tmp/c.uc
lim "ubus CLI 200" ubus -t 5 call log read '{"lines":200,"stream":false,"oneshot":true}'
lim "ip route get" ip route get 10.0.2.2
EOF
}
sleep 45; S 'cat /tmp/lock4.txt' | grep -q timeout || bad "the lock has no end"

# our ttyd (aarch64) is not in this machine: its lines, as patches/400 writes them, on
# the lines the lock reads; and the patch is really there
grep -q 'started process, pid: %d, client: %s' "$TOP/packages/ttyd/patches/400-same-origin-and-client-address.patch" && grep -q 'started process, pid: (\[0-9\]+), client: ' "$TOP/packages/luci-app-cortex/root/usr/sbin/neophoenix-loginguard" || bad "ttyd and the sign-in lock do not write and read the same line"
[ $fail = 0 ] && echo "smoke: ok" || { echo "smoke: FAILED"; exit 1; }
