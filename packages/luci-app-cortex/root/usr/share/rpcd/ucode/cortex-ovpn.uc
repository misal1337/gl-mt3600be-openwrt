// rpcd ucode plugin: object "cortex.ovpn", OpenVPN client tunnels for the
// VPN page's OpenVPN tab. The page stages the network/firewall UCI itself
// (proto openvpn, so Apply Changes and its rollback cover it); this object
// checks an imported .ovpn file, keeps it (/etc/openvpn/<name>.ovpn) and
// reports live state.
//
//   status          -> { installed, version, tunnels: { name: { server,
//                        port, proto, all, up, rx, tx } } }
//                        live while connected (openvpn-hotplug writes
//                        /var/run/neophoenix/ovpn-<name>); files of tunnels
//                        no longer configured are removed here
//   parse  { text } -> { ok, error?, remotes: [ { host, port, proto } ],
//                        auth, all, cipher, dropped: [directives] }
//                        auth: the server asks for a username and password
//                        (auth-user-pass); all: it routes all traffic
//                        (redirect-gateway)
//   save   { name, text } -> { ok, error? }   writes /etc/openvpn/<name>.ovpn
//
// A configuration runs as root: only the directives in KEEP are taken over,
// written anew from what was understood here; all others (programs, files, a
// management port...) are left out (listed in "dropped"), and files outside it (ca, cert, key... by name) are refused: providers ship
// them inline (<ca>...</ca>). The tunnel's device is named after its
// interface (dev <name>, a tun device), as WireGuard's: NeoPhoenix's
// scripts address a tunnel by its interface name.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, writefile, unlink, mkdir, chmod, popen, access, lsdir, stat } from 'fs';
import { cursor } from 'uci';

const DIR = '/etc/openvpn';
const RUN = '/var/run/neophoenix';
const NAME = /^[a-z][a-z0-9_]{0,14}$/;
const MAX = 256 * 1024;

/* what an imported file may set. Anything else is left out: OpenVPN has many
   directives that start programs, load modules or read and write files, and
   gets new ones (2.7: dns-updown). The device, the routing, the log and the
   password file are netifd's and NeoPhoenix's */
const KEEP = {};
for (let w in split('client pull tls-client mode remote remote-random remote-random-hostname proto proto-force port ' +
	'lport rport local bind nobind float multihome resolv-retry connect-retry connect-retry-max connect-timeout ' +
	'server-poll-timeout explicit-exit-notify http-proxy http-proxy-option socks-proxy keepalive ping ping-exit ' +
	'ping-restart ping-timer-rem inactive session-timeout persist-key persist-local-ip persist-remote-ip ' +
	'tun-mtu tun-mtu-extra tun-mtu-max link-mtu mssfix fragment mtu-disc mtu-test sndbuf rcvbuf txqueuelen fast-io ' +
	'shaper passtos socket-flags mark tun-ipv6 topology ifconfig ifconfig-ipv6 ifconfig-nowarn route route-ipv6 ' +
	'route-gateway route-ipv6-gateway route-metric route-nopull redirect-gateway redirect-private ' +
	'allow-pull-fqdn allow-recursive-routing pull-filter dhcp-option dns block-ipv6 ' +
	'cipher data-ciphers data-ciphers-fallback ncp-ciphers ncp-disable auth keysize key-method key-direction ' +
	'tls-cipher tls-ciphersuites tls-groups ecdh-curve tls-version-min tls-version-max tls-cert-profile tls-timeout ' +
	'reneg-sec reneg-bytes reneg-pkts hand-window tran-window replay-window no-replay mute-replay-warnings ' +
	'remote-cert-tls remote-cert-ku remote-cert-eku ns-cert-type verify-x509-name verify-hash peer-fingerprint ' +
	'x509-username-field auth-nocache auth-retry static-challenge push-peer-info compat-mode ' +
	'compress comp-lzo comp-noadapt allow-compression disable-occ disable-dco ignore-unknown-option verb mute', ' '))
	KEEP[w] = true;

/* the ones that belong in a <connection> block */
const CONN = {};
for (let w in split('remote proto port lport rport local bind nobind float connect-retry connect-timeout ' +
	'explicit-exit-notify http-proxy http-proxy-option socks-proxy tun-mtu tun-mtu-extra tun-mtu-max link-mtu mssfix fragment mtu-disc key-direction', ' '))
	CONN[w] = true;

/* directives that name a file: only inline (<ca>...</ca>) is accepted */
const FILES = {
	'ca': 1, 'cert': 1, 'key': 1, 'tls-auth': 1, 'tls-crypt': 1, 'tls-crypt-v2': 1, 'pkcs12': 1,
	'dh': 1, 'crl-verify': 1, 'extra-certs': 1, 'secret': 1, 'http-proxy-user-pass': 1
};

/* the blocks taken over (<connection>: its directives one by one) */
const BLOCK = { ...FILES, 'auth-user-pass': 1, 'peer-fingerprint': 1, 'verify-hash': 1, 'connection': 1 };

/* OpenVPN cuts a line after 256 characters and reads the rest as a new one */
const LINE = 250;

function sh(cmd) {
	const p = popen(cmd, 'r');
	if (!p) return '';
	const out = p.read('all');
	p.close();
	return out ?? '';
}

/* the directives of a .ovpn text, inline blocks kept whole:
   [ { word, args: [...], rest, block, body } ]; word "__bad": args[0] says
   what is wrong. Read as OpenVPN reads it: whatever it could take for
   something else than is seen here is refused */
function lines(text) {
	const out = [];
	let block = null;
	const bad = (e) => [ { word: '__bad', args: [ e ] } ];

	if (index(text, "\u0000") >= 0) return bad('This is not a text file.');
	if (ord(text, 0) == 0xef && ord(text, 1) == 0xbb && ord(text, 2) == 0xbf) text = substr(text, 3);

	for (let l in split(replace(text, /\r/g, ''), '\n')) {
		const t = trim(l);

		if (block) {
			if (lc(t) == `</${block.word}>`) { push(out, block); block = null; }
			/* "</ca> up ..." ends the block for OpenVPN */
			else if (index(l, '</') >= 0) return bad(`The <${block.word}> block is not closed properly.`);
			else push(block.body, l);
			continue;
		}
		const open = match(t, /^<([a-z0-9-]+)>$/i);
		if (open) { block = { word: lc(open[1]), args: [], rest: '', block: true, body: [] }; continue; }
		if (t == '' || substr(t, 0, 1) == '#' || substr(t, 0, 1) == ';') continue;

		const one = replace(t, /[ \t]+/g, ' ');
		if (match(one, /[[:cntrl:]]/)) return bad('The configuration has control characters in it.');
		const w = split(one, ' '), word = lc(replace(w[0], /^--/, ''));
		const args = slice(w, 1);
		if (KEEP[word] && length(one) > LINE) return bad(`The line "${word}" is too long.`);
		push(out, { word, args, rest: join(' ', args), block: false });
	}
	if (block) return bad(`The <${block.word}> block is not closed.`);
	return out;
}

/* a directive as it is written to the stored file; null: left out */
function directive(d, set) {
	if (!set[d.word]) return null;
	/* their third argument is a file whose first lines go to the proxy as a password */
	if (d.word == 'http-proxy') {
		const a = slice(d.args, 0, 2);
		if (d.args[2] in [ 'auto', 'auto-nct' ]) push(a, d.args[2]);
		if (match(join(' ', a), /["'\\]/)) return null;
		return `${d.word} ${join(' ', a)}`;
	}
	if (d.word == 'socks-proxy') {
		const a = join(' ', slice(d.args, 0, 2));
		return match(a, /["'\\]/) ? null : `${d.word} ${a}`;
	}
	return length(d.rest) ? `${d.word} ${d.rest}` : d.word;
}

function check(text) {
	if (type(text) != 'string' || !length(text)) return { ok: false, error: 'Paste or load a configuration.' };
	if (length(text) > MAX) return { ok: false, error: 'The configuration is larger than 256 kB.' };

	const ls = lines(text);
	const remotes = [], dropped = {}, inline = {};
	let client = false, auth = false, all = false, cipher = null, proto = 'udp', port = '1194', tap = false;

	for (let d in ls)
		if (d.block) inline[d.word] = true;

	for (let d in ls) {
		const w = d.word;

		if (w == '__bad') return { ok: false, error: d.args[0] };
		if (d.block) {
			if (!BLOCK[w]) dropped[w] = true;
			if (w == 'connection')
				for (let c in lines(join('\n', d.body))) {
					if (c.word == '__bad') return { ok: false, error: c.args[0] };
					if (c.block || !CONN[c.word]) dropped[match(c.word, /^[a-z0-9-]+$/) ? c.word : '?'] = true;
				}
			continue;
		}
		if (w == 'client' || w == 'tls-client' || w == 'pull') client = true;
		if (w == 'mode' && d.args[0] == 'server') return { ok: false, error: 'This is an OpenVPN server configuration. Import the configuration for a client.' };
		if (w == 'auth-user-pass') auth = true;
		if (w == 'redirect-gateway' || w == 'redirect-private') all = true;
		if (w == 'cipher' || w == 'data-ciphers') cipher = d.args[0];
		if (w == 'proto') proto = d.args[0];
		if (w == 'port') port = d.args[0];
		if ((w == 'dev' || w == 'dev-type') && match(d.args[0] ?? '', /^tap/)) tap = true;
		if (w == 'remote')
			push(remotes, { host: d.args[0], port: d.args[1] ?? null, proto: d.args[2] ?? null });
		if (FILES[w] && length(d.args) && !inline[w])
			return { ok: false, error: `"${w} ${d.args[0]}" names a file on another computer. Use a configuration with the ${w} inline (<${w}>...</${w}>), as providers ship them.` };
		/* (quotes, a stray line of a certificate: not a directive's name) */
		if (!KEEP[w] && !FILES[w]) dropped[match(w, /^[a-z0-9-]{1,40}$/) ? w : '?'] = true;
	}

	if (tap) return { ok: false, error: 'This configuration uses a TAP (Ethernet) tunnel. Only TUN tunnels are supported.' };
	if (!length(remotes)) return { ok: false, error: 'The configuration names no server (remote).' };
	if (!client) return { ok: false, error: 'This is not an OpenVPN client configuration (client or tls-client is missing).' };

	for (let r in remotes) {
		if (r.port == null) r.port = port;
		if (r.proto == null) r.proto = proto;
	}

	return { ok: true, remotes, auth, all, cipher, dropped: filter(keys(dropped), (k) => k != 'dev' && k != 'dev-type' && k != 'auth-user-pass') };
}

/* the stored file: what is kept of the import, the device named after the interface */
function store(name, text) {
	const out = [ `# NeoPhoenix: imported OpenVPN configuration for "${name}"`, `dev ${name}`, 'dev-type tun' ];

	const ls = lines(text);
	let cipher = null, data = false;
	const dir = length(filter(ls, (d) => d.word == 'key-direction')) > 0;
	for (let d in ls) {
		if (d.block) {
			if (!BLOCK[d.word]) continue;
			const body = d.word == 'connection' ?
				filter(map(lines(join('\n', d.body)), (c) => c.block ? null : directive(c, CONN)), (l) => l != null) : d.body;
			push(out, `<${d.word}>`, ...body, `</${d.word}>`);
			continue;
		}
		/* "tls-auth ta.key 1" beside its <tls-auth> block: only the direction counts */
		if (FILES[d.word]) {
			if ((d.word in [ 'tls-auth', 'secret' ]) && !dir && match(d.args[1] ?? '', /^[01]$/)) push(out, `key-direction ${d.args[1]}`);
			continue;
		}
		const line = directive(d, KEEP);
		if (line == null) continue;
		if (d.word == 'cipher') cipher = d.args[0];
		if (match(d.word, /^(data|ncp)-ciphers$/)) {
			data = true;
			/* a list without AES-GCM or ChaCha20 (older files: CBC only): those
			   first, the file's own after them. The server picks from its list
			   what both have, and AES-GCM is faster here (and what the Kernel
			   Acceleration needs); a server without them takes the file's */
			const l = d.args[0] ?? '', more = `${d.word} AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305:${l}`;
			if (length(l) && !match(l, /gcm|chacha20/i) && length(more) <= LINE) {
				push(out, more);
				continue;
			}
		}
		push(out, line);
	}
	/* an older file names one cipher: since OpenVPN 2.6 that alone is not used
	   with a server that does not negotiate (Private Internet Access) */
	if (!data && match(cipher ?? '', /^aes-(128|192|256)-(cbc|gcm)$/i)) push(out, `data-ciphers-fallback ${cipher}`);
	return join('\n', out) + '\n';
}

function stat_of(n) {
	const t = readfile(`${RUN}/ovpn-${n}`);
	if (!t) return null;
	const v = {};
	for (let l in split(t, '\n')) {
		const m = match(l, /^([a-z]+)=(.*)$/);
		if (m) v[m[1]] = m[2];
	}
	const num = (f) => +(trim(readfile(`/sys/class/net/${n}/statistics/${f}`) ?? '0'));
	return { server: v.server || null, port: v.port || null, proto: v.proto || null, all: v.all == '1',
		up: +(v.up ?? 0) || null, rx: num('rx_bytes'), tx: num('tx_bytes') };
}

const methods = {
	status: {
		call: function() {
			const installed = access('/usr/sbin/openvpn', 'x');
			const c = cursor();
			c.load('network');
			const tunnels = {};
			const ours = {};

			c.foreach('network', 'interface', (s) => {
				if (s.proto != 'openvpn') return;
				ours[s['.name']] = true;
				tunnels[s['.name']] = stat_of(s['.name']);
			});
			/* files of tunnels no longer configured (removed and applied). Not one
			   just imported, or with a change of its tunnel still staged or waiting
			   for its confirmation (a rollback brings the tunnel back) */
			for (let f in (lsdir(DIR) ?? [])) {
				const m = match(f, /^([a-z][a-z0-9_]{0,14})\.ovpn$/);
				if (m && !ours[m[1]] && time() - (stat(`${DIR}/${f}`)?.mtime ?? 0) > 120 &&
				    sh(`grep -l 'network[.]${m[1]}[.=]' /var/run/rpcd/uci-*/network /var/run/rpcd/snapshot-delta/network 2>/dev/null`) == '')
					unlink(`${DIR}/${f}`);
			}

			return { installed, version: installed ? trim(split(sh('/usr/sbin/openvpn --version 2>/dev/null'), '\n')[0] ?? '') : null, tunnels };
		}
	},

	parse: {
		args: { text: '' },
		call: function(req) {
			return check(req.args?.text);
		}
	},

	save: {
		args: { name: '', text: '' },
		call: function(req) {
			const name = req.args?.name, text = req.args?.text;
			if (!match(name ?? '', NAME)) return { ok: false, error: 'invalid name' };
			const r = check(text);
			if (!r.ok) return r;
			mkdir(DIR, 0700);
			const f = `${DIR}/${name}.ovpn`;
			if (!writefile(`${f}.new`, store(name, text))) return { ok: false, error: `cannot write ${f}` };
			chmod(`${f}.new`, 0600);
			sh(`mv -f '${f}.new' '${f}'`);
			return { ok: true, file: f };
		}
	}
};

return { 'cortex.ovpn': methods };
