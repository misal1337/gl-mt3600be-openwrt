#!/bin/bash
# Build the Beryl 7 firmware on Linux x86_64 (GitHub Actions):
#   1. OpenWrt SDK 25.12.6 (mediatek/filogic) compiles packages/* (Cortex UI,
#      Tailscale, AmneziaWG module + tools) against the release kernel;
#   2. the Image Builder 25.12.6 makes the sysupgrade image from the release
#      packages plus ours, with files/ on top.
# Output: out/ (sysupgrade .bin, its SHA-256, our .apk packages, manifest).
set -euo pipefail

VER=25.12.6
TARGET=mediatek/filogic
PROFILE=glinet_gl-mt3600be
BASE=https://downloads.openwrt.org/releases/$VER/targets/$TARGET
TOP=$(cd "$(dirname "$0")/.." && pwd)
WORK=${WORK:-$TOP/work}
OUT=$TOP/out
JOBS=$(nproc)

# our packages, in the order they are compiled
OURS=(mt76 wireless-regdb amneziawg-tools kmod-amneziawg cortex-amneziawg cortex-tailscale cortex-repeater
	luci-theme-cortex luci-app-cortex cortex-chanai cortex-clientid
	cortex-latency cortex-speedtest cortex-update)

# what goes into the image besides the device defaults
IMAGE_PACKAGES=(
	# web UI: LuCI (with the stock look for the LuCI button) and Cortex
	luci luci-ssl luci-theme-bootstrap luci-theme-cortex luci-app-cortex
	luci-mod-network luci-mod-status luci-mod-system luci-proto-ipv6 luci-proto-ppp
	rpcd-mod-ucode rpcd-mod-iwinfo rpcd-mod-file rpcd-mod-rrdns uhttpd-mod-ucode
	ucode-mod-html ucode-mod-log ucode-mod-math ucode-mod-socket ucode-mod-nl80211 ucode-mod-uloop
	cortex-chanai cortex-clientid cortex-latency cortex-speedtest kmod-cortex-speedtest cortex-update
	# Wi-Fi with WPA3 and 802.11r (replaces wpad-basic)
	-wpad-basic-mbedtls wpad-mbedtls
	# VPNs
	cortex-tailscale kmod-tun
	# hotel / café Wi-Fi as uplink, captive portal login on the clients
	cortex-repeater travelmate luci-app-travelmate
	cortex-amneziawg amneziawg-tools kmod-amneziawg
	wireguard-tools kmod-wireguard luci-proto-wireguard
	# features the Cortex pages use
	nlbwmon luci-app-nlbwmon sqm-scripts luci-app-sqm kmod-sched-cake
	collectd collectd-mod-cpu collectd-mod-interface collectd-mod-iwinfo collectd-mod-load
	collectd-mod-memory collectd-mod-network collectd-mod-rrdtool luci-app-statistics
	miniupnpd-nftables luci-app-upnp ddns-scripts ddns-scripts-services luci-app-ddns
	https-dns-proxy luci-app-https-dns-proxy adblock-fast luci-app-adblock-fast
	# web terminal (root login) and tools
	ttyd luci-app-ttyd curl ca-bundle jsonfilter ip-full ethtool resolveip
	luci-app-firewall luci-app-package-manager
)

log() { printf '\n=== %s\n' "$*"; }

fetch() { # url -> extracted dir name on stdout
	local url=$1 f
	f=$(basename "$url")
	# kept between CI runs (actions/cache of work/): unpack only once, so
	# what was compiled before stays and only changed packages rebuild
	if [ ! -d "$WORK/${f%.tar.zst}" ]; then
		curl -fsSL --retry 3 -o "$WORK/$f" "$url" >&2
		tar --zstd -xf "$WORK/$f" -C "$WORK"
		rm -f "$WORK/$f"
	fi
	echo "$WORK/${f%.tar.zst}"
}

mkdir -p "$WORK" "$OUT"
rm -rf "$OUT"/*

log "lint"
bash "$TOP/ci/lint.sh"

log "SDK $VER"
SDK=$(fetch "$BASE/$(curl -fsSL "$BASE/sha256sums" | grep -o 'openwrt-sdk-[^ ]*\.tar\.zst' | head -n1)")
cd "$SDK"
# feeds: fetched once per cache (the release feeds of 25.12)
[ -d feeds/packages ] || { ./scripts/feeds update -a >/dev/null && ./scripts/feeds install -a >/dev/null; }
rm -rf package/beryl7 && ln -s "$TOP/packages" package/beryl7
# our mt76 (newer) and wireless-regdb (India DFS) replace the SDK's own copies
find package -maxdepth 3 \( -name mt76 -o -name wireless-regdb \) ! -path "package/beryl7/*" -exec rm -rf {} + 2>/dev/null || true
# only what we compile: the SDK defaults to every package and every kernel
# module (ALL_KMODS repackages ~500 modules, about 8 minutes each time a
# kmod target pulls in the kernel package); the image takes the release
# packages from the feeds anyway
sed -i -e '/^CONFIG_ALL_KMODS=/d' -e '/^CONFIG_ALL_NONSHARED=/d' -e '/^CONFIG_ALL=/d' .config 2>/dev/null || true
printf '# CONFIG_ALL_KMODS is not set\n# CONFIG_ALL_NONSHARED is not set\n# CONFIG_ALL is not set\n' >> .config
make defconfig >/dev/null
grep -E '^CONFIG_ALL(_KMODS|_NONSHARED)?=y' .config && { echo "the SDK still builds every package"; exit 1; }
# all of ours in one parallel make: shared dependencies build once, and
# with the cache only what changed is compiled again
log "compile ${OURS[*]}"
targets=(); for p in "${OURS[@]}"; do targets+=("package/$p/compile"); done
# (no slow -j1 rerun on failure: V=s already logs every command; the log
# is uploaded by the workflow; "-k" lets the other packages finish, so
# they are cached even when one fails)
mkdir -p "$OUT"
if ! make -k -j"$JOBS" "${targets[@]}" V=s >"$WORK/build.log" 2>&1; then
	cp "$WORK/build.log" "$OUT/build.log"
	echo "packages that failed:"
	grep -E "ERROR: package/.* failed to build" "$WORK/build.log" | sort -u || true
	echo "first errors:"
	grep -n -E -B3 -A12 "(^|[^a-z_])(error|Error [0-9]+|ERROR):" "$WORK/build.log" | grep -v "recursive dependency" | head -n 120 || true
	echo "FAILED"; exit 1
fi

log "collect packages"
mkdir -p "$OUT/packages"
find bin -name '*.apk' \( -name 'cortex-*' -o -name 'luci-theme-cortex*' -o -name 'luci-app-cortex*' \
	-o -name 'kmod-cortex-speedtest*' -o -name 'kmod-amneziawg*' -o -name 'kmod-mt7*' -o -name 'kmod-mt76*' -o -name 'mt76*' -o -name 'amneziawg-tools*' -o -name 'wireless-regdb*' \) \
	-exec cp {} "$OUT/packages/" \;
ls -l "$OUT/packages"

log "release stamp"
RELEASE=${RELEASE:-${GITHUB_REF_NAME:-}}
case "$RELEASE" in v[0-9]*) ;; *) RELEASE=v$(date -u +%Y.%-m.%-d) ;; esac
FILES=$WORK/files
rm -rf "$FILES" && cp -r "$TOP/files" "$FILES"
mkdir -p "$FILES/etc"
printf 'RELEASE=%s\nFLAVOUR=release\nOPENWRT=%s\n' "$RELEASE" "$VER" > "$FILES/etc/cortex-release"

log "Image Builder $VER"
IB=$(fetch "$BASE/$(curl -fsSL "$BASE/sha256sums" | grep -o 'openwrt-imagebuilder-[^ ]*\.tar\.zst' | head -n1)")
rm -f "$IB"/packages/*.apk
cp "$OUT"/packages/*.apk "$IB/packages/"
cd "$IB"
make image PROFILE="$PROFILE" PACKAGES="${IMAGE_PACKAGES[*]}" FILES="$FILES" \
	EXTRA_IMAGE_NAME=cortex BIN_DIR="$OUT/image" 2>&1 | tee "$WORK/image.log" | tail -n 40

IMG=$(ls "$OUT"/image/*"$PROFILE"*squashfs-sysupgrade.bin)
# a fixed name: the in-UI updater (cortex-update) looks for it in releases
cp "$IMG" "$OUT/beryl7-cortex-sysupgrade.bin"
(cd "$OUT" && sha256sum beryl7-cortex-sysupgrade.bin > SHA256SUMS)
echo "$RELEASE" > "$OUT/RELEASE"
cp "$OUT"/image/*.manifest "$OUT/" 2>/dev/null || true
log "done: $(basename "$IMG")"
ls -l "$OUT"
du -sh "$WORK"/*/ 2>/dev/null || true

# the image must carry our mt76, not the release one
grep -q "^kmod-mt7996e - .*$(grep -m1 '^PKG_SOURCE_DATE:=' "$TOP/packages/mt76/Makefile" | cut -d= -f2 | tr - .)" "$OUT"/*.manifest || {
	echo "the image does not have the newer mt76:"; grep '^kmod-mt7996e' "$OUT"/*.manifest; exit 1; }
# and our regulatory database (India: DFS-ETSI, so DFS channels work)
grep -q "^wireless-regdb - .*-r100" "$OUT"/*.manifest || {
	echo "the image does not have our wireless-regdb:"; grep '^wireless-regdb' "$OUT"/*.manifest; exit 1; }
