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
const AGAIN = 86400;        // and no second notice for as long
const MAX = 500;

export function create() {
	return { by: {}, n: 0 };
};

// w: the fields of a new connection (cortex.flowlog). Returns the notice or null
export function tried(k, w, now) {
	if (w[0] != 'i' || w[3] != '6' || !PORTS[w[4]] ||
	    match(w[2], /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|f[cd]|fe80)/))
		return null;

	const id = w[2] + ' ' + w[1] + ' ' + w[4];
	let e = k.by[id];

	if (e == null) {
		// (so many at once: start over, but remember who was reported)
		if (k.n >= MAX) {
			const all = keys(k.by);

			for (let i = 0; i < length(all); i++)
				if (now - k.by[all[i]].told >= AGAIN || k.n >= 2 * MAX) {
					delete k.by[all[i]];
					k.n--;
				}
		}

		e = k.by[id] = { n: 0, since: now, told: 0 };
		k.n++;
	}

	if (now - e.since >= WITHIN) {
		e.n = 0;
		e.since = now;
	}

	e.n++;

	if (e.n < TRIES || now - e.told < AGAIN)
		return null;

	e.told = now;

	return { id: 'knock-' + now + '-' + w[2], t: now, kind: 'knock', remote: w[2], local: w[1], port: w[4], service: PORTS[w[4]], n: e.n };
};
