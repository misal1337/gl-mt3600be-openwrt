# Mobile modem line (neophoenix-modem), on the test router (smoke.sh): modems of
# other makers, made up from their documented answers. Fake socat, mmcli, curl
# and ubus come first in PATH; /sys and /dev are small trees of our own.
which ucode >/dev/null 2>&1 || { echo SKIP; exit 0; }
T=/tmp/modemt; rm -rf $T; mkdir -p $T/bin
M=${M:-/usr/libexec/neophoenix-modem}
J() { jsonfilter -i $T/run/modem.json -e "$1" 2>/dev/null; }
ok() { [ "$2" = "$3" ] && echo "PASS $1" || echo "FAIL $1: got '$2', want '$3'"; }

cat > $T/bin/socat <<'S'
#!/bin/sh
# one command per call (neophoenix-modem): ATE0 gets OK, the next one the
# whole made-up answer, the rest nothing
c=$(cat | tr -d '\r')
for a; do case "$a" in *ttyUSB*) f=$(echo "$a" | sed 's/.*\(ttyUSB[0-9]*\).*/\1/'); [ -f $T/at.$f ] || continue
	case "$c" in ATE0) printf 'OK\r\n' ;; AT+CGMM) cat $T/at.$f ;; esac ;; esac; done
S
cat > $T/bin/curl <<'S'
#!/bin/sh
d=; p=; for a; do case "$p" in -d) d="$a";; esac; p="$a"; case "$a" in http*://*) u="$a";; esac; done
case "$u" in http://*) ;; *) [ -f $T/cert ] || exit 7;; esac
# only the router two hops away has a page
[ -f $T/far ] && { echo "$u" >> $T/farlog; case "$u" in *"//$(cat $T/far)/"*) ;; *) exit 7 ;; esac; }
# a QCMAP stick (VOS 5G): login.html, sign-in with the XXTEA of admin, then a token
if [ -f $T/qcmap ]; then
	case "$u" in
	*/login.html) echo '<script>$.ajax({url: "../cgi-bin/qcmap_auth"})</script>' ;;
	*/cgi-bin/qcmap_auth) echo "LOGIN $u" >> $T/qlog
		case "$d" in *"pwd=PSGavHQ%2FLnB2KHjZ"*) [ -f $T/qbusy ] && echo '{"result":1,"ip":"192.168.225.30"}' || echo '{"result":0,"token":"tok789","timeout":300}' ;; *) echo '{"result":3}' ;; esac ;;
	*/cgi-bin/qcmap_web_cgi) echo "ASK $d" >> $T/qlog
		case "$d" in *token=tok789*) ;; *) echo '{"result":"NOT_LOGIN"}'; exit 0 ;; esac
		[ -f $T/qtaken ] && { echo '{"result":"Token_mismatch"}'; exit 0; }
		case "$d" in
		*Page=GetHomePageInfo*) echo '{"network_signal_strength_lte":"-96","network_signal_strength_nr5g":"-89","network_signal_strength_result":"SUCCESS"}' ;;
		*Page=GetBandInfo*) echo '{"connection_result":"SUCCESS","radio_if":"LTE","band":"LTE Band 66","nr5g_radio_if":"NR5G","nr5g_band":"NR5G Band 41"}' ;;
		*Page=GetServingInfo*) echo '{"serving_system_result":"SUCCESS","operator_name":"Test Mobile"}' ;;
		*Page=GetLteCAInfo*) echo '{"lte_ca_result":"SUCCESS","scell_1":"LTE Band 2","scell_2":"NA","scell_3":"NA","scell_4":"NA"}' ;;
		esac ;;
	esac
	exit 0
fi
case "$u" in
	*devices.csv) echo x >> $T/csvlog; [ -f $T/csv ] && cat $T/csv ;;
	*goform_get_cmd_process*) [ -f $T/goform ] && cat $T/goform ;;
	*quecmanager/public/overview.sh) [ -f $T/qm ] && cat $T/qm; [ -f $T/cert ] && printf '\n@@cert\nSubject:CN = QManager\nSerial Number:0b:c8:12:72:14:f6:a4:41\nSignature:30:46:02:21:00:81:84:8a:85:f7:19:a9:e6:06:%s:\n' "$(cat $T/cert)" ;;
	*SesTokInfo) [ -f $T/api.sig ] && printf '<response><SesInfo>SessionID=abc123</SesInfo><TokInfo>tok456</TokInfo></response>' ;;
	*device/signal) [ -f $T/api.sig ] && case "$*" in *tok456*) cat $T/api.sig ;; esac ;;
	*current-plmn) [ -f $T/api.sig ] && printf '<response><FullName>Test Mobile</FullName></response>' ;;
esac
exit 0
S
cat > $T/bin/mmcli <<'S'
#!/bin/sh
[ -f $T/mmon ] || exit 1
case "$*" in
	*--signal-setup*) [ -f $T/mm.off ] || touch $T/mm.setup ;;
	*--signal-get*) [ -f $T/mm.setup ] && echo '{"modem":{"signal":{"refresh":{"rate":"10"},"5g":{"rsrp":"-88.00","rsrq":"-11.00","snr":"14.50"},"lte":{"rsrp":"--"}}}}' \
		|| echo '{"modem":{"signal":{"refresh":{"rate":"0"},"5g":{"rsrp":"--"},"lte":{"rsrp":"--"}}}}' ;;
	*--get-cell-info*) ;;
	-J*) echo '{"modem":{"generic":{"model":"VOS 5G","access-technologies":["5gnr"]},"3gpp":{"operator-name":"Test Mobile"}}}' ;;
esac
S
cat > $T/bin/traceroute <<'S'
#!/bin/sh
[ -f $T/hop ] && printf 'traceroute to 1.1.1.1 (1.1.1.1), 2 hops max, 46 byte packets\n 2  %s  2.703 ms  *\n' "$(cat $T/hop)"
S
cat > $T/bin/ubus <<'S'
#!/bin/sh
cat $T/dump
S
chmod +x $T/bin/*
export T PATH="$T/bin:$PATH"

# a USB stick at usb0 (vendor 1234:5678) with interfaces 0..3, the network one is 4
stick() {
	rm -rf $T/sys $T/dev $T/run $T/at.* $T/goform $T/api.sig $T/mm.setup $T/mm.off $T/qm $T/mmon; mkdir -p $T/dev $T/run $T/sys/class/net $T/sys/bus/usb-serial/drivers/option1
	U=$T/sys/devices/usb1/1-1; mkdir -p $U/1-1:1.4; echo 1234 > $U/idVendor; echo 5678 > $U/idProduct; : > $T/sys/bus/usb-serial/drivers/option1/new_id
	for i in 0 1 2 3; do mkdir -p $U/1-1:1.$i; echo ff > $U/1-1:1.$i/bInterfaceClass; done
	mkdir -p $T/sys/class/net/usb0; ln -s $U/1-1:1.4 $T/sys/class/net/usb0/device
	printf '{"interface":[{"interface":"wwan","proto":"dhcp","up":true,"l3_device":"%s","route":[{"target":"0.0.0.0","mask":0,"nexthop":"192.168.0.1"}]}]}' "${1:-usb0}" > $T/dump
}
port() { mkdir -p $U/1-1:1.$1/ttyUSB$2; : > $T/dev/ttyUSB$2; }
run() { NP_SYS=$T/sys NP_DEV=$T/dev NP_RUN=$T/run ucode -S $M; }

# 1. SIMCom-style, 5G NSA: the first port says nothing (a diagnostics port)
stick; port 0 0; port 2 1
printf 'ATE0\r\nOK\r\nSIM8200EA-M2\r\nOK\r\n+COPS: 0,0,"Test Mobile",13\r\nOK\r\nERROR\r\n+CPSI: LTE,Online,404-45,0x1A2B,12345678,301,EUTRAN-BAND3,1300,5,5,-94,-905,-620,15\r\n+CPSI: NR5G_NSA,512,NR5G_BAND78,636666,-882,-110,215\r\nOK\r\n+CESQ: 99,99,255,255,24,50\r\nOK\r\n' > $T/at.ttyUSB1
run
ok "SIMCom: bands" "$(J '@.wans.wwan.bands[*].band' | tr '\n' ' ')" "B3 N78 "
ok "SIMCom: LTE signal" "$(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.bands[0].mhz')" "-90.5 20"
ok "SIMCom: 5G signal" "$(J '@.wans.wwan.bands[1].rsrp') $(J '@.wans.wwan.bands[1].sinr')" "-88.2 21.5"
ok "SIMCom: kind, model, carrier" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.model')|$(J '@.wans.wwan.carrier')" "5G-NSA|SIM8200EA-M2|Test Mobile"
ok "by USB: its own id" "$(J '@.wans.wwan.id')" "u12345678"
ok "SIMCom: the port that answered is kept" "$(J '@.wans.wwan.port')" "$T/dev/ttyUSB1"

# 2. only the standard commands: signal without a band, the model as it says it
stick; port 1 0
printf 'ATE0\r\nOK\r\nVOS5G\r\nOK\r\n+COPS: 0,0,"Test Mobile",11\r\nOK\r\nERROR\r\nERROR\r\n+CESQ: 99,99,255,255,30,50\r\nOK\r\n' > $T/at.ttyUSB0
run
ok "standard: signal" "$(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.rsrq') $(J '@.wans.wwan.connected')" "-91 -5 true"
ok "standard: kind, model, no band" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.model')|$(J '@.wans.wwan.bands[0]')" "5G-SA|VOS5G|"

# 3. no serial port: its loose interfaces go to the option driver once; then ModemManager's signal readings
stick; echo usb-net > $U/1-1:1.4/bInterfaceClass; mkdir -p $U/1-1:1.0/driver; touch $T/mmon
run
ok "no ports: given to the option driver" "$(cat $T/sys/bus/usb-serial/drivers/option1/new_id)" "1234 5678 ff"
# (ModemManager's part only where it is installed: the test VM has none)
[ -x /usr/bin/mmcli ] && ok "ModemManager: signal after setup" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.sinr')" "mm -88 14.5"
[ -x /usr/bin/mmcli ] && ok "ModemManager: kind, model" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.model')" "5G-SA|VOS 5G"
: > $T/sys/bus/usb-serial/drivers/option1/new_id; run
ok "the option driver is asked only once" "$(cat $T/sys/bus/usb-serial/drivers/option1/new_id)" ""

# 4. a stick that is a router itself, goform status page
stick eth9
printf '{"network_type":"ENDC","network_provider":"Test Mobile","lte_rsrp":"-97","lte_rsrq":"-12","lte_snr":"8","lte_band":"","lte_ca_pcell_band":"3","Z5g_rsrp":"-85","Z5g_rsrq":"-11","Z5g_SINR":"18.5","nr5g_action_band":"n78"}' > $T/goform
run
ok "goform: bands and signal" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.bands[*].band' | tr '\n' ' ')$(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.bands[1].sinr')" "goform B3 N78 -97 18.5"
ok "goform: kind, carrier" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.carrier')" "5G-NSA|Test Mobile"

# 5. the other status page (/api), with session token
stick eth9
printf '<?xml version="1.0"?><response><rsrp>-102dBm</rsrp><rsrq>-13.0dB</rsrq><sinr>6dB</sinr><band>40</band><mode>7</mode></response>' > $T/api.sig
run
ok "/api: band and signal" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.bands[0].band') $(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.sinr')" "api B40 -102 6"
ok "/api: kind, carrier" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.carrier')" "LTE|Test Mobile"

# 7. a QCMAP stick in Router mode (its page is the gateway): signs in once, reuses the token
stick eth9; rm -f $T/qlog $T/qtaken $T/qbusy; touch $T/qcmap
run
ok "QCMAP: bands, signal" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.bands[*].band' | tr '\n' ' ')$(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.bands[2].rsrp')" "qcmap B66 B2 N41 -96 -89"
ok "QCMAP: kind, carrier" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.carrier')" "5G-NSA|Test Mobile"
run
ok "QCMAP: one sign-in for both reads" "$(grep -c ^LOGIN $T/qlog)" "1"
# a browser signs in and takes the session: left alone, no new sign-in
touch $T/qtaken; rm -f $T/qlog; run
ok "QCMAP: taken over, no sign-in" "$(grep -c ^LOGIN $T/qlog)|$(J '@.wans.wwan')" "0|"
rm -f $T/qtaken $T/qlog; run
ok "QCMAP: still left alone within 10 minutes" "$(grep -c ^LOGIN $T/qlog 2>/dev/null || echo 0)" "0"

# 8. a wrong password: tried once, never again until it changes
stick eth9; rm -f $T/qlog $T/qtaken; rm -f $T/run/modem-qcmap-*.json
export NP_QPASS=wrong
run; run2=$(grep -c ^LOGIN $T/qlog); rm -f $T/run/modem.json; run
unset NP_QPASS
ok "QCMAP: a refused password is tried once" "$run2 $(grep -c ^LOGIN $T/qlog)" "1 1"
ok "QCMAP: a refused password asks for one" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.login')" "qcmap password"
# the right one typed in: tried at once
export NP_QPASS=admin; run; unset NP_QPASS
ok "QCMAP: a new password is tried" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.login') $(J '@.wans.wwan.rsrp')" "qcmap  -96"

# 9. Passthrough: the gateway is the carrier's (public), the page stays at 192.168.225.1, on a USB stick
stick usb0; rm -f $T/qlog $T/run/modem-qcmap-*.json
sed -i 's/"nexthop":"192.168.0.1"/"nexthop":"203.0.113.1"/' $T/dump
run
ok "QCMAP Passthrough: asked at 192.168.225.1" "$(J '@.wans.wwan.source') $(grep -m1 ^LOGIN $T/qlog | grep -o '192.168.225.1')" "qcmap 192.168.225.1"

# 10. a router that is not a QCMAP stick is never sent a sign-in
stick eth9; rm -f $T/qcmap $T/qlog $T/run/modem-qcmap-*.json
run
ok "not a stick: no sign-in sent" "$(grep -c ^LOGIN $T/qlog 2>/dev/null || echo 0)" "0"

# 6. nothing answers: left alone, no made-up modem
stick eth9
run
ok "nothing answers: no modem" "$(J '@.wans.wwan')" ""

# 11. a USB modem that is a router itself and connects on its own: ModemManager
#    keeps it disabled (model, no readings); its gateway's QManager page tells
stick; echo usb-net > $U/1-1:1.4/bInterfaceClass; mkdir -p $U/1-1:1.0/driver; touch $T/mm.off $T/mmon
printf '{"network":{"type":"5G-SA","service_status":"optimal","carrier":"Test Mobile","bands":[{"band":"N28","bandwidth_mhz":10,"rsrp":-89,"rsrq":-13,"sinr":3.2},{"band":"N78","bandwidth_mhz":100,"rsrp":-111,"rsrq":-16,"sinr":-3.2}]},"signal":{"rsrp":-88,"rsrq":-12,"sinr":3}}' > $T/qm
run
ok "USB router modem: its status page" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.bands[*].band' | tr '\n' ' ')$(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.connected')" "qmanager N28 N78 -88 true"
[ -x /usr/bin/mmcli ] && ok "USB router modem: ModemManager's model kept" "$(J '@.wans.wwan.model')" "VOS 5G"

# 13. a modem behind the router in front (hop 2)
stick eth9; echo 192.168.225.1 > $T/hop; echo 192.168.225.1 > $T/far; rm -f $T/farlog
printf '{"network":{"type":"5G-SA","service_status":"optimal","carrier":"Test Mobile","bands":[{"band":"N78","bandwidth_mhz":100,"rsrp":-74,"rsrq":-12,"sinr":3}]},"signal":{"rsrp":-74,"rsrq":-12,"sinr":3}}' > $T/qm
NP_HOP2=0 run
ok "hop 2: off, only the gateway is asked" "$(J '@.wans.wwan')|$(grep -c '//192.168.225.1/' $T/farlog)" "|0"
export NP_HOP2=1; run
ok "hop 2: found behind the gateway" "$(J '@.wans.wwan.source') $(J '@.wans.wwan.hop') $(J '@.wans.wwan.rsrp')" "qmanager 192.168.225.1 -74"
ok "no certificate two hops away: not told apart" "$(J '@.wans.wwan.id')" ""
echo aa:aa > $T/cert; run; a=$(J '@.wans.wwan.id'); run; a2=$(J '@.wans.wwan.id'); echo bb:bb > $T/cert; run; b=$(J '@.wans.wwan.id')
ok "the same modem keeps its id" "$a" "$a2"
ok "its id comes from its certificate" "$a" "c0bc8127214f6848a85f719a9e606aaaa"
ok "another modem in its place: another id at once" "$b" "c0bc8127214f6848a85f719a9e606bbbb"
rm -f $T/cert; run
rm -f $T/farlog; run
ok "hop 2: the gateway is not asked again" "$(grep -c '//192.168.0.1/' $T/farlog)|$(J '@.wans.wwan.rsrp')" "0|-74"
rm -f $T/hop; run
ok "hop 2: gone when the way changes" "$(J '@.wans.wwan')" ""
echo 10.20.30.1 > $T/hop; echo 10.20.30.1 > $T/far; rm -f $T/farlog $T/run/modem.json; run
ok "hop 2: the provider's own is never asked" "$(grep -c '//10.20' $T/farlog)" "0"
touch $T/qcmap; rm -f $T/qm $T/qlog; echo 192.168.225.1 > $T/hop; echo 192.168.225.1 > $T/far; rm -f $T/run/modem.json; run
ok "hop 2: no sign-in there" "$(grep -c ^LOGIN $T/qlog 2>/dev/null || echo 0)" "0"
rm -f $T/hop $T/far $T/qcmap; unset NP_HOP2
# a model typed in for the connection (up to 2.10) goes to the first modem there, once
cat > $T/bin/uci <<'S'
#!/bin/sh
exec /sbin/uci -c $T/uci "$@"
S
chmod +x $T/bin/uci; mkdir -p $T/uci; printf "config labels 'modem'\n\toption wwan 'RM520N-GL'\n" > $T/uci/neophoenix-labels
stick eth9; echo aa:aa > $T/cert; printf '{"network":{"type":"5G-SA","service_status":"optimal","carrier":"Test Mobile","bands":[{"band":"N78","rsrp":-74}]},"signal":{"rsrp":-74}}' > $T/qm
run; a=$(J '@.wans.wwan.id'); echo bb:bb > $T/cert; run; b=$(J '@.wans.wwan.id')
ok "an old typed model goes to the modem there" "$(uci -q get neophoenix-labels.modem_names.$a)|$(uci -q get neophoenix-labels.modem.wwan)" "RM520N-GL|"
ok "the next modem does not get it" "$(uci -q get neophoenix-labels.modem_names.$b)" ""
rm -rf $T/bin/uci $T/uci $T/cert $T/qm

# 14. the model asked over SSH (neophoenix-modem-model), with a made-up dbclient
MM=${MM:-/usr/libexec/neophoenix-modem-model}; mkdir -p $T/run $T/rbin
cat > $T/bin/dbclient <<'S'
#!/bin/sh
echo "$*" >> $T/ssh.args
[ "$DROPBEAR_PASSWORD" = right ] || { printf "Host 'h' key accepted unconditionally.\n(ssh-ed25519 fingerprint SHA256:x)\ndbclient: Connection to root@h:22 exited: Remote closed the connection\n" >&2; exit 1; }
[ -f $T/swap ] && cp $T/swap $T/run/modem.json
for a; do :; done
PATH=$T/rbin:/bin:/usr/bin sh -c "$a"
S
printf '#!/bin/sh\nprintf "RM551E-GL\\r\\n\\r\\nOK\\r\\n"\n' > $T/rbin/qcmd; chmod +x $T/bin/dbclient $T/rbin/qcmd
mj() { printf '{"wans":{"wan":{"id":"%s","at":"192.168.225.1"}}}' "$1"; }
ask() { printf %s "$1" > $T/run/modem-model.pw; NP_RUN=$T/run sh $MM wan | tr '\n' ' '; }
mj c111 > $T/run/modem.json; rm -f $T/ssh.args
ok "SSH: the modem's own answer" "$(ask right)" "model=RM551E-GL id=c111 "
ok "SSH: a wrong password" "$(ask wrong)" "error=refused "
ok "SSH: no password" "$(ask '')" "error=password "
ok "SSH: password on no command line, not left behind" "$(grep -c right $T/ssh.args)|$(ls $T/run | grep -c modem-model)" "0|0"
rm $T/rbin/qcmd
ok "SSH: a modem that gives no model" "$(ask right)" "error=unknown "
printf '#!/bin/sh\necho RM551E-GL\n' > $T/rbin/qcmd; chmod +x $T/rbin/qcmd; mj c222 > $T/swap
ok "SSH: another modem came meanwhile" "$(ask right)" "error=gone "
rm -rf $T/swap $T/rbin $T/bin/dbclient; echo '{"wans":{}}' > $T/run/modem.json
ok "SSH: no modem there" "$(ask right)" "error=gone "
ok "version file: the model in it" "$(echo 'Project Name: RM520NGL_VC' | sed -n "$(sed -n 's/.*sed -n "\(s.^Project[^"]*\)".*/\1/p' $MM)")" "RM520N-GL"

# 12. ModemManager leaves a USB modem that is a router itself alone
#    (neophoenix-mm-skip): an ECM modem yes, a QMI modem and a vendor-only one no
SK=${SK:-/usr/libexec/neophoenix-mm-skip}
usbdev() { # name, then "class sub proto[ driver]" per interface
	local u=$1 d=$T/sk/$1 n=0 i x c sc pr drv; shift; rm -rf $d; mkdir -p $d; echo 2c7c > $d/idVendor; echo 0801 > $d/idProduct
	for i in "$@"; do
		x=$d/$u:1.$n; mkdir -p $x
		read -r c sc pr drv <<E
$i
E
		echo $c > $x/bInterfaceClass; echo $sc > $x/bInterfaceSubClass; echo $pr > $x/bInterfaceProtocol
		[ -z "$drv" ] || { mkdir -p $T/sk/drv/$drv; ln -s $T/sk/drv/$drv $x/driver; }
		n=$((n + 1))
	done
	printf '%2d\n' $n > $d/bNumInterfaces
	mkdir -p $d/$u:1.0/ttyUSB0
}
rm -rf $T/sk; mkdir -p $T/sk
usbdev 2-1 "ff ff 30 option" "ff 00 00 option" "ff 00 00 option" "02 06 00 cdc_ether" "0a 00 00"
$SK $T/sk/2-1/2-1:1.0/ttyUSB0 </dev/null >/dev/null 2>&1; ok "ModemManager skips an ECM modem (router itself)" "$?" 0
usbdev 2-2 "ff ff 30 option" "ff ff ff qmi_wwan"; mkdir -p $T/sk/2-2/2-2:1.1/usbmisc/cdc-wdm0
$SK $T/sk/2-2/2-2:1.0/ttyUSB0 </dev/null >/dev/null 2>&1; ok "ModemManager keeps a QMI modem" "$?" 1
usbdev 2-3 "ff ff 30 option" "ff 00 00 option"
$SK $T/sk/2-3/2-3:1.0/ttyUSB0 </dev/null >/dev/null 2>&1; ok "ModemManager keeps a modem with serial ports only" "$?" 1
usbdev 2-4 "e0 01 03 rndis_host" "0a 00 00" "ff 00 00 option"
$SK $T/sk/2-4/2-4:1.2 </dev/null >/dev/null 2>&1; ok "ModemManager skips an RNDIS stick" "$?" 0
# 13. "Signal via ADB": a tethered Android phone (answers in the format of a
#     Galaxy S26 Ultra, Android 17), with a made-up adb
mkdir -p $T/bin
cat > $T/bin/adb <<'S'
#!/bin/sh
echo "$*" >> $T/adblog
case "$*" in
devices) printf 'List of devices attached\nSER123\t%s\n\n' "$(cat $T/adbst)" ;;
*getprop*) cat $T/prop ;;
*telephony*) cat $T/tel ;;
esac
S
chmod +x $T/bin/adb
props() { # brand, model, device, its default name, another property
	printf '[ro.product.brand]: [%s]\r\n[ro.product.model]: [%s]\r\n[ro.product.device]: [%s]\r\n[ro.build.characteristics]: [%s]\r\n%s\r\n[default]: [%s]\r\n' "$1" "$2" "$3" "${6:-phone}" "$5" "$4" > $T/prop
}
name() { echo "$(J '@.wans.wwan.maker')|$(J '@.wans.wwan.model')|$(J '@.wans.wwan.phone')"; }
droid() { # the phone's debug port: yes / no
	stick; echo 04e8 > $U/idVendor; echo 6864 > $U/idProduct; echo SER123 > $U/serial; echo SAMSUNG_Android > $U/product
	for i in 0 1 2 3; do echo 0a > $U/1-1:1.$i/bInterfaceClass; done
	[ "$1" = no ] || { echo ff > $U/1-1:1.2/bInterfaceClass; echo 42 > $U/1-1:1.2/bInterfaceSubClass; echo 01 > $U/1-1:1.2/bInterfaceProtocol; }
	rm -rf $T/adblog $T/adbhome; echo device > $T/adbst; props samsung SM-S948B m3q 'Galaxy S26 Ultra'
}
prun() { NP_ADB=$1 NP_ADBHOME=$T/adbhome NP_DEVICES=http://list/devices.csv run; }
NRSIG='mNr=CellSignalStrengthNr:{ csiRsrp = 2147483647 csiRsrq = 2147483647 csiCqiReport = [] ssRsrp = -87 ssRsrq = -11 ssSinr = 5 level = 2 }'
IDLE='  Phone Id=1
    mServiceState={mVoiceRegState=1(OUT_OF_SERVICE), mDataRegState=1(OUT_OF_SERVICE), mOperatorAlphaShort=, getRilDataRadioTechnology=0(Unknown)}
    mSignalStrength=SignalStrength:{mLte=Invalid,mNr=Invalid,primary=CellSignalStrengthLte}
    mPhysicalChannelConfigs=[]'
droid; prun 0
ok "phone: off, nothing is asked" "$(J '@.wans.wwan.adb') $(J '@.wans.wwan.maker') $(cat $T/adblog 2>/dev/null)" "off Samsung "
ok "phone: its debug port is not given to the modem driver" "$(cat $T/sys/bus/usb-serial/drivers/option1/new_id)" ""
droid no; prun 1; ok "phone: USB debugging off" "$(J '@.wans.wwan.adb')" "nodebug"
droid; echo unauthorized > $T/adbst; prun 1; ok "phone: not allowed yet" "$(J '@.wans.wwan.adb')" "ask"
droid; cat > $T/tel <<S
  Phone Id=0
    mServiceState={mVoiceRegState=0(IN_SERVICE), mDataRegState=0(IN_SERVICE), mOperatorAlphaShort=Jio True5G, getRilDataRadioTechnology=20(NR_SA), mNetworkRegistrationInfos=[{ cellIdentity=CellIdentityNr:{ mPci = [****] mNrArfcn = [****] mBands = [78] mMcc = 405 } }]}
    mSignalStrength=SignalStrength:{mCdma=Invalid,mLte=Invalid,$NRSIG,SignalBarInfo{ nrLevel=4 },primary=CellSignalStrengthNr}
    mPhysicalChannelConfigs=[{mConnectionStatus=PrimaryServing,mCellBandwidthDownlinkKhz=0,mNetworkType=NR,mBand=28,mDownlinkFrequency=0}]
$IDLE
S
prun 1
ok "phone: model, kind, carrier" "$(J '@.wans.wwan.maker') $(J '@.wans.wwan.model')|$(J '@.wans.wwan.type')|$(J '@.wans.wwan.carrier')" "Samsung Galaxy S26 Ultra|5G-SA|Jio True5G"
ok "phone: 5G band and signal" "$(J '@.wans.wwan.bands[*].band') $(J '@.wans.wwan.rsrp') $(J '@.wans.wwan.sinr')" "N78 -87 5"
prun 1; ok "phone: its model is asked once" "$(grep -c getprop $T/adblog)" 1
# LTE with 5G beside it, on the second SIM; a further LTE channel
cat > $T/tel <<S
$(echo "$IDLE" | sed 's/Id=1/Id=0/')
  Phone Id=1
    mServiceState={mDataRegState=0(IN_SERVICE), mOperatorAlphaShort=Vi India, getRilDataRadioTechnology=14(LTE), cellIdentity=CellIdentityLte:{ mCi=1 mBandwidth=20000 mBands=[3] mMcc=404 }}
    mSignalStrength=SignalStrength:{mLte=CellSignalStrengthLte: rssi=-71 rsrp=-101 rsrq=-12 rssnr=7 cqi=2147483647 level=3,$NRSIG,primary=CellSignalStrengthLte}
    mPhysicalChannelConfigs=[{mConnectionStatus=PrimaryServing,mCellBandwidthDownlinkKhz=20000,mNetworkType=LTE,mBand=3},{mConnectionStatus=SecondaryServing,mCellBandwidthDownlinkKhz=10000,mNetworkType=LTE,mBand=1},{mConnectionStatus=SecondaryServing,mCellBandwidthDownlinkKhz=100000,mNetworkType=NR,mBand=78}]
S
prun 1
ok "phone: LTE with 5G, second SIM" "$(J '@.wans.wwan.type')|$(J '@.wans.wwan.carrier')|$(J '@.wans.wwan.rsrp')|$(J '@.wans.wwan.bands[*].band' | tr '\n' ' ')" "5G-NSA|Vi India|-101|B3 N78 B1 "
ok "phone: channel widths" "$(J '@.wans.wwan.bands[*].mhz' | tr '\n' ' ')" "20 100 10 "
# (its screen off: how old the last measurement is; on: it is new)
scr() { sed -e '/mWakefulness/d;/uptime=/d;/mCellInfo/d' -e 's/^  *mPhysicalChannelConfigs=.*Primary.*/&\n    mCellInfo=[CellInfoLte:{mRegistered=YES mTimeStamp=72669316095975ns}, CellInfoLte:{mRegistered=NO mTimeStamp=72600316095975ns}]/' $T/tel > $T/tel2; printf '\n  mWakefulness=%s\nuptime=75230.43 109748.41\n' $1 >> $T/tel2; mv $T/tel2 $T/tel; prun 1; }
scr Dozing; ok "phone: screen off, the measurement's age" "$(J '@.wans.wwan.age') $(J '@.wans.wwan.rsrp')" "2561 -101"
scr Awake; ok "phone: screen on, no age" "$(J '@.wans.wwan.age')" ""
echo "$IDLE" > $T/tel; prun 1; ok "phone: no service" "$(J '@.wans.wwan.adb') $(J '@.wans.wwan.connected')" "ok false"
# the name of any make: its own property, a model that is a name, else the list
droid; echo 2717 > $U/idVendor; props POCO 2602BPC18G dash null '[ro.product.marketname]: [POCO X8 Pro Max]'; prun 1; ok "name: the maker's property" "$(name)" "POCO|X8 Pro Max|phone"
droid; echo 2d95 > $U/idVendor; props vivo V2505A PD2505 null '[ro.vivo.market.name]: [X300 Pro]'; prun 1; ok "name: another maker's" "$(name)" "vivo|X300 Pro|phone"
droid; echo 18d1 > $U/idVendor; props google 'Pixel 10 Pro' blazer null; prun 1; ok "name: the model is one" "$(name) $(cat $T/csvlog 2>/dev/null)" "Google|Pixel 10 Pro|phone "
printf '"POCO","POCO X8","iolite","2607DPC18G"\r\n"POCO","POCO X8 Pro Max","dash","2602BPC18G"\r\n"Other","Some Tab","a","T100"\r\n"Else","Else Pad","b","T100"\r\n' > $T/csv8
ucode -e 'import { readfile, writefile } from "fs"; writefile(ARGV[1], join(chr(0), split(readfile(ARGV[0]), "")) + chr(0));' $T/csv8 $T/csv # (UTF-16, as the list is)
droid; echo 2717 > $U/idVendor; props Xiaomi 2602BPC18G dash null; prun 1; ok "name: a code, from the list" "$(name)" "POCO|X8 Pro Max|phone"
rm -f $T/run/modem.json $T/csvlog; prun 1; ok "name: the list is asked once" "$(name) $(cat $T/csvlog 2>/dev/null)" "POCO|X8 Pro Max|phone "
droid; echo abcd > $U/idVendor; props Else T100 b null '' tablet; prun 1; ok "name: one code of two makers, a tablet" "$(name)" "Else|Pad|tablet"
droid; echo abcd > $U/idVendor; props acme T100 zz null; prun 1; ok "name: cannot be told, the code" "$(name)" "Acme|T100|phone"
# recognised with USB debugging off, whatever its vendor ID (a chip maker's here)
for b in POCO vivo OPPO OnePlus Nothing samsung LAVA Xiaomi realme Redmi Sony motorola; do
	droid no; echo 0e8d > $U/idVendor; echo $b > $U/manufacturer; echo Phone > $U/product; prun 0
	ok "phone: $b found, debugging off" "$(J '@.wans.wwan.adb') $(J '@.wans.wwan.maker' | tr A-Z a-z)" "off $(echo $b | tr A-Z a-z)"
done
droid no; echo abcd > $U/idVendor; echo Zed > $U/manufacturer; echo ZX-900_Android > $U/product; prun 0; ok "phone: a brand not known here, by its USB name" "$(J '@.wans.wwan.adb') $(J '@.wans.wwan.usb')" "off Zed ZX-900 Android"
droid; echo abcd > $U/idVendor; echo Zed > $U/manufacturer; props Zed ZX-900 zx null; prun 1; ok "phone: a brand not known here, its model number" "$(name) $(J '@.wans.wwan.usb')" "Zed|ZX-900|phone "
droid no; echo 0e8d > $U/idVendor; echo MediaTek > $U/manufacturer; echo 'LTE Modem' > $U/product; prun 1; ok "a stick with the same vendor ID is no phone" "$(J '@.wans.wwan.source')" ""
stick; prun 1; ok "a modem is still no phone" "$(J '@.wans.wwan.source')" ""
rm -rf $T
