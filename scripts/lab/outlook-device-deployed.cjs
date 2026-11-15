'use strict';
// Owned synthetic lab only. Issue through the real passkey session; never print secrets.
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
module.exports = async (page, evidence, revoke = false) => {
    const target = path.join(evidence, 'windows/outlook-device.json');
    const api = async (handle, data) => {
        const result = await page.evaluate(async ({ handle, data }) => {
            const app = document.querySelector('#__nuxt').__vue_app__.config.globalProperties.$nuxt;
            return app.$dcsajax({ Controller: 'coremx', handle, data, networkOnly: true, suppressAlerts: true });
        }, { handle, data });
        assert.equal(result.status, 100, 'Passkey-authorized Outlook device administration');
        return result.payload;
    };
    if (revoke) {
        const prior = JSON.parse(await fs.readFile(target, 'utf8'));
        assert.equal(prior.email, 'admin@alpha.coremx.test');
        await api('revokeDevice', { device: prior.id });
        await fs.writeFile(target + '.revoked', JSON.stringify({ id: prior.id, revokedAt: new Date().toISOString() }), { mode: 0o600 });
        console.log('Dedicated synthetic Outlook device credential revoked');
        return;
    }
    try { await fs.access(target); throw new Error('Preserve the existing Outlook device credential; revoke explicitly before replacing'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const list = await api('list', {});
    const box = list.ownedMailboxes.find(box => box.email === 'admin@alpha.coremx.test');
    assert.ok(box, 'Use only the synthetic private-domain mailbox');
    const device = await api('issueDevice', { mailbox: box.id, label: 'Classic Outlook Windows VM 100 acceptance', protocol: 'mapi' });
    await fs.writeFile(target, JSON.stringify({ ...device, email: box.email, mailbox: box.id, synthetic: true }, null, 2), { mode: 0o600, flag: 'wx' });
    console.log('Dedicated synthetic Outlook MAPI credential saved to restricted campaign state');
};
