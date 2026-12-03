'use strict';

const { FritzBoxStub } = require('./fritzbox-stub');
const { Homebridge } = require('./homebridge-harness');

/**
 * Platform config pointing at the stub, with short intervals so that changes
 * on the "box" show up in HomeKit within a second or two.
 */
function platformConfig(stub, overrides = {}) {
    const { devices = {}, polling = {}, ...rest } = overrides;
    return {
        platform: 'FRITZ!Box',
        name: 'FRITZ!Box',
        username: stub.username,
        password: stub.password,
        url: stub.url,
        interval: 2,
        timeout: 2000,
        polling: { discovery: 2000, switchStates: 1000, sensorData: 1000, batteryStatus: 2000, ...polling },
        devices: { wifi: { tr64Port: stub.tr64Port, tr64Ssl: false }, ...devices },
        ...rest
    };
}

/** Accessories the default fixture set must produce. */
const EXPECTED_ACCESSORIES = [
    'Heizung Büro', 'Heizung Bad', 'Taster Schlafzimmer', 'Siebträger', 'Fenster Küche',
    'Schalter Flur', 'Guest WLAN'
];

async function startStack({ stubOptions, config, waitFor = EXPECTED_ACCESSORIES } = {}) {
    const stub = await new FritzBoxStub(stubOptions).start();
    const hb = new Homebridge(platformConfig(stub, config));
    try {
        await hb.start({ waitForAccessories: waitFor });
    } catch (error) {
        await hb.dispose();
        await stub.stop();
        throw error;
    }
    return { stub, hb };
}

async function stopStack({ stub, hb } = {}) {
    if (hb) await hb.dispose();
    if (stub) await stub.stop();
}

module.exports = { platformConfig, startStack, stopStack, EXPECTED_ACCESSORIES };
