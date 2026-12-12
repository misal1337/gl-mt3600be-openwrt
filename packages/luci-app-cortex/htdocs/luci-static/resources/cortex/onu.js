'use strict';
'require baseclass';
'require dom';
'require uci';
'require rpc';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.wan as wan';

/*
 * Settings › Internet › Access ONU/ONT in Bridge Mode. An ONU/ONT (or
 * modem) in bridge mode keeps its own web page on a private address, such
 * as 192.168.100.1, which the PPPoE or DHCP connection cannot reach. For
 * one WAN this stages:
 *
 *   network.onu_<wan>      static interface on the WAN's port (without its
 *                          VLAN): this router's address in the ONU's subnet
 *                          (cortex_onu <wan>, cortex_onu_ip <ONU address>)
 *   network.onu_<wan>_rt   a host route to the ONU on that interface, shown
 *                          in Routing Table and Policy Table
 *   firewall wan zone      the interface joins it, so the zone's NAT
 *                          (masquerade) lets every device on the networks in
 *                          reach it
 *
 * check() finds what is missing or wrong in the stored sections (gone,
 * duplicated, moved port, out of the zone, a subnet that now overlaps
 * another network) and Repair writes them again from what is stored.
 * cortex.extra onu asks the kernel which way it sends to the ONU and pings
 * it. Licensed to the public under the Apache License 2.0.
 */

const callOnu = rpc.declare({ object: 'cortex.extra', method: 'onu', params: [ 'ip' ] });
const callOnuUp = rpc.declare({ object: 'cortex.extra', method: 'onu_up', params: [ 'iface' ] });

const ELIGIBLE = /^(pppoe|dhcp)$/;
const BITS = [ 24, 16, 8, 25, 26, 27, 28, 29, 30 ];

const sidOf = (w) => `onu_${w}`;
const rtOf = (w) => `onu_${w}_rt`;
const maskN = (b) => b ? (0xffffffff << (32 - b)) >>> 0 : 0;
const netN = (n, b) => (n & maskN(b)) >>> 0;
const bcN = (n, b) => (netN(n, b) | (~maskN(b) >>> 0)) >>> 0;
const overlap = (a, ab, b, bb) => netN(a, Math.min(ab, bb)) == netN(b, Math.min(ab, bb));
const isIp = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s || '') && set.ip2n(s) != null;

/* this router's address in the ONU's subnet: the next one up (192.168.100.1 -> .2), else the one below */
function pickOwn(onu, bits) {
	const n = set.ip2n(onu);

	return set.n2ip(n + 1 < bcN(n, bits) ? n + 1 : n - 1);
}

return baseclass.extend({
	/* the WANs it can be set up for: PPPoE or DHCP */
	eligible() {
		return wan.wans().filter((s) => ELIGIBLE.test(s.proto || ''));
	},

	/* every section this feature made for WAN w (interface and route), and the WANs that have any */
	owned(w) {
		return uci.sections('network').filter((x) => x.cortex_onu == w);
	},

	configured() {
		return [ ...new Set(uci.sections('network').map((x) => x.cortex_onu).filter(Boolean)) ];
	},

	/* the stored setup of WAN w: { onu, bits, own } (from the interface, else the route) */
	stored(w) {
		const own = this.owned(w);
		const i = own.filter((x) => x['.type'] == 'interface')[0];
		const r = own.filter((x) => x['.type'] == 'route')[0];
		const onu = i?.cortex_onu_ip || r?.target || '';
		const bits = i?.netmask ? set.mask2bits(i.netmask) : 24;
		const ip = L.toArray(i?.ipaddr)[0] || '';

		return { onu, bits: BITS.indexOf(bits) >= 0 ? bits : 24, own: ip.split('/')[0] };
	},

	/* the subnets already in use, other than this feature's: [{ n, bits, who }] */
	used(ifaces) {
		const out = [];
		const add = (cidr, who) => {
			const m = /^([\d.]+)\/(\d+)$/.exec(cidr || '');

			if (m && set.ip2n(m[1]) != null) out.push({ n: set.ip2n(m[1]), bits: +m[2], who, cidr });
		};

		uci.sections('network', 'interface').filter((s) => !s.cortex_onu && s['.name'] != 'loopback').forEach((s) => {
			const c = set.cidr(s);

			if (c) add(c, data.connName(s['.name']));
		});
		(ifaces || []).filter((i) => i.up && !/^onu_/.test(i.interface) && i.interface != 'loopback').forEach((i) =>
			(i['ipv4-address'] || []).forEach((a) => add(`${a.address}/${a.mask}`, data.connName(i.interface))));

		return out;
	},

	/* "the ONU's subnet is in use" text, or null */
	clash(onu, bits, ifaces) {
		const n = set.ip2n(onu);
		const hit = this.used(ifaces).filter((u) => overlap(n, bits, u.n, u.bits))[0];

		return hit ? _('%s/%d overlaps %s (%s). The ONU/ONT must be on a different subnet from this router\'s networks and from the address the WAN gets, else it cannot be reached.')
			.format(set.n2ip(netN(n, bits)), bits, hit.who, hit.cidr) : null;
	},

	/* what is wrong with the stored sections of WAN w: [{ text, fix }] (fix: Repair can mend it) */
	check(w, ifaces) {
		const own = this.owned(w);
		const ifs = own.filter((x) => x['.type'] == 'interface');
		const rts = own.filter((x) => x['.type'] == 'route');
		const st = this.stored(w);
		const out = [];
		const bad = (text, fix) => out.push({ text, fix: fix !== false });
		const ws = uci.get('network', w);

		if (!own.length) return out;
		if (!ws || !ELIGIBLE.test(ws.proto || '')) {
			bad(_('The connection it was made for (%s) is gone or no longer uses PPPoE or DHCP. Remove it.').format(data.connName(w)), false);
			return out;
		}
		if (!isIp(st.onu)) {
			bad(_('The ONU/ONT address is missing. Enter it and press Save.'), false);
			return out;
		}

		const i = ifs[0], r = rts[0];
		const port = wan.portOf(w);
		const zone = i ? set.zoneOf(i['.name']) : null;

		if (ifs.length > 1 || rts.length > 1) bad(_('It is set up more than once.'));
		if (!i) bad(_('Its interface is missing: the route has nowhere to go.'));
		else {
			const n = set.ip2n(st.onu), me = set.ip2n(st.own);

			if (i.proto != 'static') bad(_('Its interface is not a static address any more.'));
			if (i.disabled == '1' || i.auto == '0') bad(_('Its interface is turned off.'));
			if (port && i.device != port) bad(_('It is on port %s, but %s is on %s now.').format(i.device || '-', data.connName(w), port));
			if (me == null || me == n || netN(me, st.bits) != netN(n, st.bits) || me == netN(n, st.bits) || me == bcN(n, st.bits))
				bad(_('This router\'s address on it (%s) is not a usable address in the ONU/ONT\'s subnet.').format(st.own || '-'));
			if (zone?.name != 'wan') bad(_('It is not in the WAN firewall zone, so devices on your networks cannot reach the ONU/ONT.'));
		}
		if (!r) bad(_('The route to the ONU/ONT is missing.'));
		else if (r.target != st.onu || (i && r.interface != i['.name']) || r.disabled == '1' || r.gateway)
			bad(_('The route does not lead to the ONU/ONT at %s.').format(st.onu));

		const c = this.clash(st.onu, st.bits, ifaces);

		if (c) bad(c, false);
		if (uci.sections('firewall', 'zone').filter((z) => z.name == 'wan')[0]?.masq != '1')
			bad(_('NAT (masquerade) is off in the WAN firewall zone, so the ONU/ONT cannot answer devices on your networks.'), false);

		return out;
	},

	/* stage the sections of WAN w; replaces what was there (Repair is write() with the stored values) */
	write(w, onu, bits, own) {
		const take = (type, name) => {
			const x = uci.get('network', name);

			if (x && x['.type'] == type) return name;
			if (x) for (let k = 2; ; k++) if (!uci.get('network', `${name}_${k}`)) { name = `${name}_${k}`; break; }
			uci.add('network', type, name);

			return name;
		};
		const sid = take('interface', sidOf(w));
		const rt = take('route', rtOf(w));

		/* duplicates and leftovers */
		this.owned(w).filter((x) => x['.name'] != sid && x['.name'] != rt).forEach((x) =>
			x['.type'] == 'interface' ? wan.drop(x['.name']) : uci.remove('network', x['.name']));

		[ [ 'proto', 'static' ], [ 'device', wan.portOf(w) ], [ 'ipaddr', own ], [ 'netmask', set.bits2mask(bits) ],
		  [ 'gateway', null ], [ 'disabled', null ], [ 'auto', null ], [ 'defaultroute', null ], [ 'ip6assign', null ], [ 'dns', null ],
		  [ 'cortex_onu', w ], [ 'cortex_onu_ip', onu ] ].forEach(([ k, v ]) => set.put('network', sid, k, v));
		[ [ 'interface', sid ], [ 'target', onu ], [ 'netmask', '255.255.255.255' ], [ 'gateway', null ], [ 'disabled', null ],
		  [ 'metric', null ], [ 'table', null ], [ 'name', _('ONU/ONT access (%s)').format(data.connName(w)) ], [ 'cortex_onu', w ] ]
			.forEach(([ k, v ]) => set.put('network', rt, k, v));

		uci.sections('firewall', 'zone').forEach((z) => {
			const l = L.toArray(z.network);
			const want = z.name == 'wan';

			if (want && l.indexOf(sid) < 0) set.put('firewall', z['.name'], 'network', l.concat([ sid ]));
			if (!want && l.indexOf(sid) >= 0) set.put('firewall', z['.name'], 'network', l.filter((x) => x != sid));
		});
	},

	remove(w) {
		this.owned(w).forEach((x) => x['.type'] == 'interface' ? wan.drop(x['.name']) : uci.remove('network', x['.name']));
	},

	/*
	 * The box. page: the Internet page (its live interfaces in page.live);
	 * null when no WAN uses PPPoE or DHCP and nothing is set up.
	 */
	render(page) {
		const wans = this.eligible().map((s) => s['.name']);
		const conf = this.configured();
		const names = [ ...new Set(wans.concat(conf)) ];

		if (!names.length) return null;

		const ifaces = Object.values(page.live || {});
		let cur = conf.filter((w) => wans.indexOf(w) >= 0)[0] || conf[0] || wans[0];
		const body = E('div', {});

		const draw = () => {
			const st = this.stored(cur);
			const has = this.owned(cur).length > 0;
			const f = new set.Form();
			const msg = E('span', { 'class': 'u-ebar-msg' });
			const status = E('div', { 'role': 'status' });
			const say = (t, cls) => { dom.content(msg, t); msg.className = `u-ebar-msg${cls ? ` ${cls}` : ''}`; };
			const staged = (t) => uci.save().then(() => ui.changes.init()).then(() => say(t, 'u-ok'), (e) => say(e.message, 'u-bad'));

			if (names.length > 1)
				f.select('wan', _('Connection'), cur, names.map((w) => [ w, data.connName(w) ]));
			f.input('onu', _('ONU/ONT Address'), st.onu, { placeholder: '192.168.100.1',
				help: _('The address of the ONU/ONT\'s own web page, from its label or manual.'),
				validate: (v) => !v || isIp(v) ? true : _('Enter an IPv4 address.') });
			f.select('bits', _('Subnet'), String(st.bits), BITS.map((b) => [ String(b), `/${b} (${set.bits2mask(b)})` ]));
			f.input('own', _('This Router\'s Address'), has ? st.own : '', {
				placeholder: isIp(st.onu) ? pickOwn(st.onu, st.bits) : _('Automatic'),
				help: _('Its address in the ONU/ONT\'s subnet, on port %s. Leave it empty to pick the next free one.').format(wan.portOf(cur) || '-'),
				validate: (v) => !v || isIp(v) ? true : _('Enter an IPv4 address.') });
			f.node.addEventListener('cortex-form-change', () => {
				const v = f.values();

				if (v.wan && v.wan != cur) { cur = v.wan; draw(); }
			});
			f.refresh();

			/* the form's values checked: { onu, bits, own } or an error text */
			const read = () => {
				const v = f.values();
				const bits = +v.bits;

				if (!isIp(v.onu)) return _('Enter the ONU/ONT\'s address.');

				const n = set.ip2n(v.onu);

				if (n == netN(n, bits) || n == bcN(n, bits)) return _('%s is not a host address in a /%d subnet.').format(v.onu, bits);

				const own = v.own || pickOwn(v.onu, bits);
				const me = set.ip2n(own);

				if (me == null || me == n || netN(me, bits) != netN(n, bits) || me == netN(n, bits) || me == bcN(n, bits))
					return _('This router\'s address must be another host address in %s/%d.').format(set.n2ip(netN(n, bits)), bits);

				return this.clash(v.onu, bits, ifaces) || { onu: v.onu, bits, own };
			};

			const issues = this.check(cur, ifaces);
			const fixable = issues.some((x) => x.fix);
			const btn = (label, cls, fn) => E('button', { 'type': 'button', 'class': `btn${cls ? ` ${cls}` : ''}`, 'click': fn }, [ label ]);

			const save = btn(has ? _('Save') : _('Set Up'), 'cbi-button-positive important', () => {
				const r = read();

				if (typeof r == 'string') return say(r, 'u-bad');
				this.write(cur, r.onu, r.bits, r.own);
				staged(_('Staged. Use Save & Apply, then open http://%s.').format(r.onu)).then(draw2);
			});
			const repair = btn(_('Repair'), null, () => {
				const s = this.stored(cur);

				if (!isIp(s.onu)) return say(_('Enter the ONU/ONT\'s address and press Save.'), 'u-bad');
				const own = isIp(s.own) && netN(set.ip2n(s.own), s.bits) == netN(set.ip2n(s.onu), s.bits) && s.own != s.onu ? s.own : pickOwn(s.onu, s.bits);
				this.write(cur, s.onu, s.bits, own);
				staged(_('Rebuilt and staged. Use Save & Apply.')).then(draw2);
			});
			const remove = btn(_('Remove'), 'cbi-button-negative', () => {
				if (!confirm(_('Remove access to the ONU/ONT (its address, route and firewall entry)?'))) return;
				this.remove(cur);
				staged(_('Removed. Use Save & Apply.')).then(draw2);
			});

			/* redraw after staging, keeping the message */
			const draw2 = () => { const keep = msg.cloneNode(true); draw(); body.querySelector('.u-ebar-msg')?.replaceWith(keep); };

			/* the live state, once the stored sections are right */
			const live = () => {
				const s = this.stored(cur);
				const li = ifaces.filter((i) => i.interface == sidOf(cur))[0];
				const dev = li?.l3_device || li?.device;

				dom.content(status, set.info(_('Checking %s…').format(s.onu)));

				return L.resolveDefault(callOnu(s.onu), null).then((r) => {
					const rows = [];
					const up = btn(_('Restart'), null, (ev) => {
						ev.target.disabled = true;
						L.resolveDefault(callOnuUp(sidOf(cur)), null).then(() => window.setTimeout(live, 3000));
					});

					if (!li?.up) {
						rows.push(warn(_('Not active. If you have just set it up, use Save & Apply. Otherwise press Restart.')), up);
					}
					else if (r?.ok && dev && r.dev && r.dev != dev) {
						rows.push(warn(_('Traffic to %s leaves by %s, not by %s. A VPN or a policy route catches it first.').format(s.onu, r.dev, dev)));
					}
					else if (r?.reachable) {
						rows.push(E('div', { 'class': 'u-sinfo u-laser' }, [ data.icon('circle-check'), E('span', {}, [
							_('Working. The ONU/ONT answers at '), E('a', { 'href': `http://${s.onu}`, 'target': '_blank', 'rel': 'noopener' }, [ `http://${s.onu}` ]),
							r.mac ? ` (${r.mac})` : '', '.' ]) ]));
					}
					else {
						rows.push(warn(_('No answer from %s. Check the address and that the ONU/ONT is on. Some answer only to web pages, not to ping: try http://%s.').format(s.onu, s.onu)));
					}
					dom.content(status, rows);
				});
			};
			const warn = (t) => E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ t ]) ]);

			if (issues.length)
				dom.content(status, E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('div', {}, [
					E('strong', {}, [ fixable ? _('Broken. Repair rebuilds it from what is stored:') : _('Needs attention:') ]),
					E('ul', { 'style': 'margin:4px 0 0; padding-left:18px' }, issues.map((x) => E('li', {}, [ x.text ])))
				]) ]));
			else if (has) live();

			dom.content(body, [
				E('p', { 'class': 'u-muted', 'style': 'margin:0 0 12px' }, [
					_('An ONU/ONT or modem in bridge mode keeps its own web page on a private address, such as 192.168.100.1, which the PPPoE or DHCP connection cannot reach. Enter that address: this router adds an address in its subnet on the WAN port, a route to it and NAT, so every device on your networks can open it.') ]),
				set.info(_('The ONU/ONT\'s subnet must differ from this router\'s networks and from the address the WAN gets, else this does not work.')),
				f.node,
				status,
				E('div', { 'class': 'u-slinks' }, [ save, fixable ? repair : '', has ? remove : '',
					has && !issues.length ? btn(_('Check'), null, live) : '' ]),
				msg,
				has ? set.links([ [ _('Routing Table'), L.url('admin/settings/policy/routing') ], [ _('Policy Table'), L.url('admin/settings/policy/table') ] ]) : ''
			]);
		};

		draw();

		return E('div', { 'id': 'u-onu' }, set.box(_('Access ONU/ONT in Bridge Mode'), 'route', body, null, 'internet-onu'));
	}
});
