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

VER=${OPENWRT:-25.12.6}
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
if [ "$VER" = snapshot ]; then f=openwrt-x86-64-generic-ext4-combined.img.gz; D=snapshots
else f=openwrt-$VER-x86-64-generic-ext4-combined.img.gz; D=releases/$VER; fi
curl -fsSL --retry 3 -o "$f" "https://downloads.openwrt.org/$D/targets/x86/64/$f" || exit 1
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
	-device qemu-xhci,id=xhci -netdev user,id=n1,net=10.0.3.0/24 -monitor unix:"$W/mon",server,nowait \
	>"$W/console.log" 2>&1 &
QPID=$!
trap 'kill $QPID 2>/dev/null' EXIT

S() { ssh -q -i "$W/key" -p $SSHP -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 root@127.0.0.1 "$@"; }
for i in $(seq 1 90); do S true 2>/dev/null && break; sleep 3; done
S true || { tail -n 60 "$W/console.log"; echo "FAIL: OpenWrt did not come up"; exit 1; }

log "install"
S 'apk update >/dev/null && apk add luci luci-theme-bootstrap >/dev/null && apk add --allow-untrusted /root/pkgs/*.apk' 2>&1 | tail -n 25 ||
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
	find "$O" -type f -exec sed -i 's/\r$//' {} +
	tar -C "$O" -cf - . | S 'tar -C / -xf -' && echo "overlaid $(find "$O" -type f | wc -l) files"
fi

log "programs and services of our packages are executable"
S 'for f in /etc/init.d/cortex-* /usr/sbin/cortex-* /usr/libexec/cortex-*; do [ -e "$f" ] && { [ -x "$f" ] && echo "ok   $f" || echo "NOTEXEC $f"; }; done' | tee "$W/exec.txt"
grep -q "^NOTEXEC" "$W/exec.txt" && bad "not executable (git mode 100644?): $(grep '^NOTEXEC' "$W/exec.txt" | cut -d' ' -f2 | tr '\n' ' ')"

log "ucode modules (each one imported as the router does)"
S 'cd /usr/share/ucode && for f in $(find cortex -name "*.uc"); do
	m=$(echo "${f%.uc}" | tr / .)
	printf "import * as m from \"%s\";\n" "$m" > /tmp/imp.uc
	out=$(ucode /tmp/imp.uc 2>&1) && echo "ok   $m" || { echo "$out" | grep -q -E "Unable to resolve path for module .(nl80211|rtnl|socket|uloop|zlib|struct|digest|resolv|io|log)." && echo "skip $m (native module not installed here)" && continue; echo "BAD  $m"; echo "$out" | head -n 25; }
done
for f in /usr/share/rpcd/ucode/*.uc; do out=$(ucode -c -o /dev/null "$f" 2>&1) && echo "ok   $f" || { echo "BAD  $f"; echo "$out" | head -n 25; }; done' | tee "$W/modules.txt"
grep -q "^BAD" "$W/modules.txt" && bad "ucode modules do not load (see above)"

S 'logger -t smoke MARK; for s in /etc/init.d/cortex-*; do [ -x "$s" ] && "$s" restart; done 2>/dev/null; /etc/init.d/rpcd restart; sleep 3; /etc/init.d/uhttpd restart; sleep 2; sleep 3'

log "IPv6 Passthrough by default (beryl7-ip6mode), the WAN editor's own settings"
S 'cat > /usr/sbin/beryl7-ip6mode; chmod +x /usr/sbin/beryl7-ip6mode' < "$TOP/files/usr/sbin/beryl7-ip6mode"
S 'uci -q get network.wan6 >/dev/null || { uci set network.wan6=interface; uci set network.wan6.proto=dhcpv6; uci set network.wan6.device=@wan; uci commit network; }  # the x86 VM has no WAN of its own
	uci -q delete dhcp.lan.cortex_v6default; /usr/sbin/beryl7-ip6mode default; echo "pass=$(uci -q get network.wan6.cortex_v6pass) master=$(uci -q get dhcp.wan6.master) wra=$(uci -q get dhcp.wan6.ra) lra=$(uci -q get dhcp.lan.ra) l6=$(uci -q get dhcp.lan.dhcpv6) ndp=$(uci -q get dhcp.lan.ndp)"' | tee "$W/ip6.txt"
grep -q "pass=1 master=1 wra=relay lra=relay l6=relay ndp=relay" "$W/ip6.txt" || bad "IPv6 Passthrough default not written"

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

log "Repeater scan: two virtual radios (mac80211_hwsim), one the hotel AP, the other scans through cortex.repeater"
S 'apk add kmod-mac80211-hwsim wpad-basic-mbedtls iw iwinfo rpcd-mod-iwinfo >/dev/null 2>&1 || echo "hwsim packages: install failed"
	/etc/init.d/wpad enable; /etc/init.d/wpad start; sleep 2   # apk add does not start the hostapd service
	/etc/init.d/network restart; sleep 4   # netifd learns the mac80211 handler of the new packages
	rm -f /etc/config/wireless; wifi config >/dev/null 2>&1
	for r in 0 1; do uci -q set wireless.radio$r.disabled=0; uci -q set wireless.default_radio$r.disabled=0; uci -q set wireless.radio$r.band=2g; uci -q set wireless.radio$r.htmode=HT20; done
	uci -q set wireless.radio0.channel=1; uci -q set wireless.radio1.channel=6
	uci -q set wireless.default_radio0.ssid=SmokeHotel; uci -q set wireless.default_radio0.encryption=psk2; uci -q set wireless.default_radio0.key=smoketest123
	uci -q set wireless.default_radio1.ssid="Beryl 2.4G"; uci -q set wireless.default_radio1.encryption=none
	uci commit wireless; /etc/init.d/rpcd restart; wifi up
	for i in $(seq 45); do [ "$(ubus call network.wireless status 2>/dev/null | grep -c "\"up\": true")" -ge 2 ] && break; sleep 1; done; sleep 5
	ubus call network.wireless status | grep -E "\"(up|ifname)\"" | head -n 6
	ubus -t 40 call cortex.repeater scan "{\"radio\":\"radio1\"}"; echo "rc=$?"' > "$W/scan.txt" 2>&1
head -c 1500 "$W/scan.txt"; echo
if grep -q '"ssid": "SmokeHotel"' "$W/scan.txt"; then
	grep -A6 '"ssid": "SmokeHotel"' "$W/scan.txt" | grep -q '"encryption": "psk2"' && echo "ok   repeater scan finds the hotel AP (WPA2)" || bad "repeater scan: SmokeHotel found, but not as WPA2"
else
	bad "repeater scan did not find the hotel AP"
	S 'apk list -I 2>/dev/null | grep -E "wpad|hostapd|hwsim|wifi-scripts|iw-|iwinfo"; ls -l /usr/sbin/hostapd /usr/sbin/wpad 2>&1; iw dev; uci show wireless; ubus call network.wireless status; iwinfo; logread | grep -i -E "hostapd|wpa|radio|wifi|phy" | tail -n 40'
fi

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

log "certificate export refuses unknown names; firmware from file refuses a missing or wrong image"
S 'ubus call cortex.extra cert_export "{\"domain\":\"../../etc/shadow\"}"' > "$W/cx.txt" 2>&1; cat "$W/cx.txt"
grep -q '"ok": false' "$W/cx.txt" || bad "cert_export answered for a name that is not configured"
S 'rm -f /tmp/firmware.bin; ubus call cortex.update file_check' > "$W/fc.txt" 2>&1; cat "$W/fc.txt"
grep -q 'no uploaded image' "$W/fc.txt" || bad "file_check without an upload"
S 'head -c 4096 /dev/urandom > /tmp/firmware.bin; ubus call cortex.update file_check; rm -f /tmp/firmware.bin' > "$W/fc2.txt" 2>&1; cat "$W/fc2.txt"
grep -q '"ok": false' "$W/fc2.txt" && grep -q 'sha256' "$W/fc2.txt" || bad "file_check accepted a random file"
S 'ubus call cortex.update file_install "{\"sha256\":\"x\"}"' > "$W/fi.txt" 2>&1; cat "$W/fi.txt"
grep -q '"ok": false' "$W/fi.txt" || bad "file_install without a checked image"

log "log"
S 'logread' | sed -n '/smoke: MARK/,$p' > "$W/logread.txt"
grep -i -E "ucode|rpcd|syntax|exception|reference error|type error" "$W/logread.txt" | grep -v -i "rpcd: .*started\|Starting" | tail -n 30 | tee "$W/logerr.txt"
grep -q -i -E "syntax error|exception|reference error|type error|unable to" "$W/logerr.txt" && bad "errors in the log"

log "LuCI pages"
U=http://127.0.0.1:$HTTPP/cgi-bin/luci
curl -s -c "$W/jar" -o /dev/null -d 'luci_username=root&luci_password=' "$U/"
for page in admin admin/settings/updates admin/system/neophoenix-updates admin/settings/vpn admin/settings/repeater admin/settings/internet \
	admin/settings/management admin/settings/terminal admin/services/tailscale admin/network/amneziawg admin/status/overview; do
	for look in cortex classic; do
		ck=; [ $look = classic ] && ck="-b cortex_classic=1"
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
	log "README screenshot of the dashboard (ci/shot.js)"
	S "uci set system.@system[0].hostname=Beryl7; uci commit system; /etc/init.d/system reload"
	S "printf 'shotpass1\nshotpass1\n' | passwd root >/dev/null 2>&1"
	( cd "$W" && npm init -y >/dev/null && npm i -s playwright@1 >/dev/null && npx -y playwright install --with-deps chromium >/dev/null ) &&
		NODE_PATH="$W/node_modules" node "$TOP/ci/shot.js" "$U" shotpass1 "$TOP/out/dashboard.png" || bad "screenshot failed"
fi

[ $fail = 0 ] && echo "smoke: ok" || { echo "smoke: FAILED"; exit 1; }
