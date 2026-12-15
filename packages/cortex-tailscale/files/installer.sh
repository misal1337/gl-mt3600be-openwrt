#!/bin/sh
# cortex-tailscale installer: the official static arm64 build from
# pkgs.tailscale.com (checked against its published SHA-256).
#
#   install [--background] [--reason=reinstall] [--version=X]   install or update to the latest
#   remove                                  stop, delete binaries (state kept)
#   check                                   print "installed latest" versions
#
# Progress for the web page: /var/run/cortex-tailscale.job (state=...,
# message=...) and the log /var/run/cortex-tailscale.log.
# "tailscale update" works too: Tailscale is not an apk package here, so
# its updater uses the same tarball and restarts /etc/init.d/tailscale.

JOB=/var/run/cortex-tailscale.job
LOG=/var/run/cortex-tailscale.log
LOCK=/var/run/cortex-tailscale.lock
FEED=https://pkgs.tailscale.com/stable
WORK=/root/.cache/cortex-tailscale

state() { printf 'state=%s\nmessage=%s\ntime=%s\n' "$1" "$2" "$(date +%s)" > "$JOB"; echo "$(date '+%F %T') $1: $2" >> "$LOG"; }
arch() {
	case "$(uname -m)" in
		aarch64) echo arm64 ;; armv7*|armv8l) echo arm ;; x86_64) echo amd64 ;;
		mips) echo mips ;; mipsel) echo mipsle ;; *) uname -m ;;
	esac
}
installed() { [ -x /usr/sbin/tailscale ] && /usr/sbin/tailscale version 2>/dev/null | head -n1; }
latest() {
	curl -fsS --max-time 30 "$FEED/?mode=json" 2>/dev/null |
		jsonfilter -e '@.TarballsVersion' 2>/dev/null
}

do_install() {
	local ver="$1" a tgz dir free need
	a=$(arch)
	state running "Looking up the latest Tailscale release"
	[ -n "$ver" ] || ver=$(latest)
	[ -n "$ver" ] || { state failed "Cannot reach pkgs.tailscale.com. Check the Internet connection."; return 1; }
	tgz="tailscale_${ver}_${a}.tgz"

	if [ "$(installed)" = "$ver" ] && [ -x /usr/sbin/tailscaled ]; then
		state done "Tailscale $ver is already installed."
		uci -q set cortex-tailscale.main.installed=1; uci -q commit cortex-tailscale
		return 0
	fi

	free=$(df -k /usr/sbin | awk 'NR==2 {print $4}')
	need=120000
	[ "${free:-0}" -ge "$need" ] || { state failed "Not enough free flash space (${free} KB free, about ${need} KB needed)."; return 1; }

	rm -rf "$WORK"; mkdir -p "$WORK"
	state running "Downloading Tailscale $ver"
	curl -fsSL --max-time 600 -o "$WORK/$tgz" "$FEED/$tgz" &&
		curl -fsSL --max-time 30 -o "$WORK/$tgz.sha256" "$FEED/$tgz.sha256" || {
		rm -rf "$WORK"; state failed "Download of $tgz failed."; return 1; }

	state running "Checking the download"
	[ "$(sha256sum "$WORK/$tgz" | cut -d' ' -f1)" = "$(tr -d ' \n' < "$WORK/$tgz.sha256" | cut -c1-64)" ] || {
		rm -rf "$WORK"; state failed "The download does not match its published SHA-256."; return 1; }

	state running "Unpacking"
	tar -xzf "$WORK/$tgz" -C "$WORK" || { rm -rf "$WORK"; state failed "Unpacking failed."; return 1; }
	dir="$WORK/tailscale_${ver}_${a}"
	[ -x "$dir/tailscale" ] && [ -x "$dir/tailscaled" ] || { rm -rf "$WORK"; state failed "The archive has no tailscale binaries."; return 1; }
	"$dir/tailscale" version >/dev/null 2>&1 || { rm -rf "$WORK"; state failed "The new binary does not run on this router."; return 1; }

	state running "Installing Tailscale $ver"
	cp "$dir/tailscale" /usr/sbin/tailscale.new && cp "$dir/tailscaled" /usr/sbin/tailscaled.new &&
		chmod 755 /usr/sbin/tailscale.new /usr/sbin/tailscaled.new || {
		rm -f /usr/sbin/tailscale.new /usr/sbin/tailscaled.new; rm -rf "$WORK"; state failed "Could not write to /usr/sbin."; return 1; }
	rm -rf "$WORK"
	mv -f /usr/sbin/tailscale.new /usr/sbin/tailscale
	mv -f /usr/sbin/tailscaled.new /usr/sbin/tailscaled
	# where tailscaled looks for the CLI when the admin console asks for an update
	ln -sf /usr/sbin/tailscale /usr/bin/tailscale

	uci -q set cortex-tailscale.main.installed=1; uci -q commit cortex-tailscale
	/etc/init.d/tailscale enable
	/etc/init.d/tailscale restart
	state done "Tailscale $ver is installed."
}

do_remove() {
	state running "Removing Tailscale"
	/usr/sbin/tailscale down >/dev/null 2>&1
	/etc/init.d/tailscale stop
	rm -f /usr/sbin/tailscale /usr/sbin/tailscaled /usr/bin/tailscale
	uci -q set cortex-tailscale.main.installed=0; uci -q commit cortex-tailscale
	state done "Tailscale was removed. Its login is kept in /etc/tailscale; delete that folder to forget this router's identity."
}

bg=0 re=0 ver= cmd=$1; shift
for a; do case "$a" in --background) bg=1 ;; --reason=reinstall) re=1 ;; --version=*) ver=${a#--version=} ;; esac; done

case "$cmd" in
	check) echo "$(installed) $(latest)" ; exit 0 ;;
	install|remove) ;;
	*) echo "usage: $0 install [--background] [--version=X] | remove | check" >&2; exit 2 ;;
esac

if [ "$bg" = 1 ] && [ "$re" = 1 ]; then
	# after a firmware upgrade: until it is back. One try was not enough: the
	# Internet answers, then the firewall and Multi-WAN start and the next
	# request fails; a travel router can be without Internet for hours. Every
	# 20 s at first, every 5 minutes after 10 minutes; ends once installed,
	# removed or turned off. One such loop at a time.
	( exec 8>"$LOCK.re"; flock -n 8 || exit 0
	  n=0
	  while [ ! -x /usr/sbin/tailscaled ] && [ "$(uci -q get cortex-tailscale.main.installed)" = 1 ] && [ "$(uci -q get cortex-tailscale.main.enabled)" != 0 ]; do
		curl -fsS --max-time 10 -o /dev/null "$FEED/" 2>/dev/null && "$0" install ${ver:+--version=$ver} 8>&- && break
		n=$((n+1))
		# a download that failed half way costs mobile data: not again at once
		if [ $n -lt 30 ] && ! grep -qE '^message=(Download|The |Unpack|Not enough|Could not)' "$JOB" 2>/dev/null; then sleep 20; else sleep 300; fi
	  done ) </dev/null >/dev/null 2>&1 &
	exit 0
fi

if [ "$bg" = 1 ]; then
	# wait for the Internet (up to 10 min)
	( n=0; while [ $n -lt 60 ] && ! curl -fsS --max-time 10 -o /dev/null "$FEED/" 2>/dev/null; do n=$((n+1)); sleep 10; done
	  exec "$0" "$cmd" ${ver:+--version=$ver} ) </dev/null >/dev/null 2>&1 &
	exit 0
fi

exec 9>"$LOCK"
flock -n 9 || { echo "another Tailscale job is running" >&2; exit 1; }
case "$cmd" in install) do_install "$ver" ;; remove) do_remove ;; esac
