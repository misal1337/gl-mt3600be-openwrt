#!/bin/sh
# Host test for the custom-logo SVG filter (rpcd plugin cortex.brand).
# Uses the OpenWrt host ucode unless UCODE is set.
set -e
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$(dirname "$here")")
top=$(cd "$pkg/../.." && pwd)
UCODE=${UCODE:-$top/openwrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode)

exec "$UCODE" -S "$here/test.uc" "$pkg/root/usr/share/rpcd/ucode/cortex-brand.uc"
