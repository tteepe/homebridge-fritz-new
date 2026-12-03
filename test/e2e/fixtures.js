'use strict';

/**
 * Device fixtures for the FRITZ!Box stub.
 *
 * The first four devices mirror a real FRITZ!OS 8.51 device list (structure,
 * function bitmasks and value encodings are copied from a live box). The rest
 * cover device classes the plugin knows about but that were not available on
 * that box: a contact sensor, a FRITZ!DECT 440 with four buttons, and two
 * device types the plugin does not support (bulb, blind), which must be ignored.
 *
 * Value encodings follow the AHA HTTP interface:
 *   temperature.celsius  0.1 °C
 *   hkr.tist / tsoll     0.5 °C steps (16..56), 253 = off, 254 = on
 *   powermeter.power     mW, energy Wh, voltage mV
 */

function thermostat({ ain, id, name, battery = 50, celsius = 200, tsoll = 42 }) {
    return {
        $: { identifier: ain, id, functionbitmask: 320, fwversion: '05.34', manufacturer: 'AVM', productname: 'FRITZ!Smart Thermo 301' },
        present: 1,
        txbusy: 0,
        name,
        battery,
        batterylow: 0,
        temperature: { celsius, offset: 0 },
        hkr: {
            tist: Math.round(celsius / 5), tsoll, absenk: 32, komfort: 42,
            lock: 0, devicelock: 0, errorcode: 0,
            windowopenactiv: 0, windowopenactiveendtime: 0,
            boostactive: 0, boostactiveendtime: 0,
            batterylow: 0, battery,
            nextchange: { endperiod: 1796333400, tchange: 42 },
            summeractive: 0, holidayactive: 0,
            adaptiveHeatingActive: 0, adaptiveHeatingRunning: 0
        }
    };
}

function smartControl440({ ain, id, name, celsius = 170, humidity = 64, battery = 100 }) {
    return {
        $: { identifier: ain, id, functionbitmask: 3146016, fwversion: '05.45', manufacturer: 'AVM', productname: 'FRITZ!Smart Control 440' },
        present: 1,
        txbusy: 0,
        name,
        battery,
        batterylow: 0,
        temperature: { celsius, offset: 0 },
        humidity: { rel_humidity: humidity }
    };
}

function energy200({ ain, id, name, state = 0, power = 0, energy = 33903, voltage = 231718, celsius = 190 }) {
    return {
        $: { identifier: ain, id, functionbitmask: 35712, fwversion: '04.32', manufacturer: 'AVM', productname: 'FRITZ!Smart Energy 200' },
        present: 1,
        txbusy: 0,
        name,
        switch: { state, mode: 'auto', lock: 0, devicelock: 0 },
        simpleonoff: { state },
        powermeter: { voltage, power, energy },
        temperature: { celsius, offset: 0 }
    };
}

function contactSensor({ ain, id, name, state = 0, battery = 80 }) {
    return {
        $: { identifier: ain, id, functionbitmask: 8208, fwversion: '04.27', manufacturer: 'AVM', productname: 'FRITZ!DECT 350' },
        present: 1,
        txbusy: 0,
        name,
        battery,
        batterylow: 0,
        alert: { state, lastalertchgtimestamp: 1700000000 }
    };
}

function dect440Buttons({ ain, id, name }) {
    const button = (n, label) => ({
        $: { identifier: `${ain}-${n}`, id: 5000 + id * 10 + n },
        name: `${name}: ${label}`,
        lastpressedtimestamp: ''
    });
    return {
        $: { identifier: ain, id, functionbitmask: 1048864, fwversion: '05.21', manufacturer: 'AVM', productname: 'FRITZ!DECT 440' },
        present: 1,
        txbusy: 0,
        name,
        battery: 90,
        batterylow: 0,
        temperature: { celsius: 210, offset: 0 },
        button: [button(1, 'Oben rechts'), button(3, 'Unten rechts'), button(5, 'Unten links'), button(7, 'Oben links')]
    };
}

function bulb({ ain, id, name }) {
    return {
        $: { identifier: ain, id, functionbitmask: 237572, fwversion: '34.10.16.16.015', manufacturer: 'AVM', productname: 'FRITZ!DECT 500' },
        present: 1,
        txbusy: 0,
        name,
        simpleonoff: { state: 1 },
        levelcontrol: { level: 255, levelpercentage: 100 },
        colorcontrol: { $: { supported_modes: 5, current_mode: 1 }, hue: 0, saturation: 0, temperature: 2700 }
    };
}

function blind({ ain, id, name }) {
    return {
        $: { identifier: ain, id, functionbitmask: 335888, fwversion: '0.0', manufacturer: '0x0feb', productname: 'HAN-FUN' },
        present: 1,
        txbusy: 0,
        name,
        blind: { endpositionsset: 1, mode: 'manuell' },
        levelcontrol: { level: 0, levelpercentage: 0 }
    };
}

// AINs as the box reports them (with the space). The plugin strips spaces.
const AIN = {
    buero: '09995 0000101',
    bad: '09995 0000102',
    taster: '13979 0000103',
    siebtraeger: '11630 0000104',
    fenster: '12345 0000001',
    dect440: '09995 0123456',
    bulb: '12701 0000002',
    blind: '14080 0000003'
};

function defaultDevices() {
    return [
        thermostat({ ain: AIN.buero, id: 16, name: 'Heizung Büro', battery: 40, celsius: 200, tsoll: 42 }),
        thermostat({ ain: AIN.bad, id: 17, name: 'Heizung Bad', battery: 50, celsius: 185, tsoll: 32 }),
        smartControl440({ ain: AIN.taster, id: 19, name: 'Taster Schlafzimmer', celsius: 170, humidity: 64 }),
        energy200({ ain: AIN.siebtraeger, id: 22, name: 'Siebträger' }),
        contactSensor({ ain: AIN.fenster, id: 30, name: 'Fenster Küche' }),
        dect440Buttons({ ain: AIN.dect440, id: 31, name: 'Schalter Flur' }),
        bulb({ ain: AIN.bulb, id: 32, name: 'Lampe Wohnzimmer' }),
        blind({ ain: AIN.blind, id: 33, name: 'Rollladen' })
    ];
}

module.exports = { AIN, defaultDevices, thermostat, smartControl440, energy200, contactSensor, dect440Buttons, bulb, blind };
