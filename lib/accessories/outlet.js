/**
 * Outlet (FRITZ!DECT 200/210, FRITZ!Smart Energy 200/250, FRITZ!Powerline 546E)
 *
 * HomeKit model:
 *   Outlet             On, OutletInUse, plus Eve power/energy/voltage when the
 *                      device has a power meter (visible in the Eve app)
 *   TemperatureSensor  when the device measures temperature (can be disabled
 *                      per device with "TemperatureSensor": false)
 *
 * @license MIT
 */

'use strict';

let Service, Characteristic, FritzPlatform, FritzAccessory;

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    FritzPlatform = require('../platform')(homebridge);
    FritzAccessory = require('../accessory')(homebridge);

    class FritzOutletAccessory extends FritzAccessory {
        constructor(platform, accessory) {
            super(platform, accessory);

            this.on = false;
            this.inUse = false;
            this.power = 0;
            this.energy = 0;
            this.voltage = 0;
            this.temperature = 20;

            const outlet = this.ensureService(Service.Outlet, this.name);
            this.services.Outlet = outlet;

            outlet.getCharacteristic(Characteristic.On)
                .onGet(this.cached(() => this.on))
                .onSet(value => this.setOn(value));
            outlet.getCharacteristic(Characteristic.OutletInUse)
                .onGet(this.cached(() => this.inUse));

            // Characteristics from before the switch to Eve's UUIDs; they would
            // otherwise sit next to the new ones with frozen values.
            (FritzPlatform.LEGACY_CHARACTERISTIC_UUIDS || []).forEach(uuid => {
                const legacy = outlet.characteristics.find(c => c.UUID === uuid);
                if (legacy) outlet.removeCharacteristic(legacy);
            });

            this.reconcile(this.device.identifier ? this.device : { features: accessory.context.features || {} });
            if (this.device.identifier) this.update(this.device);
        }

        /** Add or remove optional parts depending on what the device reports. */
        reconcile(device) {
            const features = device.features || {};
            const outlet = this.services.Outlet;

            const meter = [
                [FritzPlatform.PowerUsage, () => this.power],
                [FritzPlatform.EnergyConsumption, () => this.energy],
                [FritzPlatform.Voltage, () => this.voltage]
            ];
            meter.forEach(([type, read]) => {
                const existing = outlet.characteristics.find(c => c.UUID === type.UUID);
                if (features.hasPowermeter) {
                    (existing || outlet.addCharacteristic(type)).onGet(this.cached(read));
                } else if (existing && device.identifier) {
                    outlet.removeCharacteristic(existing);
                }
            });
            this.hasMeter = !!features.hasPowermeter;

            const showTemperature = !!features.hasTemperature &&
                this.platform.deviceConfig(`${this.ain}.TemperatureSensor`, true);
            if (showTemperature && !this.services.TemperatureSensor) {
                const temp = this.ensureService(Service.TemperatureSensor, this.name);
                temp.getCharacteristic(Characteristic.CurrentTemperature)
                    .setProps({ minValue: -50, maxValue: 100 })
                    .onGet(this.cached(() => this.temperature));
                this.services.TemperatureSensor = temp;
            } else if (!showTemperature && device.identifier) {
                // only once the device list is known: removing and re-adding a
                // service would lose its HomeKit room/automation settings
                this.removeService(Service.TemperatureSensor);
                delete this.services.TemperatureSensor;
            }
            this.shape = JSON.stringify([features.hasPowermeter, showTemperature]);
        }

        reachabilityCharacteristics() {
            const o = this.services.Outlet;
            const chars = [o.getCharacteristic(Characteristic.On), o.getCharacteristic(Characteristic.OutletInUse)];
            if (this.hasMeter) {
                chars.push(...[FritzPlatform.PowerUsage, FritzPlatform.EnergyConsumption, FritzPlatform.Voltage]
                    .map(t => o.getCharacteristic(t)));
            }
            if (this.services.TemperatureSensor) {
                chars.push(this.services.TemperatureSensor.getCharacteristic(Characteristic.CurrentTemperature));
            }
            return chars;
        }

        update(device) {
            if (!device) return;
            this.device = device;
            const features = device.features || {};
            const shape = JSON.stringify([features.hasPowermeter,
                !!features.hasTemperature && this.platform.deviceConfig(`${this.ain}.TemperatureSensor`, true)]);
            if (shape !== this.shape) this.reconcile(device);

            this.updateInformation(device);
            this.updateReachability(device);
            if (this.offline) return;

            const o = this.services.Outlet;
            if (device.switch && device.switch.state !== null) {
                this.applyState(device.switch.state);
            }

            const meter = device.powermeter;
            if (meter && this.hasMeter) {
                if (meter.power !== null) {
                    this.power = Math.round(meter.power * 10) / 10;
                    o.updateCharacteristic(FritzPlatform.PowerUsage, this.power);
                }
                if (meter.energy !== null) {
                    this.energy = meter.energy / 1000; // Wh -> kWh
                    o.updateCharacteristic(FritzPlatform.EnergyConsumption, this.energy);
                }
                if (meter.voltage !== null) {
                    this.voltage = Math.round(meter.voltage * 10) / 10;
                    o.updateCharacteristic(FritzPlatform.Voltage, this.voltage);
                }
            }
            this.inUse = this.hasMeter ? this.power > this.inUseThreshold() : this.on;
            o.updateCharacteristic(Characteristic.OutletInUse, this.inUse);

            if (this.services.TemperatureSensor && device.temperature && device.temperature.celsius !== null) {
                this.temperature = device.temperature.celsius;
                this.services.TemperatureSensor.updateCharacteristic(Characteristic.CurrentTemperature, this.temperature);
            }
        }

        /** Watts above which the outlet counts as "in use" (config: inUseThreshold). */
        inUseThreshold() {
            return Number(this.platform.deviceConfig(`${this.ain}.inUseThreshold`, 0)) || 0;
        }

        /** Result of the fast getswitchstate poll: true/false, or null while unreachable. */
        updateSwitchState(state) {
            if (state === null) {
                // 'inval' is how the box says the outlet is unreachable
                this.updateReachability({ present: false });
                return;
            }
            if (this.offline && this.device && this.device.present) {
                this.updateReachability({ present: true });
            }
            if (!this.offline) this.applyState(state);
        }

        applyState(state) {
            if (state !== this.on && this.stateKnown) {
                this.log.info(`[${this.name}] switched ${state ? 'on' : 'off'}`);
            }
            this.stateKnown = true;
            this.on = state;
            this.services.Outlet.updateCharacteristic(Characteristic.On, state);
            if (!this.hasMeter) {
                this.inUse = state;
                this.services.Outlet.updateCharacteristic(Characteristic.OutletInUse, state);
            }
        }

        async setOn(value) {
            this.assertOnline();
            const state = !!value;
            try {
                await this.platform.fritz(state ? 'setSwitchOn' : 'setSwitchOff', this.ain, { priority: 10 });
            } catch (error) {
                this.log.error(`[${this.name}] Could not switch ${state ? 'on' : 'off'}: ${error.message}`);
                setImmediate(() => this.services.Outlet.updateCharacteristic(Characteristic.On, this.on));
                throw FritzAccessory.communicationFailure();
            }
            this.log.info(`[${this.name}] switched ${state ? 'on' : 'off'} from HomeKit`);
            this.on = state;
            this.stateKnown = true;
        }
    }

    return FritzOutletAccessory;
};
