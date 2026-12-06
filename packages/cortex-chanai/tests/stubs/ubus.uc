// Host-test stub of the ucode ubus module: calls answer from
// STUB.ubus["<object> <method>"]; STUB.ubus_fail["<object> <method>"] makes
// a call fail with that error. defer() completes at once with status 0.
'use strict';

import * as stub from 'stub';

let last_error = null;

function conn() {
	return {
		call: function(obj, method, args) {
			const d = stub.data();
			const k = `${obj} ${method}`;

			stub.log('ubus', { obj: obj, method: method, args: args });
			stub.flush();

			if (d.ubus_fail?.[k]) {
				last_error = d.ubus_fail[k];

				return null;
			}

			last_error = null;

			return d.ubus?.[k];
		},
		error: function() {
			const e = last_error;

			last_error = null;

			return e;
		},
		defer: function(obj, method, args, cb) {
			stub.log('defer', { obj: obj, method: method, args: args });
			cb(0);

			return {};
		},
		event: function(type_, data) {
			stub.log('event', { type: type_, data: data });
			stub.flush();

			return true;
		},
		listener: function(pattern, cb) {
			stub.log('listener', { pattern: pattern });

			return { remove: () => true };
		},
		subscriber: function(notify, remove) {
			return {
				subscribe: function(name) {
					stub.log('subscribe', { obj: name });
					stub.flush();

					return true;
				},
				remove: () => true
			};
		}
	};
}

export function connect() {
	return conn();
}
