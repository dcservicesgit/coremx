'use strict';

// Failed submissions retain their content for inspection/retry and still consume quota.
const holdsQuota = (entry) => ['pending', 'sending', 'failed'].includes(entry.status);
function reserved(scope) {
    return (
        scope
            .list('outbox', holdsQuota)
            .reduce((sum, entry) => sum + (entry.reservedBytes ?? entry.size ?? 0), 0) +
        scope.list('quarantine').reduce((sum, entry) => sum + entry.size, 0)
    );
}
function check(scope, mailbox, additional = 0) {
    if (!mailbox?.enabled) throw new Error('Mailbox disabled');
    if (mailbox.usedBytes + reserved(scope) + additional > mailbox.quotaBytes)
        throw new Error('Mailbox quota exceeded');
}
module.exports = { holdsQuota, reserved, check };
