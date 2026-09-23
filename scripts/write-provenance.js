'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const [binary, output, centralRevision, centralDirty, overlayRevision, overlayDirty] = process.argv.slice(2);
const mxBinary = require('node:path').join(require('node:path').dirname(output), 'coremx-mx');
fs.writeFileSync(
    output,
    JSON.stringify(
        {
            central: { revision: centralRevision, dirty: centralDirty === 'true' },
            coremx: { revision: overlayRevision, dirty: overlayDirty === 'true' },
            ...(fs.existsSync(mxBinary)
                ? {
                      nativeMX: {
                          name: 'coremx-mx',
                          sha256: crypto.createHash('sha256').update(fs.readFileSync(mxBinary)).digest('hex'),
                          capabilities: JSON.parse(fs.readFileSync(mxBinary + '.capabilities.json'))
                      }
                  }
                : {}),
            centralfw: {
                name: require('node:path').basename(binary),
                sha256: crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')
            }
        },
        null,
        2
    ) + '\n'
);
