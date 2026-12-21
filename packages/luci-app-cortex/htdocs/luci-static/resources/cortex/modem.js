'use strict';
'require baseclass';
'require dom';
'require poll';
'require rpc';
'require cortex.data as data';
'require cortex.ui as cui';

/*
 * A mobile modem in front of a connection: its network, band and signal, on
 * the right under the connections of Settings › Internet. cortex.extra modem
 * answers with what neophoenix-modem read last and asks the modem again in
 * the background. A value that changes fades over in its place: each has the
 * room of its longest text, so nothing beside it moves. Licensed to the
 * public under the Apache License 2.0.
 */

const callModem = rpc.declare({ object: 'cortex.extra', method: 'modem', expect: { wans: {} } });

const callAdb = rpc.declare({ object: 'cortex.extra', method: 'phone_adb', params: [ 'on' ] });

/* what a tethered Android phone or tablet still needs */
const ADB = { nodebug: _('Turn on USB debugging on it'), ask: _('Unlock it and tap Allow'), wait: _('Waiting for it…') };
const GEN = { '5G-SA': '5G SA', '5G-NSA': '5G NSA' };
const bandName = (b) => String(b.band || '').replace(/^N/, 'n');
/* by the signal's strength (RSRP), as phones show it */
const word = (v) => v >= -80 ? _('Excellent') : v >= -90 ? _('Good') : v >= -100 ? _('Fair') : _('Weak');
const tone = (v) => v >= -90 ? 'good' : v >= -100 ? 'fair' : 'weak';

return baseclass.extend({
	__init__() {
		this.rows = {};
	},

	/* name(iface): what the connection is called in the table; model(which):
	   a modem's model typed in by hand (QManager gives it only after a sign-in);
	   edit(iface): opens the connection, to type it in */
	node(name, model, edit) {
		this.edit = edit;
		this.name = name;
		this.model = model;
		if (!this.el) {
			this.el = E('div', { 'class': 'u-modems' });
			this.read();
			/* (the first call may only start the question) */
			window.setTimeout(() => this.read(), 1200);
			poll.add(() => this.read(), 5);
		}
		return this.el;
	},

	/* this connection has a modem in front that answers */
	has(n) { return !!this.rows[n]; },
	/* which modem it is now (neophoenix-modem, id), as a uci option's name; null:
	   cannot be told from another one */
	which(n) { return this.ids?.[n] || null; },
	/* it says its model itself */
	knows(n) { return this.said?.[n]; },
	/* a tethered phone or tablet, not a modem */
	phone(n) { return !!this.kind?.[n]?.phone; },
	/* its own page needs a sign-in (a QCMAP stick such as the VOS 5G): the
	   password asked for, or 'password' when the one tried was refused */
	signin(n) { return this.kind?.[n]?.source == 'qcmap' ? (this.kind[n].login || 'ok') : null; },

	read() {
		return L.resolveDefault(callModem(), null).then((m) => { if (m) this.draw(m); });
	},

	/* one value: the old text fades out over the new one */
	put(cell, text, cls) {
		const v = cell.lastElementChild, cur = v.lastElementChild;

		if (cell.dataset.tone != (cls || '')) cell.dataset.tone = cls || '';
		if (cur?.textContent === text) return;
		v.querySelectorAll('.out').forEach((x) => x.remove());
		if (cur) {
			cur.className = 'out';
			window.setTimeout(() => cur.remove(), 400);
		}
		v.appendChild(E('span', { 'class': 'in' }, [ text ]));
	},

	/* "Signal via ADB", on the line of an Android phone or tablet: works at once */
	adbBox(row, m) {
		let c = row.querySelector('.adb');

		if (!m.phone || m.adb == 'none') { c?.remove(); return; }
		if (!c) {
			const box = E('input', { 'type': 'checkbox' });

			box.addEventListener('change', () => {
				this.busy = Date.now() + 4000;
				L.resolveDefault(callAdb(box.checked), null).then((r) => {
					if (!r?.ok) box.checked = !box.checked;
					[ 1500, 4500 ].forEach((ms) => window.setTimeout(() => this.read(), ms));
				});
			});
			c = row.appendChild(E('div', { 'class': 'u-modem-c adb', 'data-tip': _('Reads the model, band and signal over the USB cable. USB debugging must be on in its developer options, and it asks once to allow this router.') }, [
				E('span', {}), E('label', {}, [ box, _('Signal via ADB') ]) ]));
		}
		const box = c.querySelector('input');
		if (!(this.busy > Date.now())) box.checked = m.adb != 'off';
		c.firstElementChild.textContent = ADB[m.adb] || '';
	},

	draw(wans) {
		const ifs = Object.keys(wans).sort();

		this.said = Object.fromEntries(ifs.map((n) => [ n, wans[n].model || '' ]));
		this.ids = Object.fromEntries(ifs.map((n) => [ n, /^[a-z0-9]+$/i.test(wans[n].id || '') ? wans[n].id : null ]));
		this.kind = Object.fromEntries(ifs.map((n) => [ n, { source: wans[n].source, login: wans[n].login, phone: wans[n].phone } ]));

		Object.keys(this.rows).filter((n) => !wans[n]).forEach((n) => {
			const r = this.rows[n];

			delete this.rows[n];
			r.animate([ { opacity: 0 } ], { duration: 220, fill: 'forwards' });
			window.setTimeout(() => cui.glide(this.el, () => r.remove()), 220);
		});
		ifs.forEach((n) => {
			/* (some modems give the signal only, without a band) */
			const m = wans[n], on = m.connected && (m.bands?.length || m.rsrp != null), b0 = on ? m.bands?.[0] ?? {} : {};
			const rsrp = on ? m.rsrp ?? b0.rsrp : null, snr = on ? m.sinr ?? b0.sinr : null;
			const cell = (k, label) => E('div', { 'class': `u-modem-c ${k}` }, [ E('span', {}, [ label ]), E('span', {}) ]);
			if (!this.rows[n])
				cui.glide(this.el, () => { this.rows[n] = this.el.appendChild(E('div', { 'class': 'u-modem' }, [
					cell('net', ''), cell('mod', _('Modem')), cell('band', _('Band')), cell('sig', _('Signal')), cell('snr', _('SNR')) ])); });
			const row = this.rows[n];
			const [ net, mod, band, sig, sn ] = row.children;
			const label = this.name?.(n) || data.connName(n);

			if (net.firstElementChild.textContent != label) net.firstElementChild.textContent = label;
			mod.firstElementChild.textContent = m.phone == 'tablet' ? _('Tablet') : m.phone ? _('Phone') : _('Modem');
			[ band, sig, sn ].forEach((c) => { c.hidden = !!m.phone && m.adb != 'ok'; });
			this.adbBox(row, m);
			this.put(net, [ m.carrier, GEN[m.type] || m.type ].filter(Boolean).join(' · ') || '-');
			const model = m.phone && m.usb && !m.model ? m.usb : m.phone ? [ m.maker, m.model || (m.maker == 'Android' ? '' : '(Android)') ].filter(Boolean).join(' ') : m.model || this.model?.(this.ids[n]) || '';
			const ask = !m.phone && !model && this.ids[n] && this.edit;
			this.put(mod, model || (ask ? _('Set model') : _('Not known')), ask ? 'ask' : '');
			mod.onclick = ask ? () => this.edit(n) : null;
			this.put(band, m.login == 'password' ? _('Password needed') : !on ? _('No service') : !m.bands?.length ? '-' : m.bands.map((b) => b.mhz ? `${bandName(b)} (${b.mhz} MHz)` : bandName(b)).join(' + '));
			/* a phone whose screen is off: the last measurement, and how old it is */
			const old = rsrp != null && m.age > 120 ? m.age < 5400 ? _('%d min ago').format(Math.round(m.age / 60)) : _('%d h ago').format(Math.round(m.age / 3600)) : '';
			this.put(sig, rsrp != null ? `${word(rsrp)}, ${rsrp} dBm${old ? ` · ${old}` : ''}` : '-', rsrp != null && !old ? tone(rsrp) : '');
			if (old) sig.dataset.tip = _('Android measures the signal only while the screen is on. This is the last measurement; turn the screen on for a new one.');
			else delete sig.dataset.tip;
			this.put(sn, snr != null ? `${snr} dB` : '-');
		});
	}
});
