#!/bin/sh
# Host tests for the Cortex setup wizard:
#   1. every Cortex LuCI module compiles as a Function body (gjs);
#   2. the wizard's logic on stubbed LuCI objects (gjs, smoke.js);
#   3. the rpcd plugin cortex.setup on a fixture tree (host ucode);
#   4. uci-defaults 82_luci-cortex-setup on fixture routers (fake uci).
# Uses the OpenWrt host ucode unless UCODE is set.
set -e
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$(dirname "$here")")
top=$(cd "$pkg/../.." && pwd)
# the OpenWrt tree: this checkout's, or the one of the checkout a git
# worktree lives in
wrt=$top/openwrt
d=$top
while [ ! -x "$wrt/staging_dir/hostpkg/bin/ucode" ] && [ "$d" != / ]; do
	d=$(dirname "$d")
	wrt=$d/openwrt
done
UCODE=${UCODE:-$wrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode || true)
SO="$wrt/staging_dir/hostpkg/lib/ucode"
LIBS="-L $here/stubs/*.uc"
[ -d "$SO" ] && LIBS="$LIBS -L $SO/*.so"
res=$pkg/htdocs/luci-static/resources

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if command -v gjs >/dev/null; then
	echo "== LuCI modules compile"
	gjs -m "$here/parse.js" "$res"/cortex/*.js "$res"/view/cortex/*.js "$res"/view/cortex/set/*.js > "$tmp/parse.out" || { grep -v '^ok ' "$tmp/parse.out"; exit 1; }
	echo "$(grep -c '^ok ' "$tmp/parse.out") modules ok"
	echo "== wizard smoke test (stubbed LuCI)"
	gjs -m "$here/smoke.js" "$res"
else
	echo "== gjs not found: JavaScript checks skipped"
fi

if [ -n "$UCODE" ]; then
	echo "== rpcd plugin cortex.setup"
	mkdir -p "$tmp/root"
	# -L takes the patterns itself: no shell globbing here
	(set -f; CORTEX_SETUP_ROOT=$tmp/root "$UCODE" -S $LIBS "$here/plugin.uc" "$pkg/root/usr/share/rpcd/ucode/cortex-setup.uc")
else
	echo "== no host ucode: plugin test skipped"
fi

echo "== uci-defaults 82_luci-cortex-setup"
sh -n "$pkg/root/etc/uci-defaults/82_luci-cortex-setup"
sh "$here/defaults.sh" "$pkg/root/etc/uci-defaults/82_luci-cortex-setup" "$here/fake-uci" "$tmp/defaults"

echo "all ok"
