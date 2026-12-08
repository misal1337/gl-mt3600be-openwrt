'use strict';
'require view';
'require dom';
'require uci';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Settings > File Sharing: a USB drive (mounted under /mnt by itself) shared
 * on the local network over Samba (Windows, macOS, Linux, phones' file
 * apps), DLNA (TVs and media players) and WebDAV (port 8080). Staged as
 * /etc/config/neophoenix share; neophoenix-tools writes the ksmbd, minidlna
 * and WebDAV settings and starts what is on. The account (user, password)
 * is set at once through cortex.tools share_user. Nothing is reachable
 * from the Internet (the firewall's WAN zone).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.tools', method: 'status', expect: { '': {} } });
const callUser = rpc.declare({ object: 'cortex.tools', method: 'share_user', params: [ 'user', 'password' ], expect: { '': {} } });

const size = (n) => n == null ? '-' : n >= 1e12 ? _('%.1f TB').format(n / 1e12) : n >= 1e9 ? _('%.1f GB').format(n / 1e9) : _('%d MB').format(Math.round(n / 1e6));

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.quiet(uci.load('neophoenix'), null), uci.load('network'), set.quiet(callStatus(), {}) ]);
	},

	render([ , , , st ]) {
		this.st = st || {};
		this.root = E('div', { 'class': 'u-set' });
		this.draw();

		return this.root;
	},

	account() {
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });

		f.input('user', _('User Name'), this.st.share_user || 'share', { validate: (v) => /^[a-z_][a-z0-9_-]{0,31}$/.test(v) ? null : _('Lower-case letters, digits, - and _.') });
		f.input('pw', _('Password'), '', { password: true, validate: (v) => v.length >= 8 ? null : _('Use at least 8 characters.') });
		f.text('', E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => {
			if (!f.validate()) return;
			const v = f.values();
			callUser(v.user, v.pw).then((r) => {
				dom.content(msg, r?.ok ? _('Saved. Use it to open the share.') : (r?.error || _('Failed.')));
				msg.className = `u-ebar-msg ${r?.ok ? 'u-ok' : 'u-bad'}`;
				if (r?.ok) this.st.share_user = v.user;
			});
		} }, [ _('Set Account') ]));
		f.text('', msg);
		f.refresh();

		return f.node;
	},

	draw() {
		const s = uci.get('neophoenix', 'share') || {};
		const have = this.st.have || {};
		const drives = (this.st.drives || []).filter((d) => d.mount && d.mount.indexOf('/mnt') == 0);
		const lan = (L.toArray(uci.get('network', 'lan', 'ipaddr'))[0] || '').split('/')[0] || location.hostname;
		const f = new set.Form();
		const paths = [ [ '/mnt', _('All drives (/mnt)') ] ].concat(drives.map((d) => [ d.mount, `${d.label || d.dev} (${d.mount})` ]));

		if (s.path && !paths.some(([ p ]) => p == s.path))
			paths.push([ s.path, s.path ]);

		f.select('path', _('Folder'), s.path || '/mnt', paths, { help: _('A drive appears here once it is plugged in and mounted (ext4, exFAT, NTFS, FAT32).') });
		f.input('name', _('Share Name'), s.name || 'USB', { validate: (v) => /^[A-Za-z0-9 _-]{1,32}$/.test(v) ? null : _('Letters, digits, spaces, - and _; up to 32.') });
		f.check('readonly', _('Read Only'), s.readonly == '1', _('Devices can open files but not change them'));
		if (have.ksmbd) {
			f.check('samba', _('Samba (SMB)'), s.samba == '1', _('Windows, macOS, Linux and file apps on phones'), { toggle: true,
				help: _('Open \\\\%s\\%s (Windows) or smb://%s/%s (macOS, Linux).').format(lan, s.name || 'USB', lan, s.name || 'USB') });
			f.check('guest', _('Samba Without Password'), s.guest == '1', _('Anyone on the network can open it'), { show: (v) => v.samba });
		}
		if (have.minidlna)
			f.check('dlna', _('DLNA Media Server'), s.dlna == '1', _('Videos, music and pictures for TVs and media players'), { toggle: true });
		if (have.webdav)
			f.check('webdav', _('WebDAV'), s.webdav == '1', _('Files over HTTP, port 8080'), { toggle: true,
				help: _('http://%s:8080/ with the account below (also over Tailscale).').format(lan) });

		const ed = set.editor({
			flat: true,
			form: f,
			back: () => { uci.unload('neophoenix'); uci.load('neophoenix').then(() => this.draw()); },
			save: (v) => {
				if (!uci.get('neophoenix', 'share'))
					uci.add('neophoenix', 'share', 'share');
				set.put('neophoenix', 'share', 'path', v.path);
				set.put('neophoenix', 'share', 'name', v.name);
				set.put('neophoenix', 'share', 'readonly', v.readonly ? '1' : '0');
				[ 'samba', 'guest', 'dlna', 'webdav' ].forEach((k) => { if (v[k] != null) set.put('neophoenix', 'share', k, v[k] ? '1' : '0'); });
			}
		});

		dom.content(this.root, [
			set.box(_('USB Drives'), 'hard-drive', [
				set.table([
					[ _('Drive'), (d) => E('strong', {}, [ d.label || d.dev ]) ],
					[ _('File System'), (d) => d.fs ],
					[ _('Mounted At'), (d) => d.mount || _('Not mounted') ],
					[ _('Size'), (d) => size(d.size) ],
					[ _('Free'), (d) => size(d.free) ]
				], this.st.drives || [], null, _('No USB drive found. Plug one into the USB port.'))
			], null, 'share-drives'),
			set.box(_('File Sharing'), 'archive', [
				E('p', { 'class': 'u-muted' }, [ _('Share a USB drive with the devices on your network. Not reachable from the Internet.') ]),
				ed
			]),
			set.box(_('Account'), 'key-round', [
				E('p', { 'class': 'u-muted' }, [ _('The user name and password for Samba (unless it is open without a password) and WebDAV.') ]),
				this.account()
			], null, 'share-account')
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
