'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
test('application profile allows Auth casing used by the shared portal while rejecting other controllers', async () => {
    const filename = path.join(process.env.CENTRAL_DIR || path.resolve('../central'), 'server/modules/applicationProfile.js');
    const module = { exports: {} };
    const profile = { allowedControllers: ['auth', 'passkeyLoginChallenge'] };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, __dirname: path.dirname(filename), require(name) {
            if (name === 'node:path' || name === 'path') return path;
            assert.equal(name, path.join(path.dirname(filename), '../applications/coremx'));
            return profile;
        }
    }, { filename });
    const common = {};
    await module.exports.configure(common, { applicationProfile: 'coremx' });
    for (const controller of ['Auth', 'auth', 'AUTH', 'passkeyLoginChallenge'])
        assert.equal(module.exports.allowsController(common, controller), true);
    for (const controller of ['exampleBusinessController', '', null, undefined])
        assert.equal(module.exports.allowsController(common, controller), false);
});
