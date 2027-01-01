#!/bin/sh
# The traffic history (Bandwidth Monitor, usage per device) over a reboot and a
# firmware update. nlbwmon works in RAM (/var/lib/nlbwmon) and writes there as
# often as it likes; this copies its files to the flash only every 6 hours, at
# a reboot and before a firmware update, and only those that changed.
#   nlbwmon-keep restore   before nlbwmon starts: the saved files back to RAM
#   nlbwmon-keep save      the files in RAM to the flash
#   nlbwmon-keep run       saves every 6 hours (the service)
# A database directory of your own outside /tmp is left alone.

KEEP="${NP_KEEP:-/etc/nlbwmon}"
RAM="${NP_RAM:-$(uci -q get nlbwmon.@nlbwmon[0].database_directory)}"
RAM="${RAM:-/var/lib/nlbwmon}"
NLBW="${NP_NLBW:-/usr/sbin/nlbw}"
EVERY=21600
MINFREE=4096   # KB that stay free on the flash

mkdir -p "$RAM"
case "$(readlink -f "$RAM")/" in /tmp/*) ;; *) exit 0 ;; esac

# a whole file, not one cut short
good() {
	[ -s "$1" ] || return 1
	case "$1" in *.gz|*.gz.new) gzip -dc < "$1" >/dev/null 2>&1 ;; esac
}

restore() {
	local f n
	rm -f "$KEEP"/*.new
	for f in "$KEEP"/[0-9]*.db "$KEEP"/[0-9]*.db.gz; do
		n="${f##*/}"
		[ -e "$f" ] && [ ! -e "$RAM/$n" ] || continue
		good "$f" || { logger -t nlbwmon-keep "$n is damaged, not used"; continue; }
		cp -p "$f" "$RAM/$n.new" && mv "$RAM/$n.new" "$RAM/$n"
	done
}

save() {
	local f n pid i=0 free gen k=0
	# nlbwmon writes its counts to RAM; it may not answer: 8 seconds at most
	"$NLBW" -c commit >/dev/null 2>&1 & pid=$!
	while kill -0 $pid 2>/dev/null && [ $i -lt 8 ]; do sleep 1; i=$((i + 1)); done
	kill $pid 2>/dev/null
	mkdir -p "$KEEP"
	for f in "$RAM"/[0-9]*.db "$RAM"/[0-9]*.db.gz; do
		n="${f##*/}"
		good "$f" && ! cmp -s "$f" "$KEEP/$n" || continue
		free=$(df -k "$KEEP" | awk 'END { print $(NF - 2) }')
		[ "${free:-0}" -gt $((MINFREE + $(wc -c < "$f") / 1024)) ] || {
			logger -t nlbwmon-keep "not enough free storage, $n is not saved"; continue; }
		# the old file stays until the new one is completely on the flash
		cp "$f" "$KEEP/$n.new" && good "$KEEP/$n.new" && sync && mv "$KEEP/$n.new" "$KEEP/$n" || rm -f "$KEEP/$n.new"
	done
	# as many periods as nlbwmon itself keeps, and the current one
	gen=$(uci -q get nlbwmon.@nlbwmon[0].database_generations); gen="${gen:-10}"
	[ "$gen" -gt 0 ] 2>/dev/null || return 0
	for f in $(ls "$KEEP" | grep -E '^[0-9]{8}\.db(\.gz)?$' | sort -r); do
		k=$((k + 1)); [ $k -gt $((gen + 1)) ] && rm -f "$KEEP/$f"
	done
	return 0
}

case "$1" in
	restore) restore ;;
	save) save ;;
	run) while sleep $EVERY; do save; done ;;
	*) echo "usage: nlbwmon-keep restore|save|run" >&2; exit 1 ;;
esac
