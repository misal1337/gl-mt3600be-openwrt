#!/bin/bash
# Build the Beryl 7 (or, DEVICE=berylax, flint2 or slate7pro, the Beryl AX, Flint 2 or Slate 7 Pro) firmware on Linux x86_64 (GitHub Actions):
# OPENWRT=25.12.7 (default, a release), 25.12-SNAPSHOT (the 25.12 branch) or OPENWRT=snapshot (OpenWrt main as
# built today: kernel 6.18 and the newest mt76 Wi-Fi driver, packages-snapshot/).
#   1. OpenWrt's SDK (mediatek/filogic) compiles packages/* (Cortex UI,
#      Tailscale, AmneziaWG module + tools) against the release kernel;
#   2. the Image Builder makes the sysupgrade image from the release
#      packages plus ours, with files/ on top.
# WIFI=backport (default on a release base): the Wi-Fi stack and driver of
# OpenWrt main (mac80211 7.2 + mt76, pinned at OWRT_MAIN) compiled in the
# release SDK against the release kernel, so a stable OpenWrt gets the
# newest MediaTek driver and firmware (packages-backport/README).
# WIFI=stock keeps the release's own mac80211 and mt76.
# Output: out/ (sysupgrade .bin, its SHA-256, our .apk packages, manifest).
set -euo pipefail

# Default 25.12.7 since 2.18 (2.10 to 2.17: 25.12-SNAPSHOT, the 25.12 branch,
# whose kernel had the fix for CVE-2026-139281, 6.12.119+, before any release;
# 25.12.6 (0.4 to 2.9) has 6.12.112). A release keeps its kernel modules installable.
VER=${OPENWRT:-25.12.7}
WIFI=${WIFI:-backport}
# OpenWrt main as of 2026-12-14 (bce80a4): its mac80211 and mt76 (2026-12-09)
OWRT_MAIN=bce80a4b28e4d5cbf42b99433bf2d1563764ee4f
TARGET=mediatek/filogic
# DEVICE=beryl7 (GL-MT3600BE, default), berylax (GL-MT3000), flint2 or slate7pro (GL-BE10000)
# (GL-MT6000): one source, three images. The Beryl AX and the Flint 2 keep OpenWrt's own mt7915e Wi-Fi driver (the
# backport is the Beryl 7's MT7990 driver) and is built on releases only.
TOP=$(cd "$(dirname "$0")/.." && pwd)
DEVICE=${DEVICE:-beryl7}
# Wi-Fi kmods of the backported mt76 we build: the Beryl 7's MT7990, plus the
# Slate 7 Pro's MT7995 firmware (2+3+3 antennas) for that image
WIFI_KMODS="mt76-core mt76-connac mt7996e mt7990-firmware mt7996-firmware-common"
case $DEVICE in
beryl7) PROFILE=glinet_gl-mt3600be ;;
# Slate 7 Pro (GL-BE10000): the Beryl 7's chip and ports, tri-band MT7995 Wi-Fi.
# OpenWrt 25.12 has no profile for it (main has): ci/build.sh adds one to the
# Image Builder and compiles its device tree (devices/slate7pro/dts)
slate7pro)
	PROFILE=glinet_gl-be10000
	[ "$VER" != snapshot ] || { echo "$DEVICE is built on OpenWrt releases only" >&2; exit 1; }
	WIFI_KMODS="$WIFI_KMODS mt7996-233-firmware"
	[ -s "$TOP/devices/$DEVICE/files/www/luci-static/cortex/router.png" ] ||
		{ echo "devices/$DEVICE: no photo of it (www/luci-static/cortex/router.png)" >&2; exit 1; } ;;
berylax|flint2)
	PROFILE=glinet_gl-mt3000
	[ $DEVICE = flint2 ] && PROFILE=glinet_gl-mt6000
	[ "$VER" != snapshot ] || { echo "$DEVICE is built on OpenWrt releases only" >&2; exit 1; }
	WIFI=stock
	# its own photo (login page, topology), never the Beryl 7's
	[ -s "$TOP/devices/$DEVICE/files/www/luci-static/cortex/router.png" ] ||
		{ echo "devices/$DEVICE: no photo of it (www/luci-static/cortex/router.png)" >&2; exit 1; } ;;
*) echo "DEVICE=$DEVICE: beryl7, berylax, flint2 or slate7pro" >&2; exit 1 ;;
esac
# a fixed name: the in-UI updater (cortex-update, DEVICES) looks for it
IMGNAME=$DEVICE-neophoenix-sysupgrade.bin
if [ "$VER" = snapshot ]; then BASE=https://downloads.openwrt.org/snapshots/targets/$TARGET
else BASE=https://downloads.openwrt.org/releases/$VER/targets/$TARGET; fi
WORK=${WORK:-$TOP/work}
OUT=$TOP/out
JOBS=$(nproc)

# our packages, in the order they are compiled
OURS=(wireless-regdb amneziawg-tools kmod-amneziawg cortex-amneziawg cortex-tailscale cortex-repeater
	luci-theme-cortex luci-app-cortex cortex-chanai cortex-clientid
	cortex-latency cortex-speedtest cortex-update zapret-nfqws kmod-r8152-vendor
	ustream-ssl ttyd openvpn collectd nlbwmon neophoenix-h3)

# what goes into the image besides the device defaults
IMAGE_PACKAGES=(
	# web UI: LuCI (with its stock look, to choose under System) and Cortex
	luci luci-ssl luci-theme-bootstrap luci-theme-cortex luci-app-cortex
	luci-mod-network luci-mod-status luci-mod-system luci-proto-ipv6 luci-proto-ppp
	rpcd-mod-ucode rpcd-mod-iwinfo rpcd-mod-file rpcd-mod-rrdns uhttpd-mod-ucode
	ucode-mod-html ucode-mod-log ucode-mod-math ucode-mod-socket ucode-mod-nl80211 ucode-mod-uloop
	cortex-chanai cortex-clientid cortex-latency cortex-speedtest kmod-cortex-speedtest cortex-update
	# Wi-Fi with WPA3 and 802.11r (replaces wpad-basic)
	-wpad-basic-mbedtls wpad-mbedtls
	# VPNs
	cortex-tailscale kmod-tun kmod-mtd-rw
	# ZeroTier (OpenWrt's package; run by neophoenix-zerotier, its own service stays off)
	zerotier
	# hotel / café Wi-Fi as uplink, captive portal login on the clients
	cortex-repeater travelmate luci-app-travelmate
	cortex-amneziawg amneziawg-tools kmod-amneziawg
	# OpenVPN as a network interface (proto openvpn: packages/openvpn, OpenWrt
	# packages master's, on OpenSSL which the image has already); its data
	# channel offload module, used only by tunnels that turn it on
	openvpn-openssl kmod-ovpn-backports
	# Zapret Unblocking (Dashboard): DPI circumvention, no tunnel
	zapret-nfqws kmod-nft-queue
	# USB Internet (files/etc/hotplug.d/net/30-beryl7-usbwan sets it up):
	# Android tethering (RNDIS, NCM, ECM), iPhone (ipheth + usbmuxd pairing),
	# hotspot-type 4G/5G dongles (RNDIS / ECM / NCM), and 4G/5G modems
	# (QMI, MBIM, NCM, serial/PPP) through ModemManager; USB Ethernet adapters
	kmod-usb-net-rndis kmod-usb-net-cdc-ether kmod-usb-net-cdc-ncm kmod-usb-net-cdc-eem
	kmod-usb-net-ipheth usbmuxd
	kmod-usb-net-qmi-wwan kmod-usb-net-cdc-mbim kmod-usb-net-huawei-cdc-ncm kmod-usb-wdm
	kmod-usb-serial-option kmod-usb-serial-qualcomm kmod-usb-net-sierrawireless kmod-usb-acm
	usb-modeswitch modemmanager luci-proto-modemmanager socat
	# USB Ethernet adapters, added to the LAN (files/etc/hotplug.d/net/
	# 25-beryl7-usblan): Realtek 1G to 10G with Realtek's own driver (ours,
	# packages/kmod-r8152-vendor: RTL8153/8156/8157/8159), ASIX AX88179/
	# AX88772, Aquantia/Marvell AQC111 (5G), Microchip LAN78xx and SMSC,
	# Davicom, MosChip, CoreChips and older ones
	kmod-usb-net-rtl8152-vendor kmod-usb-net-asix-ax88179 kmod-usb-net-asix kmod-usb-net-aqc111
	kmod-usb-net-lan78xx kmod-usb-net-smsc95xx kmod-usb-net-smsc75xx kmod-usb-net-dm9601-ether
	kmod-usb-net-mcs7830 kmod-usb-net-sr9700 kmod-usb-net-pegasus kmod-usb-net-rtl8150 -kmod-usb-net-rtl8152
	wireguard-tools kmod-wireguard luci-proto-wireguard
	# features the Cortex pages use
	nlbwmon luci-app-nlbwmon sqm-scripts luci-app-sqm kmod-sched-cake
	collectd collectd-mod-conntrack collectd-mod-cpu collectd-mod-interface collectd-mod-iwinfo collectd-mod-load
	collectd-mod-memory collectd-mod-network collectd-mod-rrdtool luci-app-statistics
	miniupnpd-nftables luci-app-upnp ddns-scripts ddns-scripts-services ddns-scripts-cloudflare luci-app-ddns
	# Dynamic DNS services with a script of their own
	ddns-scripts-noip ddns-scripts-porkbun ddns-scripts-hetzner-cloud ddns-scripts-gandi-v2
	acme-acmesh acme-acmesh-dnsapi iputils-ping
	# IPv4 over IPv6 (Internet › WAN editor): DS-Lite, MAP-E and MAP-T
	ds-lite map kmod-nat46
	https-dns-proxy luci-app-https-dns-proxy neophoenix-h3 stubby adblock-fast luci-app-adblock-fast
	# adblock-fast works faster with these (it warns at every start without them)
	grep sed coreutils-sort
	# Region Blocking (CyberSecure): banIP country sets in nftables
	banip
	# Multi-WAN (failover / load balancing over Ethernet, repeater, USB, modem)
	mwan3
	# VPN routes per device or domain (pbr; domains need dnsmasq-full's nftset)
	pbr -dnsmasq dnsmasq-full
	# Parental Controls cut open connections of a blocked device
	conntrack
	# File Sharing: USB drives (mounted under /mnt) over Samba, DLNA, WebDAV
	kmod-usb-storage kmod-usb-storage-uas block-mount
	kmod-fs-ext4 kmod-fs-exfat kmod-fs-ntfs3 kmod-fs-vfat kmod-nls-utf8 kmod-nls-cp437 kmod-nls-iso8859-1
	ksmbd-server minidlna lighttpd lighttpd-mod-webdav lighttpd-mod-auth lighttpd-mod-authn_file
	# web terminal (root login) and tools
	ttyd luci-app-ttyd curl ca-bundle jsonfilter ip-full ethtool resolveip
	luci-app-firewall luci-app-package-manager luci-app-pbr
)

log() { printf '\n=== %s\n' "$*"; }

# small files (sha256sums, version.buildinfo): the mirror cut HTTP/2 streams
# twice on 2026-12-08, so HTTP/1.1 and retries on every error
get() { curl -fsSL --http1.1 --retry 8 --retry-all-errors --retry-delay 5 "$@"; }

pick() { # file-name pattern -> one file name from $BASE/sha256sums, or fail
	local n
	n=$(get "$BASE/sha256sums" | grep -o "$1" | head -n1) || true
	[ -n "$n" ] || { echo "no $1 in $BASE/sha256sums" >&2; exit 1; }
	echo "$n"
}

fetch() { # url -> extracted dir name on stdout
	local url=$1 f d sum i
	f=$(basename "$url")
	d="$WORK/${f%.tar.zst}"
	# kept between CI runs (actions/cache of work/): unpack only once, so
	# what was compiled before stays and only changed packages rebuild.
	# .unpacked marks a fully unpacked tree: a cut download once left a half
	# tree in the cache that later runs would have trusted.
	# caches from before the marker: only an SDK that has compiled (build_dir)
	# was surely unpacked whole. The Image Builder ships a build_dir of its
	# own, so it is always fetched again (the first marker, .complete, was set
	# on the cut Image Builder by that mistake and is ignored).
	case $f in openwrt-sdk-*)
		[ ! -f "$d/.unpacked" ] && [ -d "$d/build_dir" ] && touch "$d/.unpacked" ;;
	esac
	if [ ! -f "$d/.unpacked" ]; then
		rm -rf "$d"
		sum=$(get "$(dirname "$url")/sha256sums" |
			awk -v f="*$f" -v g="$f" '$2==f||$2==g{print $1}')
		[ -n "$sum" ] || { echo "no checksum for $f" >&2; exit 1; }
		for i in 1 2 3 4 5; do
			# HTTP/1.1 + resume: the mirror's HTTP/2 stream broke mid-file;
			# a stall (<100 KB/s for 60 s) aborts and resumes instead of hanging
			curl -fSL --http1.1 -C - --retry 5 --retry-all-errors \
				--speed-limit 102400 --speed-time 60 -s \
				-o "$WORK/$f" "$url" >&2 || true
			echo "$sum  $WORK/$f" | sha256sum -c --status && break
			[ "$i" = 3 ] && rm -f "$WORK/$f"	# bad bytes, not just short: start over
			echo "download of $f incomplete (try $i), resuming" >&2
			[ "$i" = 5 ] && { echo "download of $f failed" >&2; exit 1; }
		done
		tar --zstd -xf "$WORK/$f" -C "$WORK" || { rm -rf "$d"; exit 1; }
		rm -f "$WORK/$f"
		touch "$d/.unpacked"
	fi
	echo "$d"
}

mkdir -p "$WORK" "$OUT"
rm -rf "$OUT"/*

SNAP=
case $VER in snapshot|*-SNAPSHOT)
	# snapshot SDK and Image Builder file names carry no revision: a new
	# snapshot (new kernel build) must not reuse the old ones from the cache
	SNAP=$(get "$BASE/version.buildinfo")
	[ -n "$SNAP" ] || { echo "no snapshot version"; exit 1; }
	if [ "$(cat "$WORK/.snapshot" 2>/dev/null)" != "$SNAP" ]; then
		echo "snapshot $SNAP (cache had $(cat "$WORK/.snapshot" 2>/dev/null || echo none)): fresh SDK and Image Builder"
		rm -rf "$WORK"/openwrt-sdk-* "$WORK"/openwrt-imagebuilder-*
	fi
	echo "$SNAP" > "$WORK/.snapshot"
	# the kernel's version and the hash of its configuration ("vermagic"): what
	# a kernel module must have been compiled for
	KERNEL=$(get "$BASE/profiles.json" | grep -o '"linux_kernel":{[^}]*}') || true
	echo "$KERNEL" | grep -q '"vermagic":"[0-9a-f]\{32\}"' || { echo "no kernel in $BASE/profiles.json"; exit 1; }
	echo "kernel of the snapshot: $KERNEL" ;;
esac
# a release after 25.12.6: its kernel too (a newer 6.12, the Wi-Fi stack is keyed on it)
case $VER in snapshot|*-SNAPSHOT|25.12.[0-6]) ;; *)
	KERNEL=$(get "$BASE/profiles.json" | grep -o '"linux_kernel":{[^}]*}') || true
	echo "$KERNEL" | grep -q '"vermagic":"[0-9a-f]\{32\}"' || { echo "no kernel in $BASE/profiles.json"; exit 1; }
	echo "kernel of the release: $KERNEL" ;;
esac
if [ "$VER" = snapshot ]; then
	# the newest Wi-Fi driver (see packages-snapshot/README)
	OURS+=(mt76)
	WIFI=snapshot
elif [ "$WIFI" = backport ]; then
	# OpenWrt main's mac80211 package (sparse, pinned), once per cache
	MAIN=$WORK/openwrt-main
	if [ "$(git -C "$MAIN" rev-parse HEAD 2>/dev/null)" != "$OWRT_MAIN" ]; then
		rm -rf "$MAIN"
		git clone -q --filter=blob:none --no-checkout --sparse https://github.com/openwrt/openwrt "$MAIN"
		git -C "$MAIN" sparse-checkout set package/kernel/mac80211
		git -C "$MAIN" checkout -q "$OWRT_MAIN"
	fi
	# main's patches that need a newer kernel than 25.12's 6.12:
	#  007: DEV_PATH_IEEE80211 / net_device_path_ctx.ieee80211 come with
	#       main's kernel patch 706-02 (flowtable, 6.18); 6.12 still has the
	#       flowtable fallback that patch restores, so it is not needed here
	for p in subsys/007-netfilter-flowtable-restore-ieee80211-forward-path.patch; do
		rm -f "$MAIN/package/kernel/mac80211/patches/$p"
	done
	OURS+=(mac80211 mt76)
fi

log "lint"
bash "$TOP/ci/lint.sh"

log "SDK $VER"
N=$(pick 'openwrt-sdk-[^ ]*\.tar\.zst')
SDK=$(fetch "$BASE/$N")
cd "$SDK"
# feeds: fetched once per cache (the release feeds of 25.12)
[ -d feeds/packages ] || { ./scripts/feeds update -a >/dev/null && ./scripts/feeds install -a >/dev/null; }
rm -rf package/beryl7 package/beryl7-snapshot && ln -s "$TOP/packages" package/beryl7
# our wireless-regdb (India DFS) replaces the SDK's own copy, and so do our
# ustream-ssl and ttyd (a certificate per Dynamic DNS name: /etc/ssl/sni),
# openvpn (master's, with its netifd protocol), collectd (packages/collectd) and
# nlbwmon (hands its counts to Top Apps)
for p in wireless-regdb ustream-ssl ttyd openvpn collectd nlbwmon; do
	find package -maxdepth 3 -name "$p" ! -path "package/beryl7/*" -exec rm -rf {} + 2>/dev/null || true
done
rm -rf package/beryl7-backport
# (the feed's copies are symlinks in package/feeds/base: not -type d)
case $WIFI in
snapshot)
	ln -s "$TOP/packages-snapshot" package/beryl7-snapshot
	find package -maxdepth 3 -name mt76 ! -path "package/beryl7-snapshot/*" -exec rm -rf {} + 2>/dev/null || true ;;
backport)
	mkdir -p package/beryl7-backport
	cp -r "$MAIN/package/kernel/mac80211" package/beryl7-backport/mac80211
	# 6.12 stable took over two upstream changes that main's backports still
	# make for every kernel below 6.15/6.16 (the 25.12 branch's own fixes):
	#  6.12.114+ renamed net_device netns_local to netns_immutable
	#  6.12.119+ has sk_requests_wifi_status() (packages-snapshot/mac80211-612-patches)
	# Every kernel after 25.12.6 needs them: on the 25.12.6 release the
	# Wi-Fi stack stays exactly as in v0.2.
	case $VER in 25.12.[0-6]) ;; *)
		P=package/beryl7-backport/mac80211/patches/build/210-wireless_netns_local_backport.patch
		sed -i 's/^+#if LINUX_VERSION_IS_GEQ(6,15,0)$/+#if LINUX_VERSION_IS_GEQ(6,15,0) || (LINUX_VERSION_IS_GEQ(6,12,114) \&\& !LINUX_VERSION_IS_GEQ(6,13,0))/' "$P"
		grep -q '6,12,114' "$P" || { echo "main's netns_local patch changed: check $P"; exit 1; }
		cp "$TOP"/packages-snapshot/mac80211-612-patches/*.patch package/beryl7-backport/mac80211/patches/build/ ;;
	esac
	# a copy, plus the reverts of the mt76 changes that need a newer
	# kernel's WED API than 6.12 has (packages-snapshot/mt76-backport-patches)
	cp -r "$TOP/packages-snapshot/mt76" package/beryl7-backport/mt76
	mkdir -p package/beryl7-backport/mt76/patches
	cp "$TOP"/packages-snapshot/mt76-backport-patches/*.patch package/beryl7-backport/mt76/patches/
	# only the Beryl's chip (and the Slate's firmware): the SDK packages every
	# kmod the Makefile defines, compiled or not ("module mt7615e.ko is missing")
	sed -i -E '/^\$\(eval \$\(call KernelPackage,/{/,('"$(echo $WIFI_KMODS | tr ' ' '|')"')\)\)$/!d}' package/beryl7-backport/mt76/Makefile
	grep '^$(eval $(call KernelPackage,' package/beryl7-backport/mt76/Makefile
	find package -maxdepth 3 \( -name mt76 -o -name mac80211 \) ! -path "package/beryl7-backport/*" -exec rm -rf {} + 2>/dev/null || true ;;
*)
	# stock: the release's own (a backport build may have removed them)
	[ -e package/feeds/base/mac80211 ] && [ -e package/feeds/base/mt76 ] ||
		./scripts/feeds install mac80211 mt76 >/dev/null ;;
esac
# only what we compile: the SDK defaults to every package and every kernel
# module (ALL_KMODS repackages ~500 modules, about 8 minutes each time a
# kmod target pulls in the kernel package); the image takes the release
# packages from the feeds anyway
sed -i -e '/^CONFIG_ALL_KMODS=/d' -e '/^CONFIG_ALL_NONSHARED=/d' -e '/^CONFIG_ALL=/d' .config 2>/dev/null || true
printf '# CONFIG_ALL_KMODS is not set\n# CONFIG_ALL_NONSHARED is not set\n# CONFIG_ALL is not set\n' >> .config
# select every package we make: with ALL off nothing in package/ is
# selected by itself (a fresh SDK, e.g. a new snapshot, compiles nothing)
ourpkgs() { # the binary packages of packages/*
	local mk
	for mk in "$TOP"/packages/*/Makefile; do
		sed -n -e 's/^define Package\/\([A-Za-z0-9._+-]*\)$/\1/p' -e 's/^define KernelPackage\/\([A-Za-z0-9._+-]*\)$/kmod-\1/p' "$mk"
		if grep -q 'luci\.mk' "$mk"; then basename "$(dirname "$mk")"; fi
	done | sort -u
}
ourpkgs | sed 's/.*/CONFIG_PACKAGE_&=m/' >> .config
# openvpn names its packages with $(call ...): not found above; its OpenSSL
# build only, with data channel offload (DCO); each tunnel has it off unless
# turned on (files/lib/netifd/proto/openvpn.uc)
printf 'CONFIG_PACKAGE_openvpn-openssl=m\nCONFIG_OPENVPN_openssl_ENABLE_DCO=y\nCONFIG_PACKAGE_kmod-ovpn-backports=m\n' >> .config
# collectd's plugins are named by a $(call ...) too
COLLECTD=$(sed -n 's/^$(eval $(call BuildPlugin,\([^,]*\),.*/collectd-mod-\1/p' "$TOP/packages/collectd/Makefile")
printf 'CONFIG_PACKAGE_%s=m\n' $COLLECTD >> .config
# the Beryl's Wi-Fi driver and firmware, when we build it
case $WIFI in snapshot|backport)
	printf 'CONFIG_PACKAGE_kmod-%s=m\n' $WIFI_KMODS >> .config ;;
esac
[ "$WIFI" != backport ] || printf 'CONFIG_PACKAGE_kmod-%s=m\n' cfg80211 mac80211 >> .config
# only the Beryl's chip: the SDK's config selects every mt76 driver, and
# some (mt7915e) need a newer kernel's WED interface than 25.12's 6.12
case $WIFI in snapshot|backport)
	for k in $(sed -n 's/^define KernelPackage\/\(mt7[0-9a-z-]*\)$/\1/p' "$TOP/packages-snapshot/mt76/Makefile"); do
		case " $WIFI_KMODS " in *" $k "*) continue ;; esac
		sed -i "/^CONFIG_PACKAGE_kmod-$k=/d" .config
		echo "# CONFIG_PACKAGE_kmod-$k is not set" >> .config
	done ;;
esac
make defconfig >"$WORK/defconfig.log" 2>&1 || { grep -v -E "recursive dependency|depends on|selected by|For a resolution|subsection|^s*$" "$WORK/defconfig.log" | tail -n 40; echo "make defconfig failed"; exit 1; }
grep -E '^CONFIG_ALL(_KMODS|_NONSHARED)?=y' .config && { echo "the SDK still builds every package"; exit 1; }
# all of ours in one parallel make: shared dependencies build once, and
# with the cache only what changed is compiled again
# The backported Wi-Fi stack (mac80211 + mt76) is the slow part and changes
# only with its inputs: keep its compiled packages in a store keyed by
# them (pinned OpenWrt main commit, our mt76 package, the patches we drop,
# the SDK) and skip compiling it while the key is the same. The store lives
# in work/, which the workflow caches; other keys are dropped.
WIFI_STORE=
if [ "$WIFI" = backport ]; then
	key=$( {
		echo "$OWRT_MAIN"
		basename "$SDK"
		sed -n '/^elif \[ "$WIFI" = backport \]/,/^fi$/p' "$TOP/ci/build.sh"
		(cd "$TOP/packages-snapshot" && find mt76 mt76-backport-patches -type f | LC_ALL=C sort | xargs sha256sum)
		# the branch's SDK has the same name every day: its kernel (version and
		# configuration) instead. An OpenWrt update that leaves the kernel alone
		# keeps the store; one with a new kernel compiles the stack again.
		case $VER in 25.12.[0-6]) ;; *)
			echo "$KERNEL"
			(cd "$TOP/packages-snapshot" && find mac80211-612-patches -type f | LC_ALL=C sort | xargs sha256sum) ;;
		esac
		# the Slate's extra firmware kmod (the Beryl 7's key stays as it was)
		[ "$DEVICE" != slate7pro ] || echo "$WIFI_KMODS"
	} | sha256sum | cut -c1-16)
	WIFI_STORE=$WORK/wifi-store/$key
	find "$WORK/wifi-store" -mindepth 1 -maxdepth 1 ! -name "$key" -exec rm -rf {} + 2>/dev/null || true
	# WIFI_PREBUILT: an earlier run's compiled Wi-Fi packages (the workflow
	# fetches the run in ci/wifi-prebuilt), used as they are when built from
	# the same pins for this SDK's kernel: the same driver bytes, nothing to compile
	if [ ! -f "$WIFI_STORE/ok" ] && [ -n "${WIFI_PREBUILT:-}" ] && [ -d "$WIFI_PREBUILT" ]; then
		# (the SDK has it in target/linux/generic; a missing file must not end
		# the build under set -e, it only means: compile)
		kv=$(cat target/linux/generic/kernel-6.12 include/kernel-6.12 2>/dev/null |
			sed -n 's/^LINUX_VERSION-6\.12 = \(\.[0-9]*\)$/6.12\1/p' | head -n 1) || true
		# built from other pins (its WIFI_KEY differs): never used. v0.2's
		# packages have no WIFI_KEY (the 2026-11-27 driver).
		pk=$(cat "$WIFI_PREBUILT/WIFI_KEY" 2>/dev/null) || true
		if [ -n "$pk" ] && [ "$pk" != "$key" ]; then
			echo "Wi-Fi stack: prebuilt packages are from other pins ($pk, now $key), compiling"
		elif [ -n "$kv" ] && ls "$WIFI_PREBUILT"/kmod-mac80211-"$kv".*.apk "$WIFI_PREBUILT"/kmod-mt7996e-"$kv".*.apk >/dev/null 2>&1; then
			mkdir -p "$WIFI_STORE"
			cp "$WIFI_PREBUILT"/kmod-mt7*.apk "$WIFI_PREBUILT"/kmod-cfg80211*.apk "$WIFI_PREBUILT"/kmod-mac80211*.apk "$WIFI_STORE/"
			touch "$WIFI_STORE/ok"
			echo "Wi-Fi stack: prebuilt packages for kernel $kv from $WIFI_PREBUILT"
		else
			echo "Wi-Fi stack: prebuilt packages are not for kernel ${kv:-?}, compiling"
		fi
	fi
	if [ -f "$WIFI_STORE/ok" ]; then
		echo "Wi-Fi stack $key: from the store ($(ls "$WIFI_STORE"/*.apk | wc -l) packages), not compiled"
		keep=(); for p in "${OURS[@]}"; do case $p in mac80211|mt76) ;; *) keep+=("$p") ;; esac; done
		OURS=("${keep[@]}")
	else
		echo "Wi-Fi stack $key: not in the store, compiling it"
	fi
fi

log "compile ${OURS[*]}"
targets=(); for p in "${OURS[@]}"; do targets+=("package/$p/compile"); done
# (no slow -j1 rerun on failure: V=s already logs every command; the log
# is uploaded by the workflow; "-k" lets the other packages finish, so
# they are cached even when one fails)
mkdir -p "$OUT"
# One target of our own that needs all of them: given several targets, OpenWrt's
# make runs a whole pass for each, one after the other, and every pass that needs
# a kernel module packs all of the kernel's again (7 minutes, nine times over).
if ! grep -q '^neophoenix:' Makefile; then
	awk '/^\$\(package\/stamp-compile\): / && !n { print "neophoenix: $(NP_TARGETS)\n.PHONY: neophoenix\n"; n = 1 } { print }' Makefile >"$WORK/Makefile.np"
	grep -q '^neophoenix:' "$WORK/Makefile.np" || { echo "the SDK's Makefile has changed: no place for our target"; exit 1; }
	cat "$WORK/Makefile.np" >Makefile
fi
if ! make -k -j"$JOBS" neophoenix NP_TARGETS="${targets[*]}" V=s >"$WORK/build.log" 2>&1; then
	cp "$WORK/build.log" "$OUT/build.log"
	echo "packages that failed:"
	grep -E "ERROR: package/.* failed to build" "$WORK/build.log" | sort -u || true
	echo "first errors:"
	grep -n -E -B3 -A12 "(^|[^a-z_])(error|Error [0-9]+|ERROR):" "$WORK/build.log" | grep -v "recursive dependency" | head -n 120 || true
	echo "FAILED"; exit 1
fi

# where the time went (OpenWrt's own "time: package/x/compile#user#system#real")
echo "slowest packages (seconds):"
sed -n 's/^time: package\/\(.*\)#[0-9.]*#[0-9.]*#\([0-9.]*\)$/\2 \1/p' "$WORK/build.log" | sort -rn | head -n 15 || true

log "collect packages"
mkdir -p "$OUT/packages"
find bin -name '*.apk' \( -name 'cortex-*' -o -name 'luci-theme-cortex*' -o -name 'luci-app-cortex*' \
	-o -name 'kmod-cortex-speedtest*' -o -name 'kmod-amneziawg*' -o -name 'amneziawg-tools*' -o -name 'wireless-regdb*' -o -name 'zapret-nfqws*' -o -name 'kmod-usb-net-rtl8152-vendor*' \
	-o -name 'libustream-mbedtls*' -o -name 'ttyd-*' -o -name 'openvpn-openssl*' -o -name 'collectd*' -o -name 'nlbwmon-*' -o -name 'neophoenix-h3-*' \
	-o -name 'kmod-mt7*' -o -name 'kmod-mt76*' -o -name 'kmod-cfg80211*' -o -name 'kmod-mac80211*' \) \
	-exec cp {} "$OUT/packages/" \;
if [ -n "$WIFI_STORE" ]; then
	if [ -f "$WIFI_STORE/ok" ]; then
		cp "$WIFI_STORE"/*.apk "$OUT/packages/"
	else
		# just compiled: keep it for the next builds
		mkdir -p "$WIFI_STORE"
		cp "$OUT"/packages/kmod-mt7*.apk "$OUT"/packages/kmod-cfg80211*.apk "$OUT"/packages/kmod-mac80211*.apk "$WIFI_STORE/" &&
			ls "$WIFI_STORE"/kmod-mac80211-*.apk "$WIFI_STORE"/kmod-mt7996e-*.apk >/dev/null 2>&1 && touch "$WIFI_STORE/ok"
	fi
fi
# the Wi-Fi stack's key goes with the packages: a later build reuses them
# (ci/wifi-prebuilt) only when its pins give the same key
[ -z "$WIFI_STORE" ] || echo "$key" > "$OUT/packages/WIFI_KEY"
ls -l "$OUT/packages"
# (a library with an ABI version carries it in the name: libustream-mbedtls20201210-<version>.apk)
missing=$(for p in $(ourpkgs) $COLLECTD; do { ls "$OUT/packages/$p"-[0-9]*.apk || ls "$OUT/packages/$p"[0-9]*-[0-9]*.apk; } >/dev/null 2>&1 || echo "$p"; done)
if [ "$WIFI" = backport ]; then
	for p in kmod-cfg80211 kmod-mac80211 kmod-mt7996e $([ "$DEVICE" != slate7pro ] || echo kmod-mt7996-233-firmware); do ls "$OUT/packages/$p"-[0-9]*.apk >/dev/null 2>&1 || missing="$missing $p"; done
fi
[ -z "$missing" ] || { echo "not compiled:" $missing; exit 1; }

log "release stamp"
# NeoPhoenix v0.1, v0.2, ... (VERSION, raised by 0.1 for every release); a
# tag build takes its tag. Only a real tag counts: v0.3 was built from the
# branch "v0.3-features", whose name was stamped as the version, and the
# updater could never match it with the v0.3 release (offered it forever).
[ "${GITHUB_REF_TYPE:-}" = tag ] && RELEASE=${RELEASE:-$GITHUB_REF_NAME}
echo "${RELEASE:-}" | grep -Eq '^v[0-9]+(\.[0-9]+)*$' || RELEASE=v$(tr -dc '0-9.' < "$TOP/VERSION")
FILES=$WORK/files
rm -rf "$FILES" && cp -r "$TOP/files" "$FILES"
# the device's own files on top (devices/<DEVICE>/files: pictures, wordmark)
[ ! -d "$TOP/devices/$DEVICE/files" ] || cp -r "$TOP/devices/$DEVICE/files/." "$FILES/"
mkdir -p "$FILES/etc"
OWRT=$VER FLAV=release
# main's snapshot is a dev build; the 25.12 branch build is a release
# (the stable branch, updated by the dashboard updater like any release)
case $VER in
snapshot) OWRT="SNAPSHOT $SNAP"; FLAV=dev ;;
*-SNAPSHOT) OWRT="${VER%-SNAPSHOT} branch $SNAP" ;;
esac
printf 'RELEASE=%s\nFLAVOUR=%s\nOPENWRT=%s\n' "$RELEASE" "$FLAV" "$OWRT" > "$FILES/etc/cortex-release"

# Encrypted DNS: the feed's init script of https-dns-proxy, with some lines more:
# - it starts nothing while cortex-doh has it off or DNS over TLS on (its own
#   triggers started it beside the stubbys);
# - HTTP/3: an instance with -q loads the libcurl of packages/neophoenix-h3;
# - a known server is asked at its own addresses (/usr/lib/neophoenix/doh.sh);
# - while a VPN or an exit node carries all traffic (neophoenix-vpnguard's rules
#   991 and 992; it restarts the proxies then), only IPv4 is used: that goes
#   through the tunnel, the router's own IPv6 went out by the WAN, past it.
# The image's
# package must be of this version (checked at the end).
HDP=$(readlink -f "$SDK/feeds/packages/net/https-dns-proxy")
HDPV=$(sed -n 's/^PKG_VERSION:=//p' "$HDP/Makefile")-r$(sed -n 's/^PKG_RELEASE:=//p' "$HDP/Makefile")
mkdir -p "$FILES/etc/init.d"
awk -v v="$HDPV" '
	/^readonly PKG_VERSION=/ { print "readonly PKG_VERSION=\047" v "\047"; next }
	/^\tprocd_open_instance$/ {
		print "\tlocal np_run= np_h3; config_get np_h3 \"$cfg\" force_http3 \"$global_force_http3\""
		print "\t[ -r /usr/lib/neophoenix/doh.sh ] && . /usr/lib/neophoenix/doh.sh && np_doh \"$url\" \"$force_ip_family\" \"$np_h3\" \"${listen_port:-$port}\""
	}
	/^\tprocd_set_param command \$PROG \$PROG_param$/ { sub(/\$PROG/, "$np_run $PROG") }
	{ print }
	/^start_service\(\) \{$/ { print "\t[ \"$(uci -q get cortex.doh.enabled)\" != 0 ] && { [ \"$(uci -q get cortex.doh.proto)\" != dot ] || [ -n \"$NP_DOH\" ]; } || return 0" }
	/^\tprocd_set_param command \$np_run \$PROG \$PROG_param$/ {
		print "\tcase \" $PROG_param \" in *\" -q \"*) procd_set_param env LD_LIBRARY_PATH=/usr/lib/neophoenix/h3 ;; esac"
	}
	/^\tconfig_get force_ip_family +"\$cfg"/ {
		print "\tip rule show 2>/dev/null | grep -qE \"^99[12]:\" && force_ip_family=ipv4"
	}' "$HDP/files/etc/init.d/https-dns-proxy" > "$FILES/etc/init.d/https-dns-proxy"
chmod 755 "$FILES/etc/init.d/https-dns-proxy"
[ "$(grep -c 'neophoenix/h3' "$FILES/etc/init.d/https-dns-proxy")$(grep -c 'force_ip_family=ipv4$' "$FILES/etc/init.d/https-dns-proxy")$(grep -c 'NP_DOH' "$FILES/etc/init.d/https-dns-proxy")$(grep -c 'np_doh "' "$FILES/etc/init.d/https-dns-proxy")$(grep -c 'command $np_run' "$FILES/etc/init.d/https-dns-proxy")" = 11111 ] || { echo "https-dns-proxy's init script has changed: no place for our lines"; exit 1; }
sh -n "$FILES/etc/init.d/https-dns-proxy"

log "Image Builder $VER"
N=$(pick 'openwrt-imagebuilder-[^ ]*\.tar\.zst')
IB=$(fetch "$BASE/$N")
if [ "$DEVICE" = slate7pro ]; then
	# The Image Builder of 25.12 has no Slate 7 Pro: add its profile (as
	# OpenWrt main defines it, without the touch panel's packages, which need
	# main's kernel) and its device tree, compiled from devices/slate7pro/dts
	# with the SDK's kernel headers. Every step runs again on a cached tree.
	log "Slate 7 Pro profile"
	KD=$(ls -d "$IB"/build_dir/target-*/linux-mediatek_filogic | head -n 1)
	LX=$(ls -d "$SDK"/build_dir/target-*/linux-mediatek_filogic/linux-6.12* | head -n 1)
	[ -d "$KD" ] && [ -d "$LX/include/dt-bindings" ] || { echo "no kernel dir in the Image Builder ($KD) or SDK ($LX)"; exit 1; }
	DTC=$LX/scripts/dtc/dtc; [ -x "$DTC" ] || DTC=$(command -v dtc) || { echo "no dtc"; exit 1; }
	DT=$TOP/devices/slate7pro/dts
	cpp -nostdinc -x assembler-with-cpp -undef -D__DTS__ -I"$DT" -I"$LX/include" \
		-I"$LX/scripts/dtc/include-prefixes" -o "$WORK/be10000.dts" "$DT/mt7987a-glinet-gl-be10000.dts"
	"$DTC" -q -O dtb -I dts -i "$DT" --pad 4096 -o "$KD/image-mt7987a-glinet-gl-be10000.dtb" "$WORK/be10000.dts"
	ls -l "$KD/image-mt7987a-glinet-gl-be10000.dtb"
	# the profile list: a copy of the Beryl 7's entry
	TI=$IB/.targetinfo
	[ -f "$TI" ] && grep -q '^Target-Profile: DEVICE_glinet_gl-mt3600be$' "$TI" || { echo "no Beryl 7 profile in $TI"; exit 1; }
	if ! grep -q '^Target-Profile: DEVICE_glinet_gl-be10000$' "$TI"; then
		awk '{ print }
			/^Target-Profile: DEVICE_glinet_gl-mt3600be$/ { b = 1 }
			b { c = c $0 "\n" }
			b && /^@@$/ { b = 0
				gsub(/glinet_gl-mt3600be/, "glinet_gl-be10000", c); gsub(/glinet,gl-mt3600be/, "glinet,gl-be10000", c)
				gsub(/GL-MT3600BE/, "GL-BE10000", c); gsub(/kmod-mt7990-firmware/, "kmod-mt7996-233-firmware", c)
				printf "%s", c }' "$TI" > "$TI.new" && mv "$TI.new" "$TI"
		rm -f "$IB/.profiles.mk"
	fi
	sed -n '/^Target-Profile: DEVICE_glinet_gl-be10000$/,/^@@$/p' "$TI"
	MK=$IB/target/linux/mediatek/image/filogic.mk
	grep -q '^define Device/glinet_gl-be10000$' "$MK" || cat >> "$MK" <<'EOF'

# NeoPhoenix: the Slate 7 Pro of OpenWrt main (00f7f33), without the panel
define Device/glinet_gl-be10000
  DEVICE_VENDOR := GL.iNet
  DEVICE_MODEL := GL-BE10000
  DEVICE_DTS := mt7987a-glinet-gl-be10000
  DEVICE_DTS_DIR := ../dts
  DEVICE_DTC_FLAGS := --pad 4096
  DEVICE_DTS_LOADADDR := 0x4ff00000
  DEVICE_PACKAGES := mt7987-2p5g-phy-firmware kmod-mt7996-233-firmware kmod-hwmon-pwmfan kmod-usb3
  UBINIZE_OPTS := -E 5
  BLOCKSIZE := 256k
  PAGESIZE := 4096
  IMAGE_SIZE := 482304k
  IMAGE/sysupgrade.bin := sysupgrade-tar | append-metadata
endef
TARGET_DEVICES += glinet_gl-be10000
EOF
fi
rm -f "$IB"/packages/*.apk
cp "$OUT"/packages/*.apk "$IB/packages/"
cd "$IB"
# services that start only when their page turns them on (neophoenix-tools);
# the stock lighttpd never (WebDAV runs its own on port 8080, uhttpd has 80);
# Encrypted DNS only when turned on (cortex-doh starts it then)
DISABLED="lighttpd mwan3 ksmbd minidlna neophoenix-webdav https-dns-proxy stubby"
make image PROFILE="$PROFILE" PACKAGES="${IMAGE_PACKAGES[*]}" FILES="$FILES" \
	DISABLED_SERVICES="$DISABLED" \
	EXTRA_IMAGE_NAME=neophoenix BIN_DIR="$OUT/image" 2>&1 | tee "$WORK/image.log" | tail -n 40

IMG=$(ls "$OUT"/image/*"$PROFILE"*squashfs-sysupgrade.bin)
cp "$IMG" "$OUT/$IMGNAME"
(cd "$OUT" && sha256sum "$IMGNAME" > SHA256SUMS)
echo "$RELEASE" > "$OUT/RELEASE"
echo "${OWRT}" > "$OUT/OPENWRT"
cp "$OUT"/image/*.manifest "$OUT/" 2>/dev/null || true
log "done: $(basename "$IMG")"
ls -l "$OUT"
du -sh "$WORK"/*/ 2>/dev/null || true

# the kernel must have the fix for CVE-2026-139281 (IPv6 fragments past the
# firewall; 6.12.119). A release without it builds only when asked for by name.
KV=$(sed -n 's/^kernel - \([0-9.]*\).*/\1/p' "$OUT"/*.manifest | head -n 1)
echo "kernel $KV"
case $VER in 25.12.[0-6]) ;; *)
	[ -n "$KV" ] && [ "$(printf '%s\n' 6.12.119 "$KV" | sort -V | head -n 1)" = 6.12.119 ] || {
		echo "kernel ${KV:-unknown} is older than 6.12.119: CVE-2026-139281 is not fixed"; exit 1; } ;;
esac
# our regulatory database (India: DFS-ETSI, so DFS channels work)
grep -q "^wireless-regdb - .*-r100" "$OUT"/*.manifest || {
	echo "the image does not have our wireless-regdb:"; grep '^wireless-regdb' "$OUT"/*.manifest; exit 1; }
# our web server TLS and web terminal (a certificate per name, /etc/ssl/sni),
# OpenVPN and the traffic monitor
for p in libustream-mbedtls20201210 ttyd openvpn-openssl nlbwmon; do
	grep -q "^$p - .*-r1[0-9][0-9]" "$OUT"/*.manifest || {
		echo "the image does not have our $p:"; grep "^$p " "$OUT"/*.manifest; exit 1; }
done
# our init script of https-dns-proxy (HTTP/3) is of the version in the image
grep -qxF "https-dns-proxy - $HDPV" "$OUT"/*.manifest || {
	echo "https-dns-proxy is not $HDPV (the SDK's feed is older or newer):"; grep '^https-dns-proxy' "$OUT"/*.manifest; exit 1; }
grep -q '^neophoenix-h3 - ' "$OUT"/*.manifest || { echo "the image has no neophoenix-h3 (DNS over HTTP/3)"; exit 1; }
# collectd: ours (packages/collectd, for when the feed has none) or the feed's,
# which is taken when it is newer (5.12.3 since 2026-12-19); the plugins of the
# statistics pages must be of the same version
cv=$(sed -n 's/^collectd - //p' "$OUT"/*.manifest | head -n 1)
[ -n "$cv" ] || { echo "the image has no collectd"; exit 1; }
echo "collectd $cv"
for p in conntrack cpu interface iwinfo load memory network rrdtool; do
	grep -qxF "collectd-mod-$p - $cv" "$OUT"/*.manifest || {
		echo "collectd is $cv, but:"; grep "^collectd-mod-$p " "$OUT"/*.manifest || echo "no collectd-mod-$p"; exit 1; }
done
# the newest Wi-Fi driver, on the snapshot and in a backport build
if [ "$WIFI" = backport ]; then
	grep -q "^kmod-mac80211 - .*.7.2-" "$OUT"/*.manifest || {
		echo "the image does not have OpenWrt main's mac80211:"; grep '^kmod-mac80211' "$OUT"/*.manifest; exit 1; }
fi
if [ "$WIFI" = snapshot ] || [ "$WIFI" = backport ]; then
	# the version our mt76 Makefile pins (date~short hash-release), never a fixed one
	MK=$TOP/packages-snapshot/mt76/Makefile
	mtv="$(sed -n 's/^PKG_SOURCE_DATE:=//p' $MK | tr - .)~$(sed -n 's/^PKG_SOURCE_VERSION:=//p' $MK | cut -c1-8)-r$(sed -n 's/^PKG_RELEASE:=//p' $MK)"
	# a kmod's version starts with the kernel's (6.12.112.2026.12.09~…): the end must match
	grep -h '^kmod-mt7996e - ' "$OUT"/*.manifest | awk -v v="$mtv" '{ if (substr($3, length($3) - length(v) + 1) == v) f = 1 } END { exit !f }' || {
		echo "expected kmod-mt7996e $mtv"
		echo "the image does not have our mt76:"; grep '^kmod-mt7996e' "$OUT"/*.manifest; exit 1; }
fi
# the Slate 7 Pro's Wi-Fi firmware (MT7995, 2+3+3 antennas) and its device tree
if [ "$DEVICE" = slate7pro ]; then
	grep -q '^kmod-mt7996-233-firmware - ' "$OUT"/*.manifest || {
		echo "the Slate 7 Pro image has no kmod-mt7996-233-firmware"; exit 1; }
fi
