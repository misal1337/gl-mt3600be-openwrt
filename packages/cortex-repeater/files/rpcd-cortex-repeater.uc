// rpcd ucode plugin: object "cortex.repeater" for the Repeater settings page,
// "Wi-Fi Repeater" (hotel / café Wi-Fi as the Internet uplink).
//
// The work is done by OpenWrt's travelmate: every saved network is a
// wireless wifi-iface (mode sta, network trm_wwan, initially disabled) plus a
// travelmate "uplink" section; travelmate picks the first one in range,
// checks the Internet and captive portals (detectportal.firefox.com), and
// adds a portal's domain to dnsmasq's rebind allowlist so the hotel login
// page opens on the clients. Clients behind the router then share the one
// login (the hotel sees only the router's MAC; "macaddr" can clone the MAC
// of a device that was already logged in).
//
//   status  -> { enabled, running, state, station: {radio, ssid, bssid},
//                mac, portal, wwan: {up, ipv4, gateway, device}, quality,
//                lan, clash, uplinks: [...], radios: [{name, band}] }
//   scan    { radio }      -> { results: [{ssid, bssid, channel, quality,
//                               signal, encryption}] }
//   add     { radio, ssid, bssid?, encryption, key?, macaddr?, hidden?, bands? }
//                          bands: [{ radio, encryption }], two or more: saved for
//                          all of them (trm_uplink1_6g, _5g, _2g) and one network
//                          to the page, id trm_uplink1. neophoenix-repeater.sh and
//                          neophoenix-roam choose the band
//   update  { id, key?, macaddr? }
//   remove  { id }
//   prefer  { id }         try this network first, reconnect now
//   priority { id, prio }  1 to 3: the order to join in by itself, 0: none (a
//                          number another network has is swapped). Nothing
//                          reconnects; see neophoenix-repeater.sh
//   enable  { on }         travelmate on/off
//   relan   { ipaddr }     move the LAN when the hotel uses the same subnet
'use strict';

import { readfile, writefile, unlink, popen, access } from 'fs';
import { cursor } from 'uci';

const RT = '/var/run/travelmate/travelmate.runtime.json';
const IFACE = 'trm_wwan';
/* the network just switched on, tried before the priorities */
const PICK = '/var/run/neophoenix-repeater-pick';
const SSID_OK = (s) => type(s) == 'string' && length(s) >= 1 && length(s) <= 32;
const MAC = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const IP4 = /^(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$/;
const ENC = [ 'none', 'owe', 'psk', 'psk2', 'psk-mixed', 'sae', 'sae-mixed' ];

function q(s) { return "'" + replace(`${s}`, "'", "'\\''") + "'"; }

function sh(cmd) {
	const p = popen(`${cmd} 2>/dev/null`, 'r');
	if (!p) return '';
	const out = p.read('all');
	p.close();
	return out ?? '';
}

function ubus(path, method, args) {
	try { return json(sh(`ubus call ${path} ${method} ${q(sprintf('%J', args ?? {}))}`)); } catch (e) { return null; }
}

function bg(cmd) {
	system(`( ${cmd} ) </dev/null >/dev/null 2>&1 &`);
}

function restart() {
	bg('sleep 1; /etc/init.d/travelmate restart');
}

function radios() {
	const c = cursor(), out = [];
	c.load('wireless');
	c.foreach('wireless', 'wifi-device', (s) => {
		push(out, { name: s['.name'], band: s.band ?? null, disabled: s.disabled == '1' });
	});
	return out;
}

/*
 * Wi-Fi scans run the iwinfo / iw programs, never "ubus call iwinfo":
 * iwinfo's ubus object lives in rpcd, the process this plugin runs in, so
 * a ubus call to it waits for itself until the browser gives up ("Scan
 * failed."). iwinfo scans from a temporary client interface when the
 * radio is an access point; "iw ... scan ap-force" scans from the access
 * point itself and goes first (see scan). The MT7990 serves both bands from
 * one phy, so a scan returns both: keep the radio's own band.
 */
function band_of(mhz) {
	if (mhz >= 2400 && mhz < 2500) return '2g';
	if (mhz >= 4900 && mhz < 5925) return '5g';
	if (mhz >= 5925 && mhz < 7200) return '6g';
	return null;
}

/* "WPA2 PSK (CCMP)", "mixed WPA2/WPA3 PSK/SAE (CCMP)", "OWE", "none" */
function enc_of_text(t) {
	t = t ?? '';
	if (t == '' || match(t, /^none/)) return 'none';
	if (index(t, '802.1X') >= 0 || index(t, 'EAP') >= 0) return 'enterprise';
	if (index(t, 'SAE') >= 0) return index(t, 'PSK') >= 0 ? 'sae-mixed' : 'sae';
	if (index(t, 'OWE') >= 0) return 'owe';
	if (index(t, 'WPA/WPA2') >= 0) return 'psk-mixed';
	if (index(t, 'WPA2') >= 0) return 'psk2';
	if (index(t, 'WPA') >= 0) return 'psk';
	if (index(t, 'WEP') >= 0) return 'wep';
	return 'none';
}

/* "iwinfo <dev> scan": Cell blocks */
function scan_iwinfo(dev) {
	const out = [];
	let cur = null;

	for (let l in split(sh(`iwinfo ${q(dev)} scan`), '\n')) {
		let m = match(l, /^Cell [0-9]+ - Address: ([0-9A-Fa-f:]{17})/);
		if (m) {
			cur = { ssid: '', bssid: uc(m[1]), channel: null, mhz: null, signal: null, quality: null, encryption: 'none' };
			push(out, cur);
			continue;
		}
		if (!cur) continue;
		if ((m = match(l, /ESSID: "(.*)"\s*$/))) cur.ssid = m[1];
		if ((m = match(l, /Frequency: ([0-9.]+) GHz/))) cur.mhz = int(+m[1] * 1000 + 0.5);
		if ((m = match(l, /Channel: ([0-9]+)/))) cur.channel = +m[1];
		if ((m = match(l, /Signal: (-?[0-9]+) dBm/))) cur.signal = +m[1];
		if ((m = match(l, /Quality: ([0-9]+)\/([0-9]+)/)) && +m[2]) cur.quality = int(+m[1] * 100 / +m[2]);
		if ((m = match(l, /Encryption: (.*)$/))) cur.encryption = enc_of_text(trim(m[1]));
	}

	return out;
}

/* the channel of a frequency: 6 GHz counts from 5950, and has one before that */
function channel_of(mhz) {
	return mhz == 2484 ? 14 : mhz < 2500 ? int((mhz - 2407) / 5) :
	       mhz == 5935 ? 2 : mhz > 5950 ? int((mhz - 5950) / 5) : int((mhz - 5000) / 5);
}

/* iw writes what is not plain text as \x and two digits. A name of zeros only
   is a hidden network's; one with control characters stays as iw wrote it */
function ssid_of(t) {
	if (match(t, /^(\\x00)+$/)) return '';
	if (match(t, /\\x([01][0-9a-f]|7f)/)) return t;
	return replace(t, /\\x([0-9a-f][0-9a-f])/g, (m, h) => chr(hex(h)));
}

/* "iw dev <dev> scan ap-force" (or "scan dump", the last results): BSS blocks */
function scan_iw(dev, dump) {
	const out = [];
	let cur = null, rsn = null, wpa = false;
	const close = () => {
		if (!cur) return;
		const a = rsn ?? '';
		if (index(a, '802.1X') >= 0 || index(a, 'IEEE 802.1X') >= 0) cur.encryption = 'enterprise';
		else if (index(a, 'SAE') >= 0) cur.encryption = index(a, 'PSK') >= 0 ? 'sae-mixed' : 'sae';
		else if (index(a, 'OWE') >= 0) cur.encryption = 'owe';
		else if (rsn != null) cur.encryption = wpa ? 'psk-mixed' : 'psk2';
		else if (wpa) cur.encryption = 'psk';
		else if (cur.privacy) cur.encryption = 'wep';
		delete cur.privacy;
	};

	for (let l in split(sh(`iw dev ${q(dev)} scan ${dump ? 'dump' : 'ap-force'} 2>/dev/null`), '\n')) {
		let m = match(l, /^BSS ([0-9A-Fa-f:]{17})/);
		if (m) {
			close();
			cur = { ssid: '', bssid: uc(m[1]), channel: null, mhz: null, signal: null, quality: null, encryption: 'none', privacy: false };
			rsn = null; wpa = false;
			push(out, cur);
			continue;
		}
		if (!cur) continue;
		if ((m = match(l, /^\tfreq: ([0-9.]+)/))) cur.mhz = int(+m[1] + 0.5);
		else if ((m = match(l, /^\tsignal: (-?[0-9.]+) dBm/))) cur.signal = int(+m[1]);
		else if ((m = match(l, /^\tSSID: (.*)$/))) cur.ssid = ssid_of(m[1]);
		else if ((m = match(l, /^\t\* primary channel: ([0-9]+)/)) || (m = match(l, /^\tDS Parameter set: channel ([0-9]+)/))) cur.channel = +m[1];
		else if (match(l, /^\tcapability: .*Privacy/)) cur.privacy = true;
		else if (match(l, /^\tRSN:/)) rsn = '';
		else if (match(l, /^\tWPA:/)) wpa = true;
		else if (rsn != null && (m = match(l, /Authentication suites: (.*)$/))) rsn += m[1];
	}
	close();

	for (let x in out) {
		if (x.channel == null && x.mhz)
			x.channel = channel_of(x.mhz);
		if (x.signal != null)
			x.quality = max(0, min(100, 2 * (x.signal + 100)));
	}

	return out;
}

/* the saved networks: sta wifi-ifaces on trm_wwan, with their travelmate uplink */
function uplinks(c) {
	const ups = [];
	c.foreach('travelmate', 'uplink', (u) => push(ups, u));

	const out = [];
	c.foreach('wireless', 'wifi-iface', (s) => {
		if (s.mode != 'sta' || s.network != IFACE) return;
		const u = filter(ups, (x) => x.device == s.device && x.ssid == s.ssid && (x.bssid ?? '') == (s.bssid ?? ''))[0];
		push(out, {
			id: s['.name'], radio: s.device, ssid: s.ssid, bssid: s.bssid ?? null,
			encryption: s.encryption ?? 'none', has_key: !!length(s.key ?? ''),
			macaddr: u?.macaddr ?? null, enabled: u ? u.enabled != '0' : true,
			active: s.disabled != '1', open_added: u?.opensta == '1', prio: +(u?.cortex_prio ?? 0), uplink: u?.['.name'] ?? null
		});
	});
	return out;
}

/* the sections of one saved network: several when it is saved for all bands */
function base_of(id) { return match(id, /^(.*)_[256]g$/)?.[1] ?? id; }
function members(ups, id) { return filter(ups, (x) => base_of(x.id) == id); }

/* one entry a network, for the page: the band in use, else the highest */
function networks(ups) {
	const out = [], seen = {};
	for (let x in ups) {
		const id = base_of(x.id);
		if (seen[id]) continue;
		seen[id] = true;
		if (id == x.id) { push(out, x); continue; }
		const l = sort(members(ups, id), (a, b) => ord(substr(b.id, -2)) - ord(substr(a.id, -2)));
		const on = filter(l, (m) => m.active)[0] ?? l[0];
		push(out, { ...on, id, bands: map(l, (m) => ({ radio: m.radio, encryption: m.encryption })) });
	}
	return out;
}

function net_of(cidr) {
	const m = match(cidr ?? '', /^([0-9.]+)\/([0-9]+)$/);
	if (!m) return null;
	const p = map(split(m[1], '.'), (x) => +x);
	const n = (p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]) & 0xffffffff;
	const bits = +m[2];
	const mask = bits ? (0xffffffff << (32 - bits)) & 0xffffffff : 0;
	return [ n & mask, mask ];
}

function clash(a, b) {
	const x = net_of(a), y = net_of(b);
	if (!x || !y) return false;
	const mask = x[1] & y[1];
	return (x[0] & mask) == (y[0] & mask);
}

function enc_ok(e) {
	return index(ENC, e) >= 0;
}

function key_ok(enc, key) {
	if (enc == 'none' || enc == 'owe') return true;
	return type(key) == 'string' && (match(key, /^[\x20-\x7e]{8,63}$/) || match(key, /^[0-9A-Fa-f]{64}$/));
}

const methods = {
	status: {
		call: function() {
			const c = cursor();
			c.load('travelmate'); c.load('wireless'); c.load('network');

			let rt = null;
			try { rt = json(readfile(RT) ?? '')?.data; } catch (e) {}

			const st = ubus(`network.interface.${IFACE}`, 'status') ?? {};
			const v4 = st['ipv4-address']?.[0];
			const gw = filter(st.route ?? [], (r) => r.target == '0.0.0.0')[0]?.nexthop ?? null;
			const wan = v4 ? `${v4.address}/${v4.mask}` : null;

			const lan = ubus('network.interface.lan', 'status') ?? {};
			const l4 = lan['ipv4-address']?.[0];
			const lancidr = l4 ? `${l4.address}/${l4.mask}` : null;

			/* "radio1/Hotel WiFi/aa:bb:..." */
			const sid = split(rt?.station_id ?? '-/-/-', '/');
			const status = rt?.travelmate_status ?? '';
			const pm = match(status, /net cp '([^']+)'/);

			let quality = null, rates = null, joined = null;
			if (st.l3_device || st.device) {
				/* the iwinfo program, not ubus: see scan_iwinfo() */
				const m = match(sh(`iwinfo ${q(st.l3_device ?? st.device)} info`), /Link Quality: ([0-9]+)\/([0-9]+)/);
				if (m && +m[2])
					quality = int(+m[1] * 100 / +m[2]);
				/* the link rates to the hotel's access point: download (rx) and upload (tx) */
				const lk = sh(`iw dev ${q(st.l3_device ?? st.device)} link 2>/dev/null`);
				joined = match(lk, /SSID: ([^\n]*)/)?.[1];
				const rx = match(lk, /rx bitrate: ([0-9.]+) MBit\/s/), tx = match(lk, /tx bitrate: ([0-9.]+) MBit\/s/);
				if (rx || tx)
					rates = { rx: rx ? +rx[1] : null, tx: tx ? +tx[1] : null };
			}
			const ups = uplinks(c);
			const station = { radio: sid[0] != '-' ? sid[0] : null, ssid: length(sid) > 2 && sid[1] != '-' ? join('/', slice(sid, 1, -1)) : null,
				bssid: sid[-1] != '-' ? sid[-1] : null };
			/* the saved network the radio is really on: after a switch
			   travelmate's file is empty, or names the last one, for a while */
			const real = filter(ups, (x) => joined && x.active && x.ssid == joined)[0];
			if (real && (station.ssid != real.ssid || station.radio != real.radio)) {
				station.radio = real.radio;
				station.ssid = real.ssid;
				station.bssid = null;
			}
			/* Internet: travelmate's own check, or Multi-WAN's monitor (it pings
			   through this uplink itself; travelmate's check can leave by the
			   Primary and fail while this one works) */
			const mw = trim(readfile(`/var/run/mwan3track/${IFACE}/STATUS`) ?? '');

			return {
				enabled: c.get('travelmate', 'global', 'trm_enabled') == '1',
				running: !!length(trim(sh('pgrep -f travelmate-service'))),
				state: status || null,
				portal: pm ? pm[1] : null,
				internet: !!match(status, /net ok/) || (!!st.up && mw == 'online'),
				station,
				mac: rt?.station_mac != '-' ? rt?.station_mac : null,
				wwan: { up: !!st.up, ipv4: wan, gateway: gw, device: st.l3_device ?? st.device ?? null },
				quality, rates,
				lan: lancidr,
				clash: !!(wan && lancidr && clash(wan, lancidr)),
				uplinks: networks(ups),
				radios: radios()
			};
		}
	},

	scan: {
		args: { radio: '' },
		call: function(req) {
			const radio = req.args?.radio;
			const w = ubus('network.wireless', 'status') ?? {};
			let dev = null;

			for (let name, r in w) {
				if (radio && name != radio) continue;
				for (let i in r.interfaces ?? [])
					if (i.ifname) { dev = i.ifname; break; }
				if (dev) break;
			}
			if (!dev) return { results: [], error: 'Turn on a Wi-Fi network on this band first: scanning needs a running radio.' };

			/* the radio's band: one phy can serve both, so its scan has both */
			let band = null;
			for (let r in radios())
				if (r.name == radio) band = r.band;

			/* iw first: on the MT7990 (both bands on one phy) the iwinfo
			 * program's scan fails ("No event received") and leaves the radio
			 * busy for seconds, so a scan after it got "Resource busy" and an
			 * empty list. A busy radio (a scan already running) gets a retry,
			 * then the last results ("scan dump"); iwinfo is the last resort. */
			let res = [];
			for (let i = 0; i < 4 && !length(res); i++) {
				if (i) system('sleep 2');
				res = scan_iw(dev);
			}
			if (!length(res))
				res = scan_iw(dev, true);
			if (!length(res))
				res = scan_iwinfo(dev);

			const out = [];
			for (let x in res) {
				const b = band_of(x.mhz);
				if (band && b && b != band) continue;
				push(out, { ssid: x.ssid ?? '', bssid: x.bssid, channel: x.channel, band: b,
					quality: x.quality, signal: x.signal, encryption: x.encryption });
			}

			return { results: sort(out, (a, b) => (b.signal ?? -100) - (a.signal ?? -100)) };
		}
	},

	add: {
		args: { radio: '', ssid: '', bssid: '', encryption: '', key: '', macaddr: '', hidden: false, bands: [] },
		call: function(req) {
			const a = req.args ?? {};
			const c = cursor();
			c.load('wireless'); c.load('travelmate');

			/* one section a band; a single one keeps the plain name */
			const many = length(a.bands ?? []) > 1;
			const on = many ? a.bands : [ { radio: a.radio, encryption: a.encryption } ];
			if (many && length(a.bssid ?? '')) return { ok: false, error: 'One access point is on one band only.' };
			if (many && length(uniq(map(on, (b) => c.get('wireless', b?.radio ?? '', 'band')))) != length(on))
				return { ok: false, error: 'Each band once.' };
			if (!SSID_OK(a.ssid)) return { ok: false, error: 'Enter the network name (1-32 characters).' };
			for (let b in on) {
				if (!match(b?.radio ?? '', /^[A-Za-z0-9_]+$/) || c.get('wireless', b.radio) != 'wifi-device') return { ok: false, error: 'Unknown radio.' };
				if (!enc_ok(b.encryption)) return { ok: false, error: 'This kind of Wi-Fi security is not supported (WEP and Enterprise are not).' };
				if (c.get('wireless', b.radio, 'band') == '6g' && index([ 'sae', 'owe' ], b.encryption) < 0)
					return { ok: false, error: 'Networks on 6 GHz use WPA3 or Enhanced Open.' };
				if (!key_ok(b.encryption, a.key)) return { ok: false, error: 'The password must be 8-63 characters.' };
			}
			if (length(a.bssid ?? '') && !match(a.bssid, MAC)) return { ok: false, error: 'Bad BSSID.' };
			if (length(a.macaddr ?? '') && !match(a.macaddr, MAC)) return { ok: false, error: 'Enter a MAC address like 12:34:56:78:9a:bc.' };

			/* saved for all bands: takes the place of the same network saved for
			   some of them before, and of its priority */
			let prio = 0;
			const same = (u) => u.ssid == a.ssid && (u.bssid ?? '') == (a.bssid ?? '') && length(filter(on, (b) => b.radio == u.radio));
			for (let u in uplinks(c)) {
				if (!same(u)) continue;
				if (!many) return { ok: false, error: 'This network is already saved. Edit it instead.' };
				for (let m in members(uplinks(c), base_of(u.id))) {
					prio = m.prio || prio;
					c.delete('wireless', m.id);
					if (m.uplink) c.delete('travelmate', m.uplink);
				}
			}

			let n = 1;
			const used = map(uplinks(c), (u) => base_of(u.id));
			while (c.get('wireless', `trm_uplink${n}`) || index(used, `trm_uplink${n}`) >= 0) n++;
			const id = `trm_uplink${n}`;

			/* and connect to it now, as "prefer" does: travelmate keeps a
			   connection that still works, so the current one is dropped */
			for (let x in uplinks(c))
				if (x.active) c.set('wireless', x.id, 'disabled', '1');

			for (let b in on) {
				const w = many ? `${id}_${c.get('wireless', b.radio, 'band')}` : id;
				c.set('wireless', w, 'wifi-iface');
				c.set('wireless', w, 'mode', 'sta');
				c.set('wireless', w, 'network', IFACE);
				c.set('wireless', w, 'device', b.radio);
				c.set('wireless', w, 'ssid', a.ssid);
				if (length(a.bssid ?? '')) c.set('wireless', w, 'bssid', lc(a.bssid));
				c.set('wireless', w, 'encryption', b.encryption);
				if (b.encryption != 'none' && b.encryption != 'owe') c.set('wireless', w, 'key', a.key);
				c.set('wireless', w, 'disabled', '1');
				/* try the newest network first */
				c.reorder('wireless', w, 0);

				const u = c.add('travelmate', 'uplink');
				c.set('travelmate', u, 'device', b.radio);
				c.set('travelmate', u, 'ssid', a.ssid);
				if (length(a.bssid ?? '')) c.set('travelmate', u, 'bssid', lc(a.bssid));
				if (length(a.macaddr ?? '')) c.set('travelmate', u, 'macaddr', lc(a.macaddr));
				if (prio) c.set('travelmate', u, 'cortex_prio', `${prio}`);
				c.set('travelmate', u, 'enabled', '1');
			}
			c.set('travelmate', 'global', 'trm_enabled', '1');

			c.commit('wireless');
			c.commit('travelmate');
			writefile(PICK, id + '\n');
			bg('sleep 1; wifi reload; /etc/init.d/travelmate enable; /etc/init.d/travelmate restart');

			return { ok: true, id };
		}
	},

	update: {
		args: { id: '', key: '', macaddr: '' },
		call: function(req) {
			const a = req.args ?? {};
			const c = cursor();
			c.load('wireless'); c.load('travelmate');

			const l = members(uplinks(c), a.id);
			if (!length(l)) return { ok: false, error: 'Unknown network.' };
			if (length(a.macaddr ?? '') && !match(a.macaddr, MAC)) return { ok: false, error: 'Enter a MAC address like 12:34:56:78:9a:bc.' };

			for (let u in l) {
				if (length(a.key ?? '') && u.encryption != 'none' && u.encryption != 'owe') {
					if (!key_ok(u.encryption, a.key)) return { ok: false, error: 'The password must be 8-63 characters.' };
					c.set('wireless', u.id, 'key', a.key);
				}
				if (exists(a, 'macaddr') && u.uplink) {
					if (length(a.macaddr)) c.set('travelmate', u.uplink, 'macaddr', lc(a.macaddr));
					else c.delete('travelmate', u.uplink, 'macaddr');
					/* travelmate puts it on the wifi-iface when it connects */
					c.delete('wireless', u.id, 'macaddr');
				}
			}

			c.commit('wireless');
			c.commit('travelmate');
			restart();
			return { ok: true };
		}
	},

	remove: {
		args: { id: '' },
		call: function(req) {
			const c = cursor();
			c.load('wireless'); c.load('travelmate');

			const l = members(uplinks(c), req.args?.id);
			if (!length(l)) return { ok: false, error: 'Unknown network.' };

			for (let u in l) {
				c.delete('wireless', u.id);
				if (u.uplink) c.delete('travelmate', u.uplink);
			}
			if (base_of(trim(readfile(PICK) ?? '')) == req.args.id) unlink(PICK);
			c.commit('wireless');
			c.commit('travelmate');
			bg('sleep 1; wifi reload; /etc/init.d/travelmate restart');
			return { ok: true };
		}
	},

	prefer: {
		args: { id: '' },
		call: function(req) {
			const c = cursor();
			c.load('wireless'); c.load('travelmate');

			const ups = uplinks(c), l = members(ups, req.args?.id);
			if (!length(l)) return { ok: false, error: 'Unknown network.' };

			/* first in line (priorities stay as they are), others stay saved; switch now */
			for (let x in ups)
				if (base_of(x.id) != req.args.id && x.active) c.set('wireless', x.id, 'disabled', '1');
			for (let u in l) {
				if (!length(filter(ups, (x) => x.prio)))
					c.reorder('wireless', u.id, 0);
				if (u.uplink) c.set('travelmate', u.uplink, 'enabled', '1');
			}
			writefile(PICK, req.args.id + '\n');
			c.set('travelmate', 'global', 'trm_enabled', '1');
			c.commit('wireless');
			c.commit('travelmate');
			bg('sleep 1; wifi reload; /etc/init.d/travelmate enable; /etc/init.d/travelmate restart');
			return { ok: true };
		}
	},

	priority: {
		args: { id: '', prio: 0 },
		call: function(req) {
			const n = req.args?.prio;
			const c = cursor();
			c.load('wireless'); c.load('travelmate');

			const all = uplinks(c), ups = networks(all);
			const u = filter(ups, (x) => x.id == req.args?.id)[0];
			if (!u?.uplink) return { ok: false, error: 'Unknown network.' };
			if (index([ 0, 1, 2, 3 ], n) < 0) return { ok: false, error: 'The priority is 1, 2, 3 or none.' };

			const put = (net, p) => {
				for (let x in members(all, net.id)) {
					if (!x.uplink) continue;
					if (!p) { c.delete('travelmate', x.uplink, 'cortex_prio'); continue; }
					c.set('travelmate', x.uplink, 'cortex_prio', `${p}`);
					/* travelmate may have given up on it before */
					c.set('travelmate', x.uplink, 'enabled', '1');
				}
			};
			for (let x in ups)
				if (n && x.id != u.id && x.prio == n) put(x, u.prio);
			put(u, n);
			c.commit('travelmate');
			return { ok: true };
		}
	},

	enable: {
		args: { on: true },
		call: function(req) {
			const on = !!req.args?.on;
			unlink(PICK);
			const c = cursor();
			c.load('travelmate'); c.load('wireless');
			c.set('travelmate', 'global', 'trm_enabled', on ? '1' : '0');
			if (!on)
				for (let x in uplinks(c))
					if (x.active) c.set('wireless', x.id, 'disabled', '1');
			c.commit('travelmate');
			c.commit('wireless');
			bg(on ? 'sleep 1; /etc/init.d/travelmate enable; /etc/init.d/travelmate restart'
				: 'sleep 1; /etc/init.d/travelmate stop; /etc/init.d/travelmate disable; wifi reload');
			return { ok: true };
		}
	},

	relan: {
		args: { ipaddr: '' },
		call: function(req) {
			const ip = req.args?.ipaddr;
			if (!match(ip ?? '', IP4)) return { ok: false, error: 'Enter an IPv4 address.' };
			const c = cursor();
			c.load('network');
			/* keep the form in use: list "a.b.c.d/nn" (25.12) or option a.b.c.d + netmask */
			const cur = c.get('network', 'lan', 'ipaddr');
			const one = type(cur) == 'array' ? cur[0] : cur;
			const m = match(one ?? '', /\/([0-9]+)$/);
			if (type(cur) == 'array' || m)
				c.set('network', 'lan', 'ipaddr', [ `${ip}/${m ? m[1] : '24'}` ]);
			else
				c.set('network', 'lan', 'ipaddr', ip);
			c.commit('network');
			/* the page answers first; the LAN moves two seconds later */
			bg('sleep 2; /etc/init.d/network reload; /etc/init.d/dnsmasq restart');
			return { ok: true };
		}
	}
};

return { 'cortex.repeater': methods };
