#!/bin/bash
# Syntax check before building: every ucode script (.uc) and template (.ut)
# with the real ucode compiler, every LuCI JavaScript file with node. A
# broken template only shows on the router ("Error loading theme"), so it
# must fail the build instead. Module imports that are only on the router
# ("Unable to resolve ...") are not errors here.
set -uo pipefail
TOP=$(cd "$(dirname "$0")/.." && pwd)
WORK=${WORK:-$TOP/work}
mkdir -p "$WORK"
bad=0

UCODE_REV=${UCODE_REV:-b885dd0fe1e974551fb1233ca5f3aa74d80b74d9}
UC=$WORK/ucode-host/build/ucode
if [ ! -x "$UC" ] || [ "$(cat "$WORK/ucode-host/.rev" 2>/dev/null)" != "$UCODE_REV" ]; then
	rm -rf "$WORK/ucode-host"
	# the same ucode as OpenWrt 25.12.6 (ucode 2026.07.09~b885dd0f): newer
	# releases accept syntax the router rejects
	git init -q "$WORK/ucode-host" && git -C "$WORK/ucode-host" fetch -q --depth 1 https://github.com/jow-/ucode.git "$UCODE_REV" &&
	git -C "$WORK/ucode-host" checkout -q FETCH_HEAD &&
	cmake -S "$WORK/ucode-host" -B "$WORK/ucode-host/build" -DCMAKE_BUILD_TYPE=Release -DCOMPILE_SUPPORT=ON \
		-DFS_SUPPORT=ON -DMATH_SUPPORT=ON -DUBUS_SUPPORT=OFF -DUCI_SUPPORT=OFF -DULOOP_SUPPORT=OFF \
		-DRTNL_SUPPORT=OFF -DNL80211_SUPPORT=OFF -DRESOLV_SUPPORT=OFF -DSOCKET_SUPPORT=OFF -DZLIB_SUPPORT=OFF \
		-DDIGEST_SUPPORT=OFF -DDEBUG_SUPPORT=OFF -DLOG_SUPPORT=OFF -DIO_SUPPORT=OFF -DSTRUCT_SUPPORT=OFF >/dev/null &&
	make -s -C "$WORK/ucode-host/build" -j"$(nproc)" >/dev/null 2>&1 || { echo "lint: could not build ucode"; exit 1; }
	echo "$UCODE_REV" > "$WORK/ucode-host/.rev"
fi

ucheck() { # file, extra flags
	local out stub="$WORK/lint.stub"
	# 1. as it is (finds a misplaced import); a module that is only on the
	#    router stops the compiler there, which is fine for this pass
	if ! out=$("$UC" $2 -c -o /dev/null "$1" 2>&1); then
		if ! echo "$out" | grep -q -E "Unable to resolve path for module|Exports may only appear at top level of a module"; then
			echo "== $1"; echo "$out" | head -n 12; return 1
		fi
	fi
	# 2. imports replaced by declarations: checks the rest of the file
	node "$TOP/ci/ucstub.js" "$1" "$stub"
	if ! out=$("$UC" $2 -c -o /dev/null "$stub" 2>&1); then
		echo "== $1 (imports stubbed)"; echo "$out" | head -n 12; return 1
	fi
	return 0
}

# the checker itself must work: a good template compiles, a broken one does not
printf '{%% import { readfile } from "fs"; %%}{%% if (1): %%}x{%% endif %%}\n' > "$WORK/ok.ut"
printf '{%% if (1): %%}{%% import { readfile } from "fs"; %%}{%% endif %%}\n' > "$WORK/bad.ut"
ucheck "$WORK/ok.ut" -T >/dev/null || { echo "lint: ucode check does not work"; ucheck "$WORK/ok.ut" -T; exit 1; }
ucheck "$WORK/bad.ut" -T >/dev/null 2>&1 && { echo "lint: ucode check misses a misplaced import"; exit 1; }

while IFS= read -r f; do ucheck "$f" -T || bad=1; done < <(find "$TOP/packages" "$TOP/files" -name '*.ut' -not -path '*/tests/*')
while IFS= read -r f; do
	# executable scripts start with a shebang ucode skips; libraries do not have one
	ucheck "$f" "" || bad=1
done < <(find "$TOP/packages" "$TOP/files" -name '*.uc' -not -path '*/tests/*')
# ucode scripts without the .uc extension (#!/usr/bin/ucode)
while IFS= read -r f; do
	head -n 1 "$f" | grep -q '^#!/usr/bin/ucode' && { ucheck "$f" "" || bad=1; }
done < <(find "$TOP/packages" "$TOP/files" -type f -path '*/usr/*' ! -name '*.uc' ! -name '*.ut' -not -path '*/tests/*' -not -path '*/htdocs/*')

# a name used before its top-level declaration compiles, then fails on the
# router ("access to undeclared variable"): cortex-isp in the first 1.9 build
UCF=()
while IFS= read -r f; do UCF+=("$f"); done < <(find "$TOP/packages" "$TOP/files" -name '*.uc' -not -path '*/tests/*')
while IFS= read -r f; do
	head -n 1 "$f" | grep -q '^#!/usr/bin/ucode' && UCF+=("$f")
done < <(find "$TOP/packages" "$TOP/files" -type f -path '*/usr/*' ! -name '*.uc' ! -name '*.ut' -not -path '*/tests/*' -not -path '*/htdocs/*')
printf 'function a() { return b(); }\nfunction b() { return 1; }\n' > "$WORK/order-bad.uc"
node "$TOP/ci/ucorder.js" "$WORK/order-bad.uc" >/dev/null && { echo "lint: order check misses a late declaration"; exit 1; }
node "$TOP/ci/ucorder.js" "${UCF[@]}" || bad=1
# an exported function must end with "};": the x86 25.12.6 ucode refuses the
# module without it, although the compiler above and the Beryl's ucode pass
# it (cortex.speedtest in the first dev-1.10 overlay smoke test)
for f in "${UCF[@]}"; do
	awk -v F="$f" '/^export function /{e=1; next} /^(function|const|let|export) /{e=0} e && /^}[ \t]*$/{print "== " F ":" NR ": exported function ends with } (needs };)"; x=1; e=0} e && /^};/{e=0} END{exit x}' "$f" || bad=1
done

# LuCI views are function bodies (they "return" at top level): compile as one
while IFS= read -r f; do
	node -e '
		const s = require("fs").readFileSync(process.argv[1], "utf8");
		try { new (Object.getPrototypeOf(async function () {}).constructor)(s); }
		catch (e) { console.log("== " + process.argv[1] + "\n" + e.message); process.exit(1); }' "$f" || bad=1
done < <(find "$TOP/packages" -path '*/htdocs/*' -name '*.js' -not -path '*/tests/*')

# the Dynamic DNS form: what is typed, as ddns-scripts needs it
# in ucode \s, \d and \w inside [ ] are a backslash and the letter: every e-mail
# address with an s was refused ([[:space:]], [0-9] and so on work)
git -C "$TOP" grep -nE '\[[^]/]*\\[sSdDwW][^]]*\]' -- '*.uc' $(git -C "$TOP" grep -lE '^#!.*ucode' -- packages files) && { echo "== a class like \\s inside [ ]"; bad=1; }
# made on Windows, a new script has no executable bit, and would not run
git -C "$TOP" ls-files -s -- 'packages/*/root/etc/init.d/*' 'packages/*/root/usr/sbin/*' | grep -v '^100755' && { echo "== not executable (git update-index --chmod=+x)"; bad=1; }
timeout 60 sh "$TOP/ci/roam-test.sh" || { echo "== the repeater's roaming"; bad=1; }
timeout 60 sh "$TOP/packages/luci-app-cortex/tests/keep/keep.sh" || { echo "== the traffic history over a reboot"; bad=1; }
node "$TOP/ci/apps-test.js" || { echo "== the app counter"; bad=1; }
node "$TOP/ci/geo-test.js" || { echo "== the country lookup"; bad=1; }
node "$TOP/ci/ddns-form-test.js" || { echo "== the Dynamic DNS form"; bad=1; }
node "$TOP/ci/repeater-page-test.js" || { echo "== the Repeater page"; bad=1; }
node "$TOP/ci/dash-nowan-test.js" "$TOP/packages/luci-app-cortex/htdocs/luci-static/resources/view/cortex/dashboard.js" || { echo "== the Dashboard with no connection"; bad=1; }
node "$TOP/ci/dash-dns-test.js" "$TOP/packages/luci-app-cortex/htdocs/luci-static/resources" || { echo "== the Dashboard's DNS rows"; bad=1; }

# Internet connections: saving them, the WAN port as a LAN port and back
for t in run ports flint; do node "$TOP/packages/luci-app-cortex/tests/wan/$t.js" || { echo "== tests/wan/$t.js"; bad=1; }; done

# the updater's library tests (version compare, release parsing, gates):
# wrong version handling offered v0.3 over and over again
UP="$TOP/packages/cortex-update"
(cd "$UP/tests" && "$UC" -S -L "$UP/files/lib/*.uc" -L "$(dirname "$UC")/*.so" test.uc) || { echo "== cortex-update tests"; bad=1; }

[ $bad = 0 ] && echo "lint: ok" || { echo "lint: FAILED"; exit 1; }
