'use strict';
'require form';
'require network';

/* NeoPhoenix: AmneziaWG interfaces on LuCI's own pages (Network > Interfaces),
 * which ask for this file by the protocol's name. Set up in Settings > VPN. */
return network.registerProtocol('amneziawg', {
	getI18n() {
		return _('AmneziaWG');
	},

	getIfname() {
		return this._ubus('l3_device') || this.sid;
	},

	getPackageName() {
		return 'amneziawg-tools';
	},

	/* made in Settings > VPN, not with "Add new interface" */
	isCreateable() {
		return Promise.resolve(_('Add it in Settings > VPN.'));
	},

	isFloating() {
		return true;
	},

	isVirtual() {
		return true;
	},

	getDevices() {
		return null;
	},

	containsDevice(ifname) {
		return (network.getIfnameOf(ifname) == this.getIfname());
	},

	renderFormOptions(s) {
		const o = s.taboption('general', form.DummyValue, '_cortex_vpn', _('Settings'));

		o.cfgvalue = () => _('This VPN is set up in Settings > VPN.');
		o.write = o.remove = () => {};
	}
});
