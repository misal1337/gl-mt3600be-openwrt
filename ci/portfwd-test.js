// Port forwarding through the Policy Table (Create New Policy › Port Forward),
// in the smoke VM: node ci/portfwd-test.js <luci base url> <root password> <forward ip> <out dir>
// Creates "smoke-fwd": WAN TCP 8080 -> <forward ip>:80 and applies it (Add =
// Save & Apply with rollback). smoke.sh checks the traffic from outside.
'use strict';

const { chromium } = require('playwright');
const path = require('path');

const [ base, pw, fwdIp, outDir ] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	const browser = await chromium.launch();
	const page = await (await browser.newContext({ viewport: { width: 1920, height: 1080 }, colorScheme: 'dark' })).newPage();
	page.on('dialog', (d) => d.accept());
	page.on('pageerror', (e) => console.log(`page error: ${e.message}`));
	let rc = 0;

	try {
		await page.goto(`${base}/admin`);
		await page.fill('input[name="luci_username"]', 'root').catch(() => {});
		await page.fill('input[name="luci_password"]', pw);
		await Promise.all([ page.waitForNavigation(), page.press('input[name="luci_password"]', 'Enter') ]);

		await page.goto(`${base}/admin/settings/policy/table`);
		await page.click('button.u-pt-new', { timeout: 30000 });
		await page.click('.u-pt-kinds button:has-text("Port Forward")');
		await sleep(1000);
		await page.locator('input[aria-label="Name"]').last().fill('smoke-fwd');
		await page.locator('input[placeholder="8080"]').last().fill('8080');
		await page.locator('input[aria-label="Forward IP"]').last().fill(fwdIp);
		await page.locator('input[aria-label="Forward Port"]').last().fill('80');
		await page.locator('label:has-text("TCP") >> text=/^TCP$/').last().click().catch(() => {});
		await page.screenshot({ path: path.join(outDir, 'portfwd-1-form.png') });
		await page.locator('button:has-text("Add")').last().click();
		await sleep(15000);	/* apply, rollback check */
		await page.goto(`${base}/admin/settings/policy/table`);
		await sleep(3000);
		const t = await page.innerText('body');
		console.log(/smoke-fwd/.test(t) ? 'ok   portfwd: the Policy Table lists smoke-fwd' : 'FAIL portfwd: smoke-fwd not in the Policy Table');
		if (!/smoke-fwd/.test(t)) rc = 1;
		await page.screenshot({ path: path.join(outDir, 'portfwd-2-table.png') });
	} catch (e) {
		console.log(`FAIL portfwd: stopped: ${e.message}`);
		await page.screenshot({ path: path.join(outDir, 'portfwd-error.png') }).catch(() => {});
		rc = 1;
	}
	await browser.close();
	process.exit(rc);
})();
