'use strict';
'require baseclass';
'require uci';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.wan as wan';
'require cortex.chart as chart';
'require cortex.ui as cui';

/*
 * The Internet connections' names, order and figures, for the pages that
 * list them (Settings > Internet and Overview): mixin is taken into the
 * page, which has live (interfaces by name), snap (data.load), isp, hist
 * (speed tests), health and update(). Licensed to the public under the
 * Apache License 2.0.
 */

const callWanPing = rpc.declare({ object: 'cortex.extra', method: 'wanping', expect: { 'ms': {} } });

return baseclass.extend({ mixin: {
	/* WAN staging lives in cortex/wan.js (shared with the setup wizard) */
	wanZone: () => wan.wanZone(),
	wans: () => wan.wans(),
	bridge: () => wan.bridge(),

	/* the repeater's uplinks (travelmate trm_*) in the wan zone: Internet
	   connections too, set up on Settings › Repeater */
	repeaters(off) {
		const zn = L.toArray(this.wanZone()?.network);

		/* travelmate also makes an IPv6 half (trm_wwan6, proto dhcpv6): the same uplink, not a second one */
		return uci.sections('network', 'interface').filter((s) => /^trm_/.test(s['.name']) && zn.indexOf(s['.name']) >= 0 && (off || s.disabled != '1') && s.proto != 'dhcpv6');
	},

	/* the Wi-Fi network a repeater uplink is joined to (its enabled station) */
	repeaterSsid(n) {
		return uci.sections('wireless', 'wifi-iface').filter((w) => w.mode == 'sta' && w.disabled != '1' && L.toArray(w.network).indexOf(n) >= 0)[0]?.ssid || null;
	},

	/* the order with every connection in it: used ones by priority, then the rest */
	mwOrder(all) {
		const o = L.toArray(uci.get('neophoenix', 'multiwan', 'order')).filter((n) => all.indexOf(n) >= 0);
		/* the default order: Ethernet WANs first, then USB tethering, a
		   mobile modem, and the Wi-Fi repeater last (as neophoenix-tools) */
		const rank = (n) => /^wan\d*$/.test(n) ? 0 : n == 'usb' ? 1 : n == 'mobile' ? 2 : /^trm_/.test(n) ? 4 : 3;
		const rest = all.filter((n) => o.indexOf(n) < 0).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));

		return o.concat(rest);
	},

	/* a connection's own ISP (looked up through it); older answers only
	   have the one carrying the traffic. null while unknown or down. */
	ispOf(n) {
		const own = this.isp?.enabled ? this.isp.wans?.[n] : null;
		const cur = this.snap?.uplink?.iface?.interface;
		const isp = own?.name ? own : this.isp?.enabled && this.isp.name && cur && (n == cur || `${n}_6` == cur || `${n}6` == cur) ? this.isp : null;

		return isp && this.live[n]?.up ? isp : null;
	},

	/* the ISP's logo (by AS number, from static.ui.com) and name */
	ispTag(isp) {
		if (!isp)
			return null;
		/* no logo for this AS: a globe */
		const img = data.asnImg(isp.asn, { 'class': 'u-isp-logo', 'width': 20, 'height': 20 }, () => data.icon('globe'));
		return E('span', { 'class': 'u-isp', 'data-tip': +isp.asn ? `ASN: ${+isp.asn}` : null }, [ img, E('span', { 'class': 'u-isp-n' }, [ isp.name ]) ]);
	},

	/*
	 * UniFi's Peak Util.: the highest 5-minute throughput of the last day
	 * (collectd's MAX archive of the WAN's device) against the line's
	 * capacity, download / upload. Capacity: the Smart Queues rates when a
	 * queue is on for this WAN, else its best speed test of the last 30 days
	 * (a test of another line or a VPN says nothing about it, one bad moment
	 * little); without either the cell stays "-" and says why. Filled in once the RRD is read.
	 */
	peakUtil(s) {
		const i = this.live[s['.name']];
		const host = this.snap?.board?.hostname;
		const dev = i?.l3_device || i?.device;

		if (!i?.up || !dev || !host)
			return null;

		const q = uci.sections('sqm', 'queue').filter((x) => x.enabled == '1' && [ dev, i.device, s['.name'] ].indexOf(x.interface) >= 0)[0];
		const ts = (this.hist || []).filter((r) => r.down > 0 && r.up > 0 && r.iface == dev && r.time > Date.now() / 1000 - 30 * 86400);
		const best = (k) => ts.reduce((a, r) => +r[k] > +a[k] ? r : a, ts[0]);
		const t = ts.length ? best('down') : null;
		/* Mbit/s */
		const cap = q && +q.download && +q.upload ? { down: +q.download / 1000, up: +q.upload / 1000, src: _('Smart Queues rates') }
			: t ? { down: +t.down, up: +best('up').up, src: _('speed test of %s').format(new Date(t.time * 1000).toLocaleString()) } : null;
		const key = cap ? `${dev}|${cap.down}|${cap.up}` : null;
		const kept = key && this.peaks?.[s['.name']]?.key == key ? this.peaks[s['.name']] : null;
		const cell = E('span', { 'class': kept?.cls || null, 'data-tip': cap ? kept?.tip || null : _('Run a speed test (or set Smart Queues rates) so the line capacity is known.') }, [ cap && kept?.text || '-' ]);

		/* read again every 5 minutes, the last answer shown meanwhile */
		if (!cap || kept && Date.now() - kept.at < 300000)
			return cell;
		const p = (this.peaks ??= {})[s['.name']] = { ...kept, key, at: Date.now() };

		chart.rrd(`/tmp/rrd/${host}/interface-${dev}/if_octets.rrd`, '1d', 'MAX').then((r) => {
			/* if_octets: rx, tx bytes/s; the WAN's rx is the download */
			const peak = (k) => Math.max(0, ...((r?.cols?.[k] || []).filter((v) => v != null))) * 8 / 1e6;
			const d = peak(0), u = peak(1);

			if (!r || (!d && !u)) {
				p.tip = _('No peak-rate history yet; it starts after a few minutes.');
				return this.update();
			}

			const pct = (v, c) => `${Math.round(v / c * 100)}%`;
			const hi = Math.max(d / cap.down, u / cap.up) >= 1;

			p.cls = hi ? 'u-dwarn' : null;
			p.tip = _('Peak in the last day: ↓ %s, ↑ %s Mbit/s, against ↓ %s, ↑ %s Mbit/s (%s)').format(d.toFixed(1), u.toFixed(1), cap.down.toFixed(0), cap.up.toFixed(0), cap.src);
			p.text = `${pct(d, cap.down)} / ${pct(u, cap.up)}`;
			this.update();
		});

		return cell;
	},

	/*
	 * A connection's name, UniFi's: "Internet 1, 2, 3" by its place in WAN
	 * Priority (as the dashboard numbers them), or the one typed in the
	 * pane's Name field. That one is only a label in its own config
	 * (neophoenix-labels): no service reloads, the order stays as it is.
	 */
	inetNum(n) {
		const order = this.mwOrder(this.wans().concat(this.repeaters()).map((x) => x['.name']));

		if (!order.includes(n)) return null;
		/* by place in the order, skipping a number another connection's own
		   name already uses (a saved "Internet 2" and a second connection
		   would both read Internet 2 after a reorder) */
		const used = new Set(order.map((x) => data.wanLabel(x)).filter(Boolean));
		let k = 0;

		for (const x of order) {
			if (data.wanLabel(x) && x !== n) continue;
			k++;
			while (used.has(_('Internet %d').format(k)) && data.wanLabel(x) !== _('Internet %d').format(k)) k++;
			if (x === n) return k;
		}
		return null;
	},

	inetName(n) {
		const k = this.inetNum(n);

		return data.wanLabel(n) || (k ? _('Internet %d').format(k) : data.baseName(n));
	},

	/* turned off in its pane (the repeater: and not up) */
	isOff(s) {
		const n = s?.['.name'] || '';

		/* the repeater: turned off here and not up (the Repeater page may have turned it on again) */
		if (/^trm_/.test(n))
			return s.cortex_off == '1' && !this.live?.[n]?.up;
		return s?.cortex_off == '1' || s?.disabled == '1';
	},

	/* not connected, so left out of the list: a phone or USB modem that is gone,
	   an Ethernet WAN without a cable, a repeater not joined to a network, and
	   any connection down for over an hour */
	isGone(s) {
		const h = this.health, n = s['.name'], l = this.live[n];

		if (l?.up || this.isOff(s)) return false;
		if (/^trm_/.test(n) || l?.available === false) return true;
		if (h?.now && h.now - (h.down?.[n] ?? h.boot ?? h.now) > 3600) return true;
		const dn = l?.l3_device || l?.device || String(s.device || '');
		const dev = dn ? this.snap?.devices?.[dn] : null;
		return /^(usb|mobile)\d*$/.test(n) ? l?.available !== true : !!dn && (!dev || dev.link?.carrier === false);
	},

	/* each connection's own time to 1.1.1.1 (cortex.extra wanping, asked
	   every 20 s): the first latency target's figure was shown on every row */
	askPings() {
		if (this.pingAt && Date.now() - this.pingAt <= 20000) return;
		this.pingAt = Date.now();
		L.resolveDefault(callWanPing(), null).then((m) => {
			if (!m || JSON.stringify(m) == JSON.stringify(this.wanMs || {})) return;
			this.wanMs = m;
			this.update();
		});
	},

	latOf(s) {
		const ms = this.wanMs?.[s['.name']];

		return this.live[s['.name']]?.up && ms != null ? `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms` : null;
	},

	/* its IPv6 address, or the prefix when it has none of its own: only one
	   the provider gave (a link-local fe80:: is no Internet address). One longer
	   than its place is cut, the whole of it in a box */
	addr6(s) {
		const n = s['.name'], ifs = [ this.live[`${n}6`], this.live[`${n}_6`], this.live[n] ].filter(Boolean);
		const a = ifs.flatMap((i) => i['ipv6-address'] || []).filter((x) => !/^fe80:/i.test(x.address))[0];
		const p = ifs.flatMap((i) => i['ipv6-prefix'] || [])[0];

		return a || p ? cui.addr(a ? a.address : `${p.address}/${p.mask}`) : null;
	},

	/* how long it is up; not up: what it waits for */
	uptimeOf(s) {
		const l = this.live[s['.name']], dev = String(s.device || '').split('.')[0];

		if (this.isOff(s)) return E('span', { 'class': 'u-muted' }, [ _('Off') ]);
		if (l?.uptime) return data.fmtDuration(l.uptime);
		const t = l?.up || /^trm_/.test(s['.name']) ? null : dev && this.snap?.devices?.[dev]?.link?.carrier === false ? _('No cable') : l?.pending ? _('Connecting…') : null;

		return t ? E('span', { 'class': 'u-muted' }, [ t ]) : null;
	}
} });
