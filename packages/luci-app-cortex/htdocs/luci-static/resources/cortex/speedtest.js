'use strict';
'require baseclass';
'require dom';
'require rpc';
'require cortex.data as data';

/*
 * Internet speed test (package cortex-speedtest, rpcd object
 * cortex.speedtest), as UniFi has it in the throughput section:
 *
 * - widget(): for the dashboard console. An "ISP Speed Test" button puts
 *   the throughput row into test mode: live ↓/↑ Mbps in the row, the live
 *   line in the dashboard's sparkline (onLive) and the provider under it
 *   (info), then the result; after 15 s
 *   it returns to live throughput. When the last test ran and what it
 *   measured is the button's tooltip and description (10.6 shows no
 *   result line in the console; the history is on Logs › Speed Tests).
 * - settings(): Settings › Internet: schedule (staged in uci, applied with
 *   Save & Apply) and the history.
 *
 * The test runs on the router: it measures the router's own path to the
 * internet (egress interface and gateway are shown with each result).
 * Licensed to the public under the Apache License 2.0.
 */

const callStart = rpc.declare({ object: 'cortex.speedtest', method: 'start', params: [ 'server', 'iface' ], expect: { '': {} } });
const callStatus = rpc.declare({ object: 'cortex.speedtest', method: 'status', expect: { '': {} } });
const callCancel = rpc.declare({ object: 'cortex.speedtest', method: 'cancel', expect: { '': {} } });
const callHistory = rpc.declare({ object: 'cortex.speedtest', method: 'history', params: [ 'limit' ], expect: { 'results': [] } });
const callDelete = rpc.declare({ object: 'cortex.speedtest', method: 'history_delete', params: [ 'id' ], expect: { '': {} } });
const callClear = rpc.declare({ object: 'cortex.speedtest', method: 'history_clear', expect: { '': {} } });
const callGetSchedule = rpc.declare({ object: 'cortex.speedtest', method: 'get_schedule', expect: { '': {} } });
const callSetSchedule = rpc.declare({ object: 'cortex.speedtest', method: 'set_schedule',
	params: [ 'enabled', 'interval', 'hours', 'time', 'weekday' ], expect: { '': {} } });

const POLL_MS = 400;
const PHASE = {
	start: _('Starting'),
	select: _('Finding a server'),
	latency: _('Measuring latency'),
	download: _('Download'),
	upload: _('Upload')
};

/* which data path moved the bytes: in-kernel module or the userspace loop */
const ENGINE = { kernel: _('kernel'), userspace: _('userspace'), mixed: _('mixed') };
const engine = (e) => e ? (ENGINE[e] || e) : null;

const mbps = (v) => v == null ? '-' : `${v >= 100 ? Math.round(v) : (+v).toFixed(1)} Mbps`;
const short = (v) => v == null ? '-' : String(v >= 100 ? Math.round(v) : (+v).toFixed(1));

function ago(t) {
	const s = Math.max(0, Date.now() / 1000 - t);
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

	if (s < 60) return _('just now');
	if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
	if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');

	return rtf.format(-Math.round(s / 86400), 'day');
}

function when(t) {
	return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(t * 1000));
}

function server(s) {
	if (!s) return null;

	return [ s.sponsor, s.name ].filter(Boolean).join(' · ') || s.id;
}

/* "br-lan via 192.168.1.1" */
function path(r) {
	return r?.iface ? (r.gateway ? _('%s via %s').format(r.iface, r.gateway) : r.iface) : null;
}

const Widget = baseclass.extend({
	/* o: { onMode(testing) } */
	__init__(o) {
		this.o = o || {};
		this.testing = false;
		this.st = null;
		this.last = null;
		this.timer = null;
		this.back = null;
		this.spoken = 0;

		this.values = E('span', { 'class': 'u-st-val' });
		this.sr = E('span', { 'class': 'u-cx-sr', 'aria-live': 'polite', 'aria-atomic': 'true' });
		/* under the dashboard's sparkline while testing: the provider, or the outcome */
		this.info = E('div', { 'class': 'u-st-line', 'aria-live': 'off' });
		this.lastLine = E('span', { 'class': 'u-cx-sr', 'id': 'u-st-last' });
		this.button = E('button', { 'type': 'button', 'class': 'btn u-st-btn', 'aria-describedby': 'u-st-last', 'click': () => this.press() });
		/* in its place from the start (a button that came later moved the page) */
		this.node = E('div', { 'class': 'u-st' }, [ this.sr, this.button, this.lastLine ]);
		this.draw();
	},

	/* resolves once the object answered; the widget is hidden without it */
	load() {
		return Promise.all([ callStatus().catch(() => null), callHistory(1).catch(() => null) ]).then(([ st, h ]) => {
			/* pressed before the answer: that test goes on */
			if (this.testing) return true;
			this.node.hidden = !st;
			if (!st) return false;

			this.last = (h || [])[0] || null;
			this.st = st;

			if (st.state == 'running')
				this.enter(true);
			else
				this.draw();

			return true;
		});
	},

	press() {
		if (this.st?.state == 'running')
			return callCancel().then(() => this.poll());

		if (this.testing && this.st?.state != 'running' && this.st?.state != 'start')
			return this.leave();

		this.st = { state: 'start', phase: 'start', live: {} };
		this.enter(false);

		/* o.iface(): the connection to test (none: the one carrying the
		   traffic). Arguments left out, never null: the method's typed
		   arguments refuse null (ubus INVALID_ARGUMENT), and the old status
		   then showed as this test's result. */
		this.job = null;
		this.waits = 0;
		return callStart(undefined, this.o.iface?.() || undefined).then((r) => {
			if (!r?.ok && r?.error != 'running') {
				this.st = { state: 'failed', error: r?.error || _('Could not start the test.') };
				this.say(_('Speed test failed.'));
				this.draw();
				this.back = window.setTimeout(() => this.leave(), 8000);
				return;
			}

			/* only this job's status counts (a test already running: that one) */
			this.job = r.job || null;
			this.poll();
		}, (e) => {
			this.st = { state: 'failed', error: e.message };
			this.draw();
		});
	},

	enter(poll) {
		window.clearTimeout(this.back);
		this.testing = true;
		this.o.onMode?.(true);
		this.draw();

		if (poll) this.poll();
	},

	leave() {
		window.clearTimeout(this.back);
		window.clearTimeout(this.timer);
		this.testing = false;
		this.o.onMode?.(false);
		this.draw();
	},

	poll() {
		window.clearTimeout(this.timer);

		return callStatus().then((st) => {
			const was = this.st?.state;

			/* an earlier test's status is not this one's result: wait (10 s
			   at most) for the job just started */
			if (this.job && st.job != this.job && this.waits++ < 25) {
				this.timer = window.setTimeout(() => this.poll(), POLL_MS);
				return;
			}
			this.st = st;

			if (st.state == 'running' || (was == 'start' && st.state == 'idle')) {
				if (document.body.contains(this.node) || !this.node.isConnected)
					this.timer = window.setTimeout(() => this.poll(), POLL_MS);
			}
			else if (st.state == 'done') {
				return callHistory(1).then((h) => {
					this.last = (h || [])[0] || this.last;
					this.say(_('Speed test finished: download %s, upload %s, latency %s ms.').format(mbps(st.down), mbps(st.up), st.latency ?? '-'));
					this.back = window.setTimeout(() => this.leave(), 15000);
				});
			}
			else if (st.state == 'failed' || st.state == 'cancelled') {
				this.say(st.state == 'failed' ? _('Speed test failed.') : _('Speed test cancelled.'));
				this.back = window.setTimeout(() => this.leave(), st.state == 'failed' ? 8000 : 3000);
			}
		}).catch(() => {
			this.timer = window.setTimeout(() => this.poll(), POLL_MS * 4);
		}).finally(() => this.draw());
	},

	say(text) {
		dom.content(this.sr, text);
		this.spoken = Date.now();
	},

	/* the throughput row's value while testing: ↓ / ↑ */
	draw() {
		const st = this.st || {};
		const run = st.state == 'running' || st.state == 'start';
		const down = st.phase == 'download' && run ? st.mbps : st.down;
		const up = st.phase == 'upload' && run ? st.mbps : st.up;

		dom.content(this.values, [
			E('span', { 'class': down != null ? 'u-down' : 'u-muted' }, [ '↓ ', mbps(down) ]), ' ',
			E('span', { 'class': up != null ? 'u-up' : 'u-muted' }, [ '↑ ', mbps(up) ])
		]);

		/* screen readers: the live value at most every 3 s, phase changes at once */
		if (run && st.phase != this.phase) {
			this.phase = st.phase;
			this.say(PHASE[st.phase] || '');
		}
		else if (run && st.mbps != null && Date.now() - this.spoken > 3000)
			this.say(`${PHASE[st.phase] || ''} ${mbps(st.mbps)}`);

		if (this.testing) {
			const prov = st.server ? (st.server.sponsor && st.server.name ? _('%s to %s').format(st.server.sponsor, st.server.name) : server(st.server)) : null;

			this.o.onLive?.(st);
			dom.content(this.info, st.state == 'failed' ? [ E('span', { 'class': 'u-bad' }, [ _('Speed Test Failed') ]), st.error ? ` · ${st.error}` : '' ] :
				st.state == 'cancelled' ? [ _('Cancelled') ] :
				prov ? [ _('Speed Test Provider: %s').format(prov) ] : [ `${PHASE[st.phase] || PHASE.start}…` ]);
		}

		dom.content(this.button, run ? [ data.icon('x'), _('Cancel') ] : this.testing ? [ _('Close') ] : [ data.icon('gauge'), _('ISP Speed Test') ]);
		this.button.classList.toggle('run', run);

		const l = this.last;

		const what = !l ? _('No speed test yet') : l.error ? _('Last test %s failed').format(ago(l.time)) :
			`${_('Last tested %s').format(ago(l.time))} (${when(l.time)}) · ↓ ${short(l.down)} ↑ ${short(l.up)} Mbps`;

		dom.content(this.lastLine, what);
		this.button.toggleAttribute('data-tip', !this.testing);
		if (!this.testing)
			this.button.dataset.tip = what;
	}
});

const DAYS = [ _('Sunday'), _('Monday'), _('Tuesday'), _('Wednesday'), _('Thursday'), _('Friday'), _('Saturday') ];

return baseclass.extend({
	widget: (o) => new Widget(o),
	history: (n) => callHistory(n || 0).catch(() => null),
	historyDelete: (id) => callDelete(id).catch(() => null),
	historyClear: () => callClear().catch(() => null),
	schedule: () => callGetSchedule().catch(() => null),
	/* stage a schedule in this session (Save & Apply applies it); the setup wizard uses it too */
	setSchedule: (o) => callSetSchedule(!!o.enabled, o.interval, +o.hours, o.time, +o.weekday),
	DAYS: DAYS,
	fmt: { mbps, ago, when, server, path, engine },

	/*
	 * Settings › Internet: schedule form and history table.
	 * set: the cortex.set module (Form, box, table); onStaged() after a change was staged.
	 */
	settings(set, sched, hist, onStaged) {
		const f = new set.Form();
		const time = sched.time;
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);
		const pad = (n) => String(n).padStart(2, '0');

		f.check('enabled', _('Automatic Speed Test'), !!sched.enabled, _('Run a speed test on a schedule'));
		f.select('interval', _('Repeat'), sched.interval || 'daily', [ [ 'daily', _('Every day') ], [ 'weekly', _('Every week') ], [ 'hours', _('Every few hours') ] ],
			{ show: (v) => v.enabled });
		f.select('weekday', _('Day'), String(sched.weekday ?? 0), DAYS.map((d, i) => [ String(i), d ]), { show: (v) => v.enabled && v.interval == 'weekly' });
		f.input('time', _('Time'), time, { type: 'time', show: (v) => v.enabled && v.interval != 'hours',
			help: sched.minute != null && sched.hour != null && sched.interval != 'hours' ?
				_('Starts at %s:%s, a few minutes after the chosen time, so routers do not all test at once.').format(pad(sched.hour), pad(sched.minute)) :
				_('Starts up to 14 minutes after the chosen time, so routers do not all test at once.'),
			validate: (v) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? null : _('Enter a time (HH:MM).') });
		f.select('hours', _('Every'), String(sched.hours || 6), [ 1, 2, 3, 4, 6, 8, 12 ].map((h) => [ String(h), h == 1 ? _('hour') : _('%d hours').format(h) ]),
			{ show: (v) => v.enabled && v.interval == 'hours',
				help: sched.minute != null && sched.interval == 'hours' ? _('At %s minutes past the hour.').format(sched.minute) : null });

		const init = JSON.stringify(f.values());

		btn.addEventListener('click', () => {
			msg.className = 'u-ebar-msg';

			if (!f.validate()) return;

			const v = f.values();

			if (JSON.stringify(v) == init) {
				dom.content(msg, _('Nothing changed.'));
				return;
			}

			btn.disabled = true;
			callSetSchedule(!!v.enabled, v.interval, +v.hours, v.time, +v.weekday).then((r) => {
				if (!r?.ok) throw new Error(r?.error || _('The router refused the change.'));

				dom.content(msg, _('Staged. Use Save & Apply to apply it.'));
				msg.className = 'u-ebar-msg u-ok';
				onStaged?.();
			}).catch((e) => {
				dom.content(msg, e.message);
				msg.className = 'u-ebar-msg u-bad';
			}).finally(() => { btn.disabled = false; });
		});
		f.refresh();

		const last = hist[0];
		const via = last ? path(last) : null;

		return [
			set.info(via ?
				_('Tests run on this router and measure its own path to the internet: last time out through %s. A slower link on that path (for example a 100 Mbit/s port) caps the result.').format(via) :
				_('Tests run on this router and measure its own path to the internet, to the nearest speedtest.net server. A slower link on that path caps the result.')),
			f.node,
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ]),
			E('div', { 'class': 'u-fhead' }, [ _('History') ]),
			set.table([
				[ _('Time'), (r) => E('span', { 'title': new Date(r.time * 1000).toLocaleString() }, [ when(r.time) ]) ],
				[ _('Download'), (r) => r.error ? E('span', { 'class': 'u-bad' }, [ _('Failed') ]) : E('span', { 'class': 'u-down' }, [ '↓ ', mbps(r.down) ]) ],
				[ _('Upload'), (r) => r.error ? E('span', { 'class': 'u-muted' }, [ r.error ]) : E('span', { 'class': 'u-up' }, [ '↑ ', mbps(r.up) ]) ],
				[ _('Latency'), (r) => r.latency != null ? `${r.latency} ms` : '-' ],
				[ _('Jitter'), (r) => r.jitter != null ? `${r.jitter} ms` : '-', 'hide-sm' ],
				[ _('Server'), (r) => server(r.server), 'hide-sm' ],
				[ _('Path'), (r) => path(r), 'hide-sm' ],
				[ _('Engine'), (r) => engine(r.engine) || '-', 'hide-sm' ],
				[ _('Started By'), (r) => r.trigger == 'schedule' ? _('Schedule') : _('Manual'), 'hide-sm' ]
			], hist.slice(0, 20), null, _('No speed tests yet. Run one from the dashboard.'))
		];
	}
});
