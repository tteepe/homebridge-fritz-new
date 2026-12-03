/**
 * Thermostat (FRITZ!DECT 301/302, FRITZ!Smart Thermo 301/302, Comet DECT)
 *
 * HomeKit model:
 *   Thermostat  CurrentTemperature, TargetTemperature (8-28 °C, 0.5 steps),
 *               Current/TargetHeatingCoolingState (OFF/HEAT), StatusFault
 *   Battery     BatteryLevel, StatusLowBattery
 *
 * @license MIT
 */

'use strict';

let Service, Characteristic, FritzAccessory;

const MIN_TEMP = 8;
const MAX_TEMP = 28;
const DEFAULT_TARGET = 20;

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    FritzAccessory = require('../accessory')(homebridge);

    class FritzThermostatAccessory extends FritzAccessory {
        constructor(platform, accessory) {
            super(platform, accessory);

            this.currentTemperature = DEFAULT_TARGET;
            this.targetTemperature = DEFAULT_TARGET;
            this.targetState = Characteristic.TargetHeatingCoolingState.HEAT;
            this.currentState = Characteristic.CurrentHeatingCoolingState.OFF;
            this.fault = Characteristic.StatusFault.NO_FAULT;
            // the temperature to return to when switched from OFF to HEAT
            this.lastActiveTarget = accessory.context.lastActiveTarget || null;
            this.lastWriteAt = 0;

            const thermostat = this.ensureService(Service.Thermostat, this.name);
            this.services.Thermostat = thermostat;

            thermostat.getCharacteristic(Characteristic.CurrentTemperature)
                .setProps({ minValue: -50, maxValue: 100 })
                .onGet(this.cached(() => this.currentTemperature));

            thermostat.getCharacteristic(Characteristic.TargetTemperature)
                .setProps({ minValue: MIN_TEMP, maxValue: MAX_TEMP, minStep: 0.5 })
                .onGet(this.cached(() => this.targetTemperature))
                .onSet(value => this.setTargetTemperature(value));

            thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
                .setProps({ validValues: [0, 1] })
                .onGet(this.cached(() => this.currentState));

            thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
                .setProps({ validValues: [0, 1] })
                .onGet(this.cached(() => this.targetState))
                .onSet(value => this.setTargetState(value));

            thermostat.getCharacteristic(Characteristic.TemperatureDisplayUnits)
                .onGet(() => Characteristic.TemperatureDisplayUnits.CELSIUS);

            if (!thermostat.testCharacteristic(Characteristic.StatusFault)) {
                thermostat.addCharacteristic(Characteristic.StatusFault);
            }
            thermostat.getCharacteristic(Characteristic.StatusFault).onGet(() => this.fault);

            // Earlier versions set StatusActive; HomeKit ignores it on thermostats.
            const statusActive = thermostat.characteristics.find(c => c.UUID === Characteristic.StatusActive.UUID);
            if (statusActive) thermostat.removeCharacteristic(statusActive);

            // Thermostats always run on batteries; keep the service from the
            // cache even before the first device list arrives.
            this.reconcileBattery({ features: { hasBattery: true } });

            if (this.device.identifier) this.update(this.device);
        }

        reachabilityCharacteristics() {
            const t = this.services.Thermostat;
            return [Characteristic.CurrentTemperature, Characteristic.TargetTemperature,
                Characteristic.CurrentHeatingCoolingState, Characteristic.TargetHeatingCoolingState]
                .map(c => t.getCharacteristic(c));
        }

        update(device, meta = {}) {
            if (!device) return;
            this.device = device;
            this.updateInformation(device);
            this.updateBattery(device);
            this.updateReachability(device);
            if (this.offline) return;

            const hkr = device.hkr || {};
            const t = this.services.Thermostat;

            // Prefer the room temperature (includes the configured offset, 0.1 °C);
            // tist is the valve's own reading in 0.5 °C steps.
            const current = device.temperature && device.temperature.celsius !== null
                ? device.temperature.celsius : (typeof hkr.tist === 'number' ? hkr.tist : null);
            if (current !== null) this.currentTemperature = current;

            // A device list fetched before our last write may still show the old target.
            const stale = meta.fetchedAt !== undefined && meta.fetchedAt < this.lastWriteAt;
            if (!stale && hkr.tsoll !== null && hkr.tsoll !== undefined) {
                this.applyTarget(hkr.tsoll, hkr);
            }

            this.updateFault(hkr);
            this.updateModes(hkr);
            this.currentState = this.computeCurrentState(hkr);

            t.updateCharacteristic(Characteristic.CurrentTemperature, this.currentTemperature);
            t.updateCharacteristic(Characteristic.TargetTemperature, this.targetTemperature);
            t.updateCharacteristic(Characteristic.TargetHeatingCoolingState, this.targetState);
            t.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, this.currentState);
            t.updateCharacteristic(Characteristic.StatusFault, this.fault);
        }

        /** tsoll from the box: °C, 'off' or 'on' */
        applyTarget(tsoll, hkr) {
            if (tsoll === 'off') {
                // keep showing the last temperature rather than a meaningless 8 °C
                this.targetState = Characteristic.TargetHeatingCoolingState.OFF;
            } else {
                this.targetState = Characteristic.TargetHeatingCoolingState.HEAT;
                const celsius = tsoll === 'on' ? MAX_TEMP : Math.min(MAX_TEMP, Math.max(MIN_TEMP, tsoll));
                this.targetTemperature = celsius;
                if (tsoll !== 'on') this.rememberActiveTarget(celsius);
            }
            if (!this.lastActiveTarget && typeof hkr.komfort === 'number') {
                this.rememberActiveTarget(hkr.komfort);
            }
        }

        rememberActiveTarget(celsius) {
            if (this.lastActiveTarget === celsius) return;
            this.lastActiveTarget = celsius;
            this.accessory.context.lastActiveTarget = celsius;
        }

        computeCurrentState(hkr) {
            const { OFF, HEAT } = Characteristic.CurrentHeatingCoolingState;
            if (this.targetState === Characteristic.TargetHeatingCoolingState.OFF) return OFF;
            if (hkr.windowopenactive || hkr.summeractive) return OFF;
            if (hkr.tsoll === 'on' || hkr.boostactive) return HEAT;
            // The box does not report the valve position; approximate it.
            return this.currentTemperature < this.targetTemperature ? HEAT : OFF;
        }

        updateFault(hkr) {
            const code = hkr.errorcode || 0;
            if (code !== (this.lastErrorcode || 0)) {
                if (code) {
                    this.log.warn(`[${this.name}] FRITZ!Box reports thermostat error ${code} (see the FRITZ!Box UI, e.g. not mounted or adaptation failed)`);
                } else {
                    this.log.info(`[${this.name}] Thermostat error cleared`);
                }
            }
            this.lastErrorcode = code;
            this.fault = code ? Characteristic.StatusFault.GENERAL_FAULT : Characteristic.StatusFault.NO_FAULT;
        }

        updateModes(hkr) {
            [['summeractive', 'Summer mode'], ['holidayactive', 'Holiday mode'],
                ['windowopenactive', 'Window open mode'], ['boostactive', 'Boost']].forEach(([key, label]) => {
                const active = !!hkr[key];
                const flag = `mode_${key}`;
                if (this[flag] !== undefined && this[flag] !== active) {
                    this.log.info(`[${this.name}] ${label} ${active ? 'started' : 'ended'}`);
                }
                this[flag] = active;
            });
        }

        // ---- HomeKit writes ----------------------------------------------

        async setTargetTemperature(value) {
            this.assertOnline();
            const celsius = Math.min(MAX_TEMP, Math.max(MIN_TEMP, Math.round(value * 2) / 2));
            this.log.info(`[${this.name}] Setting target temperature to ${celsius} °C`);
            await this.send(celsius, () => {
                this.targetTemperature = celsius;
                this.targetState = Characteristic.TargetHeatingCoolingState.HEAT;
                this.rememberActiveTarget(celsius);
            });
        }

        async setTargetState(state) {
            this.assertOnline();
            if (state === Characteristic.TargetHeatingCoolingState.OFF) {
                this.log.info(`[${this.name}] Switching off`);
                await this.send('off', () => {
                    this.targetState = Characteristic.TargetHeatingCoolingState.OFF;
                });
            } else {
                const celsius = this.lastActiveTarget || this.targetTemperature || DEFAULT_TARGET;
                this.log.info(`[${this.name}] Switching on (${celsius} °C)`);
                await this.send(celsius, () => {
                    this.targetState = Characteristic.TargetHeatingCoolingState.HEAT;
                    this.targetTemperature = celsius;
                });
            }
        }

        /** Send sethkrtsoll; on success apply the change locally, on failure tell HomeKit. */
        async send(value, apply) {
            const t = this.services.Thermostat;
            try {
                await this.platform.fritz('setTempTarget', this.ain, value, { priority: 10 });
            } catch (error) {
                this.log.error(`[${this.name}] Could not set the thermostat: ${error.message}`);
                // push the unchanged values back so the Home app drops the rejected one
                setImmediate(() => {
                    t.updateCharacteristic(Characteristic.TargetTemperature, this.targetTemperature);
                    t.updateCharacteristic(Characteristic.TargetHeatingCoolingState, this.targetState);
                });
                throw FritzAccessory.communicationFailure();
            }
            this.lastWriteAt = Date.now();
            apply();
            this.currentState = this.computeCurrentState((this.device && this.device.hkr) || {});
            setImmediate(() => {
                t.updateCharacteristic(Characteristic.TargetTemperature, this.targetTemperature);
                t.updateCharacteristic(Characteristic.TargetHeatingCoolingState, this.targetState);
                t.updateCharacteristic(Characteristic.CurrentHeatingCoolingState, this.currentState);
            });
        }
    }

    return FritzThermostatAccessory;
};
