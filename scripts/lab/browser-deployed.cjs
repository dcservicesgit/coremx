'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const { chromium } = require(path.join(root, '.cache/browser/node_modules/playwright'));
(async () => {
    const evidence = path.join(root, '.cache/live-acceptance');
    const audit = await fs.readFile(path.join(evidence, 'service-ready-audit.log'), 'utf8');
    const pin = audit.split('\n').find(line => /^[A-Za-z0-9+/]{43}=$/.test(line));
    assert.ok(pin, 'Trusted guest certificate SPKI pin required');
    const browser = await chromium.launch({ headless: true, proxy: { server: 'socks5://127.0.0.1:10991' },
        args: ['--no-sandbox', '--disable-dev-shm-usage', `--ignore-certificate-errors-spki-list=${pin}`] });
    const context = await browser.newContext({ viewport: { width: 1365, height: 1000 }, colorScheme: 'light' });
    const page = await context.newPage();
    let authenticator;
    const errors = [];
    const networkFailures = [];
    page.on('response', response => fs.appendFile(path.join(evidence, 'deployed-responses.jsonl'), JSON.stringify({url: response.url(), status: response.status()})+'\n').catch(()=>{}));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('requestfailed', request => networkFailures.push({ url: request.url(), error: request.failure()?.errorText }));
    page.on('response', response => { if (response.status() >= 400) networkFailures.push({url:response.url(),status:response.status()}); });
    page.on('pageerror', error => errors.push(error.message));
    try {
    if (process.argv.includes('--passkey')) {
        authenticator = await context.newCDPSession(page);
        await authenticator.send('WebAuthn.enable');
        const result = await authenticator.send('WebAuthn.addVirtualAuthenticator', { options: {
            protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true,
            hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true
        } });
        authenticator.id = result.authenticatorId;
        try {
            for (const credential of JSON.parse(await fs.readFile(path.join(evidence, 'virtual-passkeys.json'), 'utf8')))
                await authenticator.send('WebAuthn.addCredential', { authenticatorId: authenticator.id, credential });
            authenticator.enrolled = true;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
        const response = await page.goto('https://mail.coremx.test/admin/auth', { waitUntil: 'commit', timeout: 60000 });
        assert.equal(response.status(), 200);
        await page.waitForTimeout(10000);
        const state = await page.evaluate(() => ({ title: document.title,
            body: document.body?.innerText.slice(0, 2000), html: document.documentElement.outerHTML.slice(-2500), secure: window.isSecureContext,
            guard: globalThis.centralBrowserGuard?.snapshot() }));
        if (process.argv.includes('--minimal-ui')) {
            await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
            assert.equal(await page.locator('.mx-signin').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(250, 250, 250)');
            assert.equal(await page.locator('.central-auth-brand, .central-auth-product, img[src*="/brand/"]').count(), 0);
            assert.equal(await page.getByText('Your infrastructure.', { exact: false }).count(), 0);
            await page.screenshot({ path: path.join(evidence, 'minimal-signin.png'), fullPage: true, animations: 'disabled' });
            await page.emulateMedia({ colorScheme: 'dark' });
            await page.waitForFunction(() => getComputedStyle(document.querySelector('.mx-signin')).backgroundColor === 'rgb(27, 27, 27)');
            await page.screenshot({ path: path.join(evidence, 'minimal-signin-dark.png'), fullPage: true, animations: 'disabled' });
            await page.emulateMedia({ colorScheme: 'light' });
            await page.waitForFunction(() => getComputedStyle(document.querySelector('.mx-signin')).backgroundColor === 'rgb(250, 250, 250)');
        }
        if (process.argv.includes('--login')) {
            const credentials = JSON.parse(await fs.readFile(path.join(evidence, 'browser-admin.json'), 'utf8'));
            await page.locator('input[type=email]').fill(credentials.email);
            await page.locator('input[type=password]').fill(credentials.password);
            await page.locator('.auth-password-submit').click();
            await page.locator('.pin-form').waitFor({ timeout: 60000 });
            for (const confirmation of [false, true]) {
                for (const digit of '482619')
                    await page.locator('.keypad-key').filter({ hasText: new RegExp('^\\s*'+digit+'\\s*$') }).click();
                await page.locator('.pin-btn').click();
                if (!confirmation) await page.locator('[aria-label="PIN confirmation"]').waitFor();
            }
            if (!credentials.totp) {
                const overlay = page.getByRole('button', { name: 'Got it! Continue', exact: true });
                await overlay.waitFor({ timeout: 60000 });
                await overlay.click();
                credentials.totp = (await page.locator('.auth-secret code').innerText()).replace(/\s+/g, '');
                assert.match(credentials.totp, /^[A-Z2-7]+$/);
                await fs.writeFile(path.join(evidence, 'browser-admin.json'), JSON.stringify(credentials), { mode: 0o600 });
                await page.getByRole('button', { name: 'Complete', exact: true }).click();
                await page.getByRole('button', { name: 'Yes, I see it', exact: true }).click();
            }
            await page.locator('[aria-label="2FA Code"]').waitFor({ timeout: 30000 });
            const totp = require(path.join(root, 'server/coremx/central'))('node_modules/speakeasy');
            await page.locator('[aria-label="2FA Code"]').fill(totp.totp({ secret: credentials.totp, encoding: 'base32' }));
            await page.locator('.auth-btn.complete').click();
            await page.waitForURL('**/mail', { timeout: 60000 });
            const identity = await page.evaluate(async () => {
                const nuxt = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
                const result = await nuxt.$dcsajax({ Controller: 'auth', handle: 'thisdevice', data: {}, networkOnly: true });
                return { status: result.status, assurance: result.payload?.assurance };
            });
            assert.equal(identity.status, 100);
            await fs.writeFile(path.join(evidence, 'deployed-signed-browser.json'), JSON.stringify({ identity, path: new URL(page.url()).pathname, synthetic: true }, null, 2));
            console.log('Actual deployed password, PIN, authenticator enrollment and authenticated mail workspace passed');
            if (authenticator) {
                const before = await page.evaluate(async () => {
                    const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
                    return (await app.$dcsajax({ Controller: 'coremx', handle: 'list', data: {}, suppressAlerts: true })).status;
                });
                assert.equal(before, 403, 'Password/MFA must not bypass the passkey requirement');
                if (!authenticator.enrolled) {
                    await page.locator('a[href="/admin/auth/passkeysetup"]').click();
                    await page.getByRole('button', { name: 'Manage passkeys', exact: true }).click();
                    await page.getByRole('heading', { name: 'Protect your Secrets', exact: true }).waitFor({ timeout: 30000 });
                    await page.getByLabel('Passkey name', { exact: true }).fill('CoreMX lab virtual authenticator');
                    await page.getByText('I understand that I must save my recovery key securely', { exact: false }).click();
                    await page.getByRole('button', { name: 'Generate Passkey', exact: true }).click();
                    await page.getByText('Secrets Ready', { exact: true }).waitFor({ timeout: 60000 });
                    credentials.recoveryKey = (await page.locator('.floating-key-manager p[style*="word-break"]').innerText()).trim();
                    assert.match(credentials.recoveryKey, /^[A-Za-z0-9_-]{43}$/);
                    await fs.writeFile(path.join(evidence, 'browser-admin.json'), JSON.stringify(credentials), { mode: 0o600 });
                    const saved = await authenticator.send('WebAuthn.getCredentials', { authenticatorId: authenticator.id });
                    await fs.writeFile(path.join(evidence, 'virtual-passkeys.json'), JSON.stringify(saved.credentials), { mode: 0o600 });
                    await page.getByText('I confirm that I have copied and securely stored this recovery key', { exact: false }).click();
                    await page.locator('.floating-key-manager').getByRole('button', { name: 'Continue', exact: true }).click();
                    await page.getByRole('button', { name: 'Unlock Secrets', exact: true }).click();
                    await page.locator('.floating-key-manager button[title="Close"]').waitFor({ timeout: 30000 });
                    await page.locator('.floating-key-manager button[title="Close"]').click();
                    await page.getByRole('link', { name: 'Back to mail', exact: true }).click();
                }
                await page.locator('a[aria-label="Sign out"]').click();
                await page.waitForURL('**/admin/auth', { timeout: 30000 });
                await page.getByRole('button', { name: 'Sign in with passkey', exact: true }).click();
                await page.locator('.pin-form').waitFor({ timeout: 60000 });
                for (const confirmation of [false, true]) {
                    for (const digit of '482619') await page.locator('.keypad-key').filter({ hasText: new RegExp('^\\s*'+digit+'\\s*$') }).click();
                    await page.locator('.pin-btn').click();
                    if (!confirmation) await page.locator('[aria-label="PIN confirmation"]').waitFor();
                }
                await page.waitForURL('**/mail', { timeout: 60000 });
                const mailState = await page.evaluate(async () => {
                    const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
                    const result = await app.$dcsajax({ Controller: 'coremx', handle: 'list', data: {}, networkOnly: true });
                    return { status: result.status, admin: result.payload?.admin };
                });
                assert.equal(mailState.status, 100);
                await fs.writeFile(path.join(evidence, 'deployed-passkey-browser.json'), JSON.stringify({ synthetic: true, authenticator: 'emulated', passwordSessionDenied: before, mailState }, null, 2));
                console.log('Actual deployed passkey enrollment, logout and passkey-only mail access passed (emulated authenticator)');
                if (process.argv.includes('--outlook-device') || process.argv.includes('--revoke-outlook-device'))
                    await require('./outlook-device-deployed.cjs')(page, evidence, process.argv.includes('--revoke-outlook-device'));
                if(process.argv.includes('--outlook-store-audit'))await require('./outlook-store-audit.cjs')(page,evidence,process.argv.includes('--outlook-approve-large-retry-attachment-self')?'large-retry-attachment':process.argv.includes('--outlook-approve-rich-attachment-self')?'rich-attachment':process.argv.includes('--outlook-approve-forward-attachment-self')?'forward-attachment':process.argv.includes('--outlook-approve-direct-attachment-self')?'direct-attachment':process.argv.includes('--outlook-approve-cold-attachment-self')?'cold-attachment':process.argv.includes('--outlook-approve-attachment-self')?'attachment':process.argv.includes('--outlook-approve-html-self')?'html':process.argv.includes('--outlook-approve-self'),process.argv.includes('--outlook-recover-html-queue'));
                if(process.argv.includes('--outlook-recipient-audit')) {
                    const mode=process.argv.find(arg=>arg.startsWith('--outlook-recipients-mode='))?.split('=')[1]||'audit';
                    await require('./outlook-recipient-audit.cjs')(page,evidence,mode);
                }
                if (process.argv.includes('--minimal-ui')) {
                    await page.getByRole('navigation', { name: 'Applications' }).waitFor();
                    assert.equal(await page.locator('.mx-brand, .mx-brand-mark').count(), 0);
                    await page.getByRole('button', { name: 'New mail', exact: true }).waitFor();
                    const row = page.locator('.mx-mail-row').first();
                    await row.waitFor({ timeout: 60000 });
                    await page.locator('.mx-loading').waitFor({ state: 'hidden' });
                    await row.click();
                    await page.locator('.mx-message-title h1').waitFor({ timeout: 30000 });
                    await page.screenshot({ path: path.join(evidence, 'minimal-deployed-mail.png'), fullPage: true });
                    await page.setViewportSize({ width: 390, height: 844 });
                    const back = page.getByRole('button', { name: 'Back to messages', exact: true });
                    if (await back.isVisible()) await back.click();
                    await page.waitForFunction(() => document.querySelector('.mx-sidebar').getBoundingClientRect().right <= 0);
                    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
                    await page.screenshot({ path: path.join(evidence, 'minimal-deployed-mobile.png'), fullPage: true, animations: 'disabled' });
                    await page.setViewportSize({ width: 1365, height: 1000 });
                    await page.getByRole('link', { name: 'Administration', exact: true }).click();
                    await page.getByRole('heading', { name: 'Mail administration', exact: true }).waitFor();
                    await page.screenshot({ path: path.join(evidence, 'minimal-deployed-administration.png'), fullPage: true });
                    await page.getByRole('link', { name: 'Passkeys', exact: true }).click();
                    await page.getByRole('heading', { name: 'Passkeys & security', exact: true }).waitFor();
                    await page.screenshot({ path: path.join(evidence, 'minimal-deployed-security.png'), fullPage: true });
                    await page.getByRole('link', { name: 'Back to mail', exact: true }).click();
                    console.log('Deployed unbranded sign-in, mail, mobile, administration and security views passed');
                }
                if (process.argv.includes('--mailflow'))
                    await require('./mailflow-deployed.cjs')(page, evidence);
                if (process.argv.includes('--verify-mailflow'))
                    await require('./mailflow-deployed.cjs').verify(page, evidence);
                if (process.argv.includes('--load'))
                    await require('./mailflow-deployed.cjs').load(page, evidence);
                if (process.argv.includes('--protocol'))
                    await require('./protocol-deployed.cjs')(page, evidence);
                if (process.argv.includes('--domains'))
                    await require('./domains-deployed.cjs')(page, evidence);
            }

        }
        await page.screenshot({ path: path.join(evidence, 'deployed-login.png') });
        await fs.writeFile(path.join(evidence, 'deployed-browser-bootstrap.json'), JSON.stringify({ ...state, errors, networkFailures }, null, 2));
        console.log(JSON.stringify({ status: response.status(), title: state.title, secure: state.secure, errors, networkFailures, body: state.body }, null, 2));
    } catch (error) {
        const failure = { error: error.message, path: new URL(page.url()).pathname,
            headings: await page.locator('h1,h2,h3,.auth-error').allTextContents().catch(() => []),
            secretsHeaderTarget: await page.locator('#secrets-header-actions').count().catch(() => 0), errors, networkFailures };
        await fs.writeFile(path.join(evidence, 'deployed-browser-failure.json'), JSON.stringify(failure, null, 2));
        throw error;
    } finally {
        if (authenticator?.id) {
            const saved = await authenticator.send('WebAuthn.getCredentials', { authenticatorId: authenticator.id }).catch(() => null);
            if (saved?.credentials?.length) await fs.writeFile(path.join(evidence, 'virtual-passkeys.json'), JSON.stringify(saved.credentials), { mode: 0o600 });
        }
        await context.close(); await browser.close();
    }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
