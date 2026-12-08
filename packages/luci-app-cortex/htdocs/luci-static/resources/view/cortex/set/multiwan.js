'use strict';
'require view';
'require dom';
'require uci';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Settings > Multi-WAN: several Internet connections (the WAN port, the
 * repeater uplink, USB tethering, a 4G/5G modem) in an order. Failover uses
 * the first one that works and moves to the next when it stops answering
 * pings (a hotel Wi-Fi that is connected but has no Internet counts as
 * down); Load Balancing spreads new connections over all that work. Staged
 * as /etc/config/neophoenix multiwan; /usr/sbin/neophoenix-tools writes
 * mwan3's config from it and starts or stops mwan3. IPv4 only: IPv6 keeps
 * the normal routes. Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.tools', method: 'status', expect: { '': {} } });

const PROTO = { dhcp: _('DHCP'), static: _('Static'), pppoe: _('PPPoE'), modemmanager: _('Mobile'), qmi: _('Mobile'), mbim: _('Mobile'),
	ncm: _('Mobile'), '3g': _('Mobile'), wwan: _('Mobile') };

/* a connection's name in plain words */
function label(s) {
	const n = s['.name'];
	const known = { wan: _('WAN port'), trm_wwan: _('Repeater (Wi-Fi uplink)'), wwan: _('Repeater (Wi-Fi uplink)'), usb: _('USB tethering'), mobile: _('Mobile (USB modem)') };

	return known[n] || n.toUpperCase();
}

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load('network'), uci.load('firewall'), set.quiet(uci.load('neophoenix'), null), set.quiet(callStatus(), {}) ]);
	},

	render([ , , , , st ]) {
		this.st = st || {};
		this.root = E('div', { 'class': 'u-set' });
		this.draw();

		return this.root;
	},

	/* the ordered list: a checkbox (used or not), the name, its state, up/down */
	orderControl(f, conns, order, onchange) {
		const used = new Set(order);
		const list = order.filter((n) => conns.some((s) => s['.name'] == n))
			.concat(conns.map((s) => s['.name']).filter((n) => !used.has(n)));
		const box = E('div', { 'class': 'u-mw-list', 'role': 'list' });
		const checks = {};
		const draw = () => {
			dom.content(box, list.map((n, i) => {
				const s = conns.filter((x) => x['.name'] == n)[0];
				const state = this.st.wan?.[n];
				const c = checks[n] ??= E('input', { 'type': 'checkbox', 'checked': used.has(n) ? '' : null, 'change': onchange });
				const move = (d) => E('button', { 'type': 'button', 'class': 'btn u-mw-mv', 'disabled': (i + d < 0 || i + d >= list.length) ? '' : null,
					'aria-label': d < 0 ? _('Move up') : _('Move down'), 'click': () => {
						list.splice(i + d, 0, list.splice(i, 1)[0]);
						draw();
						onchange();
					} }, [ data.icon(d < 0 ? 'chevron-up' : 'chevron-down') ]);

				return E('div', { 'class': 'u-mw-row', 'role': 'listitem' }, [
					E('label', { 'class': 'u-fcheck' }, [ c, E('span', {}, [ E('strong', {}, [ label(s) ]), ' ',
						E('span', { 'class': 'u-muted' }, [ `${n} · ${PROTO[s.proto] || s.proto}` ]) ]) ]),
					state ? set.status(state == 'online', state == 'online' ? _('Online') : state == 'offline' ? _('Offline') : state) : E('span', { 'class': 'u-muted' }, [ '' ]),
					E('span', { 'class': 'u-mw-btns' }, [ move(-1), move(1) ])
				]);
			}));
		};

		draw();

		return { node: box, get: () => list.filter((n) => checks[n]?.checked) };
	},

	draw() {
		const mw = uci.get('neophoenix', 'multiwan') || {};
		const conns = set.wans().filter((s) => !/^(dhcpv6|6in4|6to4|6rd|dslite|map)$/.test(s.proto || '') && s.disabled != '1');
		const have = this.st.have || {};
		const f = new set.Form();
		const order = L.toArray(mw.order);
		let ctl;

		if (!have.mwan3) {
			dom.content(this.root, set.box(_('Multi-WAN'), 'split', [ set.info(_('mwan3 is not installed in this firmware.')) ]));
			return;
		}

		f.check('enabled', _('Multi-WAN'), mw.enabled == '1', _('Use more than one Internet connection'), { toggle: true });
		f.cards('mode', _('Mode'), mw.mode == 'balance' ? 'balance' : 'failover', [
			[ 'failover', _('Failover'), _('The first connection that works carries all traffic; the next one takes over when it stops answering.'), 'shield' ],
			[ 'balance', _('Load Balancing'), _('New connections are spread over every connection that works. Secure (HTTPS) sessions stay on one.'), 'split' ]
		], { show: (v) => v.enabled });
		ctl = this.orderControl(f, conns, order, () => f.changed());
		f.add({ key: 'order', ctl: ctl.node, get: ctl.get, show: (v) => v.enabled,
			help: _('Tick the connections to use. In Failover the top one is preferred. A connection that is not set up yet (repeater, USB) appears here once it exists.'),
			validate: (v, a) => !a.enabled || v.length >= 1 ? null : _('Pick at least one connection.') }, _('Connections'));
		f.input('track', _('Check Addresses'), L.toArray(mw.track_ip).join(' ') || '1.1.1.1 8.8.8.8 9.9.9.9', {
			show: (v) => v.enabled,
			help: _('A connection counts as working while one of these answers pings through it (every 5 seconds; 3 misses = down).'),
			validate: (v) => v.split(/\s+/).filter(Boolean).every((a) => set.IP4.test(a)) && v.trim() ? null : _('Enter IPv4 addresses.') });

		const ed = set.editor({
			flat: true,
			form: f,
			back: () => { uci.unload('neophoenix'); uci.load('neophoenix').then(() => this.draw()); },
			save: (v) => {
				if (!uci.get('neophoenix', 'multiwan'))
					uci.add('neophoenix', 'multiwan', 'multiwan');
				set.put('neophoenix', 'multiwan', 'enabled', v.enabled ? '1' : '0');
				set.put('neophoenix', 'multiwan', 'mode', v.mode);
				set.put('neophoenix', 'multiwan', 'order', v.order);
				set.put('neophoenix', 'multiwan', 'track_ip', v.track.split(/\s+/).filter(Boolean));
			}
		});

		dom.content(this.root, [
			set.box(_('Multi-WAN'), 'split', [
				E('p', { 'class': 'u-muted' }, [ _('Keeps you online when one connection fails, e.g. hotel Wi-Fi as the main uplink and phone tethering as the backup. IPv6 is not switched over; it keeps using its normal connection.') ]),
				ed
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
