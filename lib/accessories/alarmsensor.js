/**
 * Contact / alarm sensor (FRITZ!DECT 350 window contact, HAN-FUN door/window
 * and alarm sensors)
 *
 * HomeKit model:
 *   ContactSensor  ContactSensorState from the device's alert state
 *                  ("invert": true in the device config swaps open/closed)
 *   Battery        when the device reports one
 *
 * @license MIT
 */

'use strict';

let Service, Characteristic, FritzAccessory;

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    FritzAccessory = require('../accessory')(homebridge);

    class FritzAlarmSensorAccessory extends FritzAccessory {
        constructor(platform, accessory) {
            super(platform, accessory);
            this.state = Characteristic.ContactSensorState.CONTACT_DETECTED;

            const contact = this.ensureService(Service.ContactSensor, this.name);
            contact.getCharacteristic(Characteristic.ContactSensorState)
                .onGet(this.cached(() => this.state));
            this.services.ContactSensor = contact;

            this.reconcileBattery(this.device.identifier ? this.device : { features: accessory.context.features || {} });
            if (this.device.identifier) this.update(this.device);
        }

        reachabilityCharacteristics() {
            return [this.services.ContactSensor.getCharacteristic(Characteristic.ContactSensorState)];
        }

        update(device) {
            if (!device) return;
            this.device = device;
            this.reconcileBattery(device);
            this.updateInformation(device);
            this.updateBattery(device);
            this.updateReachability(device);
            if (this.offline || !device.alert) return;

            let open = device.alert.state;
            if (this.platform.deviceConfig(`${this.ain}.invert`, false)) open = !open;
            const state = open
                ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
                : Characteristic.ContactSensorState.CONTACT_DETECTED;
            if (state !== this.state && this.stateKnown) {
                this.log.info(`[${this.name}] ${open ? 'opened' : 'closed'}`);
            }
            this.stateKnown = true;
            this.state = state;
            this.services.ContactSensor.updateCharacteristic(Characteristic.ContactSensorState, state);
        }
    }

    return FritzAlarmSensorAccessory;
};
