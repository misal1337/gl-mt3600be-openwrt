'use strict';
'require view';
'require uci';
'require cortex.set as set';
'require cortex.tailscale as mod';

/*
 * The tailscale tab of Settings > VPN as its own page, for LuCI's menu
 * (Services > Tailscale).
 * Licensed to the public under the Apache License 2.0.
 */

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'firewall' ]) ]);
	},

	render() {
		const root = E('div', { 'class': 'u-set' });
		root.append(...mod.render(this));
		return root;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
