'use strict';
const dgram = require('node:dgram');
const { once } = require('node:events');
const encodeName = (name) =>
    name === '.'
        ? Buffer.from([0])
        : Buffer.concat([
              ...name
                  .replace(/\.$/, '')
                  .split('.')
                  .map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
              Buffer.from([0])
          ]);
const number = (n) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n);
    return b;
};
module.exports = async (t, records = {}) => {
    const socket = dgram.createSocket('udp4');
    const queries = [];
    socket.on('message', (packet, peer) => {
        let pos = 12;
        const labels = [];
        while (packet[pos]) {
            const length = packet[pos++];
            labels.push(packet.subarray(pos, pos + length).toString());
            pos += length;
        }
        pos++;
        const type = packet.readUInt16BE(pos);
        pos += 4;
        const name = labels.join('.').toLowerCase();
        queries.push({ name, type });
        const entry = records[name] || {};
        const values = entry[type] || [];
        const answers = values.map((value) => {
            let data;
            if (type === 1) data = Buffer.from(value.split('.').map(Number));
            else if (type === 15) data = Buffer.concat([number(value[0]), encodeName(value[1])]);
            else if (type === 16) {
                const chunks = [];
                for (let i = 0; i < value.length; i += 200)
                    chunks.push(
                        Buffer.from([Math.min(200, value.length - i)]),
                        Buffer.from(value.slice(i, i + 200))
                    );
                data = Buffer.concat(chunks);
            } else if (type === 12 || type === 5) data = encodeName(value);
            else throw new Error('Unsupported fixture record');
            return Buffer.concat([
                Buffer.from([0xc0, 0x0c]),
                number(type),
                number(1),
                Buffer.from([0, 0, 0, 1]),
                number(data.length),
                data
            ]);
        });
        const header = Buffer.alloc(12);
        packet.copy(header, 0, 0, 2);
        header.writeUInt16BE(0x8580 | (entry.rcode || 0), 2);
        header.writeUInt16BE(1, 4);
        header.writeUInt16BE(answers.length, 6);
        socket.send(Buffer.concat([header, packet.subarray(12, pos), ...answers]), peer.port, peer.address);
    });
    socket.bind(0, '127.0.0.1');
    await once(socket, 'listening');
    t.after(() => new Promise((resolve) => socket.close(resolve)));
    return { server: '127.0.0.1:' + socket.address().port, queries, records };
};
