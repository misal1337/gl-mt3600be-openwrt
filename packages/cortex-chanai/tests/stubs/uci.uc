// Host-test stub of the ucode uci module over STUB.uci
// ({ config: { section: { '.type', options... } } }). set/commit are logged.
'use strict';

import * as stub from 'stub';

export function cursor() {
	const u = () => stub.data().uci ?? {};

	return {
		get: function(conf, sec, opt) {
			const s = u()[conf]?.[sec];

			if (!s) return null;

			return opt == null ? s['.type'] : s[opt];
		},
		get_all: function(conf, sec) {
			const s = u()[conf]?.[sec];

			return s ? { ...s, '.name': sec } : null;
		},
		foreach: function(conf, type_, cb) {
			for (let name, s in u()[conf] ?? {})
				if (s['.type'] == type_)
					cb({ ...s, '.name': name });
		},
		set: function(conf, sec, opt, val) {
			stub.log('uci-set', { config: conf, section: sec, option: opt, value: val });
			stub.data().uci[conf][sec][opt] = val;

			return true;
		},
		commit: function(conf) {
			stub.log('uci-commit', { config: conf });
			stub.flush();

			return true;
		}
	};
}
