'use strict';

const assert = require('node:assert/strict');
const { FritzApi, LoginError, hkrTemperature } = require('../../lib/fritz-api');
const { FritzBoxStub } = require('../e2e/fritzbox-stub');
const { AIN } = require('../e2e/fixtures');
const { Fritzbox: TR064 } = require('../../lib/tr064');

describe('FritzApi', function () {
    this.timeout(10000);
    let stub;
    let api;

    beforeEach(async function () {
        stub = await new FritzBoxStub().start();
        api = new FritzApi({ url: stub.url, username: stub.username, password: stub.password, timeout: 1000 });
    });

    afterEach(async function () {
        await stub.stop();
    });

    describe('login', function () {
        it('uses PBKDF2 when the box offers it', async function () {
            await api.login();
            assert.equal(stub.logins.pbkdf2, 1);
            assert.equal(stub.logins.md5, 0);
        });

        it('computes the documented MD5 response', function () {
            // example from AVM's "Session-ID" technical note
            assert.equal(FritzApi.md5Response('1234567z', 'äbc'), '1234567z-9e224a41eeefa284df7bb0f26c2913e2');
        });

        it('rejects wrong credentials with a LoginError', async function () {
            const bad = new FritzApi({ url: stub.url, username: stub.username, password: 'nope' });
            await assert.rejects(bad.login(), LoginError);
        });

        it('logs in only once for concurrent requests', async function () {
            await Promise.all([api.getDeviceList(), api.getDeviceList(), api.getSwitchState(AIN.siebtraeger)]);
            assert.equal(stub.logins.pbkdf2, 1);
        });

        it('logs in again once when the session expires', async function () {
            await api.getDeviceList();
            stub.expireSessions();
            const list = await api.getDeviceList();
            assert.ok(list.length > 0);
            assert.equal(stub.logins.pbkdf2, 2);
        });
    });

    describe('device list', function () {
        it('normalises a FRITZ!OS 8.51 device list', async function () {
            const devices = await api.getDeviceList();
            const byAin = Object.fromEntries(devices.map(d => [d.ain, d]));

            const thermo = byAin[AIN.buero.replace(' ', '')];
            assert.equal(thermo.name, 'Heizung Büro');
            assert.equal(thermo.present, true);
            assert.equal(thermo.battery, 40);
            assert.equal(thermo.temperature.celsius, 20);
            assert.equal(thermo.hkr.tsoll, 21);
            assert.equal(thermo.hkr.komfort, 21);
            assert.equal(thermo.hkr.windowopenactive, false);
            assert.equal(thermo.features.hasThermostat, true);

            const taster = byAin[AIN.taster.replace(' ', '')];
            assert.equal(taster.humidity.relHumidity, 64);
            assert.equal(taster.features.hasThermostat, false);
            assert.equal(taster.features.hasBattery, true);

            const outlet = byAin[AIN.siebtraeger.replace(' ', '')];
            assert.deepEqual(outlet.powermeter, { power: 0, energy: 33903, voltage: 231.718 });
            assert.equal(outlet.switch.state, false);

            const buttons = byAin[AIN.dect440.replace(' ', '')].button;
            assert.equal(buttons.length, 4);
            assert.equal(buttons[0].lastpressedtimestamp, null);
        });

        it('does not mistake HAN-FUN devices for thermostats', async function () {
            const devices = await api.getDeviceList();
            for (const ain of [AIN.fenster, AIN.bulb, AIN.blind]) {
                const d = devices.find(x => x.ain === ain.replace(' ', ''));
                assert.equal(d.features.hasThermostat, false, d.name);
            }
        });

        it('fails on an answer that is not a device list', async function () {
            stub.addFault({ cmd: 'getdevicelistinfos' }, 'garbage', 1);
            await assert.rejects(api.getDeviceList(), /device list/i);
            stub.addFault({ cmd: 'getdevicelistinfos' }, 'empty', 1);
            await assert.rejects(api.getDeviceList(), /device list/i);
        });

        it('decodes hkr temperatures', function () {
            assert.equal(hkrTemperature('42'), 21);
            assert.equal(hkrTemperature('253'), 'off');
            assert.equal(hkrTemperature('254'), 'on');
            assert.equal(hkrTemperature(''), null);
        });
    });

    describe('commands', function () {
        it('switches an outlet and reports unreachable outlets as null', async function () {
            assert.equal(await api.setSwitchOn(AIN.siebtraeger), true);
            assert.equal(await api.getSwitchState(AIN.siebtraeger), true);
            stub.device(AIN.siebtraeger).present = 0;
            assert.equal(await api.getSwitchState(AIN.siebtraeger), null);
            await assert.rejects(api.setSwitchOff(AIN.siebtraeger));
        });

        it('sets thermostat targets in 0.5 °C steps and clamps them', async function () {
            await api.setTempTarget(AIN.bad, 21.3);
            assert.equal(stub.device(AIN.bad).hkr.tsoll, 43);
            await api.setTempTarget(AIN.bad, 35);
            assert.equal(stub.device(AIN.bad).hkr.tsoll, 56);
            await api.setTempTarget(AIN.bad, 'off');
            assert.equal(stub.device(AIN.bad).hkr.tsoll, 253);
        });

        it('reports a command that does not apply as an error, not as an expired session', async function () {
            await assert.rejects(api.getTempTarget(AIN.taster), /HTTP 500/);
            assert.equal(stub.logins.pbkdf2, 1);
        });

        it('treats an empty answer as unknown, not as an expired session', async function () {
            stub.addFault({ cmd: 'getswitchstate' }, 'empty', 1);
            assert.equal(await api.getSwitchState(AIN.siebtraeger), null);
            assert.equal(stub.logins.pbkdf2, 1);
        });

        it('times out instead of hanging', async function () {
            stub.addFault({ cmd: 'getdevicelistinfos' }, 'hang', 1);
            await assert.rejects(api.getDeviceList(), /timeout/i);
            assert.ok((await api.getDeviceList()).length > 0);
        });
    });

    describe('REST API', function () {
        it('reads "URL aufrufen" templates with their request and skips other templates', async function () {
            stub.addOtherTemplate('Heizplan');
            stub.addUrlTemplate({ name: 'Licht', url: 'http://pi:8582/press/licht', header: 'Authorization: Bearer x' });
            const templates = await api.getHttpTemplates();
            assert.equal(templates.length, 1);
            assert.deepEqual({ ...templates[0], uid: undefined }, {
                uid: undefined, name: 'Licht', url: 'http://pi:8582/press/licht', method: 'GET',
                header: 'Authorization: Bearer x', body: ''
            });
        });

        it('logs in again when the REST API rejects the session (HTTP 400, code 3001)', async function () {
            await api.getHttpTemplates();
            stub.expireSessions();
            await api.getHttpTemplates();
            assert.equal(stub.logins.pbkdf2, 2);
        });

        it('reports a box without the REST API as HTTP 404', async function () {
            stub.restApi = false;
            await assert.rejects(api.getHttpTemplates(), error => error.status === 404);
        });
    });

    describe('TR-064', function () {
        it('authenticates with Digest and toggles the guest WLAN', async function () {
            const client = new TR064({ host: '127.0.0.1', port: stub.tr64Port, ssl: false, user: stub.username, password: stub.password });
            await client.initTR064Device();
            const guest = client.services['urn:dslforum-org:service:WLANConfiguration:3'];
            await guest.actions.SetEnable({ NewEnable: '1' });
            assert.equal(stub.guestWlan.enabled, true);
            assert.equal((await guest.actions.GetInfo()).NewEnable, '1');
        });

        it('gives up after one retry with wrong credentials', async function () {
            const client = new TR064({ host: '127.0.0.1', port: stub.tr64Port, ssl: false, user: stub.username, password: 'wrong' });
            await client.initTR064Device();
            stub.resetRequests();
            await assert.rejects(client.services['urn:dslforum-org:service:WLANConfiguration:3'].actions.GetInfo(), /authentication failed/);
            assert.equal(stub.requests.length, 2);
        });
    });
});
