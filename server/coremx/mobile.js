'use strict';

async function createMobilePush({ common, mail, config, send }) {
    if (config?.enabled !== true) return null;
    const origin = new URL(mail.configuration?.publicOrigin);
    if (origin.protocol !== 'https:' || origin.origin !== mail.configuration.publicOrigin)
        throw new Error('Mobile push requires the public HTTPS origin');
    const push = require('./central')('modules/mobilePush');
    const sender = send || await push.createFcmSender({
        projectId: config.projectId, credentialsFile: config.credentialsFile,
        title: 'CoreMX', body: 'New mail', androidChannelId: 'mail'
    });
    let stopped = false;
    const eligible = async (installation, job) => {
        if (mail.store.failed) throw new Error('Mailbox storage unavailable');
        const box = mail.store.get('mailboxes', job.resource);
        if (!box?.enabled || box.owner !== installation.user || installation.user !== job.user) return false;
        const [session, user] = await Promise.all([
            common.dbmgr.findSingle('auth', { eguid: installation.session }),
            common.dbmgr.findSingle('users', { eguid: installation.user })
        ]);
        return !!(session && user && !session.revoked && !session.deleted && !session.disabled && !user.deleted && !user.disabled &&
            session.assurance === 'webauthn_uv' && session.eguid_device === installation.user &&
            Date.parse(session.expires_at) > Date.now() &&
            (session.auth_generation || null) === (user.auth_generation || null));
    };
    const dispatcher = push.createDispatcher({ store: mail.store,
        send: (token, data) => sender(token, { ...data, serverOrigin: origin.origin }), eligible,
        onError: code => console.error('[coremx] mobile push:', code) });
    const flush = () => dispatcher.flush();
    const wake = () => { if (!stopped) flush().catch(() => console.error('[coremx] mobile push queue unavailable')); };
    const timer = setInterval(wake, 15000);
    timer.unref();
    mail.store.on('change', wake);
    wake(); // Recover pending work after restart; events alone are insufficient.
    return {
        register: (principal, data) => push.register(mail.store, {
            user: principal.user.eguid, session: principal.eguid, data, appId: 'coremx'
        }),
        unregister: (principal, data) => push.unregister(mail.store, {
            user: principal.user.eguid, session: principal.eguid, installationId: data?.installationId
        }),
        newMailChanges: (store, mailbox, messageId) => push.enqueueChanges(store, {
            eventId: messageId, user: mailbox.owner, resource: mailbox.id, appId: 'coremx',
            route: `/mail?mailbox=${mailbox.id}&message=${messageId}`
        }),
        flush,
        async close() {
            stopped = true;
            clearInterval(timer);
            mail.store.removeListener('change', wake);
            await dispatcher.close();
        }
    };
}
module.exports = { createMobilePush };
