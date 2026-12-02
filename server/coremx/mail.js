'use strict';
const crypto = require('node:crypto');
const id = () => crypto.randomUUID();
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const quota = require('./quota');
function address(value) {
    const email = String(value || '')
        .trim()
        .toLowerCase();
    if (
        email.length > 254 ||
        !/^[a-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email)
    )
        throw new Error('Invalid email address');
    return email;
}
const folders = [
    ['Inbox', 2],
    ['Drafts', 3],
    ['Deleted Items', 4],
    ['Sent Items', 5],
    ['Outbox', 6],
    ['Tasks', 7],
    ['Calendar', 8],
    ['Contacts', 9],
    ['Notes', 10],
    ['Junk', 12]
];
class MailService {
    constructor(store) {
        this.store = store;
        store.serving = true;
        this.attempts = new Map();
        this.directory = new (require('./directory-index').DirectoryIndex)(store);
        this.calendar = new (require('./calendar').CalendarService)(this);
        this.search = new (require('./search').SearchService)(this);
        this.policy = new (require('./policy').PolicyService)(this);
    }
    async prepareWorkers() {
        await require('./compute').mimePool().run('capabilities', {});
        await this.search.projection.ready();
    }
    async closeWorkers() {
        await this.search.projection.close();
        await require('./compute').close();
    }
    mailbox(email) {
        email = address(email);
        return this.directory.mailbox(email);
    }
    assertAddressAvailable(store, email) {
        if (store === this.store) {
            if (this.directory.hasAddress(email)) throw new Error('Address already exists');
            return;
        }
        if (
            store.list('mailboxes', (m) => m.email === email).length ||
            store.list('aliases', (a) => a.email === email).length
        )
            throw new Error('Address already exists');
    }
    async createMailbox({ email, owner, quotaBytes = 1024 * 1024 * 1024 }) {
        email = address(email);
        if (
            typeof owner !== 'string' ||
            !owner ||
            owner.length > 256 ||
            !Number.isSafeInteger(quotaBytes) ||
            quotaBytes < 1
        )
            throw new Error('Owner and quota required');
        const mailboxId = id();
        await this.store.transaction('mailbox:' + mailboxId, (s) => {
            this.assertAddressAvailable(s, email);
            if (!this.directory.hasDomain(email.split('@')[1]))
                throw new Error('Domain not configured');
            return [
                {
                    collection: 'mailboxes',
                    id: mailboxId,
                    value: { email, owner, quotaBytes, usedBytes: 0, enabled: true }
                },
                ...folders.map(([name, type]) =>
                    this.store.forMailbox(mailboxId).change({
                        collection: 'folders',
                        id: id(),
                        value: { mailbox: mailboxId, name, type, parent: '0' }
                    })
                )
            ];
        });
        return this.mailbox(email);
    }
    async issueDevice(mailbox, label, protocol = 'eas') {
        if (!['eas', 'mapi'].includes(protocol)) throw new Error('Invalid device protocol');
        const deviceId = id();
        const secret = crypto.randomBytes(32).toString('base64url');
        await this.store.transaction('device:' + deviceId, (store) => {
            const current = store.get('mailboxes', mailbox.id);
            if (!current?.enabled || current.owner !== mailbox.owner) throw new Error('Mailbox unavailable');
            if (store.list('devices', (d) => d.mailbox === mailbox.id && !d.revoked).length >= 32)
                throw new Error('Revoke an unused device before adding another');
            return [
                {
                    collection: 'devices',
                    id: deviceId,
                    value: {
                        mailbox: mailbox.id,
                        protocol,
                        label: String(label || 'Mail device').slice(0, 100),
                        verifier: hash(secret),
                        revoked: false,
                        createdAt: new Date().toISOString()
                    }
                }
            ];
        });
        return { id: deviceId, secret: deviceId + '.' + secret };
    }
    async revokeDevice(deviceId) {
        await this.store.transaction('revoke:' + deviceId, (s) => {
            const d = s.get('devices', deviceId);
            if (!d) throw new Error('Unknown device');
            return [{ collection: 'devices', id: deviceId, value: { ...d, revoked: true } }];
        });
    }
    async authenticate(authorization, peer, easDeviceId) {
        const now = Date.now();
        const rateKey = hash(String(peer));
        let entry = this.attempts.get(rateKey);
        if (!entry || entry.until < now) {
            entry = { count: 0, until: now + 600000 };
            this.attempts.delete(rateKey);
            this.attempts.set(rateKey, entry);
        }
        if (this.attempts.size > 10000) this.attempts.delete(this.attempts.keys().next().value);
        if (++entry.count > 30) return null;
        if (
            typeof authorization !== 'string' ||
            authorization.length > 2048 ||
            !authorization.startsWith('Basic ')
        )
            return null;
        const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
        const colon = decoded.indexOf(':');
        if (colon < 1) return null;
        let mailbox;
        try {
            mailbox = this.mailbox(decoded.slice(0, colon));
        } catch {
            return null;
        }
        const [deviceId, secret, extra] = decoded.slice(colon + 1).split('.');
        if (extra || !/^[A-Za-z0-9_-]{43}$/.test(secret || '')) return null;
        const device = this.store.get('devices', deviceId);
        const expected = Buffer.from(device?.verifier || '0'.repeat(64), 'hex');
        if (
            !crypto.timingSafeEqual(Buffer.from(hash(secret), 'hex'), expected) ||
            !mailbox ||
            !device ||
            device.revoked ||
            device.mailbox !== mailbox.id
        )
            return null;
        if (easDeviceId) {
            if (!/^[a-zA-Z0-9]{1,64}$/.test(easDeviceId)) return null;
            if (device.easDeviceId && device.easDeviceId !== easDeviceId) return null;
            if (!device.easDeviceId)
                await this.store.transaction('bind:' + device.id, (s) => [
                    {
                        collection: 'devices',
                        id: device.id,
                        value: { ...s.get('devices', device.id), easDeviceId }
                    }
                ]);
            if (this.store.get('devices', device.id).easDeviceId !== easDeviceId) return null;
        }
        const current = this.store.get('devices', device.id);
        const currentMailbox = this.store.get('mailboxes', mailbox.id);
        if (!current || current.revoked || !currentMailbox?.enabled || currentMailbox.owner !== mailbox.owner)
            return null;
        entry.count = 0;
        return { mailbox: currentMailbox, device: current };
    }
    async parse(bytes, validateMetadata = false) {
        if (!Buffer.isBuffer(bytes) || bytes.length > require('./store').LIMIT)
            throw Object.assign(new Error('Message size limit'), { permanent: true, code: 'EMIME' });
        const { mimePool, parsedBuffers } = require('./compute');
        return parsedBuffers(await mimePool().run('parse', { bytes, validateMetadata }, { bytes: bytes.length }));
    }
    async deliver({ recipient, bytes, deliveryId, inbound, approvalId, allowSender = false }) {
        if (this.store.failed) throw new Error('Mail storage unavailable');
        const mailbox = this.mailbox(recipient);
        if (!mailbox) throw Object.assign(new Error('Unknown recipient'), { permanent: true });
        const operation = `delivery:${mailbox.id}:${hash(deliveryId)}`;
        if (this.store.operations.has(operation)) return;
        const scope = this.store.forMailbox(mailbox.id);
        const held = approvalId ? scope.get('quarantine', approvalId) : null;
        if (approvalId && !held) throw new Error('Held message unavailable');
        quota.check(scope, mailbox, bytes.length - (held?.size || 0));
        const parsed = await this.parse(bytes, true);
        const policy = require('./inbound-policy');
        if (inbound && policy.decision(scope, inbound.sender, parsed, inbound.authentication) === 'block')
            throw Object.assign(new Error('Sender blocked'), { permanent: true, smtpCode: 550 });
        const blob = held?.blob || (await this.store.putBlob(bytes));
        const messageId = id();
        const meeting = this.calendar.parseInvitation(parsed);
        const inbox = scope.list('folders', (f) => f.type === 2)[0];
        await this.store.transaction(operation, () =>
            this.deliveryCommitChanges(scope, {
                mailbox,
                bytes,
                parsed,
                blob,
                messageId,
                meeting,
                inbox,
                inbound,
                approvalId,
                allowSender
            })
        );
    }
    deliveryCommitChanges(scope, input) {
        const changes = this.deliveryChanges(scope, input);
        const result = changes.map(change => scope.change(change));
        if (this.mobilePush && changes.some(change => change.collection === 'messages')) {
            const mailbox = this.store.get('mailboxes', input.mailbox.id);
            result.push(...this.mobilePush.newMailChanges(this.store, mailbox, input.messageId));
        }
        return result;
    }
    deliveryChanges(
        s,
        { mailbox, bytes, parsed, blob, messageId, meeting, inbox, inbound, approvalId, allowSender }
    ) {
        const policy = require('./inbound-policy');
        const current = s.get('mailboxes', mailbox.id);
        const approval = approvalId ? s.get('quarantine', approvalId) : null;
        if (approvalId && (!approval || approval.blob !== blob)) throw new Error('Held message unavailable');
        quota.check(s, current, bytes.length - (approval?.size || 0));
        const verdict = inbound
            ? policy.decision(s, inbound.sender, parsed, inbound.authentication)
            : 'allow';
        if (verdict === 'block')
            throw Object.assign(new Error('Sender blocked'), { permanent: true, smtpCode: 550 });
        if (verdict === 'hold') {
            if (s.list('quarantine').length >= 500) throw new Error('Mail review queue full');
            return [
                {
                    collection: 'quarantine',
                    id: messageId,
                    value: {
                        blob,
                        size: bytes.length,
                        sender: policy.senderOf(parsed),
                        envelopeSender: inbound.sender,
                        authentication: inbound.authentication || null,
                        subject: parsed.subject || '',
                        date: new Date().toISOString(),
                        preview: String(parsed.text || '')
                            .replace(/\s+/g, ' ')
                            .slice(0, 240),
                        hasAttachments: parsed.attachments.length > 0
                    }
                }
            ];
        }
        if (
            allowSender &&
            (!approval?.sender ||
                (!s.get('senderRules', policy.hash(approval.sender)) && s.list('senderRules').length >= 1000))
        )
            throw new Error('Sender rule unavailable');
        return [
            ...(approval ? [{ collection: 'quarantine', id: approval.id, value: null }] : []),
            ...(allowSender ? [policy.ruleChange(approval.sender, 'allow')] : []),
            {
                collection: 'messages',
                id: messageId,
                value: {
                    mailbox: mailbox.id,
                    folder: inbox.id,
                    blob,
                    size: bytes.length,
                    subject: parsed.subject || '',
                    from: parsed.from?.text || '',
                    to: parsed.to?.text || '',
                    date: (parsed.date || new Date()).toISOString(),
                    read: false,
                    meeting,
                    authentication: inbound?.authentication || approval?.authentication || null,
                    preview: String(parsed.text || '')
                        .replace(/\s+/g, ' ')
                        .slice(0, 240),
                    hasAttachments: parsed.attachments.length > 0,
                    messageId: parsed.messageId,
                    references: parsed.references || [],
                    conversationIndex: require('./conversation').index(
                        s,
                        parsed,
                        (parsed.date || new Date()).toISOString()
                    ),
                    conversation: hash(
                        String(
                            (Array.isArray(parsed.references) ? parsed.references[0] : parsed.references) ||
                                parsed.inReplyTo ||
                                parsed.messageId ||
                                messageId
                        )
                    )
                }
            },
            {
                collection: 'mailboxes',
                id: mailbox.id,
                value: { ...current, usedBytes: current.usedBytes + bytes.length }
            },
            ...this.calendar.ingestChanges(s, meeting)
        ];
    }
    async deliverBatch({ recipients, bytes, deliveryId, inbound }) {
        if (!Array.isArray(recipients) || !recipients.length || recipients.length > 100)
            throw new Error('Invalid recipient count');
        const operation = 'inbound-batch:' + hash(deliveryId);
        if (this.store.operations.has(operation)) return;
        const boxes = new Map();
        const destinations = new Map();
        for (const recipient of recipients) {
            const box = this.mailbox(recipient);
            if (!box) throw Object.assign(new Error('Unknown recipient'), { permanent: true });
            boxes.set(box.id, box);
            destinations.set(recipient, box.id);
        }
        const parsed = await this.parse(bytes, true);
        const policy = require('./inbound-policy');
        for (const box of boxes.values()) {
            const scope = this.store.forMailbox(box.id);
            quota.check(scope, box, bytes.length);
            if (policy.decision(scope, inbound.sender, parsed, inbound.authentication) === 'block')
                throw Object.assign(new Error('Sender blocked'), { permanent: true, smtpCode: 550 });
        }
        const blob = await this.store.putBlob(bytes);
        const meeting = this.calendar.parseInvitation(parsed);
        await this.store.transaction(operation, () =>
            [...boxes.values()].flatMap((mailbox) => {
                const scope = this.store.forMailbox(mailbox.id);
                // Recheck address routing and ownership at the same commit as every destination.
                if (
                    recipients.some(
                        (recipient) => this.mailbox(recipient)?.id !== destinations.get(recipient)
                    )
                )
                    throw new Error('Recipient routing changed');
                const inbox = scope.list('folders', (f) => f.type === 2)[0];
                return this.deliveryCommitChanges(scope, {
                    mailbox,
                    bytes,
                    parsed,
                    blob,
                    messageId: id(),
                    meeting,
                    inbox,
                    inbound
                });
            })
        );
    }

    async envelope(bytes, mailbox) {
        const parsed = await this.parse(bytes, true);
        if (parsed.from?.value?.length !== 1 || address(parsed.from.value[0].address) !== mailbox.email)
            throw new Error('Sender is not this mailbox');
        const recipients = [
            ...new Set(
                [parsed.to, parsed.cc, parsed.bcc]
                    .flatMap((v) => v?.value || [])
                    .map((v) => address(v.address))
            )
        ];
        if (!recipients.length || recipients.length > 100) throw new Error('Invalid recipient count');
        return { sender: mailbox.email, recipients };
    }
    async submit(auth, bytes, clientId, saveInSent = true, extraChanges = () => [], retained = {}) {
        if (this.store.failed) throw new Error('Mail storage unavailable');
        if (!clientId || clientId.length > 128) throw new Error('Client submission id required');
        const operation = `send:${auth.mailbox.id}:${auth.device.id}:${hash(clientId)}`;
        if (this.store.operations.has(operation)) return;
        const box = this.store.get('mailboxes', auth.mailbox.id);
        const scope = this.store.forMailbox(box.id);
        if (!box.enabled) throw new Error('Mailbox disabled');
        const parsed = await this.parse(bytes, true);
        if (parsed.from?.value?.length !== 1 || address(parsed.from.value[0].address) !== auth.mailbox.email)
            throw new Error('Sender is not this mailbox');
        const recipients = [
            ...new Set(
                [parsed.to, parsed.cc, parsed.bcc]
                    .flatMap((v) => v?.value || [])
                    .map((v) => address(v.address))
            )
        ];
        if (!recipients.length || recipients.length > 100) throw new Error('Invalid recipient count');
        const blob = await this.store.putBlob(bytes);
        const outboxId = id();
        await scope.transaction(operation, (store) => {
            const current = store.get('mailboxes', auth.mailbox.id);
            const extra = extraChanges(store);
            const updated =
                extra.findLast((c) => c.collection === 'mailboxes' && c.id === current.id)?.value || current;
            quota.check(store, updated, bytes.length);
            return [
                {
                    collection: 'outbox',
                    id: outboxId,
                    value: {
                        ...require('./mapi-message-properties').retained(retained),
                        mailbox: auth.mailbox.id,
                        sender: auth.mailbox.email,
                        recipients,
                        blob,
                        size: bytes.length,
                        saveInSent,
                        subject: parsed.subject || '',
                        status: 'pending',
                        hasAttachments: parsed.attachments.length > 0,
                        createdAt: new Date().toISOString(),
                        attempts: 0,
                        nextAttempt: 0
                    }
                },
                ...extra
            ];
        });
    }
    async flushOutbox(transport) {
        return require('./outbox').flush(this, transport);
    }
    async completeSubmission(scope, entry, raw, parsed) {
        await scope.transaction('queued:' + entry.id, (store) => {
            const changes = [
                {
                    collection: 'outbox',
                    id: entry.id,
                    value: { ...entry, mapiProperties: undefined, blob: null, status: 'queued', queuedAt: new Date().toISOString() }
                }
            ];
            if (entry.saveInSent) {
                const box = store.get('mailboxes', entry.mailbox);
                const sent = store.list('folders', (f) => f.type === 5)[0];
                changes.push({
                    collection: 'messages',
                    id: entry.id,
                    value: {
                        ...require('./mapi-message-properties').retained(entry),
                        mailbox: box.id,
                        folder: sent.id,
                        blob: entry.blob,
                        size: raw.length,
                        date: new Date().toISOString(),
                        read: true,
                        subject: parsed.subject || '',
                        from: parsed.from?.text || '',
                        to: parsed.to?.text || '',
                        preview: String(parsed.text || '')
                            .replace(/\s+/g, ' ')
                            .slice(0, 240),
                        hasAttachments: parsed.attachments.length > 0,
                        messageId: parsed.messageId,
                        references: parsed.references || [],
                        conversationIndex: require('./conversation').index(
                            store,
                            parsed,
                            (parsed.date || new Date()).toISOString()
                        ),
                        attachmentIds: entry.draftId
                            ? store.get('messages', entry.draftId)?.attachmentIds
                            : entry.attachmentIds,
                        conversation: hash(
                            String(
                                Array.isArray(parsed.references)
                                    ? parsed.references[0]
                                    : parsed.references || parsed.inReplyTo || parsed.messageId || entry.id
                            )
                        )
                    }
                });
                changes.push({
                    collection: 'mailboxes',
                    id: box.id,
                    value: {
                        ...box,
                        usedBytes:
                            box.usedBytes +
                            raw.length -
                            (entry.draftId ? store.get('messages', entry.draftId)?.size || 0 : 0)
                    }
                });
            }
            if (entry.draftId && entry.draftId !== entry.id)
                changes.push({ collection: 'messages', id: entry.draftId, value: null });
            return changes;
        });
    }
}
module.exports = { MailService, address };
