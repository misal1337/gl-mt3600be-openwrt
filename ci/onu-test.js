// Access ONU/ONT in Bridge Mode (Settings › Internet, cortex/onu.js), driven
// through the real page in the smoke VM:
//   node ci/onu-test.js <luci base url> <root password> <vm command> <usb dev> <out dir>
// <vm command> runs a shell command on the VM (ssh). The VM's WAN is PPPoE on
// the USB adapter (no server, so it never gets an address); QEMU answers on
// 10.0.3.2, which plays the ONU. Steps: Set Up -> applied -> the address, the
// route, the zone and a ping on the router; the page says Working; Routing
// Table and Policy Table list the route; the route and the zone entry broken
// by hand -> the page says Broken -> Repair -> all back; Remove -> all gone.
'use strict';

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const path = require('path');

const [ base, pw, vmCmd, dev, outDir ] = process.argv.slice(2);
const ONU = '10.0.3.2', OWN = '10.0.3.3';
let fails = 0;

const vm = (cmd) => { try { return execFileSync(vmCmd, [ cmd ], { encoding: 'utf8', timeout: 60000 }).trim(); } catch (e) { return (e.stdout || '').trim(); } };
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} onu: ${what}`); if (!cond) fails++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, secs) => { for (let i = 0; i < secs; i++) { if (fn()) return true; await sleep(1000); } return false; };
const zoneNets = () => vm(`for z in $(uci show firewall | sed -n "s/^firewall\\.\\([^.]*\\)\\.name='wan'$/\\1/p"); do uci -q get firewall.$z.network; done`);

(async () => {
	const browser = await chromium.launch();
	const page = await (await browser.newContext({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark' })).newPage();
	page.on('dialog', (d) => d.accept());
	page.on('pageerror', (e) => console.log(`page error: ${e.message}`));

	await page.goto(`${base}/admin`);
	await page.fill('input[name="luci_username"]', 'root').catch(() => {});
	await page.fill('input[name="luci_password"]', pw);
	await Promise.all([ page.waitForNavigation(), page.press('input[name="luci_password"]', 'Enter') ]);

	const box = async () => {
		await page.goto(`${base}/admin/settings/internet`);
		await page.waitForSelector('#u-onu', { timeout: 30000 });
		await sleep(2500);	/* the live check (ping) */
		return page.locator('#u-onu');
	};
	const shot = (name) => page.locator('#u-onu').screenshot({ path: path.join(outDir, `onu-${name}.png`) }).catch(() => {});
	const apply = async () => {
		await page.evaluate(() => L.require('ui').then((ui) => ui.changes.apply(false)));
		await sleep(8000);
	};
	const click = (text) => page.locator('#u-onu button', { hasText: text }).first().click();

	try {
		/* set up */
		let b = await box();
		ok(/Set Up/.test(await b.innerText()), 'the box offers Set Up on a PPPoE WAN');
		await page.fill('#u-onu input[aria-label="ONU/ONT Address"]', '10.0.3.0');
		await click('Set Up');
		ok(/not a host address/.test(await b.innerText()), 'a network address is refused');
		await page.fill('#u-onu input[aria-label="ONU/ONT Address"]', ONU);
		await click('Set Up');
		await sleep(1500);
		const said = await page.locator('#u-onu .u-ebar-msg').first().innerText().catch(() => '');
		ok(/Staged/.test(said), `Set Up stages (the box says: ${said || '-'})`);
		await apply();

		ok(await until(() => vm('uci -q get network.onu_wan.ipaddr') == OWN, 20), `network.onu_wan has ${OWN}`);
		ok(vm('uci -q get network.onu_wan.device') == dev, `on the WAN's port (${dev})`);
		ok(vm('uci -q get network.onu_wan_rt.target') == ONU, 'the route to the ONU is stored');
		ok(/\bonu_wan\b/.test(zoneNets()), 'onu_wan is in the wan zone');
		ok(await until(() => /dev \S+/.test(vm(`ip -4 route get ${ONU}`)) && vm(`ip -4 route get ${ONU}`).indexOf(`dev ${dev}`) >= 0, 20), `the kernel sends to ${ONU} by ${dev}`);
		ok(await until(() => vm(`ping -c 1 -W 1 ${ONU} >/dev/null && echo yes`) == 'yes', 15), 'the ONU answers a ping from the router');

		b = await box();
		ok(/Working/.test(await b.innerText()), `the page says Working (${(await b.innerText()).split('\n').filter((l) => /Working|Not active|No answer|Broken/.test(l))[0] || '-'})`);
		await shot('1-working');

		await page.goto(`${base}/admin/settings/policy/routing`);
		await sleep(3000);
		ok(/ONU\/ONT access/.test(await page.innerText('body')), 'Routing Table lists the route');
		await page.goto(`${base}/admin/settings/policy/table`);
		await sleep(3000);
		/* the table pages its rows (built-in policies first): filter to Static Routes, as a user would */
		await page.locator('label:has-text("Static Routes")').first().click().catch(() => {});
		await sleep(1000);
		ok(/ONU\/ONT access/.test(await page.innerText('body')), 'Policy Table lists the route (Static Routes)');
		await page.screenshot({ path: path.join(outDir, 'onu-3-policy-table.png') });

		/* the Internet list does not show it as a connection */
		await page.goto(`${base}/admin/settings/internet`);
		await sleep(3000);
		ok(!/ONU\/ONT/.test(await page.locator('.u-stbl').first().innerText()), 'not listed as an Internet connection');

		/* break it by hand: no route, out of the zone */
		vm(`uci delete network.onu_wan_rt; for z in $(uci show firewall | sed -n "s/^firewall\\.\\([^.]*\\)\\.name='wan'$/\\1/p"); do uci del_list firewall.$z.network=onu_wan; done; uci commit; reload_config`);
		await sleep(4000);
		b = await box();
		const t = await b.innerText();
		ok(/Broken/.test(t) && /route to the ONU\/ONT is missing/.test(t) && /not in the WAN firewall zone/.test(t), 'the page finds the missing route and zone entry');
		await shot('2-broken');
		await click('Repair');
		await sleep(1000);
		await apply();
		ok(await until(() => vm('uci -q get network.onu_wan_rt.target') == ONU, 20), 'Repair puts the route back');
		ok(/\bonu_wan\b/.test(zoneNets()), 'Repair puts onu_wan back in the wan zone');
		ok(await until(() => vm(`ping -c 1 -W 1 ${ONU} >/dev/null && echo yes`) == 'yes', 15), 'the ONU answers again');

		/* remove */
		await box();
		await click('Remove');
		await sleep(1000);
		await apply();
		ok(await until(() => vm('uci show network | grep -c cortex_onu') == '0', 20), 'Remove deletes its sections');
		ok(!/\bonu_wan\b/.test(zoneNets()), 'and its zone entry');
	} catch (e) {
		ok(false, `stopped: ${e.message}`);
		await page.screenshot({ path: path.join(outDir, 'onu-error.png') }).catch(() => {});
	}

	await browser.close();
	process.exit(fails ? 1 : 0);
})();
