// Host-test stub of the ucode uloop module: run() first delivers the
// nl80211 events in STUB.nl_events to the stub listeners, then fires the
// timers STUB.uloop_ticks times (default 3) and returns.
'use strict';

import * as stub from 'stub';

let timers = [];

export function init() {
	return true;
}

export function timer(ms, cb) {
	const t = { ms: ms, cb: cb, set: function(v) { this.ms = v; return true; } };

	push(timers, t);

	return t;
}

export function run() {
	const n = stub.data().uloop_ticks ?? 3;

	for (let e in stub.data().nl_events ?? [])
		stub.fire(e);

	for (let i = 0; i < n; i++)
		for (let t in timers)
			t.cb();

	stub.flush();

	return 0;
}
