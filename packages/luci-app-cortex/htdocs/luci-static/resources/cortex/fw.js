'use strict';
'require baseclass';
'require dom';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.ui as cui';

/*
 * Policy Engine for the Cortex settings pages: UniFi-style zones, the zone
 * matrix and firewall policies on top of fw4, which is zone-based already.
 *
 * fw4 terms used here:
 * - zone (uci "zone"): input = policy for traffic from the zone to the
 *   router, output = router to the zone, forward = traffic within the zone.
 * - forwarding src -> dest: new connections between two zones allowed; any
 *   other pair falls through to the global default (defaults.forward).
 * - rule: src unset = from the router, dest unset = to the router (when src
 *   is set), "*" = any zone. Rules run before the zone verdicts, in order.
 * - established/related flows are always accepted, so a blocked direction
 *   whose reverse is allowed still passes replies ("Allow Return").
 *
 * Everything is read and written through LuCI's uci module and only staged;
 * applying goes through LuCI's Apply with rollback. Options this code does
 * not show are never touched. Licensed to the public under the Apache
 * License 2.0.
 */

const GW = '@gw';	/* the router itself */
const ANY = '*';

const VERDICTS = [ [ 'ACCEPT', _('Allow') ], [ 'REJECT', _('Reject') ], [ 'DROP', _('Block') ] ];
const ACTION = { ACCEPT: _('Allow'), REJECT: _('Reject'), DROP: _('Block'), DNAT: _('Forward'), SNAT: _('Translate'), MARK: _('Mark'), NOTRACK: _('No tracking'), HELPER: _('Helper'), DSCP: 'DSCP', NONE: _('Count only') };
const RESULT = { allow: _('Allow All'), block: _('Block All'), ret: _('Allow Return') };
const PROTO = [ [ 'all', _('All') ], [ 'tcp udp', 'TCP/UDP' ], [ 'tcp', 'TCP' ], [ 'udp', 'UDP' ], [ 'custom', _('Custom') ] ];
const DAYS = [ [ 'Mon', _('Mon') ], [ 'Tue', _('Tue') ], [ 'Wed', _('Wed') ], [ 'Thu', _('Thu') ], [ 'Fri', _('Fri') ], [ 'Sat', _('Sat') ], [ 'Sun', _('Sun') ] ];
const VPN_PROTO = /^(wireguard|openvpn|l2tp|pptp|vpnc|openconnect|strongswan)$/;

const IP4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const IP6 = /^[0-9a-fA-F:]*:[0-9a-fA-F:.]*$/;

const list = (v) => L.toArray(v).join(' ').split(/[\s,]+/).filter(Boolean);
const on = (s) => s.enabled != '0';

/* a rule's object (fw4 ipset: "[!]name [src|dest]"); without a direction
   the set's own match decides (dest_* -> dest, else src) */
function setOf(r) {
	const m = /^(!?)(\S+)(?:\s+(src|dest))?$/.exec(String(L.toArray(r?.ipset)[0] || '').trim());

	if (!m) return null;

	const def = uci.sections('firewall', 'ipset').filter((x) => x.name == m[2])[0];

	return { neg: !!m[1], name: m[2], dir: m[3] || (/^dest_/.test(L.toArray(def?.match)[0] || '') ? 'dest' : 'src') };
}

/* protocol as stored -> one of PROTO's keys (fw4 rules default to tcp+udp) */
function protoKey(s) {
	const p = list(s?.proto).map((x) => x.toLowerCase()).sort().join(' ');

	if (!p) return 'tcp udp';
	if (p == 'all' || p == 'any' || p == '0') return 'all';
	if (p == 'tcp' || p == 'udp' || p == 'tcp udp') return p;
	if (p == 'tcpudp') return 'tcp udp';
	return 'custom';
}

function ports(p) {
	return /tcp|udp/.test(p);
}

/* "1.2.3.4", "1.2.3.0/24", "!1.2.3.4", "a-b" -> 4 | 6 | null (invalid) */
function family(a) {
	a = String(a).replace(/^!/, '');

	const [ ip, mask ] = a.split('/');
	const parts = ip.split('-');

	if (parts.every((x) => IP4.test(x)))
		return mask == null || /^(\d|[12]\d|3[0-2])$/.test(mask) || IP4.test(mask) ? 4 : null;

	if (parts.every((x) => IP6.test(x)))
		return mask == null || /^(\d|[1-9]\d|1[01]\d|12[0-8])$/.test(mask) ? 6 : null;

	return null;
}

function vAddrs(v) {
	const bad = list(v).filter((a) => !family(a));

	return bad.length ? _('Not an IP address or subnet: %s').format(bad.join(', ')) : null;
}

function vPorts(v) {
	return !v || list(v).every((p) => /^!?\d{1,5}([-:]\d{1,5})?$/.test(p) && p.replace('!', '').split(/[-:]/).every((n) => +n >= 1 && +n <= 65535)) ? null : _('Ports or ranges, e.g. 22 80 8000-8080.');
}

function vTime(v) {
	return !v || /^([01]?\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(v) ? null : _('Use hh:mm.');
}

/* Ask before something that can cut off this browser's access. */
function confirmRisk(text) {
	return new Promise((resolve, reject) => {
		ui.showModal(_('You may lose access'), [
			E('p', {}, [ text ]),
			E('p', {}, [ _('Nothing changes until you apply. When you apply, LuCI rolls the change back if this browser cannot reach the router afterwards.') ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': () => { ui.hideModal(); reject(new Error(_('Not saved.'))); } }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => { ui.hideModal(); resolve(); } }, [ _('Save Anyway') ])
			])
		]);
	});
}

const Model = baseclass.extend({
	__init__(ifaces) {
		this.ifaces = ifaces || [];
	},

	zones() {
		return uci.sections('firewall', 'zone').filter((z) => z.name);
	},

	zone(n) {
		return this.zones().filter((z) => z.name == n)[0];
	},

	defaults() {
		return uci.sections('firewall', 'defaults')[0] || {};
	},

	nets(z) {
		return list(z?.network);
	},

	isVpn(z) {
		const n = this.nets(z);

		return n.length > 0 && n.every((x) => VPN_PROTO.test(uci.get('network', x, 'proto') || ''));
	},

	/* UniFi-style name: lan -> Internal, wan -> External, VPN zones -> VPN */
	label(n) {
		if (n == GW) return _('Gateway');
		if (n == ANY) return _('Any');

		const base = (z) => z.name == 'lan' ? _('Internal') : z.name == 'wan' ? _('External') : this.isVpn(z) ? _('VPN') : z.name.charAt(0).toUpperCase() + z.name.slice(1);
		const z = this.zone(n);

		if (!z) return n;

		const l = base(z);

		return this.zones().filter((x) => base(x) == l).length > 1 && z.name != 'lan' && z.name != 'wan' ? `${l} (${z.name})` : l;
	},

	builtin: (n) => n == 'lan' || n == 'wan',

	/* matrix order: Internal, External, Gateway, then the rest */
	order() {
		const zs = this.zones().map((z) => z.name);
		const rest = zs.filter((n) => n != 'lan' && n != 'wan').sort();

		return [].concat(zs.indexOf('lan') >= 0 ? [ 'lan' ] : [], zs.indexOf('wan') >= 0 ? [ 'wan' ] : [], [ GW ], rest);
	},

	forwardings(s, d) {
		return uci.sections('firewall', 'forwarding').filter((f) => f.src == s && f.dest == d && on(f));
	},

	/* the verdict fw4 applies to new connections s -> d when no rule matches */
	base(s, d) {
		if (s == GW && d == GW) return null;
		if (s == GW) return (this.zone(d)?.output || 'ACCEPT').toUpperCase();
		if (d == GW) return (this.zone(s)?.input || 'ACCEPT').toUpperCase();
		if (s == d) return (this.zone(s)?.forward || 'ACCEPT').toUpperCase();
		if (this.forwardings(s, d).length) return 'ACCEPT';

		return (this.defaults().forward || 'REJECT').toUpperCase();
	},

	result(s, d) {
		const b = this.base(s, d);

		if (!b) return null;
		if (b == 'ACCEPT') return 'allow';

		return this.base(d, s) == 'ACCEPT' ? 'ret' : 'block';
	},

	/* fw4 rule -> [src, dest] in this model */
	ends(r) {
		const src = r.src ? r.src : GW;
		const dest = r.dest ? r.dest : (r.src ? GW : ANY);

		return [ src, dest ];
	},

	/* the zone an address lives in, from the interfaces' subnets */
	zoneOfIp(ip) {
		const n = set.ip2n(String(ip || '').split('/')[0]);

		if (n == null) return null;

		for (const i of this.ifaces)
			for (const a of i['ipv4-address'] || []) {
				const m = ((0xffffffff << (32 - a.mask)) >>> 0) & 0xffffffff;

				if (a.mask && ((set.ip2n(a.address) & m) >>> 0) == ((n & m) >>> 0))
					return set.zoneOf(i.interface)?.name || null;
			}

		return null;
	},

	redirectEnds(r) {
		const ip = list(r.dest_ip)[0];

		return [ r.src || 'wan', r.dest || (ip ? (this.zoneOfIp(ip) || 'lan') : GW) ];
	},

	hit(e, s, d) {
		return (e[0] == s || (e[0] == ANY && s != GW)) && (e[1] == d || (e[1] == ANY && d != GW));
	},

	/* the network the browser reached the router through: the one owning
	   the address in the URL (a host name: the LAN) */
	uiNet() {
		const h = location.hostname.replace(/^\[|\]$/g, '');

		for (const i of this.ifaces)
			if ((i['ipv4-address'] || []).concat(i['ipv6-address'] || []).some((a) => a.address == h))
				return i.interface;

		return uci.get('network', 'lan') ? 'lan' : null;
	},

	/* the zone this browser reaches the router through */
	uiZone() {
		const n = this.uiNet();

		return n ? set.zoneOf(n)?.name || null : null;
	},

	/* All policies as table rows: custom rules in fw4 order, port forwards,
	   then the built-in zone verdicts and forwardings. */
	policies() {
		const out = [];
		const rules = uci.sections('firewall', 'rule');

		rules.forEach((r, i) => {
			const [ src, dest ] = this.ends(r);
			const o = setOf(r);
			const obj = (d) => o?.dir == d ? [ `${o.neg ? '!' : ''}${o.name}` ] : [];

			out.push({ kind: 'rule', s: r, sid: r['.name'], id: i + 1, name: r.name || r['.name'], action: (r.target || 'NONE').toUpperCase(),
				fam: r.family || 'any', proto: protoKey(r), protoText: this.protoText(r), src, dest,
				srcAddr: list(r.src_ip).concat(list(r.src_mac), obj('src')), srcPort: list(r.src_port), destAddr: list(r.dest_ip).concat(obj('dest')), destPort: list(r.dest_port),
				sched: this.schedText(r), enabled: on(r) });
		});

		uci.sections('firewall', 'redirect').filter((r) => (r.target || 'DNAT').toUpperCase() == 'DNAT').forEach((r) => {
			const [ src, dest ] = this.redirectEnds(r);

			out.push({ kind: 'redirect', s: r, sid: r['.name'], name: r.name || _('Port forward'), action: 'DNAT', fam: r.family || 'any',
				proto: protoKey(r), protoText: this.protoText(r), src, dest, srcAddr: list(r.src_ip), srcPort: list(r.src_port),
				destAddr: list(r.dest_ip), destPort: list(r.src_dport).map((p) => r.dest_port && r.dest_port != p ? `${p} → ${r.dest_port}` : p),
				sched: this.schedText(r), enabled: on(r) });
		});

		const bi = (src, dest, verdict, name, why) => out.push({ kind: 'builtin', name, action: verdict, fam: 'any', proto: 'all', protoText: _('All'),
			src, dest, srcAddr: [], srcPort: [], destAddr: [], destPort: [], enabled: true, why });

		this.order().forEach((s) => this.order().forEach((d) => {
			const b = this.base(s, d);

			if (!b) return;

			const verb = (ACTION[b] || b);
			const name = s == d ? _('%s within %s').format(verb, this.label(s)) : _('%s %s to %s').format(verb, this.label(s), this.label(d));
			const why = s == GW ? _('Outgoing policy of zone %s').format(d) : d == GW ? _('Incoming policy of zone %s').format(s) : s == d ? _('Forward policy of zone %s').format(s)
				: this.forwardings(s, d).length ? _('Forwarding %s → %s').format(s, d) : _('Default forward policy');

			bi(s, d, b, name, why);
		}));

		return out;
	},

	protoText(r) {
		const k = protoKey(r);

		return k == 'custom' ? list(r.proto).join(' ').toUpperCase() : PROTO.filter((p) => p[0] == k)[0][1];
	},

	schedText(r) {
		const t = [ r.start_time, r.stop_time ].some(Boolean) ? `${r.start_time || '00:00'}–${r.stop_time || '24:00'}` : '';
		const d = list(r.weekdays).join(' ');
		const dt = [ r.start_date, r.stop_date ].some(Boolean) ? `${r.start_date || '…'} – ${r.stop_date || '…'}` : '';
		const md = list(r.monthdays).length ? _('days %s').format(list(r.monthdays).join(',')) : '';

		return [ d, md, t, dt ].filter(Boolean).join(' · ') || null;
	},

	/* would this verdict cut the browser off from the router? */
	risky(src, dest, target, en) {
		const ui = this.uiZone();

		return !!ui && en !== false && dest == GW && (src == ui || src == ANY) && (target == 'DROP' || target == 'REJECT');
	}
});

return baseclass.extend({
	GW: GW,
	ANY: ANY,
	RESULT: RESULT,
	ACTION: ACTION,
	Model: Model,
	confirmRisk: confirmRisk,

	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'firewall', 'network' ]), set.ifaces() ]).then(([ , , ifaces ]) => new Model(ifaces));
	},

	stage() {
		return uci.save().then(() => ui.changes.init());
	},

	zoneChip(m, n) {
		return E('span', { 'class': 'u-chip u-zchip' }, [ m.label(n) ]);
	},

	pairHash(src, dest) {
		const pair = new URLSearchParams();
		if (src) pair.set('src', src);
		if (dest) pair.set('dest', dest);
		return pair.size ? `#${pair}` : '';
	},

	readPair(m, hash) {
		const pair = new URLSearchParams(hash.replace(/^#/, ''));
		const zones = new Set(m.order());
		return [ 'src', 'dest' ].map((key) => zones.has(pair.get(key)) ? pair.get(key) : '');
	},

	/*
	 * Matrix of source (rows) x destination (columns). o: { sel: [s, d],
	 * pick(s, d) }. Each cell shows the result for new connections and the
	 * number of policies between the pair.
	 */
	matrix(m, o) {
		const names = m.order();
		const all = m.policies().filter((p) => p.kind != 'builtin');
		const count = (s, d) => all.filter((p) => m.hit([ p.src, p.dest ], s, d)).length;
		const sel = o.sel || [];

		return E('div', { 'class': 'u-zm-wrap' }, [
			E('div', { 'class': 'u-zm-dst' }, [ _('Destination') ]),
			E('div', { 'class': 'u-zm-body' }, [
				E('div', { 'class': 'u-zm-src' }, [ E('span', {}, [ _('Source') ]) ]),
				E('div', { 'class': 'u-zm-scroll' }, E('table', { 'class': 'u-zm' }, [
					E('thead', {}, E('tr', {}, [
						E('th', {}, E('button', { 'type': 'button', 'class': `u-zc u-zc-all${sel.length ? '' : ' sel'}`,
							'aria-pressed': String(!sel.length), 'click': () => o.pick(null, null) },
							[ _('All Policies (%d)').format(all.length) ]))
					].concat(names.map((d) => E('th', { 'scope': 'col' }, E('div', { 'class': 'u-zc u-zc-h' }, [ m.label(d) ])))))),
					E('tbody', {}, names.map((s) => E('tr', {}, [
						E('th', { 'scope': 'row' }, E('div', { 'class': 'u-zc u-zc-h' }, [ m.label(s) ]))
					].concat(names.map((d) => {
						const r = m.result(s, d);
						const n = count(s, d);

						if (!r)
							return E('td', {}, E('div', { 'class': 'u-zc u-zc-none' }, [ '-' ]));

						return E('td', {}, E('button', {
							'type': 'button',
							'class': `u-zc ${r}${sel[0] == s && sel[1] == d ? ' sel' : ''}`,
							'aria-pressed': String(sel[0] == s && sel[1] == d),
							'aria-label': `${m.label(s)} → ${m.label(d)}: ${RESULT[r]}${n ? `, ${n} ${_('policies')}` : ''}`,
							'click': () => o.pick(s, d)
						}, [ E('span', {}, [ RESULT[r] ]), n ? E('span', { 'class': 'u-zc-n' }, [ `(${n})` ]) : '' ]));
					})))))
				]))
			])
		]);
	},

	/*
	 * Policy table. o: { pair: [s, d] | null, match(row), f: { v4, v6, builtin, custom },
	 * order: [rule sid...] while reordering, pg: { size, page }, edit(row), redraw() }.
	 * B24: moves only change o.order; reorder() stages it on Done, so Cancel
	 * drops them. G05: past 25 rows a pager with Rows per page follows.
	 */
	table(m, o) {
		const f = o.f || {};
		const pos = (p) => o.order.indexOf(p.sid);
		let rows = m.policies().filter((p) =>
			(o.match ? o.match(p) : !o.pair || m.hit([ p.src, p.dest ], o.pair[0], o.pair[1])) &&
			(p.kind == 'builtin' ? f.builtin !== false : f.custom !== false) &&
			((p.fam == 'any') || (p.fam == 'ipv4' ? f.v4 !== false : f.v6 !== false)));

		if (o.order)
			rows = rows.filter((p) => p.kind == 'rule').sort((a, b) => pos(a) - pos(b)).concat(rows.filter((p) => p.kind != 'rule'));

		const ruleRows = rows.filter((p) => p.kind == 'rule');
		const addr = (a) => a.length ? a.join(', ') : _('Any');
		/* swap with the next visible rule: the move stays within the shown pair */
		const move = (p, dir) => {
			const q = ruleRows[ruleRows.indexOf(p) + dir];

			if (!q) return;

			o.order.splice(pos(p), 1);
			o.order.splice(pos(q) + (dir > 0 ? 1 : 0), 0, p.sid);
			o.redraw();

			const row = document.querySelector(`[data-rule-order="${CSS.escape(p.sid)}"]`);
			const next = row?.querySelectorAll('button')[dir < 0 ? 0 : 1];
			(next?.disabled ? row?.querySelector('button:not([disabled])') : next)?.focus();
		};
		const mv = (p, dir, icon, label) => E('button', { 'type': 'button', 'class': 'u-icon-btn', 'aria-label': label,
			'disabled': ruleRows[ruleRows.indexOf(p) + dir] ? null : '', 'click': (ev) => { ev.stopPropagation(); move(p, dir); } }, [ data.icon(icon) ]);

		const cols = [
			o.order ? [ '', (p) => p.kind == 'rule' ? E('span', { 'class': 'u-mv', 'data-rule-order': p.sid }, [
				mv(p, -1, 'chevron-up', _('Move up')), mv(p, 1, 'chevron-down', _('Move down'))
			]) : '', 'u-mvc' ] : null,
			[ _('Name'), (p) => E('span', { 'class': 'u-pname' }, [
				p.kind == 'builtin' ? E('span', { 'data-tip': p.why }, [ data.icon('lock') ]) : p.kind == 'redirect' ? E('span', { 'data-tip': _('Port forward; edit it in the Policy Table') }, [ data.icon('external-link') ]) : data.icon('list-checks'),
				E('strong', {}, [ p.name ]),
				p.enabled === false ? set.chip(_('Disabled'), 'off') : '',
				p.sched ? E('span', { 'class': 'u-muted' }, [ p.sched ]) : ''
			]) ],
			[ _('Action'), (p) => ACTION[p.action] || p.action ],
			[ _('IP Version'), (p) => p.fam == 'ipv4' ? 'IPv4' : p.fam == 'ipv6' ? 'IPv6' : _('Both') ],
			[ _('Protocol'), (p) => p.protoText ],
			[ _('Src. Zone'), (p) => this.zoneChip(m, p.src) ],
			[ _('Src.'), (p) => addr(p.srcAddr) ],
			[ _('Src. Port'), (p) => addr(p.srcPort) ],
			[ _('Dst. Zone'), (p) => this.zoneChip(m, p.dest) ],
			[ _('Dst.'), (p) => addr(p.destAddr) ],
			[ _('Dst. Port'), (p) => addr(p.destPort) ],
			[ _('Hits'), () => '—' ],
			[ _('Last Hit'), () => '—' ],
			[ _('ID'), (p) => p.id ? String(p.id) : '' ]
		].filter(Boolean);

		const [ shown, foot ] = this.pager(rows, o.pg, o.redraw, 100);
		const tbl = set.table(cols, shown, o.order ? null : (p) => o.edit(p), o.pair ? _('No policies between %s and %s.').format(m.label(o.pair[0]), m.label(o.pair[1])) : _('No matching policies.'));

		return foot ? E('div', {}, [ tbl, foot ]) : tbl;
	},

	/*
	 * G05: past 25 rows only one page of rows is shown, with a pager and
	 * Rows per page. pg: { size, page } kept by the caller; def: default size.
	 * Returns [ rows to show, pager node or '' ].
	 */
	pager(rows, pg, redraw, def) {
		if (!pg || rows.length <= 25)
			return [ rows, '' ];

		const size = pg.size || def;
		const last = Math.ceil(rows.length / size) - 1;

		pg.page = Math.max(0, Math.min(pg.page || 0, last));

		const start = pg.page * size;
		const end = Math.min(start + size, rows.length);
		const step = (icon, label, d, on) => E('button', { 'type': 'button', 'class': 'btn', 'aria-label': label, 'disabled': on ? null : '',
			'click': () => { pg.page += d; redraw(); } }, [ data.icon(icon) ]);

		return [ rows.slice(start, end), E('div', { 'class': 'u-tbl-bar' }, E('div', { 'class': 'u-tbl-pager' }, [
			step('chevron-left', _('Previous'), -1, pg.page > 0),
			E('span', {}, [ _('%d–%d of %d').format(start + 1, end, rows.length) ]),
			step('chevron-right', _('Next'), 1, pg.page < last),
			E('label', { 'class': 'u-tbl-pagesize' }, [ _('Rows per page'), E('select', { 'change': (ev) => { pg.size = +ev.target.value; pg.page = 0; redraw(); } },
				[ 25, 50, 100 ].map((n) => E('option', { 'value': n, 'selected': n == size ? '' : null }, [ String(n) ]))) ])
		])) ];
	},

	/*
	 * Stages a new rule order (every rule sid). The rules take the places
	 * rules hold now, so sections of other types keep their positions; only
	 * sections out of place are moved.
	 */
	reorder(order) {
		const cur = uci.sections('firewall').map((s) => s['.name']);
		const rules = new Set(uci.sections('firewall', 'rule').map((r) => r['.name']));
		let i = 0;
		const want = cur.map((sid) => rules.has(sid) ? order[i++] : sid);

		if (want.join(' ') == cur.join(' '))
			return Promise.resolve();

		want.forEach((sid, n) => {
			if (cur[n] == sid)
				return;

			uci.move('firewall', sid, cur[n], false);
			cur.splice(cur.indexOf(sid), 1);
			cur.splice(n, 0, sid);
		});

		return this.stage();
	},

	/* IPv4 / IPv6 / Built-In / Custom checkboxes */
	filters(f, redraw) {
		const box = (k, t) => E('label', { 'class': 'u-fcheck' }, [
			E('input', { 'type': 'checkbox', 'checked': f[k] !== false ? '' : null, 'change': (ev) => { f[k] = ev.target.checked; redraw(); } }), E('span', {}, [ t ]) ]);

		return E('div', { 'class': 'u-pfilt' }, [ box('v4', 'IPv4'), box('v6', 'IPv6'), box('builtin', _('Built-In')), box('custom', _('Custom')) ]);
	},

	/*
	 * Default for new connections between a pair, as fw4 stores it: the
	 * zone's input/output/forward policy, or a forwarding between two zones.
	 */
	pairForm(m, s, d, done) {
		const f = new set.Form();
		const b = m.base(s, d);
		const two = s != d && s != GW && d != GW;
		const gdef = (m.defaults().forward || 'REJECT').toUpperCase();
		const where = s == GW ? _('Outgoing policy of zone %s (output)').format(d) : d == GW ? _('Incoming policy of zone %s (input)').format(s)
			: s == d ? _('Policy within zone %s (forward)').format(s) : _('Forwarding from %s to %s; without it the global default applies (%s).').format(s, d, ACTION[gdef] || gdef);

		f.radios('v', _('New Connections'), b, two ? [ [ 'ACCEPT', _('Allow All') ], [ gdef, _('Block All') ] ] : VERDICTS.map(([ v, t ]) => [ v, v == 'ACCEPT' ? _('Allow All') : v == 'DROP' ? _('Block All') : _('Reject All') ]),
			{ help: `${where} ${_('Replies to allowed connections in the other direction always pass. Policies below run first.')}` });

		const save = () => {
			const v = f.values().v;

			if (v == b) return Promise.resolve();

			return (m.risky(s, d, v) ? confirmRisk(_('Blocking %s → Gateway can cut off this web interface and SSH.').format(m.label(s))) : Promise.resolve()).then(() => {
				if (s == GW) set.put('firewall', m.zone(d)['.name'], 'output', v);
				else if (d == GW) set.put('firewall', m.zone(s)['.name'], 'input', v);
				else if (s == d) set.put('firewall', m.zone(s)['.name'], 'forward', v);
				else if (v == 'ACCEPT') { const sid = uci.add('firewall', 'forwarding'); uci.set('firewall', sid, 'src', s); uci.set('firewall', sid, 'dest', d); }
				else uci.sections('firewall', 'forwarding').filter((x) => x.src == s && x.dest == d).forEach((x) => uci.remove('firewall', x['.name']));

				return this.stage();
			});
		};
		const msg = E('span', { 'class': 'u-ebar-msg' });

		f.refresh();

		return E('div', { 'class': 'u-zpair' }, [
			f.node,
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': () => save().then(() => { done(); }, (e) => { dom.content(msg, e.message); msg.className = 'u-ebar-msg u-bad'; }) }, [ _('Save') ]),
				msg
			]) ])
		]);
	},

	/* ---- editors ---- */

	/* ZN04/FP03: the editors open in the 10.6 right-hand drawer over the
	   page. o is set.editor's options; back() redraws the page after a save
	   or removal, and closing the drawer leaves the page as it was. */
	host(title, o, back) {
		return cui.drawer(title, (close) => set.editor(Object.assign({}, o, {
			back: () => { close(); back(); },
			saved: () => { close(); back(); }
		})));
	},

	/* fw4 zone; z: section or null; back() */
	editZone(root, m, z, back) {
		const f = new set.Form();
		const name = z?.name;
		const fixed = z && m.builtin(name);
		const ifs = uci.sections('network', 'interface').filter((s) => s['.name'] != 'loopback');
		const mine = m.nets(z);
		const ui = m.uiZone();
		const uiNet = m.uiNet();
		const taken = m.zones().map((x) => x.name).filter((x) => x != name);
		const refs = (n) => [ 'forwarding', 'rule', 'redirect', 'nat' ].reduce((a, t) => a.concat(uci.sections('firewall', t).filter((x) => x.src == n || x.dest == n)), []);

		if (fixed)
			f.text(_('Zone Name'), E('span', {}, [ m.label(name), E('small', { 'class': 'u-muted' }, [ ` · ${name}` ]) ]), { help: _('Built-in zone: it can be edited but not renamed or removed.') });
		else
			f.input('name', _('Zone Name'), name || '', { placeholder: 'iot', help: _('fw4 zone name: letters, digits and _, at most 11 characters.'),
				validate: (v) => !/^[A-Za-z_][A-Za-z0-9_]{0,10}$/.test(v) ? _('Use 1-11 letters, digits or _, not starting with a digit.') : taken.indexOf(v) >= 0 ? _('This name is already used.') : null });

		f.multi('network', _('Networks / Interfaces'), mine, ifs.map((s) => {
			const other = set.zoneOf(s['.name']);

			return [ s['.name'], `${s['.name'].toUpperCase()}${other && other.name != name ? ` (${_('in %s').format(m.label(other.name))})` : ''}` ];
		}), { help: _('A network belongs to one zone; picking it here moves it out of its current zone.') });

		/* the 10.6 panel shows name and networks only; External access (on
		   by default, ZN04), fw4's per-zone default policies and NAT stay
		   editable under Advanced */
		f.fold();

		if (!z && m.zone('wan'))
			f.check('inet', _('Internet Access'), true, _('Allow new connections to %s').format(m.label('wan')), { adv: true, help: _('Adds a forwarding to the External zone. All other zones stay blocked until you allow them.') });

		f.head(_('Default Policies'), { adv: true });
		f.radios('input', _('To Gateway'), (z?.input || 'ACCEPT').toUpperCase(), VERDICTS, { adv: true, help: _('New connections from this zone to the router itself (input).') });
		f.radios('output', _('From Gateway'), (z?.output || 'ACCEPT').toUpperCase(), VERDICTS, { adv: true, help: _('New connections from the router into this zone (output).') });
		f.radios('forward', _('Within Zone'), (z?.forward || (z ? 'ACCEPT' : 'REJECT')).toUpperCase(), VERDICTS, { adv: true, help: _('Traffic between networks of this zone (forward). Traffic to other zones is set in the zone matrix.') });

		f.head(_('NAT'), { adv: true });
		f.check('masq', _('Masquerading'), z ? z.masq == '1' : false, _('Rewrite the source address of traffic leaving through this zone (IPv4 NAT)'), { adv: true });
		f.check('mtu_fix', _('MSS Clamping'), z ? z.mtu_fix == '1' : false, _('Clamp TCP MSS to the path MTU on traffic leaving through this zone'), { adv: true });

		const n = name ? refs(name).length : 0;

		return this.host(z ? m.label(name) : _('Create Zone'), {
			title: z ? m.label(name) : _('Create Zone'),
			creating: !z,
			applyLabel: !z ? _('Create') : null,
			untilDirty: true,
			note: !z ? _('Create zones for additional segmentation. Networks can only be placed in a single zone and new zones are blocked from all other zones except the ones you allow.') : null,
			form: f,
			save: (v) => {
				const zn = fixed ? name : v.name;
				/* only the browser's own network matters: it ends up in this
				   zone (kept or moved here) with a non-Allow "To Gateway",
				   or it is taken out of the zone it is in */
				const lose = uiNet && v.network.indexOf(uiNet) >= 0 && v.input != 'ACCEPT';
				const leave = uiNet && zn == ui && mine.indexOf(uiNet) >= 0 && v.network.indexOf(uiNet) < 0;

				return (lose || leave ? confirmRisk(lose ? _('Zone %s carries this browser\'s connection; setting "To Gateway" to %s can block this web interface and SSH.').format(m.label(ui), ACTION[v.input])
					: _('Removing a network from zone %s can move this browser\'s connection out of it.').format(m.label(ui))) : Promise.resolve()).then(() => {
					const sid = z ? z['.name'] : uci.add('firewall', 'zone');
					const put = (k, x) => set.put('firewall', sid, k, x);

					if (!fixed && zn != name) {
						put('name', zn);

						if (name)
							refs(name).forEach((x) => [ 'src', 'dest' ].forEach((k) => { if (x[k] == name) uci.set('firewall', x['.name'], k, zn); }));
					}

					/* networks: move picked ones out of other zones */
					v.network.forEach((net) => m.zones().forEach((o) => {
						if (o['.name'] != sid && m.nets(o).indexOf(net) >= 0)
							set.put('firewall', o['.name'], 'network', m.nets(o).filter((x) => x != net));
					}));

					if (v.network.slice().sort().join(' ') != mine.slice().sort().join(' '))
						put('network', v.network);

					put('input', v.input);
					put('output', v.output);
					put('forward', v.forward);
					put('masq', v.masq ? '1' : (z?.masq != null ? '0' : null));
					put('mtu_fix', v.mtu_fix ? '1' : (z?.mtu_fix != null ? '0' : null));

					if (v.inet) {
						const fw = uci.add('firewall', 'forwarding');

						uci.set('firewall', fw, 'src', zn);
						uci.set('firewall', fw, 'dest', 'wan');
					}
				});
			},
			remove: z && !fixed ? () => {
				refs(name).forEach((x) => uci.remove('firewall', x['.name']));
				uci.remove('firewall', z['.name']);
			} : null,
			removeLabel: _('Remove Zone'),
			removeText: n ? _('Remove zone %s and the %d forwardings, rules and port forwards that use it?').format(m.label(name), n) : _('Remove zone %s?').format(m.label(name))
		}, back);
	},

	/* fw4 rule; r: section or null; pre: { src, dest } for a new one */
	editRule(root, m, r, pre, back) {
		const f = new set.Form();
		const zones = m.order().map((n) => [ n, m.label(n) ]).concat([ [ ANY, _('Any Zone') ] ]);
		const [ src0, dest0 ] = r ? m.ends(r) : [ pre?.src || 'lan', pre?.dest || 'wan' ];
		/* fw4 renders a rule without target as a bare match (counter only) */
		const tgt = (r ? (r.target || 'NONE') : 'DROP').toUpperCase();
		const known = [ 'ACCEPT', 'DROP', 'REJECT' ].indexOf(tgt) >= 0;
		/* Objects (Policy Engine › Objects, fw4 ipsets): one per rule */
		const so = setOf(r);
		const objs = uci.sections('firewall', 'ipset').map((x) => x.name).filter(Boolean);
		const ob = (d) => so && !so.neg && so.dir == d;
		const objChoices = objs.concat(so && objs.indexOf(so.name) < 0 ? [ so.name ] : []).map((n) => [ n, n ]);
		const sk = ob('src') ? 'object' : list(r?.src_ip).length && list(r?.src_mac).length ? 'both' : list(r?.src_mac).length ? 'mac' : list(r?.src_ip).length ? 'ip' : 'any';
		/* a new policy matches every protocol, as UniFi's; fw4's own default for a rule without proto is TCP/UDP */
		const pk = r ? protoKey(r) : 'all';
		const sched = !r ? 'always' : (r.start_date || r.stop_date || list(r.monthdays).length || r.utc_time == '1') ? 'custom'
			: list(r.weekdays).length ? 'weekly' : (r.start_time || r.stop_time) ? 'daily' : 'always';
		const tcpudp = (v) => ports(v.proto == 'custom' ? v.proto_custom : v.proto);

		/* FP03: the 10.6 policy panel order: Name, Source Zone, Action,
		   Destination Zone, then IP version, protocol and the conditions.
		   Choices fw4 cannot match (devices, networks, apps, domains,
		   regions, port lists) are shown disabled. */
		const NA = true;

		f.input('name', _('Name'), r?.name || '', { validate: (v) => v ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), r ? on(r) : true);

		f.head(_('Source Zone'));
		f.select('src', '', src0, zones);
		f.radios('src_kind', '', sk, [ [ 'any', _('Any') ], [ 'device', _('Device'), NA ], [ 'network', _('Network'), NA ], [ 'ip', _('IP') ], [ 'mac', _('MAC') ],
			[ 'object', _('Object'), !objChoices.length ] ].concat(sk == 'both' ? [ [ 'both', _('IP and MAC') ] ] : []));
		f.select('src_obj', '', ob('src') ? so.name : objs[0] || '', objChoices, { show: (v) => v.src_kind == 'object' });
		f.input('src_ip', '', list(r?.src_ip).join(' '), { show: (v) => v.src_kind == 'ip' || v.src_kind == 'both', placeholder: '192.168.1.20 192.168.1.0/24',
			validate: (v) => v ? vAddrs(v) : _('Enter one or more addresses.') });
		f.input('src_mac', '', list(r?.src_mac).join(' '), { show: (v) => v.src_kind == 'mac' || v.src_kind == 'both', placeholder: '02:00:00:00:00:01',
			validate: (v) => v && list(v).every((x) => /^!?([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(x)) ? null : _('MAC addresses like 02:00:00:00:00:01.') });
		f.radios('src_pk', _('Port'), list(r?.src_port).length ? 'specific' : 'any', [ [ 'any', _('Any') ], [ 'specific', _('Specific') ], [ 'list', _('List'), NA ] ], { show: tcpudp });
		f.input('src_port', '', list(r?.src_port).join(' '), { show: (v) => tcpudp(v) && v.src_pk == 'specific', placeholder: '1024-65535', validate: (v) => v ? vPorts(v) : _('Enter a port.') });

		f.head(_('Action'));

		if (known)
			f.radios('target', '', tgt, [ [ 'DROP', _('Block') ], [ 'ACCEPT', _('Allow') ], [ 'REJECT', _('Reject') ] ],
				{ help: _('Block drops the packets silently; Reject answers with an error so the sender knows at once.') });
		else
			f.text(_('Action'), `${ACTION[tgt] || tgt} (${_('kept as is')})`);

		f.head(_('Destination Zone'));
		f.select('dest', '', dest0, zones, { validate: (v, all) => v == GW && all.src == GW ? _('Source and destination cannot both be the gateway.') : null });
		f.radios('dest_kind', '', ob('dest') ? 'object' : list(r?.dest_ip).length ? 'ip' : 'any', [ [ 'any', _('Any') ], [ 'app', _('App'), NA ], [ 'ip', _('IP') ], [ 'domain', _('Domain'), NA ], [ 'region', _('Region'), NA ],
			[ 'object', _('Object'), !objChoices.length ] ], { validate: (v, a) => v == 'object' && a.src_kind == 'object' ? _('fw4 matches one object per policy: pick it for the source or the destination.') : null });
		f.select('dest_obj', '', ob('dest') ? so.name : objs[0] || '', objChoices, { show: (v) => v.dest_kind == 'object' });
		f.input('dest_ip', '', list(r?.dest_ip).join(' '), { show: (v) => v.dest_kind == 'ip', placeholder: '192.168.1.20', validate: (v) => v ? vAddrs(v) : _('Enter one or more addresses.') });
		f.radios('dest_pk', _('Port'), list(r?.dest_port).length ? 'specific' : 'any', [ [ 'any', _('Any') ], [ 'specific', _('Specific') ], [ 'list', _('List'), NA ] ], { show: tcpudp });
		f.input('dest_port', '', list(r?.dest_port).join(' '), { show: (v) => tcpudp(v) && v.dest_pk == 'specific', placeholder: '443 8000-8080', validate: (v) => v ? vPorts(v) : _('Enter a port.') });

		f.head('');
		f.radios('family', _('IP Version'), r?.family || 'any', [ [ 'any', _('Both') ], [ 'ipv4', 'IPv4' ], [ 'ipv6', 'IPv6' ] ], {
			validate: (v, all) => {
				const fams = (k, on) => on ? list(all[k]).map(family) : [];
				const s = fams('src_ip', all.src_kind == 'ip' || all.src_kind == 'both');
				const d = fams('dest_ip', all.dest_kind == 'ip');
				const both = s.concat(d);

				if (v == 'ipv4' && both.indexOf(6) >= 0) return _('IPv6 addresses in an IPv4 policy.');
				if (v == 'ipv6' && both.indexOf(4) >= 0) return _('IPv4 addresses in an IPv6 policy.');
				if (s.length && d.length && !s.some((x) => d.indexOf(x) >= 0)) return _('Source and destination addresses are of different IP versions.');
				if (all.proto == 'custom' && /\b(icmpv6|ipv6-icmp)\b/i.test(all.proto_custom) && v == 'ipv4') return _('ICMPv6 needs IPv6.');

				return null;
			} });
		f.radios('proto', _('Protocol'), pk, PROTO);
		f.input('proto_custom', '', pk == 'custom' ? list(r.proto).join(' ') : '', { show: (v) => v.proto == 'custom', placeholder: 'icmp esp gre',
			validate: (v) => v && list(v).every((x) => /^!?[a-z][a-z0-9-]*$|^!?\d{1,3}$/i.test(x)) ? null : _('Protocol names or numbers, e.g. icmp esp 47.') });

		if (list(r?.icmp_type).length)
			f.text(_('ICMP Types'), list(r.icmp_type).join(', '), { show: (v) => /icmp/.test(v.proto == 'custom' ? v.proto_custom : ''), help: _('Kept as is.') });

		/* FP03: the 10.6 match options. fw4 accepts return traffic before any
		   policy and has no IPsec match or description field, so those
		   choices are shown unavailable with the reason. */
		f.radios('ctstate', _('Connection State'), 'all', [ [ 'all', _('All') ], [ 'ret', _('Return Traffic'), NA ], [ 'custom', _('Custom'), NA ] ],
			{ help: _('Return traffic of allowed connections always passes before the policies, so a policy applies to new connections.') });
		const ipsec = f.check('ipsec', '', false, _('Match IPsec'), { help: _('Unavailable: fw4 cannot match IPsec traffic.') });
		ipsec.row.querySelector('input').disabled = true;
		ipsec.row.querySelector('label').classList.add('u-fdis');
		f.check('log', _('Syslog Logging'), r?.log == '1', _('Log matching packets'));

		f.radios('sched', _('Schedule'), sched, [ [ 'always', _('Always') ], [ 'daily', _('Daily') ], [ 'weekly', _('Weekly') ] ].concat(sched == 'custom' ? [ [ 'custom', _('Custom (kept as is)') ] ] : []));
		f.multi('weekdays', _('Days'), list(r?.weekdays), DAYS, { show: (v) => v.sched == 'weekly', validate: (v) => v.length ? null : _('Pick at least one day.') });
		f.input('start_time', _('From'), r?.start_time || '', { show: (v) => v.sched == 'daily' || v.sched == 'weekly', placeholder: '08:00', validate: vTime });
		f.input('stop_time', _('To'), r?.stop_time || '', { show: (v) => v.sched == 'daily' || v.sched == 'weekly', placeholder: '17:00',
			validate: (v, all) => vTime(v) || (all.sched == 'daily' && !v && !all.start_time ? _('Enter a start or end time.') : null), help: _('Router time (System › Time Zone).') });
		f.text(_('Description'), E('textarea', { 'class': 'cbi-input-textarea', 'rows': 3, 'disabled': '', 'aria-label': _('Description') }),
			{ help: _('Unavailable: fw4 keeps no description for a policy; describe it in the name.') });

		return this.host(r ? (r.name || _('Firewall Policy')) : _('Create Policy'), {
			title: r ? (r.name || _('Firewall Policy')) : _('Create Policy'),
			creating: !r,
			applyLabel: !r ? _('Add Policy') : null,
			note: !r ? _('New policies are added after the existing ones; fw4 checks them in order. Use Reorder to move one up.') : null,
			form: f,
			save: (v) => {
				const target = known ? v.target : tgt;
				const risk = m.risky(v.src, v.dest, target, v.enabled);

				return (risk ? confirmRisk(_('This %s policy matches traffic from %s to the router, which carries this web interface and SSH.').format(ACTION[target], m.label(v.src))) : Promise.resolve()).then(() => {
					const sid = r ? r['.name'] : uci.add('firewall', 'rule');
					const put = (k, x) => set.put('firewall', sid, k, x);
					const p = v.proto == 'custom' ? v.proto_custom : v.proto;
					const pv = r && protoKey(r) == v.proto && v.proto != 'custom' ? (r.proto ?? null) : (p == 'tcp udp' ? null : p == 'all' ? 'all' : list(p));
					const tu = ports(p);

					put('name', v.name);
					put('enabled', v.enabled ? (r?.enabled == '1' ? '1' : null) : '0');

					if (known) put('target', v.target);

					/* src unset = router; dest unset = router when src is set, else any */
					put('src', v.src == GW ? null : v.src);
					put('dest', v.dest == GW || (v.dest == ANY && v.src == GW && r && !r.src && !r.dest) ? null : v.dest);
					put('src_ip', v.src_kind == 'ip' || v.src_kind == 'both' ? list(v.src_ip) : null);
					put('src_mac', v.src_kind == 'mac' || v.src_kind == 'both' ? list(v.src_mac) : null);
					put('src_port', tu && v.src_pk == 'specific' ? list(v.src_port) : null);
					put('dest_ip', v.dest_kind == 'ip' ? list(v.dest_ip) : null);
					put('dest_port', tu && v.dest_pk == 'specific' ? list(v.dest_port) : null);
					put('family', v.family == 'any' ? null : v.family);
					set.put('firewall', sid, 'proto', pv);

					/* a negated object is kept as is; an unchanged one stays as stored */
					if (!so?.neg) {
						const want = v.src_kind == 'object' ? { name: v.src_obj, dir: 'src' } : v.dest_kind == 'object' ? { name: v.dest_obj, dir: 'dest' } : null;

						if (!(want && so && want.name == so.name && want.dir == so.dir))
							put('ipset', want ? `${want.name} ${want.dir}` : null);
					}

					if (!/icmp/.test(String(p))) put('icmp_type', null);

					if (v.sched != 'custom') {
						put('weekdays', v.sched == 'weekly' ? v.weekdays.join(' ') : null);	/* fw4: an option, not a list */
						put('start_time', v.sched == 'always' ? null : v.start_time);
						put('stop_time', v.sched == 'always' ? null : v.stop_time);
					}

					put('log', v.log ? '1' : null);
				});
			},
			remove: r ? () => uci.remove('firewall', r['.name']) : null,
			removeLabel: _('Remove Policy')
		}, back);
	}
});
