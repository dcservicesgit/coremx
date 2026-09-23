'use strict';
const crypto = require('node:crypto');
const { safeHtml } = require('./mime');
const uid = () => crypto.randomUUID();
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
function normalize(value) {
    if (typeof value !== 'string') throw new Error('Sender address required');
    const result = value.trim().toLowerCase();
    if (!/^[^\s<>@\x00-\x1f]+@[^\s<>@\x00-\x1f]+\.[^\s<>@\x00-\x1f]+$/.test(result) || result.length > 254)
        throw new Error('Invalid sender address');
    return result;
}
function senderOf(parsed) {
    try {
        return parsed.from?.value?.length === 1 ? normalize(parsed.from.value[0].address) : null;
    } catch {
        return null;
    }
}
function rule(scope, sender) {
    try {
        return scope.get('senderRules', hash(normalize(sender)))?.action;
    } catch {
        return undefined;
    }
}
function blockedEnvelope(scope, sender) {
    return rule(scope, sender) === 'block';
}
function decision(scope, envelopeSender, parsed, authentication) {
    const sender = senderOf(parsed);
    // A block on either envelope or visible From wins. Rules are not identity verification.
    if (blockedEnvelope(scope, envelopeSender) || (sender && rule(scope, sender) === 'block')) return 'block';
    if (sender && rule(scope, sender) === 'allow') {
        if (authentication) {
            const domain = sender.split('@')[1];
            const alignedSpf =
                authentication.spf?.result === 'pass' && authentication.spf.domain?.toLowerCase() === domain;
            const alignedDkim = authentication.dkim?.some(
                (result) =>
                    result.result === 'pass' &&
                    !result.bodyLengthLimited &&
                    result.domain?.toLowerCase() === domain
            );
            if (!alignedSpf && !alignedDkim) return 'hold';
        }
        return 'allow';
    }
    return 'hold';
}
function ruleChange(sender, action) {
    sender = normalize(sender);
    return {
        collection: 'senderRules',
        id: hash(sender),
        value: { sender, action, updatedAt: new Date().toISOString() }
    };
}
async function manage(mail, auth, data) {
    const scope = mail.store.forMailbox(auth.mailbox.id);
    const action = data.action || 'list';
    if (action === 'list') {
        const offset = data.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset');
        const held = scope.list('quarantine').sort((a, b) => b.date.localeCompare(a.date));
        return {
            defaultAction: 'hold',
            total: held.length,
            items: held.slice(offset, offset + 50).map(({ blob, ...record }) => record),
            rules: scope.list('senderRules').map(({ revision, ...record }) => record)
        };
    }
    if (action === 'rule' || action === 'removeRule') {
        const sender = normalize(data.sender);
        if (action === 'rule' && !['allow', 'block'].includes(data.value))
            throw new Error('Invalid sender rule');
        await scope.transaction('sender-rule:' + uid(), (store) => {
            if (
                action === 'rule' &&
                !store.get('senderRules', hash(sender)) &&
                store.list('senderRules').length >= 1000
            )
                throw new Error('Sender rule limit');
            return [
                action === 'removeRule'
                    ? { collection: 'senderRules', id: hash(sender), value: null }
                    : ruleChange(sender, data.value)
            ];
        });
        return { updated: true };
    }
    const held = scope.get('quarantine', data.id);
    if (!held) throw new Error('Held message unavailable');
    if (action === 'read') {
        const parsed = await mail.parse(await mail.store.getBlob(held.blob));
        // Text only in the review UI: no remote images, active HTML or attachment execution.
        const text = String(parsed.text || safeHtml(parsed.html || '', []).replace(/<[^>]*>/g, ' '));
        return {
            id: held.id,
            sender: held.sender,
            envelopeSender: held.envelopeSender,
            subject: held.subject,
            authentication: held.authentication || null,
            text: text.slice(0, 128 * 1024),
            truncated: text.length > 128 * 1024,
            attachments: parsed.attachments.map((a) => ({
                filename: a.filename || 'attachment',
                size: a.size
            }))
        };
    }
    if (action === 'approve' || action === 'allowSender') {
        await mail.deliver({
            recipient: auth.mailbox.email,
            bytes: await mail.store.getBlob(held.blob),
            deliveryId: 'approval:' + held.id + ':' + action,
            approvalId: held.id,
            allowSender: action === 'allowSender'
        });
        return { approved: true };
    }
    if (!['discard', 'blockSender'].includes(action)) throw new Error('Unknown review action');
    await scope.transaction('quarantine-review:' + uid(), (store) => {
        const current = store.get('quarantine', held.id);
        if (!current) throw new Error('Held message unavailable');
        if (action === 'blockSender' && !current.sender) throw new Error('No usable sender address');
        if (
            action === 'blockSender' &&
            !store.get('senderRules', hash(current.sender)) &&
            store.list('senderRules').length >= 1000
        )
            throw new Error('Sender rule limit');
        return [
            { collection: 'quarantine', id: held.id, value: null },
            ...(action === 'blockSender' ? [ruleChange(current.sender, 'block')] : [])
        ];
    });
    return { discarded: true };
}
module.exports = { manage, decision, blockedEnvelope, senderOf, ruleChange, hash };
