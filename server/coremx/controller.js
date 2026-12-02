'use strict';
const crypto = require('node:crypto');
const { address } = require('./mail');
module.exports = {
    api: true,
    async handler(common, handle, request) {
        const mail = common.coremxMail;
        if (!mail || mail.store.failed) return { status: 503, payload: { msg: 'Mail service unavailable' } };
        const principal = request.thisdevice;
        if (!principal?.user?.eguid || principal.assurance !== 'webauthn_uv')
            return { status: 403, payload: { msg: 'Sign in with a passkey to manage mail' } };
        // Re-read the session to avoid granting administrative mutations from cached revoked tokens.
        const session = await common.dbmgr.findSingle('auth', { eguid: principal.eguid });
        if (!session || session.revoked || session.deleted || session.assurance !== 'webauthn_uv')
            return { status: 403, payload: { msg: 'Passkey session required' } };
        const userId = principal.user.eguid;
        const admin = await common.registration.isMasterCompanyAdmin(common, userId);
        const data = request.Payload.data || {};
        const owned = (id) => {
            const m = mail.store.get('mailboxes', id);
            if (!m || (!admin && m.owner !== userId)) throw new Error('Mailbox unavailable');
            return m;
        };
        const run = async () => {
            try {
                let result;
                if (handle === 'mobile.session') {
                    if (!mail.store.list('mailboxes', m => m.enabled && m.owner === userId).length)
                        return { status: 400, payload: { msg: 'No mail account is assigned to this user' } };
                    result = { version: 1, authenticated: true };
                } else if (handle === 'mobile.register' || handle === 'mobile.unregister') {
                    if (!mail.mobilePush) return { status: 503, payload: { msg: 'Mobile notifications are not configured' } };
                    result = handle === 'mobile.register'
                        ? await mail.mobilePush.register(principal, data)
                        : await mail.mobilePush.unregister(principal, data);
                } else if (handle.startsWith('mail.')) {
                    const mailbox = mail.store.get('mailboxes', data.mailbox);
                    if (!mailbox?.enabled || mailbox.owner !== userId) throw new Error('Mailbox unavailable');
                    result = await new (require('./webmail').Webmail)(mail, {
                        mailbox,
                        device: { id: 'web:' + userId },
                        protocolVersion: '16.1'
                    }).handle(handle.slice(5), data);
                } else if (handle === 'list') {
                    const mailboxes = mail.store.list('mailboxes', (m) => admin || m.owner === userId);
                    result = {
                        mailboxes,
                        ownedMailboxes: mailboxes.filter((m) => m.owner === userId),
                        admin,
                        users: admin
                            ? (await common.dbmgr.findMany('users', {})).map((u) => ({
                                  id: u.eguid,
                                  label: u.name ? `${u.name} (${u.email || ''})` : u.email || 'Unnamed user'
                              }))
                            : [],
                        domains: admin ? mail.store.list('domains') : [],
                        aliases: admin ? mail.store.list('aliases') : [],
                        devices: mail.store
                            .list('devices', (d) => mailboxes.some((m) => m.id === d.mailbox))
                            .map(({ verifier, ...device }) => device),
                        protocol: { experimental: true, versions: ['14.1', '16.0', '16.1'] }
                    };
                } else if (handle === 'createDomain' && admin) {
                    const domain = String(data.domain || '').toLowerCase();
                    address('postmaster@' + domain);
                    const id = crypto.createHash('sha256').update(domain).digest('hex');
                    await mail.store.transaction('domain:' + crypto.randomUUID(), () => [
                        { collection: 'domains', id, value: { name: domain } }
                    ]);
                    result = { domain };
                } else if (handle === 'createMailbox' && admin) {
                    const user = await common.dbmgr.findSingle('users', { eguid: data.owner });
                    if (!user) throw new Error('Central user required');
                    result = await mail.createMailbox(data);
                } else if (handle === 'createAlias' && admin) {
                    const email = address(data.email);
                    const id = crypto.randomUUID();
                    await mail.store.transaction('alias:' + id, (store) => {
                        const target = mail.mailbox(data.target);
                        if (!target) throw new Error('Target mailbox required');
                        if (!mail.directory.hasDomain(email.split('@')[1]))
                            throw new Error('Domain not configured');
                        mail.assertAddressAvailable(store, email);
                        return [{ collection: 'aliases', id, value: { email, target: target.email } }];
                    });
                    result = { id };
                } else if (handle === 'removeAlias' && admin) {
                    await mail.store.transaction('alias-remove:' + crypto.randomUUID(), (store) => {
                        if (!store.get('aliases', data.id)) throw new Error('Alias unavailable');
                        return [{ collection: 'aliases', id: data.id, value: null }];
                    });
                    result = { removed: true };
                } else if (handle === 'removeDomain' && admin) {
                    await mail.store.transaction('domain-remove:' + crypto.randomUUID(), (store) => {
                        const domain = store.get('domains', data.id);
                        if (!domain) throw new Error('Domain unavailable');
                        if (mail.directory.domainInUse(domain.name))
                            throw new Error('Domain still has mailboxes or aliases');
                        return [{ collection: 'domains', id: data.id, value: null }];
                    });
                    result = { removed: true };
                } else if (handle === 'issueDevice')
                    result = await mail.issueDevice(owned(data.mailbox), data.label, data.protocol || 'eas');
                else if (handle === 'revokeDevice') {
                    const device = mail.store.get('devices', data.device);
                    if (!device) throw new Error('Device unavailable');
                    owned(device.mailbox);
                    await mail.revokeDevice(device.id);
                    result = { revoked: true };
                } else if (handle === 'requestAccountWipe') {
                    const device = mail.store.get('devices', data.device);
                    if (!device) throw new Error('Device unavailable');
                    owned(device.mailbox);
                    result = await mail.policy.requestWipe(device.id, userId);
                } else if (handle === 'setDevicePolicy' && admin) {
                    const mailbox = owned(data.mailbox);
                    const policy = require('./policy').normalize(data.policy);
                    await mail.store.transaction('policy-config:' + crypto.randomUUID(), (store) => [
                        {
                            collection: 'mailboxes',
                            id: mailbox.id,
                            value: { ...store.get('mailboxes', mailbox.id), devicePolicy: policy }
                        }
                    ]);
                    result = { policy };
                } else if (handle === 'updateMailbox' && admin) {
                    const mailbox = owned(data.mailbox);
                    const quota = Number(data.quotaBytes);
                    if (!Number.isSafeInteger(quota) || quota < 1) throw new Error('Invalid quota');
                    if (
                        data.owner !== undefined &&
                        !(await common.dbmgr.findSingle('users', { eguid: data.owner }))
                    )
                        throw new Error('Central user required');
                    await mail.store.transaction('mailbox-update:' + crypto.randomUUID(), (store) => [
                        {
                            collection: 'mailboxes',
                            id: mailbox.id,
                            value: {
                                ...store.get('mailboxes', mailbox.id),
                                enabled: data.enabled !== false,
                                quotaBytes: quota,
                                ...(data.owner !== undefined ? { owner: data.owner } : {})
                            }
                        },
                        ...(data.owner !== undefined &&
                        data.owner !== store.get('mailboxes', mailbox.id).owner
                            ? store
                                  .list(
                                      'devices',
                                      (device) => device.mailbox === mailbox.id && !device.revoked
                                  )
                                  .map((device) => ({
                                      collection: 'devices',
                                      id: device.id,
                                      value: { ...device, revoked: true }
                                  }))
                            : [])
                    ]);
                    result = { updated: true };
                } else return { status: 403, payload: { msg: 'Operation unavailable' } };
                return { status: 100, payload: result };
            } catch (error) {
                return { status: 400, payload: { msg: error.message } };
            }
        };
        const audit =
            handle !== 'list' && !handle.startsWith('mail.')
                ? {
                      user: userId,
                      action: handle,
                      target: String(
                          data.mailbox || data.device || data.id || data.email || data.domain || ''
                      )
                  }
                : undefined;
        return mail.store.withContext ? mail.store.withContext({ audit }, run) : run();
    }
};
