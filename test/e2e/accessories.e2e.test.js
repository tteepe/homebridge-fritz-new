'use strict';

/**
 * End-to-end: a real Homebridge process loads the plugin, which talks to the
 * FRITZ!Box stub. Assertions are made through HAP, i.e. what the Home app sees.
 */

const assert = require('node:assert/strict');
const { AIN } = require('./fixtures');
const { HAP_STATUS, typeUuid, sleep } = require('./homebridge-harness');
const { startStack, stopStack, EXPECTED_ACCESSORIES } = require('./setup');

describe('accessories (e2e)', function () {
    this.timeout(60000);
    let stack;
    let hb;
    let stub;

    before(async function () {
        stack = await startStack();
        ({ hb, stub } = stack);
    });

    after(async function () {
        await stopStack(stack);
    });

    afterEach(function () {
        stub.clearFaults();
        if (this.currentTest.state === 'failed' && process.env.E2E_DUMP_LOG) {
            console.log(hb.output.slice(-6000));
        }
    });

    const services = acc => acc.services.map(s => s.type);

    describe('discovery', function () {
        it('publishes exactly one accessory per supported device', async function () {
            const names = (await hb.accessories()).map(a => a.name);
            for (const name of EXPECTED_ACCESSORIES) {
                assert.ok(names.includes(name), `missing ${name}`);
            }
            // one accessory per name - no duplicates
            assert.equal(new Set(names).size, names.length, `duplicate accessories: ${names.join(', ')}`);
        });

        it('does not turn unsupported devices (bulb, blind) into thermostats', async function () {
            const names = (await hb.accessories()).map(a => a.name);
            assert.ok(!names.includes('Lampe Wohnzimmer'), 'bulb must not be published');
            assert.ok(!names.includes('Rollladen'), 'blind must not be published');
        });

        it('exposes a contact sensor only as contact sensor, not as thermostat', async function () {
            const accs = (await hb.accessories()).filter(a => a.name === 'Fenster Küche');
            assert.equal(accs.length, 1);
            assert.ok(services(accs[0]).includes(typeUuid('ContactSensor')));
            assert.ok(!services(accs[0]).includes(typeUuid('Thermostat')));
        });

        it('fills AccessoryInformation from the device list', async function () {
            const acc = await hb.accessory('Heizung Büro');
            const info = acc.services.find(s => s.type === typeUuid('AccessoryInformation'));
            const get = t => info.characteristics.find(c => c.type === typeUuid(t)).value;
            assert.equal(get('Manufacturer'), 'AVM');
            assert.equal(get('Model'), 'FRITZ!Smart Thermo 301');
            assert.equal(get('SerialNumber'), AIN.buero.replace(' ', ''));
            assert.equal(get('FirmwareRevision'), '05.34');
        });
    });

    describe('FRITZ!Smart Thermo 301', function () {
        it('reports current and target temperature', async function () {
            assert.equal(await hb.value('Heizung Büro', 'Thermostat', 'CurrentTemperature'), 20);
            assert.equal(await hb.value('Heizung Büro', 'Thermostat', 'TargetTemperature'), 21);
            assert.equal(await hb.value('Heizung Bad', 'Thermostat', 'CurrentTemperature'), 18.5);
            assert.equal(await hb.value('Heizung Bad', 'Thermostat', 'TargetTemperature'), 16);
        });

        it('reports heating state', async function () {
            assert.equal(await hb.value('Heizung Büro', 'Thermostat', 'TargetHeatingCoolingState'), 1);
            // 20 °C measured, 21 °C wanted -> heating
            assert.equal(await hb.value('Heizung Büro', 'Thermostat', 'CurrentHeatingCoolingState'), 1);
            // 18.5 °C measured, 16 °C wanted -> idle
            assert.equal(await hb.value('Heizung Bad', 'Thermostat', 'CurrentHeatingCoolingState'), 0);
        });

        it('reports the battery', async function () {
            assert.equal(await hb.value('Heizung Büro', 'Battery', 'BatteryLevel'), 40);
            assert.equal(await hb.value('Heizung Büro', 'Battery', 'StatusLowBattery'), 0);
        });

        it('sets the target temperature on the box', async function () {
            assert.equal(await hb.write('Heizung Büro', 'Thermostat', 'TargetTemperature', 22.5), 0);
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'TargetTemperature', 22.5);
            assert.equal(stub.device(AIN.buero).hkr.tsoll, 45);
        });

        it('turns off and back on to the last target temperature set on the box', async function () {
            stub.device(AIN.bad).hkr.tsoll = 46; // someone set 23 °C in the FRITZ!Box UI
            await hb.waitForValue('Heizung Bad', 'Thermostat', 'TargetTemperature', 23);

            assert.equal(await hb.write('Heizung Bad', 'Thermostat', 'TargetHeatingCoolingState', 0), 0);
            await hb.waitForValue('Heizung Bad', 'Thermostat', 'TargetHeatingCoolingState', 0);
            assert.equal(stub.device(AIN.bad).hkr.tsoll, 253);

            assert.equal(await hb.write('Heizung Bad', 'Thermostat', 'TargetHeatingCoolingState', 1), 0);
            await hb.waitForValue('Heizung Bad', 'Thermostat', 'TargetHeatingCoolingState', 1);
            assert.equal(stub.device(AIN.bad).hkr.tsoll, 46, 'should restore 23 °C, not a default');
        });

        it('follows changes made on the box', async function () {
            stub.device(AIN.buero).temperature.celsius = 215;
            stub.device(AIN.buero).hkr.tsoll = 40;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentTemperature', 21.5);
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'TargetTemperature', 20);
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentHeatingCoolingState', 0);
        });

        it('shows a thermostat switched off on the box as off', async function () {
            stub.device(AIN.buero).hkr.tsoll = 253;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'TargetHeatingCoolingState', 0);
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentHeatingCoolingState', 0);
            stub.device(AIN.buero).hkr.tsoll = 42;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'TargetHeatingCoolingState', 1);
        });

        it('stops heating while a window is open', async function () {
            stub.device(AIN.buero).hkr.tsoll = 50;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentHeatingCoolingState', 1);
            stub.device(AIN.buero).hkr.windowopenactiv = 1;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentHeatingCoolingState', 0);
            stub.device(AIN.buero).hkr.windowopenactiv = 0;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'CurrentHeatingCoolingState', 1);
        });

        it('flags a box-reported error as StatusFault', async function () {
            stub.device(AIN.buero).hkr.errorcode = 4;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'StatusFault', 1);
            stub.device(AIN.buero).hkr.errorcode = 0;
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'StatusFault', 0);
        });

        it('reports a low battery', async function () {
            stub.device(AIN.bad).battery = 10;
            stub.device(AIN.bad).batterylow = 1;
            await hb.waitForValue('Heizung Bad', 'Battery', 'BatteryLevel', 10);
            await hb.waitForValue('Heizung Bad', 'Battery', 'StatusLowBattery', 1);
            stub.device(AIN.bad).battery = 50;
            stub.device(AIN.bad).batterylow = 0;
            await hb.waitForValue('Heizung Bad', 'Battery', 'StatusLowBattery', 0);
        });

        it('shows "No Response" while the thermostat is unreachable and recovers', async function () {
            stub.device(AIN.bad).present = 0;
            await hb.waitForStatus('Heizung Bad', 'Thermostat', 'CurrentTemperature', HAP_STATUS.SERVICE_COMMUNICATION_FAILURE);
            assert.equal((await hb.read('Heizung Bad', 'Thermostat', 'TargetTemperature')).status, HAP_STATUS.SERVICE_COMMUNICATION_FAILURE);

            stub.device(AIN.bad).present = 1;
            stub.device(AIN.bad).temperature.celsius = 190;
            await hb.waitForValue('Heizung Bad', 'Thermostat', 'CurrentTemperature', 19);
        });

        it('rejects writes it cannot deliver instead of pretending success', async function () {
            const before = stub.device(AIN.buero).hkr.tsoll;
            stub.addFault({ cmd: 'sethkrtsoll' }, 'status:500');
            const status = await hb.write('Heizung Büro', 'Thermostat', 'TargetTemperature', 25);
            assert.notEqual(status, 0, 'HomeKit should be told the write failed');
            stub.clearFaults();
            assert.equal(stub.device(AIN.buero).hkr.tsoll, before);
            await hb.waitForValue('Heizung Büro', 'Thermostat', 'TargetTemperature', before / 2);
        });
    });

    describe('FRITZ!Smart Control 440 (temperature, humidity, battery)', function () {
        it('reports temperature and humidity', async function () {
            assert.equal(await hb.value('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature'), 17);
            assert.equal(await hb.value('Taster Schlafzimmer', 'HumiditySensor', 'CurrentRelativeHumidity'), 64);
        });

        it('reports the battery', async function () {
            assert.equal(await hb.value('Taster Schlafzimmer', 'Battery', 'BatteryLevel'), 100);
        });

        it('follows changes made on the box', async function () {
            stub.device(AIN.taster).temperature.celsius = 182;
            stub.device(AIN.taster).humidity.rel_humidity = 58;
            await hb.waitForValue('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', 18.2);
            await hb.waitForValue('Taster Schlafzimmer', 'HumiditySensor', 'CurrentRelativeHumidity', 58);
        });

        it('shows "No Response" while unreachable', async function () {
            stub.device(AIN.taster).present = 0;
            await hb.waitForStatus('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', HAP_STATUS.SERVICE_COMMUNICATION_FAILURE);
            stub.device(AIN.taster).present = 1;
            await hb.waitForValue('Taster Schlafzimmer', 'TemperatureSensor', 'CurrentTemperature', 18.2);
        });
    });

    describe('FRITZ!Smart Energy 200 (outlet)', function () {
        it('reports switch state, power, energy, voltage and temperature', async function () {
            assert.equal(await hb.value('Siebträger', 'Outlet', 'On'), false);
            assert.equal(await hb.value('Siebträger', 'Outlet', 'EvePower'), 0);
            assert.equal(await hb.value('Siebträger', 'Outlet', 'EveEnergy'), 33.903);
            assert.equal(await hb.value('Siebträger', 'Outlet', 'EveVoltage'), 231.7);
            assert.equal(await hb.value('Siebträger', 'TemperatureSensor', 'CurrentTemperature'), 19);
        });

        it('switches on and off', async function () {
            assert.equal(await hb.write('Siebträger', 'Outlet', 'On', true), 0);
            await hb.waitForValue('Siebträger', 'Outlet', 'On', true);
            assert.equal(stub.device(AIN.siebtraeger).switch.state, 1);

            assert.equal(await hb.write('Siebträger', 'Outlet', 'On', false), 0);
            await hb.waitForValue('Siebträger', 'Outlet', 'On', false);
            assert.equal(stub.device(AIN.siebtraeger).switch.state, 0);
        });

        it('follows changes made on the box', async function () {
            const dev = stub.device(AIN.siebtraeger);
            dev.switch.state = 1;
            dev.powermeter.power = 1234567; // 1234.567 W
            dev.powermeter.energy = 34000;
            dev.powermeter.voltage = 229000;
            await hb.waitForValue('Siebträger', 'Outlet', 'On', true);
            await hb.waitForValue('Siebträger', 'Outlet', 'OutletInUse', true);
            await hb.waitForValue('Siebträger', 'Outlet', 'EvePower', v => Math.abs(v - 1234.6) < 0.1);
            await hb.waitForValue('Siebträger', 'Outlet', 'EveEnergy', 34);
            await hb.waitForValue('Siebträger', 'Outlet', 'EveVoltage', 229);
            dev.switch.state = 0;
            dev.powermeter.power = 0;
            await hb.waitForValue('Siebträger', 'Outlet', 'On', false);
            await hb.waitForValue('Siebträger', 'Outlet', 'OutletInUse', false);
        });

        it('shows "No Response" while unreachable and refuses to switch', async function () {
            stub.device(AIN.siebtraeger).present = 0;
            await hb.waitForStatus('Siebträger', 'Outlet', 'On', HAP_STATUS.SERVICE_COMMUNICATION_FAILURE);
            assert.notEqual(await hb.write('Siebträger', 'Outlet', 'On', true), 0);
            assert.equal(stub.device(AIN.siebtraeger).switch.state, 0);

            stub.device(AIN.siebtraeger).present = 1;
            await hb.waitForValue('Siebträger', 'Outlet', 'On', false);
        });
    });

    describe('FRITZ!DECT 350 (contact sensor)', function () {
        it('follows the alert state', async function () {
            assert.equal(await hb.value('Fenster Küche', 'ContactSensor', 'ContactSensorState'), 0);
            stub.device(AIN.fenster).alert.state = 1;
            await hb.waitForValue('Fenster Küche', 'ContactSensor', 'ContactSensorState', 1);
            stub.device(AIN.fenster).alert.state = 0;
            await hb.waitForValue('Fenster Küche', 'ContactSensor', 'ContactSensorState', 0);
        });

        it('reports the battery', async function () {
            assert.equal(await hb.value('Fenster Küche', 'Battery', 'BatteryLevel'), 80);
        });
    });

    describe('FRITZ!DECT 440 (buttons)', function () {
        it('exposes the four buttons as programmable switches on one accessory', async function () {
            const acc = await hb.accessory('Schalter Flur');
            const buttons = acc.services.filter(s => s.type === typeUuid('StatelessProgrammableSwitch'));
            assert.equal(buttons.length, 4);
            assert.ok(!services(acc).includes(typeUuid('Switch')), 'buttons are not switches');
            assert.ok(services(acc).includes(typeUuid('TemperatureSensor')));
            const names = (await hb.accessories()).map(a => a.name);
            assert.ok(!names.some(n => n.startsWith('Schalter Flur:')), 'no separate accessory per button');
        });

        it('fires a single press when the box reports a new press', async function () {
            const mark = hb.logMark();
            stub.device(AIN.dect440).button[2].lastpressedtimestamp = Math.floor(Date.now() / 1000);
            await hb.waitForLog(/Schalter Flur: Unten links.*pressed/i, 8000, mark);
            // the same timestamp must not fire again
            await sleep(2500);
            const presses = hb.logSince(mark).match(/Schalter Flur: Unten links.*pressed/gi) || [];
            assert.equal(presses.length, 1);
        });
    });

    describe('guest WLAN (TR-064)', function () {
        it('reads and switches the guest WLAN', async function () {
            await hb.waitForValue('Guest WLAN', 'Switch', 'On', false);
            assert.equal(await hb.write('Guest WLAN', 'Switch', 'On', true), 0);
            await hb.waitForValue('Guest WLAN', 'Switch', 'On', true);
            assert.equal(stub.guestWlan.enabled, true);

            stub.guestWlan.enabled = false; // switched off in the FRITZ!Box UI
            await hb.waitForValue('Guest WLAN', 'Switch', 'On', false, 8000);
        });
    });

    describe('load on the box', function () {
        it('polls with the device list instead of one request per device and value', async function () {
            await sleep(1500);
            stub.resetRequests();
            await sleep(5000);
            const perDevice = ['gettemperature', 'gethkrtsoll', 'getdeviceinfos', 'getswitchpower', 'getswitchenergy']
                .map(cmd => [cmd, stub.countRequests({ cmd })]).filter(([, n]) => n > 0);
            assert.deepEqual(perDevice, [], `unexpected per-device polling: ${JSON.stringify(perDevice)}`);
            const lists = stub.countRequests({ cmd: 'getdevicelistinfos' });
            assert.ok(lists >= 3 && lists <= 8, `expected ~1 device list per second, got ${lists}`);
            assert.equal(stub.countRequests({ path: '/login_sid.lua' }), 0, 'no logins while the session is valid');
        });
    });
});
