/**
 * FritzAccessory - base class for all accessories of this platform
 *
 * Accessories do not poll the box themselves. The platform fetches the device
 * list once per polling interval and hands each accessory its device via
 * update(device). Accessories keep the last values, answer HomeKit reads from
 * them, and push changes with updateValue().
 *
 * @license MIT
 */

'use strict';

let Service, Characteristic, HapStatusError, HAPStatus;

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    HapStatusError = homebridge.hap.HapStatusError;
    HAPStatus = homebridge.hap.HAPStatus;
    return FritzAccessory;
};

class FritzAccessory {
    /**
     * @param {object} platform  FritzPlatform
     * @param {object} accessory PlatformAccessory (new or restored from cache)
     */
    constructor(platform, accessory) {
        this.platform = platform;
        this.log = platform.log;
        this.accessory = accessory;
        this.ain = accessory.context.ain;
        this.offline = false;
        this.services = {};
        this.batteryLevel = 100;
        this.lowBattery = 0;
        this.batteryKnown = false;
        this.device = platform.getDevice(this.ain);
        this.name = (this.device && this.device.name) || accessory.displayName;
    }

    get type() {
        return this.accessory.context.type;
    }

    /** HomeKit "No Response" */
    static communicationFailure() {
        return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }

    /** Throw from onGet handlers while the device is unreachable. */
    assertOnline() {
        if (this.offline || this.boxDown) throw FritzAccessory.communicationFailure();
    }

    /** onGet handler returning a cached value, or "No Response" while offline. */
    cached(read) {
        return () => {
            this.assertOnline();
            return read();
        };
    }

    /**
     * Get or create a service. `subtype` distinguishes several services of
     * the same type on one accessory.
     */
    ensureService(type, name, subtype) {
        let service = subtype ? this.accessory.getServiceById(type, subtype) : this.accessory.getService(type);
        if (!service) {
            service = this.accessory.addService(type, name, subtype);
        }
        return service;
    }

    removeService(type, subtype) {
        const service = subtype ? this.accessory.getServiceById(type, subtype) : this.accessory.getService(type);
        if (service) this.accessory.removeService(service);
    }

    updateInformation(device) {
        const info = this.accessory.getService(Service.AccessoryInformation) ||
            this.accessory.addService(Service.AccessoryInformation);
        info.updateCharacteristic(Characteristic.Manufacturer, device.manufacturer || 'AVM');
        info.updateCharacteristic(Characteristic.Model, device.productname || 'FRITZ!DECT');
        info.updateCharacteristic(Characteristic.SerialNumber, this.ain);
        if (device.fwversion) {
            info.updateCharacteristic(Characteristic.FirmwareRevision, device.fwversion);
        }
    }

    // ---- battery ---------------------------------------------------------

    /** Add or remove the Battery service depending on whether the device reports one. */
    reconcileBattery(device) {
        if (device.features && device.features.hasBattery) {
            if (!this.services.Battery) {
                const battery = this.ensureService(Service.Battery, this.name);
                battery.getCharacteristic(Characteristic.BatteryLevel).onGet(() => this.batteryLevel);
                battery.getCharacteristic(Characteristic.StatusLowBattery).onGet(() => this.lowBattery);
                battery.getCharacteristic(Characteristic.ChargingState).onGet(() => Characteristic.ChargingState.NOT_CHARGEABLE);
                this.services.Battery = battery;
            }
        } else if (device.identifier && this.services.Battery) {
            this.accessory.removeService(this.services.Battery);
            delete this.services.Battery;
        }
    }

    updateBattery(device) {
        const battery = this.services.Battery;
        if (!battery || device.battery === undefined || device.battery === null) return;

        const level = Math.max(0, Math.min(100, device.battery));
        const low = level < 20 || device.batterylow;
        const wasLow = this.batteryKnown && this.lowBattery === Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW;

        this.batteryLevel = level;
        this.lowBattery = low ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;
        battery.updateCharacteristic(Characteristic.BatteryLevel, level);
        battery.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBattery);

        this.batteryKnown = true;
        if (low && !wasLow) {
            this.log.warn(`[${this.name}] Battery low: ${level}%`);
        }
    }

    // ---- reachability ----------------------------------------------------

    /**
     * Track the device's `present` flag. While offline every characteristic
     * returned by reachabilityCharacteristics() is pushed as "No Response";
     * when it comes back the next update pushes real values again.
     */
    updateReachability(device) {
        this.boxDown = false;
        const offline = !device || !device.present;
        if (offline === this.offline) return false;
        this.offline = offline;
        if (offline) {
            this.log.warn(`[${this.name}] Device is unreachable (FRITZ!Box reports it as not present)`);
            this.reachabilityCharacteristics().forEach(c => c.updateValue(FritzAccessory.communicationFailure()));
        } else {
            this.log.info(`[${this.name}] Device is reachable again`);
        }
        return true;
    }

    /** The platform cannot reach the FRITZ!Box at all: show "No Response" without per-device logs. */
    markBoxUnreachable() {
        if (this.offline || this.boxDown) return;
        this.boxDown = true;
        this.reachabilityCharacteristics().forEach(c => c.updateValue(FritzAccessory.communicationFailure()));
    }

    /** Characteristics that should show "No Response" while offline. */
    reachabilityCharacteristics() {
        return [];
    }

    // ---- lifecycle -------------------------------------------------------

    /**
     * Called with the device from the latest device list. `device` is
     * undefined if the box no longer lists it (the platform then removes the
     * accessory on the next discovery run).
     */
    update(device) { // jshint ignore:line
    }

    cleanup() {
    }
}
