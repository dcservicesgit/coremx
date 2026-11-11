'use strict';
// Fixture-only wrapper: seed a private synthetic administrator, then delegate to CoreMX.
const fs = require('node:fs');
const base = require('./coremx');
module.exports = { ...base, async start(common) {
    if (process.env.COREMX_LAB_BOOTSTRAP !== '1') return base.start(common);
    if (require('node:os').hostname() !== 'coremx-lab' || common.globalsystemconfiguration.coremx.publicOrigin !== 'https://mail.coremx.test')
        throw new Error('Wrong fixture identity');
    const input = JSON.parse(fs.readFileSync('/etc/coremx-lab/admin.json'));
    let user = await common.dbmgr.findSingle('users', { email: input.email });
    if (!user) user = await common.dbmgr.findSingle('users', { email: 'dilan@dc.services' });
    if (!user) throw new Error('Initial synthetic administrator missing');
    await common.dbmgr.updateSingle('users', user.eguid, {
        eguid_customer_context: user.eguid_customer_context, email: input.email,
        name: 'CoreMX Lab Administrator', first_name: 'CoreMX', last_name: 'Lab',
        password: await common.authf.generateStoredHash(input.password)
    });
    const verified = await common.dbmgr.findSingle('users', { email: input.email });
    if (!verified || !await require('bcryptjs').compare(input.password, verified.password)) throw new Error('Administrator verification failed');
    fs.writeFileSync('/var/lib/coremx/bootstrap-complete', JSON.stringify({ administrator: verified.eguid, synthetic: true }));
    console.log('CoreMX lab administrator seeded and verified');
    process.exit(0);
} };
