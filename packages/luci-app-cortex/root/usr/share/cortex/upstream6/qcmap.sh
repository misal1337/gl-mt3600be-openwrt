# Run on a Quectel QCMAP modem (sh -s -- <action> <id> <mac> <addresses...>)
# by /usr/libexec/cortex-upstream6 on a NeoPhoenix router. Prints one
# "key=value" result per line. For install, np-v6allow-qcmap was copied to
# /tmp/np-v6allow-qcmap first.
#
# Files: /usrdata/np-v6allow/ (kept over restarts; the modem's /etc is a
# bind mount from /usrdata that comes up after systemd reads its units, so
# the unit goes to /lib/systemd/system, which a modem firmware flash
# replaces: Set Up again after one).
ACT=$1 ID=$2 MAC=$3
DIR=/usrdata/np-v6allow
BIN=$DIR/np-v6allow-qcmap
CONF=$DIR/np-v6allow.conf
UNIT=/lib/systemd/system/np-v6allow.service
WANTS=/lib/systemd/system/multi-user.target.wants/np-v6allow.service

command -v ip6tables >/dev/null 2>&1 || { echo "kind=other"; exit 0; }
echo "kind=qcmap"
echo "model=Quectel $(sed -n 's/^Project Name: *\([A-Za-z0-9]*\).*/\1/p' /etc/quectel-project-version 2>/dev/null | sed 's/GL$/-GL/' | head -n1)"
echo "zone=cellular (rmnet) to LAN (bridge0)"

# what is in force now: the live chain's addresses (not the remembered list)
allowed() { echo "allowed=$(ip6tables -w 5 -S NP_V6ALLOW 2>/dev/null | awk '$1 == "-A" { for (i = 1; i < NF; i++) if ($i == "-d") { sub(/\/128$/, "", $(i + 1)); print $(i + 1) } }' | tr '\n' ' ')"; }

# the saved setup is only half of it: is the service running and the
# chain first in FORWARD (QManager or QCMAP may have pushed it down)?
live() {
	if ! systemctl is-active -q np-v6allow.service 2>/dev/null; then
		echo "active=0"; echo "issue=the np-v6allow service is not running on the modem"
	elif [ "$(ip6tables -w 5 -S FORWARD 2>/dev/null | sed -n 2p)" != "-A FORWARD -i rmnet+ -o bridge0 -j NP_V6ALLOW" ]; then
		echo "active=0"; echo "issue=the rule is not first in the modem's IPv6 firewall"
	elif [ -z "$(ip6tables -w 5 -S NP_V6ALLOW 2>/dev/null | grep -- '-A ')" ]; then
		echo "active=0"; echo "issue=no address of this router is allowed yet"
	else
		echo "active=1"
	fi
}

case "$ACT" in
status)
	if [ -f "$CONF" ] && grep -q "^$ID " "$CONF"; then
		echo "installed=1"
		live
		allowed
	else
		echo "installed=0"
	fi
	;;
install)
	[ -s /tmp/np-v6allow-qcmap ] || { echo "error=the helper script did not arrive"; exit 0; }
	mkdir -p "$DIR"
	mv /tmp/np-v6allow-qcmap "$BIN" && chmod 755 "$BIN"
	touch "$CONF"
	sed -i "/^$ID /d" "$CONF"
	echo "$ID $MAC" >> "$CONF"
	# / can be mounted read-only on some firmware
	touch /lib/systemd/system/.np-w 2>/dev/null || mount -o remount,rw / 2>/dev/null
	rm -f /lib/systemd/system/.np-w
	cat > "$UNIT" <<EOF
[Unit]
Description=NeoPhoenix IPv6 allow (Internet IPv6 to NeoPhoenix routers on the LAN)
After=qmanager-firewall.service network.target

[Service]
Type=simple
ExecStart=$BIN watch
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
	[ -s "$UNIT" ] || { echo "error=could not write $UNIT (read-only system?)"; exit 0; }
	ln -sf "$UNIT" "$WANTS"
	rm -f /etc/systemd/system/np-v6allow.service /etc/systemd/system/multi-user.target.wants/np-v6allow.service 2>/dev/null
	systemctl daemon-reload
	systemctl restart np-v6allow.service
	# the first pass now, so the answer shows what is allowed
	"$BIN" once
	systemctl is-active -q np-v6allow.service || { echo "error=the np-v6allow service did not start"; exit 0; }
	echo "installed=1"
	live
	allowed
	;;
remove)
	[ -f "$CONF" ] && sed -i "/^$ID /d" "$CONF"
	if [ ! -s "$CONF" ]; then
		# the last one: the service, the chain and the files go
		systemctl stop np-v6allow.service 2>/dev/null
		[ -x "$BIN" ] && "$BIN" off
		rm -f "$WANTS" "$UNIT"
		systemctl daemon-reload
		rm -rf "$DIR"
	else
		# forget the remembered addresses, so this router's go at once
		rm -f /run/np-v6allow.seen
		"$BIN" once
	fi
	echo "installed=0"
	;;
esac
