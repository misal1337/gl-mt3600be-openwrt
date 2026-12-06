// Host-test stub of the ucode uci module (the host ucode has none). A
// cursor on directory D keeps every config in D/state.json:
// { config: { section: { '.type': type, option: value } } }.
// Only what cortex-setup.uc uses: get, get_all, set, commit.
'use strict';

import { readfile, writefile } from 'fs';

export function cursor(dir) {
	const file = `${dir ?? '/etc/config'}/state.json`;
	let st = json(readfile(file) ?? '{}');

	return {
		get: function(conf, sec, opt) {
			const s = st[conf]?.[sec];

			if (!s) return null;

			return opt == null ? s['.type'] : s[opt];
		},
		get_all: function(conf, sec) {
			const s = st[conf]?.[sec];

			return s ? { ...s, '.name': sec } : null;
		},
		set: function(conf, sec, opt, val) {
			st[conf] ??= {};

			if (val == null) {
				/* set(conf, sec, type): create the section */
				st[conf][sec] ??= {};
				st[conf][sec]['.type'] = opt;
				return true;
			}

			if (!st[conf][sec]) return false;
			st[conf][sec][opt] = val;

			return true;
		},
		commit: function(conf) {
			return writefile(file, sprintf('%J', st)) != null;
		}
	};
}
