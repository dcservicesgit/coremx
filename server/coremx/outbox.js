'use strict';
const crypto = require('node:crypto');
const quota = require('./quota');
const uid = () => crypto.randomUUID();
const MAX_ATTEMPTS = 20;
const MAX_AGE = 5 * 86400000;
function failure(error) {
    const code = Number(error.responseCode) || 0;
    return {
        code: String(error.code || 'ESUBMISSION').slice(0, 40),
        responseCode: code,
        message: String(error.response || error.message || 'Submission failed')
            .replace(/[\r\n\x00-\x1f]/g, ' ')
            .slice(0, 512),
        permanent: error.permanent === true || (code >= 500 && code <= 599)
    };
}
function exhausted(entry) {
    return entry.attempts >= MAX_ATTEMPTS || Date.now() - Date.parse(entry.createdAt) >= MAX_AGE;
}
async function flush(mail, transport) {
    if (mail.flushing || mail.store.failed || mail.store.closing || mail.stopping) return;
    mail.flushing = true;
    const work = async () => {
        // Earliest next attempt wins across mailboxes; one busy mailbox cannot own every batch.
        const ready = mail.store
            .list('mailboxes', (box) => box.enabled)
            .flatMap((box) =>
                mail.store
                    .forMailbox(box.id)
                    .list(
                        'outbox',
                        (entry) =>
                            ['pending', 'sending'].includes(entry.status) && entry.nextAttempt <= Date.now()
                    )
            )
            .sort(
                (a, b) =>
                    a.nextAttempt - b.nextAttempt || String(a.createdAt).localeCompare(String(b.createdAt))
            )
            .slice(0, 20);
        for (let entry of ready) {
            if (mail.stopping || mail.store.failed) break;
            const scope = mail.store.forMailbox(entry.mailbox);
            let claimed = false;
            await scope.transaction('outbox-claim:' + uid(), (store) => {
                const current = store.get('outbox', entry.id);
                if (
                    !current ||
                    !['pending', 'sending'].includes(current.status) ||
                    !store.get('mailboxes', entry.mailbox)?.enabled
                )
                    return [];
                entry = { ...current, createdAt: current.createdAt || new Date().toISOString() };
                if (exhausted(entry))
                    return [
                        {
                            collection: 'outbox',
                            id: entry.id,
                            value: {
                                ...entry,
                                status: 'failed',
                                lastError: {
                                    code: 'EEXPIRED',
                                    message: 'Submission retry limit reached',
                                    permanent: true
                                }
                            }
                        }
                    ];
                claimed = true;
                entry = {
                    ...entry,
                    status: 'sending',
                    attempts: entry.attempts + 1,
                    lastAttempt: new Date().toISOString()
                };
                return [{ collection: 'outbox', id: entry.id, value: entry }];
            });
            if (!claimed) continue;
            let result, raw, parsed;
            const attempted = entry.recipients.filter(
                (recipient) => entry.recipientResults?.[recipient]?.state !== 'rejected'
            );
            try {
                raw = await mail.store.getBlob(entry.blob);
                parsed = await mail.parse(raw, true);
                result = attempted.length
                    ? await transport.sendMail({
                          envelope: { from: entry.sender, to: attempted },
                          raw: require('./mime').withoutBlindCopies(raw)
                      })
                    : { accepted: [], rejectedErrors: [], deliveryResults: [] };
            } catch (error) {
                if (mail.store.failed) throw error;
                const lastError = failure(error);
                await scope.transaction('outbox-error:' + uid(), () => [
                    {
                        collection: 'outbox',
                        id: entry.id,
                        value: {
                            ...entry,
                            status: lastError.permanent || exhausted(entry) ? 'failed' : 'pending',
                            lastError,
                            nextAttempt:
                                Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(entry.attempts - 1, 7))
                        }
                    }
                ]);
                continue;
            }
            const accepted = new Set((result.accepted || []).map((address) => String(address).toLowerCase()));
            const recipients = entry.recipients.filter((address) => !accepted.has(address));
            entry = {
                ...entry,
                recipientResults: {
                    ...(entry.recipientResults || {}),
                    ...Object.fromEntries(
                        attempted.map((recipient) => {
                            const native = result.deliveryResults?.find(
                                (item) => item.recipient === recipient
                            );
                            const error = (result.rejectedErrors || []).find(
                                (item) => item.recipient === recipient
                            );
                            return [
                                recipient,
                                {
                                    state: accepted.has(recipient)
                                        ? 'accepted'
                                        : native?.state ||
                                          (error && failure(error).permanent ? 'rejected' : 'deferred'),
                                    code:
                                        native?.code ||
                                        error?.responseCode ||
                                        (accepted.has(recipient) ? 250 : 451),
                                    checkedAt: new Date().toISOString()
                                }
                            ];
                        })
                    )
                },
                deliveredRecipients: [
                    ...new Set([
                        ...(entry.deliveredRecipients || []),
                        ...entry.recipients.filter((address) => accepted.has(address))
                    ])
                ]
            };
            if (recipients.length) {
                const errors = result.rejectedErrors || [];
                const permanent =
                    recipients.every(
                        (recipient) => entry.recipientResults[recipient]?.state === 'rejected'
                    ) ||
                    (!result.deliveryResults &&
                        errors.some((error) => !error.recipient && failure(error).permanent));
                await scope.transaction('outbox-partial:' + uid(), () => [
                    {
                        collection: 'outbox',
                        id: entry.id,
                        value: {
                            ...entry,
                            recipients,
                            status: permanent || exhausted(entry) ? 'failed' : 'pending',
                            lastError: failure(
                                errors[0] || new Error('Submission did not accept all recipients')
                            ),
                            nextAttempt: Date.now() + 30000
                        }
                    }
                ]);
            } else {
                // Storage failure after SMTP acceptance is ambiguous: let recovery handle it,
                // never overwrite a committed Sent copy with a retry record.
                await mail.completeSubmission(scope, { ...entry, lastError: null }, raw, parsed);
            }
        }
    };
    mail.outboxTask = work();
    try {
        await mail.outboxTask;
    } finally {
        mail.flushing = false;
        mail.outboxTask = null;
    }
}
async function manage(mail, auth, data) {
    const scope = mail.store.forMailbox(auth.mailbox.id);
    if (!data.action) {
        const offset = data.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset');
        const items = scope
            .list('outbox', (entry) => quota.holdsQuota(entry))
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        return {
            total: items.length,
            items: items.slice(offset, offset + 50).map(({ blob, ...entry }) => entry)
        };
    }
    if (!['retry', 'cancel'].includes(data.action)) throw new Error('Invalid outbox action');
    await scope.transaction('outbox-manage:' + uid(), (store) => {
        const entry = store.get('outbox', data.id);
        if (!entry || !['pending', 'failed'].includes(entry.status))
            throw new Error('Submission is unavailable or already sending');
        const box = store.get('mailboxes', auth.mailbox.id);
        if (!box?.enabled) throw new Error('Mailbox disabled');
        if (data.action === 'retry') {
            return [
                {
                    collection: 'outbox',
                    id: entry.id,
                    value: {
                        ...entry,
                        status: 'pending',
                        attempts: 0,
                        nextAttempt: 0,
                        createdAt: new Date().toISOString(),
                        lastError: null,
                        recipientResults: {}
                    }
                }
            ];
        }
        const changes = [
            {
                collection: 'outbox',
                id: entry.id,
                value: { ...entry, mapiProperties: undefined, blob: null, status: 'cancelled', cancelledAt: new Date().toISOString() }
            }
        ];
        if (entry.draftId) {
            const draft = store.get('messages', entry.draftId);
            if (draft?.queued)
                changes.push({
                    collection: 'messages',
                    id: draft.id,
                    value: { ...draft, queued: false, send: false }
                });
        } else {
            const folder = store.list('folders', (f) => f.type === 3)[0];
            changes.push(
                {
                    collection: 'messages',
                    id: entry.id,
                    value: {
                        ...require('./mapi-message-properties').retained(entry),
                        folder: folder.id,
                        blob: entry.blob,
                        size: entry.size,
                        draft: true,
                        read: true,
                        subject: entry.subject || '',
                        from: entry.sender,
                        to: entry.recipients.join(', '),
                        date: new Date().toISOString(),
                        hasAttachments: !!entry.hasAttachments
                    }
                },
                {
                    collection: 'mailboxes',
                    id: box.id,
                    value: { ...box, usedBytes: box.usedBytes + entry.size }
                }
            );
        }
        return changes;
    });
    return { updated: true };
}
module.exports = { flush, manage, failure };
