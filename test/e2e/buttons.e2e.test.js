'use strict';

/**
 * End-to-end: buttons from FRITZ!Box "URL aufrufen" templates.
 *
 * The stub lists the templates over its REST API and, like the real box when a
 * widget on a FRITZ!Smart Control 440 is pressed, sends the template's HTTP
 * request to the plugin. The tests receive the press as a HomeKit event.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { FritzBoxStub } = require('./fritzbox-stub');
const { Homebridge, typeUuid, freePort, sleep, waitFor } = require('./homebridge-harness');
const { platformConfig } = require('./setup');

const TOKEN = 'e2e-button-token-0123456789';
const SINGLE = 0;
const DOUBLE = 1;

/** Send a request to the plugin's button listener as some other client would. */
function request(port, urlPath, { headers = {}, host = '127.0.0.1' } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host, port, path: urlPath, headers, agent: false, timeout: 5000 }, res => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: data.trim() }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
    });
}

function switchEventCharacteristic(accessory) {
    const service = accessory.services.find(s => s.type === typeUuid('StatelessProgrammableSwitch'));
    assert.ok(service, `${accessory.name} has no StatelessProgrammableSwitch`);
    return service.characteristics.find(c => c.type === typeUuid('ProgrammableSwitchEvent'));
}

async function startButtonStack({ stubOptions, buttons, setup, waitFor: names = ['Licht Wohnzimmer'] } = {}) {
    const stub = await new FritzBoxStub(stubOptions).start();
    const port = await freePort();
    const base = `http://127.0.0.1:${port}/press`;
    const templates = setup ? setup(stub, base) : {};
    const hb = new Homebridge(platformConfig(stub, { buttons: { enabled: true, port, ...buttons } }));
    try {
        await hb.start({ waitForAccessories: names });
    } catch (error) {
        await hb.dispose();
        await stub.stop();
        throw error;
    }
    return { stub, hb, port, base, templates };
}

async function stopButtonStack({ stub, hb } = {}) {
    if (hb) await hb.dispose();
    if (stub) await stub.stop();
}

describe('buttons from FRITZ!Box URL templates (e2e)', function () {
    this.timeout(60000);

    describe('with templates on the box', function () {
        let stack;
        const auth = `Authorization: Bearer ${TOKEN}`;

        before(async function () {
            stack = await startButtonStack({
                buttons: { token: TOKEN },
                waitFor: ['Licht Wohnzimmer', 'Kaffee'],
                setup: (stub, base) => ({
                    licht: stub.addUrlTemplate({ name: 'Licht Wohnzimmer', url: `${base}/licht`, header: auth }),
                    lichtDoppelt: stub.addUrlTemplate({ name: 'Licht Wohnzimmer aus', url: `${base}/licht?type=double`, header: `X-Fritz-Token: ${TOKEN}` }),
                    kaffee: stub.addUrlTemplate({ name: 'Kaffee', url: `${base}/kaffee`, header: auth }),
                    falsch: stub.addUrlTemplate({ name: 'Falsches Token', url: `${base}/falsch`, header: 'Authorization: Bearer nope' }),
                    anderer: stub.addUrlTemplate({ name: 'Anderer Dienst', url: 'http://127.0.0.1:1/press/licht', header: auth }),
                    zeitplan: stub.addOtherTemplate('Apple Home')
                })
            });
        });

        after(async function () {
            await stopButtonStack(stack);
        });

        it('creates one button per URL, named after its template', async function () {
            const accessories = await stack.hb.accessories();
            const names = accessories.map(a => a.name);
            for (const name of ['Licht Wohnzimmer', 'Kaffee']) assert.ok(names.includes(name), `missing ${name}`);
            for (const name of ['Licht Wohnzimmer aus', 'Falsches Token', 'Anderer Dienst', 'Apple Home']) {
                assert.ok(!names.includes(name), `${name} should not be a button`);
            }

            // the double-press template adds a press type to the same button
            const licht = accessories.find(a => a.name === 'Licht Wohnzimmer');
            assert.deepEqual(switchEventCharacteristic(licht)['valid-values'], [SINGLE, DOUBLE]);
            const kaffee = accessories.find(a => a.name === 'Kaffee');
            assert.deepEqual(switchEventCharacteristic(kaffee)['valid-values'], [SINGLE]);

            await stack.hb.waitForLog(/Template "Falsches Token" has a wrong token - ignored/);
            assert.match(stack.hb.output, /Buttons: listening on port \d+/);
        });

        it('sends HomeKit a single or double press when the box applies a template', async function () {
            const { stub, hb, templates } = stack;
            const sub = await hb.subscribe('Licht Wohnzimmer', 'StatelessProgrammableSwitch', 'ProgrammableSwitchEvent');
            try {
                assert.deepEqual(await stub.applyTemplate(templates.licht), { status: 200, body: 'ok' });
                await sub.waitForEvents(1);
                assert.deepEqual(await stub.applyTemplate(templates.lichtDoppelt), { status: 200, body: 'ok' });
                await sub.waitForEvents(2);
                assert.deepEqual(sub.events, [SINGLE, DOUBLE]);
                await hb.waitForLog(/\[Licht Wohnzimmer\] pressed \(double\)/);
            } finally {
                sub.close();
            }
        });

        it('rejects requests with a missing or wrong token', async function () {
            const { hb, port } = stack;
            const sub = await hb.subscribe('Kaffee', 'StatelessProgrammableSwitch', 'ProgrammableSwitchEvent');
            try {
                const mark = hb.logMark();
                assert.equal((await request(port, '/press/kaffee')).status, 403);
                assert.equal((await request(port, '/press/kaffee', { headers: { Authorization: 'Bearer wrong' } })).status, 403);
                assert.equal((await request(port, '/press/kaffee?token=wrong')).status, 403);
                await hb.waitForLog(/rejected: missing or wrong token/, 5000, mark);
                await sleep(300);
                assert.deepEqual(sub.events, []);

                // the token may also come as query parameter
                assert.equal((await request(port, `/press/kaffee?token=${TOKEN}`)).status, 200);
                await sub.waitForEvents(1);
            } finally {
                sub.close();
            }
        });

        it('only accepts requests from the FRITZ!Box', async function () {
            const { hb, port } = stack;
            // the stub's address is 127.0.0.1; ::1 is the same machine but not "the box"
            let res;
            try {
                res = await request(port, '/press/kaffee', { host: '::1', headers: { Authorization: `Bearer ${TOKEN}` } });
            } catch (error) {
                this.skip(); // no IPv6 loopback on this machine
            }
            assert.equal(res.status, 403);
            await hb.waitForLog(/Button request from ::1 rejected: only the FRITZ!Box/);
        });

        it('answers 404 for a URL that has no template', async function () {
            const { hb, port } = stack;
            const res = await request(port, '/press/unbekannt', { headers: { Authorization: `Bearer ${TOKEN}` } });
            assert.equal(res.status, 404);
            await hb.waitForLog(/No button for \/press\/unbekannt yet/);
            // a press type without a template is not passed on either
            const long = await request(port, '/press/kaffee?type=long', { headers: { Authorization: `Bearer ${TOKEN}` } });
            assert.equal(long.status, 404);
            assert.equal((await request(port, '/other')).status, 404);
        });

        it('adds, renames and removes buttons when the templates change', async function () {
            const { stub, hb, base } = stack;
            const rollo = stub.addUrlTemplate({ name: 'Rollo hoch', url: `${base}/rollo`, header: auth });
            await waitFor(async () => (await hb.accessories()).some(a => a.name === 'Rollo hoch'),
                { timeout: 10000, message: 'button Rollo hoch' });

            const before = (await hb.accessory('Kaffee')).aid;
            stub.template(stack.templates.kaffee).name = 'Espresso';
            await hb.waitForLog(/\[Kaffee\] Button renamed to "Espresso"/, 10000);
            const kaffee = await hb.accessories().then(all => all.find(a => a.aid === before));
            const service = kaffee.services.find(s => s.type === typeUuid('StatelessProgrammableSwitch'));
            assert.equal(service.name, 'Espresso');

            stub.removeTemplate(rollo);
            await waitFor(async () => !(await hb.accessories()).some(a => a.name === 'Rollo hoch'),
                { timeout: 10000, message: 'button Rollo hoch to be removed' });
            assert.match(hb.output, /Removing button without a template: Rollo hoch/);
        });

        it('keeps the buttons when the template list cannot be read', async function () {
            const { stub, hb } = stack;
            const mark = hb.logMark();
            stub.addFault(entry => entry.cmd === 'rest:smarthome/overview/templates', 'status:500', 3);
            await hb.waitForLog(/Could not read the FRITZ!Box templates .* keeping existing buttons/, 10000, mark);
            const names = (await hb.accessories()).map(a => a.name);
            assert.ok(names.includes('Licht Wohnzimmer'));
            assert.doesNotMatch(hb.logSince(mark), /Removing button/);
        });

        it('logs in again when the REST API rejects the session', async function () {
            const { stub, hb } = stack;
            const logins = stub.logins.pbkdf2 + stub.logins.md5;
            stub.expireSessions();
            await waitFor(() => stub.countRequests({ cmd: 'rest:smarthome/overview/templates' }) > 0 &&
                stub.logins.pbkdf2 + stub.logins.md5 > logins, { timeout: 10000, message: 'a new login' });
            const sub = await hb.subscribe('Licht Wohnzimmer', 'StatelessProgrammableSwitch', 'ProgrammableSwitchEvent');
            try {
                assert.equal((await stub.applyTemplate(stack.templates.licht)).status, 200);
                await sub.waitForEvents(1);
            } finally {
                sub.close();
            }
        });
    });

    describe('setup', function () {
        it('generates a token, logs how to set up a template, and keeps the token over restarts', async function () {
            const stack = await startButtonStack({ waitFor: [] });
            try {
                const { hb, port } = stack;
                await hb.waitForLog(/Buttons: listening on port \d+/);
                const match = /URL http:\/\/127\.0\.0\.1:(\d+)\/press\/<name> and the header "Authorization: Bearer ([0-9a-f]{32})"/.exec(hb.output);
                assert.ok(match, `no setup hint in the log:\n${hb.output.slice(-2000)}`);
                assert.equal(Number(match[1]), port);
                const token = match[2];
                const stored = JSON.parse(fs.readFileSync(path.join(hb.storagePath, 'fritzbox-smarthome.json'), 'utf8'));
                assert.equal(stored.buttonToken, token);

                // a template set up as the log says works
                const uid = stack.stub.addUrlTemplate({ name: 'Taster', url: `${stack.base}/taster`, header: `Authorization: Bearer ${token}` });
                await waitFor(async () => (await hb.accessories()).some(a => a.name === 'Taster'), { timeout: 10000, message: 'button Taster' });

                await hb.stop();
                const restarted = new Homebridge(hb.platformConfig, { storagePath: hb.storagePath, mac: hb.mac });
                restarted.port = hb.port;
                await restarted.start({ waitForAccessories: ['Taster'] });
                try {
                    await restarted.waitForLog(/Buttons: listening on port/);
                    assert.match(restarted.output, new RegExp(`Bearer ${token}`));
                    const sub = await restarted.subscribe('Taster', 'StatelessProgrammableSwitch', 'ProgrammableSwitchEvent');
                    assert.equal((await stack.stub.applyTemplate(uid)).status, 200);
                    await sub.waitForEvents(1);
                    sub.close();
                } finally {
                    await restarted.stop();
                }
            } finally {
                await stopButtonStack(stack);
            }
        });

        it('explains that buttons need FRITZ!OS 8 when the box has no REST API', async function () {
            const stack = await startButtonStack({
                stubOptions: { restApi: false }, buttons: { token: TOKEN }, waitFor: ['Heizung Büro']
            });
            try {
                await stack.hb.waitForLog(/Buttons need FRITZ!OS 8 or later/);
                // the rest of the plugin is unaffected
                assert.equal(await stack.hb.value('Heizung Büro', 'Thermostat', 'CurrentTemperature'), 20);
                assert.equal((stack.hb.output.match(/Buttons need FRITZ!OS 8/g) || []).length, 1, 'warned more than once');
            } finally {
                await stopButtonStack(stack);
            }
        });

        it('reports a port that is already in use and keeps running', async function () {
            const blocker = http.createServer(() => {});
            const port = await freePort();
            await new Promise(resolve => blocker.listen(port, resolve));
            const stub = await new FritzBoxStub().start();
            const hb = new Homebridge(platformConfig(stub, { buttons: { enabled: true, port, token: TOKEN } }));
            try {
                await hb.start({ waitForAccessories: ['Heizung Büro'] });
                await hb.waitForLog(new RegExp(`Buttons are not available: port ${port} is already in use`));
            } finally {
                await hb.dispose();
                await stub.stop();
                await new Promise(resolve => blocker.close(resolve));
            }
        });

        it('hides buttons set to display: false, by template name or by URL', async function () {
            const header = `Authorization: Bearer ${TOKEN}`;
            const stack = await startButtonStack({
                buttons: { token: TOKEN },
                setup: (stub, base) => ({
                    licht: stub.addUrlTemplate({ name: 'Licht Wohnzimmer', url: `${base}/licht`, header }),
                    kaffee: stub.addUrlTemplate({ name: 'Kaffee', url: `${base}/kaffee`, header }),
                    rollo: stub.addUrlTemplate({ name: 'Rollo', url: `${base}/rollo`, header })
                })
            });
            try {
                const { stub, hb, templates } = stack;
                // first all three are buttons
                await waitFor(async () => (await hb.accessories()).filter(a => ['Kaffee', 'Rollo'].includes(a.name)).length === 2,
                    { timeout: 10000, message: 'buttons Kaffee and Rollo' });
                await hb.stop();

                const devices = { ...hb.platformConfig.devices, Kaffee: { display: false }, 'press/rollo': { display: false } };
                const restarted = new Homebridge({ ...hb.platformConfig, devices }, { storagePath: hb.storagePath, mac: hb.mac });
                restarted.port = hb.port;
                await restarted.start({ waitForAccessories: ['Licht Wohnzimmer'] });
                try {
                    await waitFor(async () => {
                        const names = (await restarted.accessories()).map(a => a.name);
                        return !names.includes('Kaffee') && !names.includes('Rollo');
                    }, { timeout: 10000, message: 'hidden buttons to be removed' });
                    // a press on a hidden button is accepted and ignored, without warnings
                    const mark = restarted.logMark();
                    assert.deepEqual(await stub.applyTemplate(templates.kaffee), { status: 200, body: 'ignored' });
                    assert.equal((await stub.applyTemplate(templates.licht)).status, 200);
                    await restarted.waitForLog(/\[Licht Wohnzimmer\] pressed/, 5000, mark);
                    assert.doesNotMatch(restarted.logSince(mark), /No button for|Kaffee\] pressed/);
                } finally {
                    await restarted.stop();
                }
            } finally {
                await stopButtonStack(stack);
            }
        });

        it('removes cached buttons when buttons are switched off', async function () {
            const stack = await startButtonStack({
                buttons: { token: TOKEN },
                setup: (stub, base) => ({ licht: stub.addUrlTemplate({ name: 'Licht Wohnzimmer', url: `${base}/licht`, header: `Authorization: Bearer ${TOKEN}` }) })
            });
            try {
                const { hb } = stack;
                await hb.stop();
                const config = { ...hb.platformConfig, buttons: { enabled: false } };
                const restarted = new Homebridge(config, { storagePath: hb.storagePath, mac: hb.mac });
                restarted.port = hb.port;
                await restarted.start({ waitForAccessories: ['Heizung Büro'] });
                try {
                    await waitFor(async () => !(await restarted.accessories()).some(a => a.name === 'Licht Wohnzimmer'),
                        { timeout: 10000, message: 'cached button to be removed' });
                    assert.doesNotMatch(restarted.output, /Buttons: listening/);
                } finally {
                    await restarted.stop();
                }
            } finally {
                await stopButtonStack(stack);
            }
        });
    });
});
