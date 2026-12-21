#!/bin/sh
# neophoenix-vlanscan against a made-up provider: a PPPoE or DHCP server that
# answers on one VLAN only, behind a virtual cable. Needs ip-full, kmod-veth, ucode-mod-socket.
V=${V:-/usr/libexec/neophoenix-vlanscan}; T=${T:-/tmp/np-pppoe}; N=nppoe
ok() { [ "$2" = "$3" ] && echo "PASS $1" || echo "FAIL $1: got '$2', want '$3'"; }
J() { jsonfilter -i $T/run/vlanscan.json -e "$1" 2>/dev/null; }
end() { kill $(cat $T/srv.pid 2>/dev/null) 2>/dev/null; ip link del npp0 2>/dev/null; ip netns del $N 2>/dev/null; rm -rf $T; }
end; mkdir -p $T/run
ip netns add $N && ip link add npp0 type veth peer name isp0 netns $N || { echo "SKIP no virtual cable"; end; exit 0; }
ip link set npp0 up; ip -n $N link set isp0 up
cat > $T/srv.uc <<'S'
import * as s from 'socket';
const dev = ARGV[0], sk = s.create(s.AF_PACKET, s.SOCK_RAW, 0x0300), to = { family: s.AF_PACKET, interface: dev, protocol: 3, address: '00:00:00:00:00:00' };
if (!sk || !sk.bind(to)) exit(1);
const mac = [ 2, 0, 0, 0, 0, 9 ];
while (true) {
	const p = sk.recv(1600) ?? '';
	if (ARGV[1] == 'dhcp') {
		/* a DISCOVER (IPv4, UDP 68 to 67, a right header sum, message type 1): an OFFER */
		let sum = 0;
		for (let i = 14; i < 34; i += 2) sum += (ord(p, i) ?? 0) * 256 + (ord(p, i + 1) ?? 0);
		while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
		if (ord(p, 12) != 8 || ord(p, 23) != 17 || ord(p, 35) != 68 || ord(p, 37) != 67 || sum != 0xffff || ord(p, 284) != 1) continue;
		sk.send(substr(p, 6, 6) + chr(...mac) + substr(p, 12, 22) + chr(0, 67, 0, 68) + substr(p, 38, 4) + chr(2) + substr(p, 43, 241) + chr(2) + substr(p, 285), 0, to);
		continue;
	}
	if (ord(p, 12) != 0x88 || ord(p, 13) != 0x63 || ord(p, 15) != 9) continue;
	const l = ord(p, 18) * 256 + ord(p, 19), tags = substr(p, 20, l), ac = "\x01\x02\x00\x06BRAS-1";
	sk.send(substr(p, 6, 6) + chr(...mac) + "\x88\x63\x11\x07\x00\x00" + chr((l + 10) >> 8, (l + 10) & 255) + ac + tags, 0, to);
}
S
serve() { # VLAN ID, 0: untagged; dhcp: a DHCP server
	kill $(cat $T/srv.pid 2>/dev/null) 2>/dev/null; ip -n $N link del isp0.v 2>/dev/null
	d=isp0; [ $1 = 0 ] || { d=isp0.v; ip -n $N link add link isp0 name isp0.v type vlan id $1; ip -n $N link set isp0.v up; }
	ip netns exec $N ucode $T/srv.uc $d $2 & echo $! > $T/srv.pid; sleep 1
}
scan() { NP_RUN=$T/run NP_PORT=npp0 NP_PROTO=$1 ucode -S $V nptest; }
serve 100; scan; ok "a usual VLAN" "$(J '@.state') $(J '@.found[*].vlan') $(J '@.found[0].ac')" "done 100 BRAS-1"
serve 0; scan; ok "no VLAN" "$(J '@.found[*].vlan')" 0
serve 744; s=$(date +%s); scan; ok "any other VLAN" "$(J '@.found[*].vlan')" 744; echo "   744 found in $(($(date +%s) - s)) s"
serve 35 dhcp; scan dhcp; ok "DHCP: the provider's VLAN" "$(J '@.found[*].vlan') $(J '@.found[0].proto')" "35 dhcp"
serve 1500 dhcp; scan dhcp; ok "DHCP: any other VLAN" "$(J '@.found[*].vlan') $(J '@.found[0].proto')" "1500 dhcp"
serve 744; scan dhcp; ok "DHCP set, the provider wants PPPoE" "$(J '@.found[*].vlan') $(J '@.found[0].proto')" "744 pppoe"
if [ "$1" = full ]; then
	serve 4094; s=$(date +%s); scan; ok "the last VLAN" "$(J '@.found[*].vlan')" 4094; echo "   all asked in $(($(date +%s) - s)) s"
	kill $(cat $T/srv.pid); scan; ok "nobody answers" "$(J '@.state') $(J '@.found[*].vlan')" "done "
fi
ip link set npp0 down; scan; ok "no cable" "$(J '@.state') $(J '@.error')" "failed link"
end
