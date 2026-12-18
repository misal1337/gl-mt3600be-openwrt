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
// A configuration runs as root: directives that start programs, write
// files or open a management port are dropped (listed in "dropped"), and
// files outside it (ca, cert, key... by name) are refused: providers ship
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

/* never from an imported file: programs, files, ports, the device and the
   routing (netifd and NeoPhoenix do those) */
const DROP = {
	'up': 1, 'down': 1, 'route-up': 1, 'route-pre-down': 1, 'ipchange': 1, 'learn-address': 1,
	'tls-verify': 1, 'auth-user-pass-verify': 1, 'client-connect': 1, 'client-disconnect': 1,
	'client-crresponse': 1, 'tls-crypt-v2-verify': 1, 'script-security': 1, 'plugin': 1,
	'setenv': 1, 'setenv-safe': 1, 'management': 1, 'management-client': 1, 'management-hold': 1,
	'management-query-passwords': 1, 'management-signal': 1, 'management-up-down': 1,
	'management-client-auth': 1, 'management-external-key': 1, 'management-external-cert': 1,
	'log': 1, 'log-append': 1, 'status': 1, 'status-version': 1, 'writepid': 1, 'cd': 1,
	'chroot': 1, 'daemon': 1, 'syslog': 1, 'user': 1, 'group': 1, 'config': 1, 'tmp-dir': 1,
	'dev': 1, 'dev-type': 1, 'dev-node': 1, 'iproute': 1, 'route-noexec': 1, 'ifconfig-noexec': 1,
	'auth-user-pass': 1, 'askpass': 1, 'service': 1, 'echo': 1, 'parameter': 1, 'mlock': 1,
	'persist-tun': 1, 'up-delay': 1, 'up-restart': 1, 'route-delay': 1, 'nobind-device': 1
};

/* directives that name a file: only inline (<ca>...</ca>) is accepted */
const FILES = {
	'ca': 1, 'cert': 1, 'key': 1, 'tls-auth': 1, 'tls-crypt': 1, 'tls-crypt-v2': 1, 'pkcs12': 1,
	'dh': 1, 'crl-verify': 1, 'extra-certs': 1, 'secret': 1, 'http-proxy-user-pass': 1
};

function sh(cmd) {
	const p = popen(cmd, 'r');
	if (!p) return '';
	const out = p.read('all');
	p.close();
	return out ?? '';
}

/* the directives of a .ovpn text, inline blocks kept whole:
   [ { word, args: [...], line, block } ] */
function lines(text) {
	const out = [];
	let block = null;

	for (let l in split(replace(text, /\r/g, ''), '\n')) {
		const t = trim(l);

		if (block) {
			push(block.body, l);
			if (lc(t) == `</${block.word}>`) { push(out, { word: block.word, args: [], line: join('\n', block.body), block: true }); block = null; }
			continue;
		}
		const open = match(t, /^<([a-z0-9-]+)>$/i);
		if (open) { block = { word: lc(open[1]), body: [ t ] }; continue; }
		if (t == '' || substr(t, 0, 1) == '#' || substr(t, 0, 1) == ';') continue;

		const w = split(replace(t, /[ \t]+/g, ' '), ' ');
		push(out, { word: lc(replace(w[0], /^--/, '')), args: slice(w, 1), line: t, block: false });
	}
	if (block) push(out, { word: '__open', args: [ block.word ], line: '', block: true });
	return out;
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

		if (w == '__open') return { ok: false, error: `The <${d.args[0]}> block is not closed.` };
		if (d.block) continue;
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
		if (FILES[w] && length(d.args) && !inline[w] && d.args[0] != '[inline]')
			return { ok: false, error: `"${w} ${d.args[0]}" names a file on another computer. Use a configuration with the ${w} inline (<${w}>...</${w}>), as providers ship them.` };
		if (DROP[w]) dropped[w] = true;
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

	let cipher = null, data = false;
	for (let d in lines(text)) {
		if (!d.block && DROP[d.word]) continue;
		if (!d.block && d.word == 'cipher') cipher = d.args[0];
		if (!d.block && match(d.word, /^(data|ncp)-ciphers$/)) {
			data = true;
			/* a list without AES-GCM or ChaCha20 (older files: CBC only): those
			   first, the file's own after them. The server picks from its list
			   what both have, and AES-GCM is faster here (and what the Kernel
			   Acceleration needs); a server without them takes the file's */
			const l = d.args[0] ?? '';
			if (length(l) && !match(l, /gcm|chacha20/i)) {
				push(out, `${d.word} AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305:${l}`);
				continue;
			}
		}
		push(out, d.line);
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
