// Somebody trying over and over on a port that is open to the Internet, as
// those do who guess passwords: a notice for the bell, if turned on in
// Insights > Flows (cortex-apps feeds it; tested by ci/apps-test.js). Only
// services that let you in with a password, only addresses of the Internet;
// what the firewall blocked is no reason for a notice.
//
// Licensed to the public under the Apache License 2.0.
'use strict';

export const PORTS = { '21': 'FTP', '22': 'SSH', '23': 'Telnet', '445': 'SMB', '1433': 'SQL Server', '3306': 'MySQL', '3389': 'Remote Desktop', '5432': 'PostgreSQL', '5900': 'VNC' };

const TRIES = 20;           // connections from one address to one service ...
const WITHIN = 3600;        // ... within so many seconds
const AGAIN = 86400;        // and no second notice about it for as long
const PAUSE = 600;          // between two notices, whoever it is about
const A_DAY = 5;            // notices
const MAX = 500;
const TALK = 150;           // bytes from there: more than knocking (the sender of that can be forged)

export function create() {
	return { by: {}, n: 0, told: [] };
};

// IPv6: the whole /64, one host has all of it
function host(ip) {
	if (!match(ip, /:/))
		return ip;

	const a = iptoarr(ip);

	for (let i = 8; i < 16; i++)
		a[i] = 0;

	return arrtoip(a) + '/64';
}

// room for a new one: the old go first, then those who tried least
function tidy(k, now) {
	for (let least = 0; k.n >= MAX && least < TRIES; least++) {
		const all = keys(k.by);

		for (let i = 0; i < length(all); i++) {
			const e = k.by[all[i]];

			if (now - e.told >= AGAIN && (now - e.since >= WITHIN || e.n <= least)) {
				delete k.by[all[i]];
				k.n--;
			}
		}
	}
}

// w: the fields of a connection (cortex.flowlog), rx: the bytes it has sent.
// Returns the notice or null
export function tried(k, w, now, rx) {
	if (w[0] != 'i' || w[3] != '6' || !PORTS[w[4]] || rx < TALK ||
	    match(w[2], /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|f[cd]|fe80)/))
		return null;

	const from = host(w[2]);
	const id = from + ' ' + w[1] + ' ' + w[4];
	let e = k.by[id];

	if (e == null) {
		if (k.n >= MAX)
			tidy(k, now);

		e = k.by[id] = { n: 0, since: now, told: 0, ports: {} };
		k.n++;
	}

	if (now - e.since >= WITHIN) {
		e.n = 0;
		e.since = now;
		e.ports = {};
	}

	// one connection is one try, also when it was silent for a while
	if (e.ports[w[2] + ' ' + w[5]] || now - e.told < AGAIN)
		return null;

	if (e.n < TRIES) {
		e.ports[w[2] + ' ' + w[5]] = true;
		e.n++;
	}

	if (e.n < TRIES)
		return null;

	while (length(k.told) && now - k.told[0] >= AGAIN)
		shift(k.told);

	if (length(k.told) >= A_DAY || (length(k.told) && now - k.told[length(k.told) - 1] < PAUSE))
		return null;

	push(k.told, now);
	e.told = now;
	e.ports = {};

	return { id: 'knock-' + now + '-' + w[2], t: now, kind: 'knock', remote: from, local: w[1], port: w[4], service: PORTS[w[4]], n: e.n };
};
