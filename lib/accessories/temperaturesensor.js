/**
 * Sensor accessory (FRITZ!Smart Control 440, FRITZ!DECT 440/400, HAN-FUN sensors, ...)
 *
 * One accessory per device, with whichever of these the device reports:
 *   TemperatureSensor            temperature
 *   HumiditySensor               humidity
 *   Battery                      battery
 *   StatelessProgrammableSwitch  one per button (single press), with ServiceLabelIndex
 *
 * Button presses are detected from the buttons' lastpressedtimestamp in the
 * device list, so a press shows up within one polling interval.
 *
 * @license MIT
 */

'use strict';

let Service, Characteristic, FritzAccessory;

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    FritzAccessory = require('../accessory')(homebridge);

    class FritzSensorAccessory extends FritzAccessory {
        constructor(platform, accessory) {
            super(platform, accessory);
            this.temperature = 20;
            this.humidity = 50;
            this.lastPressed = new Map(); // button id -> last seen timestamp
            this.shape = null;

            this.reconcile(this.device.identifier ? this.device : { features: accessory.context.features || { hasTemperature: true } });
            if (this.device.identifier) this.update(this.device);
        }

        reconcile(device) {
            const features = device.features || {};
            const known = !!device.identifier; // only remove services once the device list is known

            const showTemperature = !!features.hasTemperature &&
                this.platform.deviceConfig(`${this.ain}.TemperatureSensor`, true);
            if (showTemperature) {
                if (!this.services.TemperatureSensor) {
                    const temp = this.ensureService(Service.TemperatureSensor, this.name);
                    temp.getCharacteristic(Characteristic.CurrentTemperature)
                        .setProps({ minValue: -50, maxValue: 100 })
                        .onGet(this.cached(() => this.temperature));
                    this.services.TemperatureSensor = temp;
                }
            } else if (known) {
                this.removeService(Service.TemperatureSensor);
                delete this.services.TemperatureSensor;
            }

            if (features.hasHumidity) {
                if (!this.services.HumiditySensor) {
                    const hum = this.ensureService(Service.HumiditySensor, this.name);
                    hum.getCharacteristic(Characteristic.CurrentRelativeHumidity)
                        .onGet(this.cached(() => this.humidity));
                    this.services.HumiditySensor = hum;
                }
            } else if (known) {
                this.removeService(Service.HumiditySensor);
                delete this.services.HumiditySensor;
            }

            this.reconcileBattery(device);
            if (known) this.reconcileButtons(device.button || []);

            this.shape = this.shapeOf(device);
        }

        shapeOf(device) {
            const f = device.features || {};
            return JSON.stringify([f.hasTemperature, f.hasHumidity, f.hasBattery,
                (device.button || []).map(b => `${b.id}:${b.name}`)]);
        }

        reconcileButtons(buttons) {
            const wanted = new Set(buttons.map(b => String(b.id)));
            this.accessory.services
                .filter(s => s.UUID === Service.StatelessProgrammableSwitch.UUID && !wanted.has(String(s.subtype)))
                .forEach(s => this.accessory.removeService(s));

            this.buttons = buttons.map((button, index) => {
                const service = this.ensureService(Service.StatelessProgrammableSwitch, button.name, String(button.id));
                service.getCharacteristic(Characteristic.ProgrammableSwitchEvent)
                    .setProps({ validValues: [Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS] });
                service.updateCharacteristic(Characteristic.ServiceLabelIndex, index + 1);
                service.updateCharacteristic(Characteristic.Name, button.name);
                return { id: String(button.id), name: button.name, service };
            });

            // Several switches on one accessory need a ServiceLabel so HomeKit can order them
            if (buttons.length > 0) {
                const label = this.ensureService(Service.ServiceLabel, this.name);
                label.updateCharacteristic(Characteristic.ServiceLabelNamespace, Characteristic.ServiceLabelNamespace.ARABIC_NUMERALS);
            } else {
                this.removeService(Service.ServiceLabel);
            }
        }

        reachabilityCharacteristics() {
            const chars = [];
            if (this.services.TemperatureSensor) chars.push(this.services.TemperatureSensor.getCharacteristic(Characteristic.CurrentTemperature));
            if (this.services.HumiditySensor) chars.push(this.services.HumiditySensor.getCharacteristic(Characteristic.CurrentRelativeHumidity));
            return chars;
        }

        update(device) {
            if (!device) return;
            this.device = device;
            if (this.shapeOf(device) !== this.shape) this.reconcile(device);

            this.updateInformation(device);
            this.updateBattery(device);
            this.updateReachability(device);
            if (this.offline) return;

            if (this.services.TemperatureSensor && device.temperature && device.temperature.celsius !== null) {
                this.temperature = device.temperature.celsius;
                this.services.TemperatureSensor.updateCharacteristic(Characteristic.CurrentTemperature, this.temperature);
            }
            if (this.services.HumiditySensor && device.humidity && device.humidity.relHumidity !== null) {
                this.humidity = Math.max(0, Math.min(100, device.humidity.relHumidity));
                this.services.HumiditySensor.updateCharacteristic(Characteristic.CurrentRelativeHumidity, this.humidity);
            }
            (device.button || []).forEach(button => this.checkPress(button));
        }

        checkPress(button) {
            const id = String(button.id);
            const ts = button.lastpressedtimestamp;
            const seen = this.lastPressed.has(id);
            const previous = this.lastPressed.get(id);
            this.lastPressed.set(id, ts);
            // the first value is only a baseline: a press from before startup must not fire
            if (!seen || ts === null || ts === previous) return;

            const entry = (this.buttons || []).find(b => b.id === id);
            if (!entry) return;
            this.log.info(`[${button.name}] pressed`);
            entry.service.updateCharacteristic(Characteristic.ProgrammableSwitchEvent,
                Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS);
        }
    }

    return FritzSensorAccessory;
};
