#!/bin/sh
# cortex-tailscale keep: a copy of Tailscale's login state outside the
# settings partition, so a factory reset or a flash without "Keep
# settings" brings the router back into the tailnet as the same device
# (same name and Tailscale IP, no new login link).
#
#   save      copy the state when it changed (the "keep" setting must be on)
#   erase     delete the copy
#   restore   at first boot: put the copy back when there is no state
#   status    print "saved <unix time>" or "none"
#
# Where: the 256 KiB "log" flash partition, GL.iNet's crash log area that
# OpenWrt does not use. The settings partition (UBI rootfs_data) takes all
# of the UBI space, and a factory reset or a sysupgrade only touches UBI,
# so this partition survives both; GL.iNet's U-Boot recovery page leaves it
# too (it writes the firmware only). The partition is read-only in the
# device tree: kmod-mtd-rw unlocks it only for the write, then it is
# locked again. Only a partition named "log" of exactly 256 KiB on a
# GL-MT3600BE is ever written.
#
# Layout: "NPKEEP1 <length> <sha256 of the tar> <sha256 of the state>\n", then a gzip tar of
# /etc/tailscale/tailscaled.state and /etc/config/cortex-tailscale
# (without the API token), the rest of the block erased (0xff).

PART=log
SIZE=262144
MAGIC=NPKEEP1
TMP=/tmp/cortex-tailscale-keep

log() { logger -t cortex-tailscale-keep "$*"; }

dev() {
	local m
	grep -q 'mt3600be' /tmp/sysinfo/board_name 2>/dev/null || return 1
	m=$(grep "\"$PART\"\$" /proc/mtd | cut -d: -f1)
	[ -n "$m" ] && [ "$(cat "/sys/class/mtd/$m/size" 2>/dev/null)" = "$SIZE" ] || return 1
	echo "$m"
}

# header of the saved copy: "<length> <sha256>", or nothing
header() {
	local m=$1 h
	# the line is about 143 bytes: 128 cut it, and every restore found a
	# "damaged" copy and every hourly check a "changed" login
	h=$(dd if="/dev/$m" bs=256 count=1 2>/dev/null | head -n1)
	case "$h" in "$MAGIC "*) echo "${h#"$MAGIC "}" ;; esac
}

# unlock, run, lock again (the module makes every partition writable while
# it is loaded, so it never stays loaded)
unlocked() {
	local rc
	# insmod: OpenWrt's modprobe drops the module option, so it always failed first
	insmod mtd-rw i_want_a_brick=1 2>/dev/null || {
		log "kmod-mtd-rw is missing"; return 1; }
	"$@"; rc=$?
	rmmod mtd-rw 2>/dev/null
	return $rc
}

payload() {
	rm -rf "$TMP"; mkdir -p "$TMP/etc/config" "$TMP/etc/tailscale" || return 1
	cp /etc/tailscale/tailscaled.state "$TMP/etc/tailscale/" || return 1
	cp /etc/config/cortex-tailscale "$TMP/etc/config/"
	# never the API token: it can change any device in the tailnet
	sed -i "/option api_key /d" "$TMP/etc/config/cortex-tailscale"
	tar -czf "$TMP.tgz" -C "$TMP" etc && rm -rf "$TMP"
}

do_save() {
	local m len sum ssum old
	[ "$(uci -q get cortex-tailscale.main.keep)" = 1 ] || return 0
	[ -s /etc/tailscale/tailscaled.state ] || return 0
	m=$(dev) || { log "no keep partition on this device"; return 1; }
	payload || return 1
	len=$(wc -c < "$TMP.tgz")
	[ "$len" -lt $((SIZE - 256)) ] || { log "state too large ($len bytes)"; rm -f "$TMP.tgz"; return 1; }
	sum=$(sha256sum "$TMP.tgz" | cut -d' ' -f1)
	ssum=$(sha256sum /etc/tailscale/tailscaled.state | cut -d' ' -f1)
	old=$(header "$m")
	# unchanged state: no write (the tar's time stamps differ every run)
	[ "${old##* }" = "$ssum" ] && { rm -f "$TMP.tgz"; return 0; }
	{ printf '%s %s %s %s\n' "$MAGIC" "$len" "$sum" "$ssum"; cat "$TMP.tgz"; } > "$TMP.img"
	rm -f "$TMP.tgz"
	unlocked mtd -q write "$TMP.img" "$PART" || { rm -f "$TMP.img"; log "writing the copy failed"; return 1; }
	rm -f "$TMP.img"
	date +%s > /etc/tailscale/.kept
	log "Tailscale login saved for factory resets and flashes"
}

do_erase() {
	local m
	m=$(dev) || return 0
	[ -n "$(header "$m")" ] || return 0
	unlocked mtd -q erase "$PART" || return 1
	rm -f /etc/tailscale/.kept
	log "saved Tailscale login erased"
}

do_restore() {
	local m h len sum
	[ -s /etc/tailscale/tailscaled.state ] && return 0
	m=$(dev) || return 0
	h=$(header "$m"); [ -n "$h" ] || return 0
	set -- $h
	len=$1; sum=$2
	case "$len" in ''|*[!0-9]*) return 1 ;; esac
	[ "$len" -gt 0 ] && [ "$len" -lt "$SIZE" ] || return 1
	# the data starts after the header line
	dd if="/dev/$m" bs=$SIZE count=1 2>/dev/null | tail -c +$(( ${#MAGIC} + ${#h} + 3 )) | head -c "$len" > "$TMP.tgz"
	[ "$(sha256sum "$TMP.tgz" | cut -d' ' -f1)" = "$sum" ] || { rm -f "$TMP.tgz"; log "saved copy is damaged; not restored"; return 1; }
	mkdir -p "$TMP" && tar -xzf "$TMP.tgz" -C "$TMP" && rm -f "$TMP.tgz" || return 1
	[ -s "$TMP/etc/tailscale/tailscaled.state" ] || return 1
	mkdir -p /etc/tailscale && chmod 700 /etc/tailscale
	cp "$TMP/etc/tailscale/tailscaled.state" /etc/tailscale/ && chmod 600 /etc/tailscale/tailscaled.state
	[ -s "$TMP/etc/config/cortex-tailscale" ] && cp "$TMP/etc/config/cortex-tailscale" /etc/config/cortex-tailscale
	rm -rf "$TMP"
	# the service reinstalls the program once online (installed=1)
	uci -q set cortex-tailscale.main.installed=1
	uci -q set cortex-tailscale.main.enabled=1
	uci -q set cortex-tailscale.main.keep=1
	uci -q commit cortex-tailscale
	log "Tailscale login restored from the saved copy"
}

case "$1" in
	save) do_save ;;
	erase) do_erase ;;
	restore) do_restore ;;
	status)
		m=$(dev) || { echo unsupported; exit 0; }
		[ -n "$(header "$m")" ] && echo "saved $(cat /etc/tailscale/.kept 2>/dev/null)" || echo none ;;
	*) echo "usage: $0 save|erase|restore|status" >&2; exit 2 ;;
esac
