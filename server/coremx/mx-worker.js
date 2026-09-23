'use strict';
const net = require('node:net');
const crypto = require('node:crypto');
const CHUNK = 32768,
    FRAME = 65536,
    LIMIT = 32 * 1024 * 1024;

// Like CentralFW: the executable owns the listener; Node only connects to it.
function startMXWorker({ socketPath, checkRecipient, acceptMessage, onError = () => {} }) {
    let socket,
        retry,
        stopped = false,
        ready = false;
    const waiting = new Map(),
        incoming = new Map();
    const unavailable = () => Object.assign(new Error('MX interface unavailable'), { code: 'EMX' });
    function send(value) {
        if (!socket || socket.destroyed) throw unavailable();
        const line = JSON.stringify(value) + '\n';
        if (Buffer.byteLength(line) > FRAME || socket.writableLength > FRAME * 32)
            throw new Error('MX frame capacity');
        socket.write(line);
    }
    function request(value, expected) {
        if (!ready) return Promise.reject(unavailable());
        if (waiting.has(value.requestId) || waiting.size >= 8)
            return Promise.reject(new Error('MX request capacity'));
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(
                () => {
                    socket?.destroy(new Error('MX request timeout'));
                },
                value.type === 'sendEnd' ? 420000 : 60000
            );
            const pending = { resolve, reject, expected, timeout };
            waiting.set(value.requestId, pending);
            try {
                send(value);
            } catch (error) {
                clearTimeout(timeout);
                waiting.delete(value.requestId);
                reject(error);
            }
        });
    }
    async function dispatch(value, connection) {
        if (value.type === 'workerReady') {
            if (ready || value.mxVersion !== 2) throw new Error('MX version mismatch');
            ready = true;
            return;
        }
        if (!ready) throw new Error('MX handshake required');
        const pending = waiting.get(value.requestId);
        if (pending) {
            if (![pending.expected, 'sendError'].includes(value.type))
                throw new Error('Unexpected MX response');
            waiting.delete(value.requestId);
            clearTimeout(pending.timeout);
            if (value.type === 'sendError')
                pending.reject(Object.assign(new Error(value.message), { responseCode: value.code }));
            else pending.resolve(value);
            return;
        }
        if (value.type === 'messageCancel') {
            incoming.get(value.messageId)?.controller.abort();
            incoming.delete(value.messageId);
            return;
        }
        if (typeof value.requestId !== 'string' || !/^i-[a-z0-9-]{1,96}$/.test(value.requestId))
            throw new Error('Invalid MX request');
        let result = { code: 250, message: '2.0.0 OK' };
        if (value.type === 'checkRecipient') {
            result = await checkRecipient(value);
        } else if (value.type === 'messageStart') {
            if (incoming.size >= 4 || incoming.has(value.messageId))
                result = { code: 451, message: '4.3.2 Message capacity' };
            else {
                if (
                    !Array.isArray(value.recipients) ||
                    !value.recipients.length ||
                    value.recipients.length > 100 ||
                    typeof value.sender !== 'string'
                )
                    throw new Error('Invalid MX envelope');
                incoming.set(value.messageId, {
                    ...value,
                    chunks: [],
                    size: 0,
                    updated: Date.now(),
                    controller: new AbortController()
                });
            }
        } else if (value.type === 'messageChunk' || value.type === 'messageEnd') {
            const message = incoming.get(value.messageId);
            if (!message || message.ended) throw new Error('MX message not open');
            message.updated = Date.now();
            if (value.type === 'messageChunk') {
                if (typeof value.data !== 'string' || value.data.length > 43692)
                    throw new Error('Invalid MX chunk');
                const bytes = Buffer.from(value.data, 'base64');
                if (
                    !bytes.length ||
                    bytes.length > CHUNK ||
                    bytes.toString('base64') !== value.data ||
                    message.size + bytes.length > LIMIT
                )
                    throw new Error('MX message limit');
                message.chunks.push(bytes);
                message.size += bytes.length;
            } else {
                message.ended = true;
                try {
                    await acceptMessage({
                        ...message,
                        bytes: Buffer.concat(message.chunks, message.size),
                        signal: message.controller.signal
                    });
                    result = { code: 250, message: '2.0.0 Accepted' };
                } catch (error) {
                    onError(error);
                    result = {
                        code: error.smtpCode || (error.permanent ? 554 : 451),
                        message:
                            error.smtpCode === 550
                                ? '5.7.1 Sender blocked'
                                : error.permanent
                                  ? '5.6.0 Message rejected'
                                  : '4.3.0 Storage unavailable'
                    };
                } finally {
                    incoming.delete(value.messageId);
                }
            }
        } else throw new Error('Unknown MX frame');
        if (connection === socket && !connection.destroyed)
            send({ type: 'reply', requestId: value.requestId, ...result });
    }
    function connect() {
        const connection = net.createConnection({ path: socketPath });
        socket = connection;
        let buffer = Buffer.alloc(0),
            queued = 0;
        connection.once('connect', () => send({ type: 'workerHello', mxVersion: 2 }));
        connection.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            let end;
            while ((end = buffer.indexOf(10)) !== -1) {
                if (end + 1 > FRAME || queued >= 32) return connection.destroy(new Error('MX frame limit'));
                const line = buffer.subarray(0, end);
                buffer = buffer.subarray(end + 1);
                try {
                    queued++;
                    dispatch(JSON.parse(line), connection)
                        .catch((error) => connection.destroy(error))
                        .finally(() => queued--);
                } catch (error) {
                    connection.destroy(error);
                    return;
                }
            }
            if (buffer.length >= FRAME) connection.destroy(new Error('MX frame limit'));
        });
        connection.on('error', onError);
        connection.once('close', () => {
            ready = false;
            for (const p of waiting.values()) {
                clearTimeout(p.timeout);
                p.reject(unavailable());
            }
            waiting.clear();
            for (const message of incoming.values()) message.controller.abort();
            incoming.clear();
            if (!stopped) retry = setTimeout(connect, 250);
        });
    }
    const heartbeat = setInterval(() => {
        for (const [id, message] of incoming)
            if (Date.now() - message.updated > 60000) {
                message.controller.abort();
                incoming.delete(id);
            }
        if (ready && waiting.size < 8)
            request({ type: 'ping', requestId: 'o-' + crypto.randomUUID() }, 'pong').catch(onError);
    }, 20000);
    heartbeat.unref();
    connect();
    return {
        get ready() {
            return ready;
        },
        async attempt({ sender, recipients, bytes }) {
            if (
                !Buffer.isBuffer(bytes) ||
                bytes.length > LIMIT ||
                !Array.isArray(recipients) ||
                !recipients.length ||
                recipients.length > 100
            )
                throw new Error('Invalid MX submission');
            const requestId = 'o-' + crypto.randomUUID();
            await request({ type: 'sendStart', requestId, sender, recipients }, 'sendAck');
            for (let i = 0; i < bytes.length; i += CHUNK)
                await request(
                    { type: 'sendChunk', requestId, data: bytes.subarray(i, i + CHUNK).toString('base64') },
                    'sendAck'
                );
            return (await request({ type: 'sendEnd', requestId }, 'sendResult')).recipients;
        },
        async verify() {
            const result = await request(
                { type: 'verify', requestId: 'o-' + crypto.randomUUID() },
                'verifyResult'
            );
            if (!result.ok) throw new Error('MX relay unavailable');
            return true;
        },
        async sendMail({ envelope, raw }) {
            const results = await this.attempt({
                sender: envelope.from,
                recipients: envelope.to,
                bytes: raw
            });
            if (
                !Array.isArray(results) ||
                results.length !== envelope.to.length ||
                results.some(
                    (r, i) =>
                        r.recipient !== envelope.to[i] ||
                        !['accepted', 'deferred', 'rejected', 'uncertain'].includes(r.state)
                )
            )
                throw new Error('Invalid MX delivery result');
            return {
                deliveryResults: results,
                accepted: results.filter((r) => r.state === 'accepted').map((r) => r.recipient),
                rejected: results.filter((r) => r.state !== 'accepted').map((r) => r.recipient),
                rejectedErrors: results
                    .filter((r) => r.state !== 'accepted')
                    .map((r) =>
                        Object.assign(
                            new Error(
                                r.state === 'uncertain'
                                    ? 'Delivery outcome uncertain; retry may duplicate mail'
                                    : 'Relay ' + r.state
                            ),
                            {
                                recipient: r.recipient,
                                responseCode: r.code,
                                code: r.state === 'uncertain' ? 'EUNCERTAIN' : 'ESMTP'
                            }
                        )
                    )
            };
        },
        close() {
            stopped = true;
            clearTimeout(retry);
            clearInterval(heartbeat);
            socket?.destroy();
        }
    };
}
function forMail(mail, socketPath, onError) {
    return startMXWorker({
        socketPath,
        onError,
        async checkRecipient(request) {
            if (mail.store.failed || mail.stopping)
                return { code: 451, message: '4.3.0 Storage unavailable' };
            const mailbox = mail.mailbox(request.recipient);
            if (!mailbox) return { code: 550, message: '5.1.1 Unknown recipient' };
            if (
                require('./inbound-policy').blockedEnvelope(mail.store.forMailbox(mailbox.id), request.sender)
            )
                return { code: 550, message: '5.7.1 Sender blocked' };
            return { code: 250, message: '2.1.5 Recipient accepted' };
        },
        async acceptMessage(message) {
            if (message.signal.aborted || mail.stopping) throw new Error('MX message cancelled');
            const auth = message.authentication;
            const results = ['pass', 'fail', 'softfail', 'neutral', 'none', 'temperror', 'permerror'];
            if (
                auth?.source !== 'coremx-mx' ||
                !results.includes(auth.spf?.result) ||
                !results.includes(auth.heloSpf?.result) ||
                !Array.isArray(auth.dkim) ||
                auth.dkim.length > 20 ||
                auth.dkim.some((item) => !results.includes(item.result))
            )
                throw new Error('Missing or invalid inbound authentication');
            await mail.deliverBatch({
                recipients: message.recipients,
                bytes: message.bytes,
                deliveryId: message.messageId,
                inbound: { sender: message.sender, authentication: message.authentication }
            });
        }
    });
}
module.exports = { startMXWorker, forMail };
