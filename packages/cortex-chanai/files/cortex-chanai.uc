#!/usr/bin/ucode -S
// cortex-chanai: Channel AI for the Cortex UI.
//
//   cortex-chanai daemon              the sampler and scheduler (procd)
//   cortex-chanai status              print the status the daemon wrote
//   cortex-chanai optimize RADIO [--force 1]
//   cortex-chanai apply RADIO PLAN_ID [--force 1]
//   cortex-chanai dismiss RADIO PLAN_ID
//
// The daemon samples the current channel of every running radio once a
// minute (nl80211 survey and station counters, in-process), listens for
// radar and channel-switch events on nl80211 (no hostapd subscription,
// which would make hostapd notify every probe request), runs the nightly
// optimisation
// in the window and the "Optimize now" requests rpcd drops into
// /var/run/cortex-chanai/req/, and moves channels only by CSA.
// RAM: /var/run/cortex-chanai/{status,history,state}.json.
// Flash: /etc/cortex/chanai-history.jsonl and, with "Remember channel",
// wireless.<radio>.channel; together at most once per 10 minutes.
// Test options: --run DIR, --persist FILE, --sysfs DIR (/sys/class/ieee80211).
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as uloop from 'uloop';
import * as libubus from 'ubus';
import * as sys from 'cortex.chanai.sys';
import * as engine from 'cortex.chanai.engine';

const opt = { run: sys.RUN, persist: sys.PERSIST };
const args = [];

for (let i = 0; i < length(ARGV); i++) {
	const a = ARGV[i];

	if (substr(a, 0, 2) == '--')
		opt[replace(substr(a, 2), '-', '_')] = ARGV[++i];
	else
		push(args, a);
}

function out(v) {
	print(sprintf('%J\n', v));
}

function request(cmd, radio, plan_id) {
	if (!match(radio ?? '', /^[A-Za-z0-9_]+$/))
		return { ok: false, error: 'bad radio name' };

	const id = sprintf('%d-%d', time(), int(clock(true)[1] / 1000) % 1000000);
	const r = { id: id, cmd: cmd, radio: radio, plan_id: plan_id, force: opt.force == '1', t: time() };

	fs.mkdir(opt.run);
	fs.mkdir(`${opt.run}/req`);

	if (!sys.write_atomic(`${opt.run}/req/${id}.json`, sprintf('%J', r)))
		return { ok: false, error: 'cannot queue the request' };

	return { ok: true, queued: true, id: id };
}

function daemon() {
	uloop.init();

	const ubus = libubus.connect();

	if (!ubus) {
		warn('cortex-chanai: no ubus\n');
		exit(1);
	}

	const queue = [];
	const env = sys.create({ ubus: ubus, run: opt.run, persist: opt.persist, events: queue, sysfs: opt.sysfs });
	const st = sys.read_json(`${opt.run}/state.json`);
	const eng = engine.create(env, type(st) == 'object' ? st : null);

	/* history: the RAM copy survives a daemon restart, the flash copy a reboot */
	let h = sys.read_json(`${opt.run}/history.json`);

	if (type(h) != 'array')
		h = sys.history_read(opt.persist);

	eng.load_history(h);

	let timer;

	/* radar and channel-switch events from nl80211 (mlme group), in
	 * process; a radar event wakes the tick at once */
	const nll = sys.listen(queue, () => timer?.set(100));

	if (!nll)
		warn('cortex-chanai: no nl80211 event listener; radar events are not seen\n');

	function tick() {
		let wait = 60;

		try {
			wait = eng.tick();
		}
		catch (e) {
			warn(`cortex-chanai: ${e}\n${e.stacktrace?.[0]?.context ?? ''}\n`);
		}

		timer.set(wait * 1000);
	}

	timer = uloop.timer(1000, tick);

	/* rpcd wakes us after queueing a request */
	ubus.listener('cortex.chanai.wake', () => timer.set(100));

	uloop.run();
}

const cmd = args[0];

if (cmd == 'daemon')
	daemon();
else if (cmd == 'status')
	out(sys.read_json(`${opt.run}/status.json`) ?? { running: false });
else if (cmd == 'optimize')
	out(request('optimize', args[1]));
else if (cmd == 'apply' || cmd == 'dismiss')
	out(request(cmd, args[1], args[2]));
else {
	warn('usage: cortex-chanai daemon | status | optimize RADIO [--force 1] | apply RADIO PLAN_ID [--force 1] | dismiss RADIO PLAN_ID\n');
	exit(2);
}
