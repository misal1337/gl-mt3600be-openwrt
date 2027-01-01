'use strict';
'require baseclass';
'require rpc';
'require poll';
'require uci';

/*
 * Shared data layer for the Cortex views. Everything comes from rpc calls
 * LuCI already exposes: system, network.interface, network.device,
 * luci-rpc (radios, devices, host hints, DHCP leases), luci
 * (built-in ports), iwinfo (radio state and association lists of active
 * interfaces) and rpcd's file object (bridge forwarding table, to tell
 * which port a wired client sits behind).
 *
 * Everything a page needs first goes out in one batched ubus request, so
 * a page costs one round trip for its data (two with Wi-Fi clients).
 * Licensed to the public under the Apache License 2.0.
 */

const callBoard = rpc.declare({ object: 'system', method: 'board' });
const callLogo = rpc.declare({ object: 'cortex.isp', method: 'logo', params: [ 'asn' ] });

/*
 * A provider's logo by AS number: ui.com's; without one there, the icon of the
 * provider's website (the router finds the site, cortex.isp logo; the picture
 * is Google's or DuckDuckGo's); else a badge with the first letters of its name.
 * What none() makes, mostly a globe, only while nobody has answered. sites: the answers of
 * this page view, asn -> Promise of the second address or null.
 */
const sites = {}, known = {}, badges = {};
/* "G-Core Labs" -> GL, "Vi" -> VI: letters on a colour that stays the same for the AS */
const badge = (asn, name) => {
	const all = String(name || '').split(/[^\p{L}\p{N}]+/u).filter((x) => x);
	/* "PT Mitra ...", "SIA ...": the legal form is not the name */
	const own = all.filter((x) => !/^(pt|cv|sia|uab|ooo|zao|the|ltd|llc|inc|sa|ag|as|ab|bv|gmbh)$/i.test(x)), w = own.length ? own : all;
	const t = (w.length > 1 ? [ ...w[0] ][0] + [ ...w[1] ][0] : [ ...(w[0] || '') ].slice(0, 2).join('')).toUpperCase();

	return t ? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="9" fill="hsl(${asn * 47 % 360},45%,42%)"/><text x="20" y="26.5" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="18" font-weight="600" fill="#fff" text-anchor="middle">${t}</text></svg>`)}` : null;
};
const uiLogo = (asn) => `https://static.ui.com/asn/${asn}_101x101.png`;
const siteLogo = (asn) => sites[asn] ??= (async () => {
	for (let i = 0; i < 12; i++) {
		const r = await L.resolveDefault(callLogo(+asn), null);
		/* nobody answered: not "none", the next time it is drawn asks again */
		if (r?.error) break;
		if (r && !r.pending) {
			badges[asn] = badge(asn, r.name);
			return known[asn] = !/^[a-z0-9.-]+$/.test(r.site || '') ? badges[asn] :
				r.from == 'ddg' ? `https://icons.duckduckgo.com/ip3/${r.site}.ico` : `https://www.google.com/s2/favicons?domain=${r.site}&sz=128`;
		}
		await new Promise((ok) => window.setTimeout(ok, 2500));
	}
	delete sites[asn];
	return null;
})();
const callInfo = rpc.declare({ object: 'system', method: 'info' });
const callIfaces = rpc.declare({ object: 'network.interface', method: 'dump', expect: { 'interface': [] } });
const callDevStatus = rpc.declare({ object: 'network.device', method: 'status', params: [ 'name' ] });
const callDevices = rpc.declare({ object: 'luci-rpc', method: 'getNetworkDevices', expect: { '': {} } });
/*
 * The radios, as LuCI's own views get them: luci-rpc getWirelessDevices
 * (netifd's status plus iwinfo per radio, ~150 ms here), which lists them
 * while they are disabled too. netifd's network.wireless status is faster
 * but rejects the ubus_rpc_session argument the HTTP gateway adds to every
 * call ("Invalid argument"), so it is only the fallback. iwinfo per
 * interface is asked only for running interfaces.
 */
const callWireless = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', expect: { '': {} } });
const callWirelessNetifd = rpc.declare({ object: 'network.wireless', method: 'status', expect: { '': {} } });
const callIwinfo = rpc.declare({ object: 'iwinfo', method: 'info', params: [ 'device' ], expect: { '': {} } });
const callHints = rpc.declare({ object: 'luci-rpc', method: 'getHostHints', expect: { '': {} } });
/* the same answer from cortex.extra in ~20 ms (luci-rpc takes ~250) */
const callHintsFast = rpc.declare({ object: 'cortex.extra', method: 'hints', expect: { '': {} } });
let hintsP = null, hintsAt = 0;
const callLeases = rpc.declare({ object: 'luci-rpc', method: 'getDHCPLeases', expect: { '': {} } });
const callPortsRaw = rpc.declare({ object: 'luci', method: 'getBuiltinEthernetPorts', expect: { 'result': [] } });
const callUsbPorts = rpc.declare({ object: 'cortex.extra', method: 'usbports', expect: { 'ports': [] } });
/* the built-in ports in name order everywhere (eth0 before eth1, lan2 before lan10),
   then the USB Ethernet adapters on the LAN (gone again once unplugged) */
/* the board's WAN port on a router whose LAN ports are numbered (lan1, lan2 ...):
   eth1 on the Flint 2, "WAN" on its case */
const wanPorts = new Set();
/* port -> { role, label } as set up now (namePorts) */
let portNames = {};
const noteWan = (l) => {
	if ((Array.isArray(l) ? l : []).some((p) => /^lan\d+$/.test(p?.device)))
		l.filter((p) => p.role == 'wan').forEach((p) => wanPorts.add(p.device));
	return l;
};
const callPorts = () => Promise.all([ callPortsRaw(), L.resolveDefault(callUsbPorts(), []) ]).then(([ l, u ]) =>
	(Array.isArray(noteWan(l)) ? l : []).slice().sort((a, b) =>
		String(a?.device ?? "").localeCompare(String(b?.device ?? ""), undefined, { numeric: true }))
	.concat((Array.isArray(u) ? u : []).map((p) => ({ device: p.name, role: 'lan', usb: true,
		usb_speed: p.usb_speed, product: p.product }))));
const callAssoc = rpc.declare({ object: 'iwinfo', method: 'assoclist', params: [ 'device' ], expect: { 'results': [] } });
const callList = rpc.declare({ object: 'file', method: 'list', params: [ 'path' ], expect: { 'entries': [] } });
const callUci = rpc.declare({ object: 'uci', method: 'get', params: [ 'config' ], expect: { 'values': {} } });
const callRead = rpc.declare({ object: 'file', method: 'read', params: [ 'path', 'base64' ], expect: { 'data': '' } });
const callExec = rpc.declare({ object: 'file', method: 'exec', params: [ 'command', 'params' ] });

/* Client identification (package cortex-clientid), when installed. */
const callIdent = rpc.declare({ object: 'cortex.clientid', method: 'list', expect: { '': {} } });
const callIdentSet = rpc.declare({ object: 'cortex.clientid', method: 'set_alias', params: [ 'mac', 'name', 'icon', 'class', 'note', 'vendor', 'model' ] });
const callIdentRemove = rpc.declare({ object: 'cortex.clientid', method: 'remove', params: [ 'mac' ] });
const callIdentDel = rpc.declare({ object: 'cortex.clientid', method: 'del_alias', params: [ 'mac' ] });
const callImageSet = rpc.declare({ object: 'cortex.clientid', method: 'set_image', params: [ 'mac', 'data' ] });
const callImageDel = rpc.declare({ object: 'cortex.clientid', method: 'del_image', params: [ 'mac' ] });

/* own client pictures: uploads up to 1 MB, stored as at most 20 KB at the
   size of the largest ui.com picture the pages ask for (128 px: 2x of the
   48 px client list box, 1x of the 2x topology box) */
const IMG_UPLOAD_MAX = 1024 * 1024, IMG_STORE_MAX = 20480, IMG_SIDE = 128;
const callIdentRefresh = rpc.declare({ object: 'cortex.clientid', method: 'refresh', params: [ 'mac' ] });
const callIdentGetSet = rpc.declare({ object: 'cortex.clientid', method: 'get_settings', expect: { '': {} } });
const callIdentSetSet = rpc.declare({ object: 'cortex.clientid', method: 'set_settings', params: [ 'device_icons' ], expect: { '': {} } });
const callIdentSearch = rpc.declare({ object: 'cortex.clientid', method: 'search_devices', params: [ 'q', 'category', 'limit' ], reject: true });
const callIdentOverride = rpc.declare({ object: 'cortex.clientid', method: 'set_override', params: [ 'mac', 'dev_id', 'glyph' ], reject: true });

/*
 * Device images, as the UniFi Network app shows them: cortex-clientid
 * matches each client to a device of Ubiquiti's public device list
 * (dev_id) or at least to a vendor (dev_vendor_id), and the browser loads
 * the PNG straight from Ubiquiti's server. Sizes the server has: 25, 51,
 * 101, 129 and 257 px square. Settings > System > Appearance turns this
 * off ("Device icons from ui.com"); the theme's glyphs are the fallback.
 */
const FP_BASE = 'https://static.ui.com/fingerprint/0/';
const FP_SIZES = [ 25, 51, 101, 129, 257 ];
let devIcons = null;

/* Device class (or icon key) -> device glyph in the theme sprite. */
const CLASS_GLYPH = {
	phone: 'phone', tablet: 'tablet', laptop: 'laptop', desktop: 'desktop', tv: 'tv', streaming: 'streaming',
	speaker: 'speaker', console: 'console', printer: 'printer', camera: 'camera', iot: 'iot', network: 'switch',
	server: 'server', watch: 'watch', router: 'router', switch: 'switch', ap: 'ap', generic: 'generic'
};

/* nlbwmon readings per MAC, for rates while cortex-clientid is not running */
const fallbackPrev = {};

const snapshotCache = new Map();

function snapshotField(name, read, polling, fallback) {
	const cached = snapshotCache.get(name);
	if (polling && cached && Date.now() - cached.time < 60000)
		return Promise.resolve(cached.value);

	return read().then((value) => {
		snapshotCache.set(name, { time: Date.now(), value });
		return value;
	}).catch(() => fallback);
}

/* Per-session memory (bridge names and member port numbers), so the bridge
   lookups need no extra round trips after the first page. */
function memo(key, val) {
	try {
		if (val === undefined)
			return JSON.parse(sessionStorage.getItem(`cortex.${key}`) || 'null');

		sessionStorage.setItem(`cortex.${key}`, JSON.stringify(val));
	}
	catch (e) {}

	return null;
}

function quiet(p, fallback) {
	return Promise.resolve(p).catch(() => fallback);
}

function upper(mac) {
	return String(mac || '').toUpperCase();
}

const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const LL6_RE = /^fe80:/i;

/* IPv6 order: global first, then ULA, link-local last. */
function rank6(a) {
	return LL6_RE.test(a) ? 2 : /^f[cd]/i.test(a) ? 1 : 0;
}

/* Adds addresses once. odhcpd's DHCPv6 leases carry them as host routes
   ("2001:db8::5/128") while the neighbour table has them bare, so the
   prefix length goes and IPv6 is compared lower-case. */
function addAddrs(list, addrs) {
	(addrs || []).forEach((a) => {
		a = String(a || '').replace(/\/(32|128)$/, '');
		if (a.indexOf(':') >= 0) a = a.toLowerCase();
		if (a && list.indexOf(a) < 0)
			list.push(a);
	});
}

function bandOf(radio) {
	const band = radio?.config?.band;
	const freq = radio?.iwinfo?.frequency;

	if (band == '6g' || freq > 5900) return '6 GHz';
	if (band == '5g' || freq > 4900) return '5 GHz';
	if (band == '60g') return '60 GHz';

	return '2.4 GHz';
}

/* Parse /sys/class/net/<bridge>/brforward (struct __fdb_entry, 16 bytes). */
function parseFdb(b64) {
	const out = [];
	let bin;

	try { bin = atob(b64 || ''); }
	catch (e) { return out; }

	for (let o = 0; o + 16 <= bin.length; o += 16) {
		if (bin.charCodeAt(o + 7))
			continue; /* is_local */

		const mac = [];

		for (let i = 0; i < 6; i++)
			mac.push(('0' + bin.charCodeAt(o + i).toString(16)).slice(-2));

		out.push({
			mac: mac.join(':').toUpperCase(),
			port: bin.charCodeAt(o + 6) | (bin.charCodeAt(o + 12) << 8),
			age: (bin.charCodeAt(o + 8) | (bin.charCodeAt(o + 9) << 8) |
			      (bin.charCodeAt(o + 10) << 16) | (bin.charCodeAt(o + 11) << 24)) / 100
		});
	}

	return out;
}

/* Device glyph (d-* in the theme sprite) guessed from the host name. */
function guessKind(name, wireless) {
	const n = String(name || '').toLowerCase();

	if (/iphone|android|pixel|galaxy|oneplus|xiaomi|redmi|phone|oppo|vivo|realme/.test(n)) return 'phone';
	if (/ipad|tablet|kindle|\btab\b/.test(n)) return 'tablet';
	if (/macbook|laptop|notebook|thinkpad|book|\bpc\b|desktop|imac|mac-?mini|workstation/.test(n)) return 'laptop';
	if (/tv|chromecast|roku|firestick|appletv|shield|bravia/.test(n)) return 'tv';
	if (/nas|server|pi\b|raspberry|proxmox|synology|qnap|unraid/.test(n)) return 'server';
	if (/router|gateway|udm|switch|\bap\b|access-?point|mesh/.test(n)) return 'router';

	return wireless ? 'phone' : 'generic';
}

/* "1000" -> "GbE" the way link speeds are usually abbreviated. */
function speedName(mbps) {
	if (!(mbps > 0)) return null;
	if (mbps >= 10000) return `${mbps / 1000} GbE`;
	if (mbps > 1000) return `${(mbps / 1000).toFixed(1).replace(/\.0$/, '')} GbE`;
	if (mbps == 1000) return 'GbE';
	if (mbps == 100) return 'FE';

	return `${mbps} Mbps`;
}

function ip4num(ip) {
	const m = String(ip || '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);

	return m ? (((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + (+m[4])) : null;
}

return baseclass.extend({
	/* the first address to try for an AS number's logo, or null */
	asnLogo: (asn) => +asn > 0 ? known[+asn] || uiLogo(+asn) : null,

	/* the one to try after it failed: a promise of an address or null */
	asnLogo2: (asn, failed) => failed == uiLogo(+asn) ? siteLogo(+asn) :
		Promise.resolve(failed != badges[+asn] ? badges[+asn] || null : null),

	/* the logo as an <img> (attrs: its class, size, alt); none(): what stands in for a missing one */
	asnImg(asn, attrs, none) {
		const url = this.asnLogo(asn);
		if (!url || known[+asn] === null) return none();
		const make = (src) => {
			const img = E('img', Object.assign({ 'alt': '', 'referrerpolicy': 'no-referrer', 'loading': 'lazy', 'src': src }, attrs));

			img.addEventListener('error', () => {
				const gap = none();
				img.replaceWith(gap);
				this.asnLogo2(asn, src).then((u) => { if (u) gap.replaceWith(make(u)); });
			});
			return img;
		};
		return make(url);
	},

	fmtBytes(n) {
		n = +n || 0;
		const u = [ 'B', 'KB', 'MB', 'GB', 'TB' ];
		let i = 0;

		while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }

		return `${n >= 100 || i == 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
	},

	fmtRate(bps) {
		bps = +bps || 0;
		const u = [ 'bps', 'Kbps', 'Mbps', 'Gbps' ];
		let i = 0;

		while (bps >= 1000 && i < u.length - 1) { bps /= 1000; i++; }

		return `${bps >= 100 || i == 0 ? bps.toFixed(0) : bps.toFixed(1)} ${u[i]}`;
	},

	fmtDuration(s) {
		s = Math.max(0, Math.floor(+s || 0));
		const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;

		if (d) return `${d}d ${h}h`;
		if (h) return `${h}h ${m}m`;
		if (m) return `${m}m`;

		return `${s}s`;
	},

	/* poll.add, minus the run it makes at once when it starts the poller:
	   the view has just loaded the same data, so that run only doubled the
	   page's first requests */
	poll(fn, interval) {
		const t0 = Date.now();

		return poll.add(() => Date.now() - t0 < 2000 ? Promise.resolve() : fn(), interval);
	},

	board() { return quiet(callBoard(), {}); },
	info() { return quiet(callInfo(), {}); },
	devStatus(name) { return quiet(callDevStatus(name), null); },

	kick(ifname, mac) {
		return rpc.declare({
			object: `hostapd.${ifname}`,
			method: 'del_client',
			params: [ 'addr', 'deauth', 'reason', 'ban_time' ]
		})(mac, true, 5, 0);
	},

	/* Bridge forwarding tables: { MAC: { port: 'lan1', bridge: 'br-lan', age } } */
	loadFdb(bridges) {
		return Promise.all(bridges.map((br) => {
			const base = `/sys/class/net/${br}`;

			return Promise.all([
				quiet(callRead(`${base}/brforward`, true), ''),
				quiet(callList(`${base}/brif`), [])
			]).then(([ fdb, ports ]) => {
				/* with the inode: a port that left the bridge and came back (reboot,
				   Wi-Fi restart) has a new one, and often another number */
				const names = ports.map((p) => `${p.name}:${p.inode}`).sort().join(' ');
				const known = memo(`brif.${br}`);

				return (known?.names == names ? Promise.resolve(known.byNo) : Promise.all(ports.map((p) =>
					quiet(callRead(`${base}/brif/${p.name}/port_no`, false), '').then((no) => [ parseInt(no, 16), p.name ])
				)).then((pairs) => {
					const byNo = {};
					pairs.forEach(([ no, name ]) => { if (!isNaN(no)) byNo[no] = name; });
					memo(`brif.${br}`, { names, byNo });

					return byNo;
				})).then((byNo) => parseFdb(fdb).map((e) => ({ mac: e.mac, port: byNo[e.port], bridge: br, age: e.age })));
			});
		})).then((lists) => {
			const map = {};

			lists.forEach((l) => l.forEach((e) => {
				if (e.port && (!map[e.mac] || map[e.mac].age > e.age))
					map[e.mac] = e;
			}));

			return map;
		});
	},

	/*
	 * nlbwmon per-MAC counters for the current accounting period and the
	 * live rate per MAC: { conns, rx, tx, down, up } (bytes, bit/s). The
	 * client collector samples nlbwmon every 30 s and computes the rates
	 * (cortex.clientid list -> rates), so the browser does not run nlbw.
	 * Only while the collector is off or down is nlbw run here; the rates
	 * then come from this tab's own readings (null on the first one).
	 * Resolves to null when nlbwmon is missing or the ACL does not allow it.
	 */
	loadNlbw(ident) {
		const rates = ident?.rates;

		if (rates && typeof rates == 'object') {
			const out = {};

			Object.keys(rates).forEach((m) => out[upper(m)] = rates[m]);

			return Promise.resolve(out);
		}

		return quiet(callExec('/usr/sbin/nlbw', [ '-c', 'json', '-g', 'mac' ]), null).then((res) => {
			let j = null;

			try { j = (res && res.code == 0) ? JSON.parse(res.stdout) : null; }
			catch (e) { j = null; }

			if (!j || !Array.isArray(j.columns))
				return null;

			const col = {};
			const out = {};

			j.columns.forEach((c, i) => col[c] = i);

			const now = Date.now();

			(j.data || []).forEach((r) => {
				const mac = upper(r[col.mac]);
				const e = { conns: r[col.conns], rx: r[col.rx_bytes], tx: r[col.tx_bytes], down: null, up: null };
				const p = fallbackPrev[mac];

				/* the rule of history.rates() in the collector: rate from the
				   last two different readings, idle after 65 s unchanged */
				if (!p || p.rx != e.rx || p.tx != e.tx) {
					if (p && now > p.t)
						p.rate = [ Math.max(0, (e.rx - p.rx) * 8000 / (now - p.t)), Math.max(0, (e.tx - p.tx) * 8000 / (now - p.t)) ];

					fallbackPrev[mac] = { t: now, rx: e.rx, tx: e.tx, rate: p?.rate };
				}

				const q = fallbackPrev[mac];

				if (q.rate && now - q.t < 65000) { e.down = q.rate[0]; e.up = q.rate[1]; }
				else if (p) { e.down = 0; e.up = 0; }

				out[mac] = e;
			});

			Object.keys(fallbackPrev).forEach((m) => { if (!out[m]) delete fallbackPrev[m]; });

			return out;
		});
	},

	/* Radio and association data, also used by Settings without client details. */
	wireless() {
		/* asked along with the first questions, for the networks seen last time */
		const seen = memo('wifs') || [], ahead = {};
		seen.forEach((n) => { ahead[n] = [ quiet(callAssoc(n), []), quiet(callIwinfo(n), {}) ]; });

		return quiet(callWireless(), {}).then((w) => Object.keys(w || {}).length ? w : quiet(callWirelessNetifd(), {})).then((wireless) => {
			const radios = [];
			const wifaces = [];

			Object.keys(wireless || {}).sort().forEach((name) => {
				const r = wireless[name] || {};
				const radio = {
					name: name,
					up: !!r.up,
					disabled: !!r.disabled || !!r.config?.disabled,
					band: bandOf(r),
					channel: r.config?.channel,
					htmode: r.config?.htmode,
					txpower: r.iwinfo?.txpower ?? null,
					hwmodes: r.iwinfo?.hwmodes_text ?? null,
					ifaces: []
				};

				(r.interfaces || []).forEach((wi) => {
					const w = {
						radio: radio,
						section: wi.section,
						ifname: wi.ifname,
						ssid: wi.config?.ssid,
						mode: wi.config?.mode,
						network: (wi.config?.network || [])[0],
						up: !!wi.ifname && radio.up,
						clients: []
					};

					radio.ifaces.push(w);
					wifaces.push(w);
				});

				radios.push(radio);
			});

			const now = wifaces.filter((w) => w.up).map((w) => w.ifname);
			if (now.join() != seen.join()) memo('wifs', now);

			return Promise.all([
				Promise.all(wifaces.map((w) => w.up ? ahead[w.ifname]?.[0] ?? quiet(callAssoc(w.ifname), []) : [])),
				Promise.all(wifaces.map((w) => w.up ? ahead[w.ifname]?.[1] ?? quiet(callIwinfo(w.ifname), {}) : {}))
			]).then(([ assocs, iw ]) => {
				assocs.forEach((list, i) => { wifaces[i].clients = list || []; });
				iw.forEach((x, i) => {
					const w = wifaces[i];

					if (x.ssid) w.ssid = x.ssid;
					/* the configured mode ('ap', 'sta') stays: iwinfo says 'Master', 'Client' */
					if (x.mode && !w.mode) w.mode = x.mode;
					if (x.channel) w.radio.channel = x.channel;
					if (x.txpower != null) w.radio.txpower = x.txpower;
					if (x.hwmodes_text) w.radio.hwmodes = x.hwmodes_text;
					if (x.frequency > 4900 && !w.radio.band.indexOf('2.4')) w.radio.band = x.frequency > 5900 ? '6 GHz' : '5 GHz';
				});

				return { radios, wifaces };
			});
		});
	},

	/*
	 * One snapshot of everything the views draw. Each call degrades to an
	 * empty value on error, so a box without Wi-Fi, WAN or DHCP still renders.
	 */
	load(polling = false, { bandwidth = true } = {}) {
		// Devices reads interface counters and does not display per-client rates.
		/* the bridge tables go out with the first batch, for the bridges seen last time */
		const guess = memo('bridges') || [ 'br-lan' ];
		const fdbGuess = quiet(this.loadFdb(guess), {});
		/* the client list carries the collector's nlbwmon rates */
		const identP = quiet(callIdent(), null);

		return Promise.all([
			snapshotField('board', callBoard, polling, {}),
			this.info(),
			quiet(callIfaces(), []),
			quiet(callDevices(), {}),
			this.wireless(),
			this.hints(),
			quiet(callLeases(), {}),
			snapshotField('ports', callPorts, polling, []),
			quiet(callUci('network'), {}),
			bandwidth ? identP.then((ident) => this.loadNlbw(ident)) : null,
			identP,
			this.deviceIcons(),
			/* the connections' names, for build() and the views */
			this.labels()
		]).then(([ board, info, ifaces, devices, { radios, wifaces }, hints, leases, ports, netcfg, nlbw, ident ]) => {
			const bridges = Object.keys(devices).filter((d) => devices[d].bridge || devices[d].devtype == 'bridge');

			const same = bridges.slice().sort().join() == guess.slice().sort().join();

			if (!same) memo('bridges', bridges);

			return (same ? fdbGuess : quiet(this.loadFdb(bridges), {})).then((fdb) =>
				this.build({ board, info, ifaces, devices, radios, wifaces, hints, leases, ports, fdb, netcfg, nlbw, ident }));
		});
	},

	build(d) {
		const own = {};
		const clients = {};

		Object.keys(d.devices).forEach((n) => {
			const mac = upper(d.devices[n].mac);
			if (mac) own[mac] = true;
		});

		/* Default route: the one the kernel uses (lowest metric; a WAN
		 * wins a tie over a LAN gateway kept as fallback). */
		let uplink = null;
		const wans = [];
		const cands = [];

		d.ifaces.forEach((i) => {
			if (i.interface == 'loopback')
				return;

			const routes = (i.route || []).filter((r) => r.target == '0.0.0.0' && r.mask == 0);
			const cfg = (d.netcfg || {})[i.interface] || {};

			/* netifd does not list a static interface's gateway as a route */
			if (!routes.length && i.up && cfg.proto == 'static' && cfg.gateway && cfg.gateway != '0.0.0.0')
				routes.push({ target: '0.0.0.0', mask: 0, nexthop: cfg.gateway, static: true });

			if (!(i['dns-server'] || []).length && cfg.dns)
				i['dns-server'] = Array.isArray(cfg.dns) ? cfg.dns : String(cfg.dns).split(/\s+/);

			const routes6 = (i.route || []).filter((r) => r.target == '::' && r.mask == 0);
			const isWan = /^wan|^wwan|^pppoe|^gpon|^modem/.test(i.interface) || routes.length || routes6.length;

			if (isWan && i.interface != 'lan')
				wans.push(i);

			if (i.up && (routes.length || routes6.length))
				cands.push({ iface: i, gateway: (routes[0] || routes6[0]).nexthop, v4: routes.length > 0,
					metric: +((routes[0] || routes6[0]).metric ?? i.metric ?? 0), wan: isWan && i.interface != 'lan' });
		});
		/* IPv4 routes first (the dashboard's address and gateway are IPv4),
		 * then metric, then a WAN before the LAN */
		cands.sort((a, b) => (b.v4 - a.v4) || (a.metric - b.metric) || (b.wan - a.wan));
		if (cands.length) {
			const c = cands[0], i = c.iface;
			const dev = String(i.device || '');
			const cfg = (d.netcfg || {})[i.interface] || {};

			uplink = { iface: i, gateway: c.gateway, metric: c.metric,
				/* fibre: PPPoE/IPoE on the GPON netdev (pon0 or a VLAN on it) */
				kind: /^pon\d/.test(dev) ? 'fibre' : c.wan ? 'wan' : 'lan',
				device: i.l3_device || dev, port: dev.split('.')[0],
				vlan: (/\.(\d+)$/.exec(dev) || [])[1] || null, proto: cfg.proto || i.proto,
				fallback: cands.slice(1).map((x) => x.iface.interface) };
		}

		/* the IPv4 subnets of the WAN interfaces: [ network, prefix length ] */
		const ip4n = (a) => String(a).split('.').reduce((n, o) => n * 256 + (+o), 0);
		const inNet = (a, net, bits) => bits > 0 && Math.floor(ip4n(a) / 2 ** (32 - bits)) == Math.floor(net / 2 ** (32 - bits));
		const wanNets = wans.flatMap((i) => (i['ipv4-address'] || []).map((x) => [ ip4n(x.address), +x.mask ]))
			.filter(([ , bits ]) => bits >= 8 && bits < 32);

		/* what our own radio is connected to as a client (Repeater, WDS): the
		   other network's access point, not a device of this one */
		const upstream = {};

		d.wifaces.forEach((w) => { if (w.mode == 'sta') w.clients.forEach((s) => { upstream[upper(s.mac)] = true; }); });

		const touch = (mac) => {
			mac = upper(mac);

			/* One device per MAC; entries without a usable MAC (incomplete
			 * neighbours, blank leases) never create a device. */
			if (!MAC_RE.test(mac) || own[mac] || upstream[mac] || mac == '00:00:00:00:00:00' || mac == 'FF:FF:FF:FF:FF:FF')
				return null;

			return (clients[mac] ??= { mac: mac, ipaddrs: [], ip6addrs: [], wireless: null, lease: null });
		};

		Object.keys(d.hints || {}).forEach((mac) => {
			const h = d.hints[mac];
			const c = touch(mac);

			if (!c) return;

			c.name = c.name || h.name;
			addAddrs(c.ipaddrs, h.ipaddrs);
			addAddrs(c.ip6addrs, h.ip6addrs);
			c.seen = true;
		});

		(d.leases.dhcp_leases || []).forEach((l) => {
			const c = touch(l.macaddr);

			if (!c) return;

			c.lease = l;
			c.name = c.name || l.hostname;

			if (l.ipaddr && c.ipaddrs.indexOf(l.ipaddr) < 0)
				c.ipaddrs.unshift(l.ipaddr);
		});

		(d.leases.dhcp6_leases || []).forEach((l) => {
			const c = touch(l.macaddr);

			if (!c) return;

			c.lease6 = l;
			c.name = c.name || l.hostname;
			addAddrs(c.ip6addrs, l.ip6addrs || (l.ip6addr ? [ l.ip6addr ] : []));
		});

		d.wifaces.forEach((w) => {
			w.clients.forEach((s) => {
				const c = touch(s.mac);

				if (!c) return;

				c.wireless = { iface: w, sta: s };
				c.seen = true;
			});
		});

		this.namePorts(d);

		/* a client is the upstream gateway only when the route goes through it */
		const gw = uplink?.kind == 'lan' ? uplink.gateway : null;
		const hidden = [];

		/* IPv4 subnets of the configured interfaces, to name a client's network. */
		const subnets = [];

		d.ifaces.forEach((i) => (i['ipv4-address'] || []).forEach((a) => {
			const n = ip4num(a.address), bits = +a.mask;

			if (n != null && bits > 0 && i.interface != 'loopback')
				subnets.push({ name: i.interface, net: (n >>> (32 - bits)), bits });
		}));

		const nets = (ip) => {
			const n = ip4num(ip);
			const s = (n == null) ? null : subnets.filter((x) => (n >>> (32 - x.bits)) == x.net)[0];

			return s ? (s.name.length <= 4 ? s.name.toUpperCase() : s.name) : null;
		};
		const idents = {};

		Object.keys(d.ident?.clients || {}).forEach((m) => idents[upper(m)] = d.ident.clients[m]);

		/* removed by the user, and not heard since */
		const gone = {};

		L.toArray(d.ident?.removed).forEach((m) => gone[upper(m)] = true);

		/* The neighbour table keeps a device that was unplugged, and its lease
		   runs on for hours: what counts is when the collector last heard it
		   (it asks quiet devices itself). Only for devices it watches: on the
		   LAN, with the address it knows. */
		const silent = (c) => {
			const id = idents[c.mac], now = d.ident?.now;

			return !!(now && d.ident.running && now - (d.ident.started ?? now) > 600 && id?.last_seen && id.ipaddr &&
				c.ipaddrs.indexOf(id.ipaddr) >= 0 && now - id.last_seen > 600);
		};

		const list = Object.keys(clients).filter((mac) => !gone[mac] || clients[mac].wireless).map((mac) => {
			const c = clients[mac];
			const port = d.fdb[mac];

			/* not in the neighbour table (AP mode: the router in front talks to
			   it): the address the collector saw it use */
			if (!c.ipaddrs.length && (c.wireless || c.seen) && idents[mac]?.ipaddr)
				c.ipaddrs.push(idents[mac].ipaddr);

			c.ip6addrs.sort((a, b) => rank6(a) - rank6(b));
			c.ip = c.ipaddrs[0] || c.ip6addrs.filter((a) => !LL6_RE.test(a))[0] || c.ip6addrs[0] || '';

			/* A MAC known only by an IPv6 link-local address, with no IPv4,
			 * lease, hostname or Wi-Fi association, says nothing about which
			 * device it is: often another interface or randomised MAC of a
			 * host that is already listed. Keep it out of the device list. */
			c.llonly = !c.ipaddrs.length && !c.lease && !c.lease6 && !c.name && !c.wireless &&
				c.ip6addrs.every((a) => LL6_RE.test(a));
			c.port = c.wireless ? null : port?.port;
			c.gateway = !!(gw && c.ipaddrs.indexOf(gw) >= 0);

			/* Name: alias > identified name > lease hostname > IP. The
			   backend's name already prefers the alias. */
			const id = idents[mac];

			c.hostname = c.name;
			c.ident = id || null;
			c.name = id?.name || c.name;
			c.display = c.name || c.ipaddrs[0] || mac;
			c.kind = c.gateway ? 'router' : CLASS_GLYPH[id?.icon] || CLASS_GLYPH[id?.class] || guessKind(c.name, !!c.wireless);
			c.os = id?.os || null;
			c.model = id?.model || null;
			c.dev = c.gateway ? null : this.devOf(id);
			/* unnamed: the matched device's name, as UniFi shows it */
			c.display = c.name || (devIcons && c.dev?.id ? c.dev.name : null) || c.ipaddrs[0] || mac;
			c.online = !!(c.wireless || ((c.seen || (c.lease && (c.lease.expires == null || c.lease.expires > 0))) && !silent(c)));

			if (c.wireless) {
				const s = c.wireless.sta;
				c.signal = s.signal;
				c.rxrate = (s.rx?.rate || 0) * 1000;
				c.txrate = (s.tx?.rate || 0) * 1000;
				c.rxbytes = s.rx?.bytes;
				c.txbytes = s.tx?.bytes;
				c.uptime = s.connected_time;
				c.via = `${c.wireless.iface.ssid || '?'} · ${c.wireless.iface.radio.band}`;
			}
			else {
				c.via = c.port ? this.portLabel(c.port) : _('Wired');
			}

			const pdev = c.port ? d.devices[c.port]?.link : null;
			const nl = d.nlbw ? d.nlbw[mac] : null;

			c.vendor = this.vendorOf(id, mac);
			c.network = nets(c.ip);
			c.tech = c.wireless ? c.wireless.iface.radio.band : speedName(pdev?.speed);
			c.experience = this.experience(c, pdev);
			c.rx_bytes = nl ? nl.rx : null;
			c.tx_bytes = nl ? nl.tx : null;
			c.down = nl ? nl.down : null;
			c.up = nl ? nl.up : null;
			c.activity = (c.down != null) ? c.down + c.up : null;
			c.conns = nl ? nl.conns : null;

			return c;
		}).filter((c) => {
			if (c.llonly)
				hidden.push(c);

			/* Clients are the LAN's: hosts seen only on a WAN (the upstream
			 * gateway, other devices of the network the WAN is plugged into)
			 * are not listed. A wired host counts as WAN-side when every
			 * IPv4 address it has lies in a WAN interface's subnet. */
			const wanSide = !c.wireless && !c.lease && c.ipaddrs.length > 0 &&
				c.ipaddrs.every((a) => wanNets.some(([ net, bits ]) => inNet(a, net, bits)));

			return !c.llonly && !wanSide;
		}).sort((a, b) => (b.gateway - a.gateway) || (b.online - a.online) ||
			String(a.display).localeCompare(String(b.display), undefined, { numeric: true }));

		/* Devices seen earlier in this browser session stay listed as
		   offline after they drop out of the neighbour table. */
		let seen = {};

		try { seen = JSON.parse(sessionStorage.getItem('cortex.seen')) || {}; }
		catch (e) { seen = {}; }

		list.forEach((c) => {
			if (c.online)
				seen[c.mac] = { name: c.name, ip: c.ip, kind: c.kind };
		});

		Object.keys(seen).forEach((mac) => {
			if (gone[mac])
				delete seen[mac];

			if (clients[mac] || gone[mac] || upstream[mac])
				return;

			const o = seen[mac];
			const id = idents[mac];
			const name = id?.name || o.name;

			list.push({
				mac: mac, ipaddrs: o.ip && o.ip.indexOf(':') < 0 ? [ o.ip ] : [], ip6addrs: [], ip: o.ip || '',
				name: name, display: name || o.ip || mac, kind: CLASS_GLYPH[id?.icon] || CLASS_GLYPH[id?.class] || o.kind || 'generic',
				ident: id || null, os: id?.os || null, model: id?.model || null, dev: this.devOf(id),
				online: false, stale: true, via: '', vendor: this.vendorOf(id, mac)
			});
		});

		try { sessionStorage.setItem('cortex.seen', JSON.stringify(seen)); }
		catch (e) {}

		/* Physical ports (LAN/WAN), in a stable order */
		const ports = (d.ports || []).map((p) => {
			const dev = d.devices[p.device] || {};
			const link = dev.link || {};

			return {
				device: p.device,
				/* by how it is set up now; the board's own role without a configuration */
				role: portNames[p.device]?.role || p.role,
				label: this.portLabel(p.device, p.role),
				/* a USB Ethernet adapter: LAN only; usb_speed (Mb/s) caps its throughput */
				usb: !!p.usb,
				usb_speed: p.usb_speed || null,
				product: p.product || null,
				up: !!link.carrier,
				speed: link.speed > 0 ? link.speed : null,
				duplex: link.duplex,
				stats: dev.stats || {},
				clients: list.filter((c) => c.port == p.device)
			};
		});

		return {
			/* label: the name as shown ("Beryl 7" for the hostname Beryl7) */
			board: d.board ? Object.assign({}, d.board, { label: this.hostLabel(d.board.hostname) }) : d.board,
			info: d.info,
			ifaces: d.ifaces,
			devices: d.devices,
			radios: d.radios,
			wifaces: d.wifaces,
			uplink: uplink,
			wans: wans,
			lan: d.ifaces.filter((i) => i.interface == 'lan')[0] || null,
			ports: ports,
			clients: list,
			llonly: hidden,
			identify: d.ident != null,
			/* raw `uci get network` (session view): port VLAN profiles, cortex/vlanui.js */
			netcfg: d.netcfg || {}
		};
	},

	/* Glyph names a client can be given, in picker order. */
	classes: [ 'phone', 'tablet', 'laptop', 'desktop', 'tv', 'streaming', 'speaker', 'console', 'printer', 'camera', 'iot', 'watch', 'server', 'network' ],
	classGlyph: (cls) => CLASS_GLYPH[cls] || 'generic',

	/* A note, vendor and model (strings, '' clears them) are kept across
	   updates that omit them; vendor and model left undefined keep the
	   alias's own. */
	setAlias(mac, name, alias, note, vendor, model) {
		const n = String(name || '').trim();
		const v = vendor === undefined ? alias?.vendor : vendor;
		const m = model === undefined ? alias?.model : model;

		if (!n && !alias?.icon && !alias?.class && !note && !v && !m && !alias?.image)
			return note === undefined ? callIdentDel(mac) : callIdentSet(mac, undefined, undefined, undefined, '', '', '');

		/* undefined keys are left out of the request */
		return callIdentSet(mac, n || undefined, alias?.icon || undefined, alias?.class || undefined, note, vendor, model);
	},

	/* forget a device; it is listed again when it comes back */
	removeClient: (mac) => callIdentRemove(mac).then((r) => {
		if (!r?.ok) throw new Error(r?.error || _('The device could not be removed.'));
	}),

	refreshIdent: (mac) => quiet(callIdentRefresh(mac), null),
	searchDevices: (q, category, limit) => callIdentSearch(q, category, limit),
	setIconOverride: (mac, selection) =>
		callIdentOverride(mac, selection?.dev_id ?? undefined, selection?.dev_id ? undefined : selection?.glyph),

	/* "Device icons from ui.com": on unless turned off; asked once per
	   session (cortex-clientid missing: off) */
	/* the device names and addresses (cortex.extra hints, else luci-rpc
	   getHostHints): rpcd answers one call at a time, so this is asked once
	   per page and shared for 5 s by every module that wants it */
	hints() {
		const now = Date.now();
		if (!hintsP || now - hintsAt > 5000) {
			hintsAt = now;
			hintsP = Promise.resolve(callHintsFast()).then((h) => h && Object.keys(h).length ? h : callHints()).catch(() => callHints()).catch(() => ({}));
		}
		return hintsP;
	},

	deviceIcons() {
		if (devIcons == null)
			devIcons = memo('devIcons');

		if (devIcons != null)
			return Promise.resolve(devIcons);

		return quiet(callIdentGetSet(), {}).then((r) => {
			devIcons = r?.device_icons ?? false;
			memo('devIcons', devIcons);

			return devIcons;
		});
	},

	setDeviceIcons(on) {
		return callIdentSetSet(!!on).then((r) => {
			devIcons = !!r?.device_icons;
			memo('devIcons', devIcons);

			return devIcons;
		});
	},

	/* The matched device of a cortex-clientid entry: { id, vid, name, vendor } */
	devOf(id) {
		const ok = (n) => Number.isInteger(n) && n > 0;
		const dev = id && (ok(id.dev_id) || ok(id.dev_vendor_id))
			? { id: ok(id.dev_id) ? id.dev_id : null, vid: ok(id.dev_vendor_id) ? id.dev_vendor_id : null, name: id.dev_name || null, vendor: id.dev_vendor || null }
			: null;

		/* an uploaded picture wins over the ui.com one */
		return id?.image ? Object.assign(dev || {}, { img: id.image }) : dev;
	},

	/*
	 * An uploaded picture for client mac: a file of up to 1 MB (PNG, JPEG,
	 * WebP, GIF, SVG...) drawn centred into IMG_SIDE x IMG_SIDE with a
	 * transparent edge, then WebP at falling quality (PNG where the browser
	 * cannot make WebP) and smaller sides until it fits in 20 KB.
	 */
	async setImage(mac, file) {
		if (!file) throw new Error(_('Choose a picture.'));
		if (file.size > IMG_UPLOAD_MAX) throw new Error(_('The picture is larger than 1 MB.'));

		const url = URL.createObjectURL(file);
		const img = await new Promise((ok, bad) => {
			const i = new Image();
			i.onload = () => ok(i);
			i.onerror = () => bad(new Error(_('This file is not a picture the browser can open.')));
			i.src = url;
		}).finally(() => setTimeout(() => URL.revokeObjectURL(url), 1000));

		const w = img.naturalWidth || IMG_SIDE, h = img.naturalHeight || IMG_SIDE;
		const blobOf = (cv, type, q) => new Promise((ok) => cv.toBlob(ok, type, q));
		let out = null;

		for (const side of [ IMG_SIDE, 96, 64 ]) {
			const cv = E('canvas', { 'width': side, 'height': side });
			const g = cv.getContext('2d');
			const k = Math.min(side / w, side / h);

			g.imageSmoothingQuality = 'high';
			g.drawImage(img, (side - w * k) / 2, (side - h * k) / 2, w * k, h * k);

			/* PNG, not WebP: uhttpd sends .webp as application/octet-stream, and
			   download managers (IDM, Firefox) then grab the picture as a file */
			const b = await blobOf(cv, 'image/png');
			if (b && b.size <= IMG_STORE_MAX) out = b;
			if (out) break;
		}

		if (!out) throw new Error(_('The picture could not be made small enough (20 KB).'));

		const b64 = await new Promise((ok, bad) => {
			const r = new FileReader();
			r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ''));
			r.onerror = () => bad(new Error(_('The picture could not be read.')));
			r.readAsDataURL(out);
		});
		const r = await callImageSet(mac, b64);

		if (!r?.ok) throw new Error(r?.error || _('The router did not save the picture.'));

		return r.image;
	},

	delImage: (mac) => callImageDel(mac),

	/* Image URLs of a client's device for a box of px CSS pixels:
	   { src, srcset } or null (no match, or device icons turned off). */
	devImage(dev, px) {
		if (dev?.img)
			return { src: dev.img, srcset: null };

		if (!devIcons || !dev || !(dev.id || dev.vid))
			return null;

		const pick = (n) => FP_SIZES.filter((s) => s >= n)[0] || FP_SIZES[FP_SIZES.length - 1];
		const url = (n) => dev.id ? `${FP_BASE}${dev.id}_${n}x${n}.png` : `${FP_BASE}vendors/${dev.vid}_${n}x${n}.png`;
		const a = pick(px), b = pick(px * 2);

		return { src: url(a), srcset: b != a ? `${url(a)} 1x, ${url(b)} 2x` : null };
	},

	/* the router's name as shown: a hostname cannot hold a space, so the
	   default names Beryl7 / BerylAX / Flint2 / Slate7Pro show as GL.iNet
	   writes them, "Beryl 7", "Beryl AX", "Flint 2" and "Slate 7 Pro"; any
	   other name as it is */
	hostLabel(h) {
		if (/^Flint2$/i.test(String(h || ''))) return 'Flint 2';
		if (/^Slate7Pro$/i.test(String(h || ''))) return 'Slate 7 Pro';
		const m = String(h || '').match(/^Beryl(7|AX)$/i);

		return m ? `Beryl ${m[1].toUpperCase()}` : h;
	},

	/* the short name on a port's tile: its number on the case ("1" for lan1),
	   "W" for the WAN port next to numbered LAN ports; else its place i */
	portTile(dev, i) {
		const m = String(dev || '').match(/^lan(\d+)$/);

		return m ? m[1] : wanPorts.has(dev) ? 'W' : String(i);
	},

	/*
	 * What each port is set up as: the Internet connection on it (WAN,
	 * WAN 2 ...), or LAN; with USB Ethernet adapters LAN 2, LAN 3 after the
	 * built-in ones. The port itself is shown by its device name (eth0 ...).
	 */
	namePorts(d) {
		const secs = Object.values(d.netcfg || {});
		const list = (d.ports || []).filter((p) => p?.device);
		const base = (dev) => {
			const v = secs.filter((x) => x['.type'] == 'device' && x.name == dev && /^8021(q|ad)$/.test(x.type || ''))[0];

			return v ? String(v.ifname || '') : String(dev || '').split('.')[0];
		};
		const bridged = new Set(secs.filter((x) => x['.type'] == 'device' && x.type == 'bridge').flatMap((x) => L.toArray(x.ports)));
		const wans = secs.filter((x) => x['.type'] == 'interface' && /^(dhcp|pppoe|static)$/.test(x.proto || '') && !/^trm_|6$/.test(x['.name']) && !x.cortex_onu)
			.sort((a, b) => a['.name'].localeCompare(b['.name'], undefined, { numeric: true }));
		const builtin = list.filter((p) => !p.usb && p.role != 'wan').length;
		let usb = 0;

		portNames = {};
		if (!secs.length) return;
		list.forEach((p) => {
			const w = bridged.has(p.device) ? null : wans.filter((x) => base(x.device) == p.device)[0];
			const n = p.usb ? Math.max(builtin, 1) + ++usb : +(p.device.match(/^lan(\d+)$/) || [])[1] || 0;

			if (w) portNames[p.device] = { role: 'wan', label: this.baseName(w['.name']) };
			else if (bridged.has(p.device) || p.role != 'wan') portNames[p.device] = { role: 'lan', label: n ? `${_('LAN')} ${n}` : _('LAN') };
		});
	},

	portLabel(dev, role) {
		if (portNames[dev]) return portNames[dev].label;

		const m = String(dev || '').match(/^(lan|wan|eth|port)(\d+)$/i);

		/* as printed on the case: LAN 1, LAN 2 ... and WAN */
		if (m && /^lan$/i.test(m[1])) return `${_('LAN')} ${m[2]}`;
		if (/^wan/i.test(dev) || role == 'wan' || wanPorts.has(dev)) return _('WAN');

		return dev;
	},

	/* An Internet connection's name for people, not its OpenWrt id:
	   trm_wwan (travelmate's repeater link) -> Repeater, wan/wan6 -> WAN,
	   usb -> USB Tethering, mobile -> Mobile; short others in capitals */
	connName(iface) {
		return this.wanLabel(iface) || this.baseName(iface);
	},

	/* the built-in name, whatever label the user gave it */
	baseName(iface) {
		const n = String(iface || '').replace(/_?6$/, '');

		if (/^trm_/.test(n)) return _('Repeater');
		if (/^onu_/.test(n)) return _('ONU/ONT');
		if (n == 'wan') return _('WAN');
		if (/^wan(\d+)$/.test(n)) return `${_('WAN')} ${n.slice(3)}`;
		if (n == 'usb') return _('USB Tethering');
		if (n == 'mobile') return _('Mobile');
		if (n == 'lan') return _('LAN');

		return n.length <= 4 ? n.toUpperCase() : n.charAt(0).toUpperCase() + n.slice(1);
	},

	/* The name the user gave an Internet connection on the Internet page
	   (/etc/config/neophoenix-labels, section wan, one option per
	   connection), or null. Loaded once per page by labels(). */
	wanLabel(iface) {
		const n = String(iface || '').replace(/_?6$/, '');
		const v = /^[A-Za-z0-9_]+$/.test(n) ? uci.get('neophoenix-labels', 'wan', n) : null;

		return v ? String(v).trim() || null : null;
	},

	labels() {
		return this._labels ??= L.resolveDefault(uci.load('neophoenix-labels'), null);
	},

	/* The device whose counters represent "internet" traffic. */
	trafficDevice(snap) {
		const w = snap.uplink?.kind != 'lan' && snap.uplink?.iface || snap.wans.filter((i) => i.up)[0] || (snap.uplink && snap.uplink.iface);

		if (w)
			return { name: w.l3_device || w.device, label: this.connName(w.interface) };

		if (snap.lan)
			return { name: snap.lan.l3_device || snap.lan.device, label: 'LAN' };

		return null;
	},

	vendorOf(id, mac) {
		const vendor = id?.vendor || (id?.dev_match == 'model' ? id.dev_vendor : null);

		if (vendor)
			return vendor;

		return (parseInt(String(mac).slice(1, 2), 16) & 2) ? _('Private') : null;
	},

	/*
	 * A heuristic, not a measurement: wired clients on a full-duplex port
	 * are Excellent; Wi-Fi clients are graded by signal.
	 */
	experience(c, link) {
		if (c.wireless) {
			const s = c.signal;

			if (s == null) return null;

			return s >= -60 ? _('Excellent') : s >= -70 ? _('Good') : s >= -80 ? _('Fair') : _('Poor');
		}

		if (link && link.carrier !== false && link.speed > 0)
			return link.duplex == 'half' ? _('Fair') : _('Excellent');

		return null;
	},

	/* Icons come from the theme sprite (luci-theme-cortex is a dependency). */
	icon(name, cls) {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		const use = document.createElementNS(ns, 'use');
		const base = L.env.resource.replace(/\/resources\/?$/, '/cortex');

		svg.setAttribute('class', cls || 'cx-icon');
		svg.setAttribute('aria-hidden', 'true');
		/* the theme puts the icons into every page (header.ut); another theme does not */
		use.setAttribute('href', `${document.getElementById('cx-sprite') ? '' : `${base}/icons.svg?v=${L.env.resource_version}`}#${/^[id]-/.test(name) ? name : `i-${name}`}`);
		svg.appendChild(use);

		return svg;
	},

	/* The views' stylesheet; resolves once it has loaded, so views do not
	   flash unstyled. */
	useStyles() {
		const have = document.querySelector('link[data-cortex-app]');

		if (have)
			return have.cxReady || Promise.resolve();

		const link = E('link', { 'rel': 'stylesheet', 'href': `${L.resource('cortex/app.css')}?v=${L.env.resource_version}`, 'data-cortex-app': '' });

		link.cxReady = new Promise((resolve) => {
			link.onload = link.onerror = () => resolve();
		});

		/* Another theme is active: use the light fallback tokens. */
		if (!getComputedStyle(document.documentElement).getPropertyValue('--u-blue'))
			document.body.classList.add('u-fallback');
		document.head.appendChild(link);

		return link.cxReady;
	},

	signalBars(dbm) {
		const q = (dbm == null) ? 0 : (dbm >= -55 ? 4 : dbm >= -65 ? 3 : dbm >= -73 ? 2 : dbm >= -82 ? 1 : 0);

		return E('span', { 'class': `cx-bars q${q}`, 'title': (dbm != null) ? `${dbm} dBm` : '' }, [
			E('i'), E('i'), E('i'), E('i')
		]);
	}
});
