// The Dashboard opened with no Internet connection at all (3.2: "this.tagIf is
// undefined", stuck on "Loading view..."): node ci/dash-nowan-test.js dashboard.js
'use strict';
const src = require('fs').readFileSync(process.argv[2], 'utf8');
const m = /\n\ttagWait\(iface\) \{\n[\s\S]*?\n\t\}/.exec(src);
if (!m) { console.log('FAIL dashboard: tagWait() is not where it was'); process.exit(1); }
let bad = 0;
const run = (name, enabled, ifaces, want) => {
	const v = new Function('window', `return {${m[0]}, draw() {} };`)({ setTimeout() {} });
	v.isp = { enabled };
	let got;
	try { got = ifaces.map((i) => v.tagWait(i)).join(' '); } catch (e) { got = e.message; }
	console.log(got === want ? `PASS dashboard: ${name}` : `FAIL dashboard: ${name}: ${got}, not ${want}`);
	if (got !== want) bad = 1;
};
run('opened with no connection', true, [ undefined ], 'false');
run('no connection, drawn again', true, [ undefined, undefined ], 'false false');
run('no connection, then one comes back', true, [ undefined, 'wan' ], 'false true');
run('opened with a connection', true, [ 'wan' ], 'false');
run('a connection that goes', true, [ 'wan', undefined ], 'false true');
run('no ISP lookup', false, [ undefined ], 'false');
process.exit(bad);
