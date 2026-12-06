#!/bin/sh
# Host-side unit tests: parsers (DHCP, DNS/mDNS, NetBIOS), OUI table and
# classifier. Uses the OpenWrt host ucode unless UCODE is set.
set -e
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$here")
top=$(cd "$pkg/../.." && pwd)
UCODE=${UCODE:-$top/openwrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode)

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# pack the vendored table the way the package build does
python3 "$pkg/tools/update-oui.py" --pack "$pkg/data/oui.tsv" -o "$tmp/oui.gz"
printf 'OUI pack: %s bytes\n' "$(wc -c < "$tmp/oui.gz")"

OUI_PACK="$tmp/oui.gz" "$UCODE" -S -L "$pkg/files/lib/*.uc" "$here/test.uc"
