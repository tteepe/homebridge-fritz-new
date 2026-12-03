'use strict';

/**
 * End-to-end: how the plugin copes with a box that misbehaves, restarts,
 * changes its device list, or is misconfigured.
 */

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { AIN, energy200 } = require('./fixtures');
const { FritzBoxStub } = require('./fritzbox-stub');
const { Homebridge, sleep, typeUuid } = require('./homebridge-harness');
const { platformConfig, startStack, stopStack } = require('./setup');

describe('resilience (e2e)', function () {
    this.timeout(90000);

    describe('session handling', function () {
        let stack;
        before(async function () { stack = await startStack(); });
        after(async function () { await stopStack(stack); });
        afterEach(function () { stack.stub.clearFaults(); });

        it('logs in again after the box drops the session and keeps polling', async function () {
            const { stub, hb } = stack;
            const loginsBefore = stub.logins.md5 + stub.logins.pbkdf2;
            stub.expireSessions();
            stub.device(AIN.buero).temperature.celsius = 233;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentTemperature', 23.3, 10000);
            assert.equal(stub.logins.md5 + stub.logins.pbkdf2, loginsBefore + 1, 'exactly one new login');

            // and it keeps going afterwards
            stub.device(AIN.buero).temperature.celsius = 201;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentTemperature', 20.1, 10000);
        });

        it('keeps working after empty replies from the box', async function () {
            const { stub, hb } = stack;
            stub.addFault({ cmd: 'getdevicelistinfos' }, 'empty', 3);
            stub.addFault({ cmd: 'getswitchstate' }, 'empty', 3);
            stub.device(AIN.taster).temperature.celsius = 191;
            await hb.waitForValue('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', 19.1, 10000);
        });

        it('survives requests that hang until the timeout', async function () {
            const { stub, hb } = stack;
            stub.addFault({ cmd: 'getdevicelistinfos' }, 'hang', 2);
            stub.device(AIN.taster).temperature.celsius = 192;
            await hb.waitForValue('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', 19.2, 15000);
        });

        it('does not drop accessories when the device list is garbage or empty', async function () {
            const { stub, hb } = stack;
            const before = (await hb.accessories()).map(a => a.name).sort();
            const mark = hb.logMark();
            stub.addFault({ cmd: 'getdevicelistinfos' }, 'garbage', 3);
            await sleep(4000);
            const saved = stub.devices;
            stub.devices = [];
            await sleep(4000);
            stub.devices = saved;
            assert.deepEqual((await hb.accessories()).map(a => a.name).sort(), before);
            assert.doesNotMatch(hb.logSince(mark), /Removing \d+ stale/);
        });

        it('does not write the accessory cache on every poll', async function () {
            const { hb } = stack;
            const mtime = () => fs.statSync(hb.cachedAccessoriesPath).mtimeMs;
            const first = mtime();
            await sleep(5000); // several discovery runs
            assert.equal(mtime(), first, 'cachedAccessories was rewritten although nothing changed');
        });
    });

    describe('device list changes', function () {
        let stack;
        before(async function () { stack = await startStack(); });
        after(async function () { await stopStack(stack); });

        it('adds a new device and removes one that disappeared from the box', async function () {
            const { stub, hb } = stack;
            stub.devices.push(energy200({ ain: '11630 0999999', id: 99, name: 'Waschmaschine' }));
            await hb.waitForLog(/Added outlet accessory: Waschmaschine/, 10000);
            await hb.accessory('Waschmaschine');

            stub.devices = stub.devices.filter(d => d.name !== 'Waschmaschine');
            await hb.waitForLog(/Removing 1 stale accessor/, 10000);
            const names = (await hb.accessories()).map(a => a.name);
            assert.ok(!names.includes('Waschmaschine'));
        });

        it('keeps an unreachable device (e.g. while changing batteries)', async function () {
            const { stub, hb } = stack;
            const mark = hb.logMark();
            stub.device(AIN.bad).present = 0;
            await sleep(4000);
            assert.doesNotMatch(hb.logSince(mark), /Removing \d+ stale/);
            await hb.accessory('Heizung Bad');
            stub.device(AIN.bad).present = 1;
        });
    });

    describe('restart with cached accessories', function () {
        it('restores the same accessories (same IDs) and keeps them up to date', async function () {
            const stack = await startStack();
            const { stub, hb } = stack;
            try {
                const before = (await hb.accessories()).map(a => `${a.aid}:${a.name}`).sort();
                await hb.stop();

                stub.device(AIN.taster).temperature.celsius = 222;
                const restarted = new Homebridge(hb.platformConfig, { storagePath: hb.storagePath, mac: hb.mac });
                restarted.port = hb.port;
                await restarted.start({ waitForAccessories: ['Heizung Büro'] });
                try {
                    await restarted.waitForValue('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', 22.2, 10000);
                    const after = (await restarted.accessories()).map(a => `${a.aid}:${a.name}`).sort();
                    assert.deepEqual(after, before);
                    assert.doesNotMatch(restarted.output, /Removing \d+ stale/);
                } finally {
                    await restarted.stop();
                }
            } finally {
                await stopStack(stack);
            }
        });

        it('takes over accessories cached by homebridge-fritz-new (package rename)', async function () {
            const stack = await startStack();
            const { hb } = stack;
            try {
                const before = (await hb.accessories()).map(a => `${a.aid}:${a.name}`).sort();
                await hb.stop();

                // what an existing installation's cache looks like
                const cache = JSON.parse(fs.readFileSync(hb.cachedAccessoriesPath, 'utf8'));
                assert.ok(cache.length > 0);
                for (const entry of cache) entry.plugin = 'homebridge-fritz-new';
                fs.writeFileSync(hb.cachedAccessoriesPath, JSON.stringify(cache));

                const restarted = new Homebridge(hb.platformConfig, { storagePath: hb.storagePath, mac: hb.mac });
                restarted.port = hb.port;
                await restarted.start({ waitForAccessories: ['Heizung Büro'] });
                try {
                    await restarted.waitForLog(/plugin name changed from 'homebridge-fritz-new'/);
                    const after = (await restarted.accessories()).map(a => `${a.aid}:${a.name}`).sort();
                    assert.deepEqual(after, before);
                    assert.doesNotMatch(restarted.output, /Removing \d+ stale|orphan/i);
                    await restarted.waitForValue('Siebträger', 'Outlet', 'On', false);
                } finally {
                    await restarted.stop();
                }
                const migrated = JSON.parse(fs.readFileSync(restarted.cachedAccessoriesPath, 'utf8'));
                assert.deepEqual([...new Set(migrated.map(e => e.plugin))], [require('../../package.json').name]);
            } finally {
                await stopStack(stack);
            }
        });

        it('keeps cached accessories while the box is unreachable at startup', async function () {
            const stack = await startStack();
            const { stub, hb } = stack;
            try {
                const before = (await hb.accessories()).map(a => a.name).sort();
                await hb.stop();

                stub.addFault(() => true, 'status:503');
                const restarted = new Homebridge(hb.platformConfig, { storagePath: hb.storagePath, mac: hb.mac });
                restarted.port = hb.port;
                await restarted.start();
                try {
                    await sleep(3000);
                    assert.deepEqual((await restarted.accessories()).map(a => a.name).sort(), before);

                    // the box comes back
                    stub.clearFaults();
                    stub.device(AIN.taster).temperature.celsius = 201;
                    await restarted.waitForValue('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', 20.1, 45000);
                } finally {
                    await restarted.stop();
                }
            } finally {
                await stopStack(stack);
            }
        });
    });

    describe('configuration', function () {
        it('accepts a box URL with a trailing slash', async function () {
            const stub = await new FritzBoxStub().start();
            const hb = new Homebridge(platformConfig(stub, { url: `${stub.url}/` }));
            try {
                await hb.start({ waitForAccessories: ['Heizung Büro'] });
            } finally {
                await hb.dispose();
                await stub.stop();
            }
        });

        it('hides devices and services switched off in the config', async function () {
            const stub = await new FritzBoxStub().start();
            const hb = new Homebridge(platformConfig(stub, {
                devices: {
                    [AIN.bad.replace(' ', '')]: { display: false },
                    [AIN.siebtraeger.replace(' ', '')]: { TemperatureSensor: false },
                    wifi: { display: false }
                }
            }));
            try {
                await hb.start({ waitForAccessories: ['Heizung Büro', 'Siebträger'] });
                const names = (await hb.accessories()).map(a => a.name);
                assert.ok(!names.includes('Heizung Bad'));
                assert.ok(!names.includes('Guest WLAN'));
                const outlet = await hb.accessory('Siebträger');
                assert.ok(!outlet.services.some(s => s.type === typeUuid('TemperatureSensor')), 'TemperatureSensor should be hidden');
            } finally {
                await hb.dispose();
                await stub.stop();
            }
        });

        it('logs in with PBKDF2 when the box offers it', async function () {
            const stack = await startStack();
            try {
                assert.ok(stack.stub.logins.pbkdf2 >= 1, `PBKDF2 logins: ${stack.stub.logins.pbkdf2}, MD5: ${stack.stub.logins.md5}`);
                assert.equal(stack.stub.logins.md5, 0);
            } finally {
                await stopStack(stack);
            }
        });

        it('reports wrong credentials clearly and does not hammer the box', async function () {
            const stub = await new FritzBoxStub().start();
            const hb = new Homebridge(platformConfig(stub, { password: 'wrong' }));
            try {
                await hb.start();
                await hb.waitForLog(/login failed/i, 10000);
                await sleep(3000);
                assert.ok(stub.logins.failed <= 2, `${stub.logins.failed} failed logins in a few seconds`);
            } finally {
                await hb.dispose();
                await stub.stop();
            }
        });
    });
});
