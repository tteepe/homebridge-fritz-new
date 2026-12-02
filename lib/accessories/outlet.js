/**
 * FritzOutletAccessory
 *
 * @url https://github.com/glowf1sh/homebridge-fritz-new
 * @original author Andreas Götz
 * @new author Glowf1sh <https://twitch.tv/glowf1sh>
 * @license MIT
 */

/* jslint node: true, laxcomma: true, esversion: 8 */
"use strict";

let Service, Characteristic, FritzPlatform, FritzAccessory;

module.exports = function(homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;

    FritzPlatform = require('../platform')(homebridge);
    FritzAccessory = require('../accessory')(homebridge);

    class FritzOutletAccessory extends FritzAccessory {
        constructor(platform, ain, type, device) {
            super(platform, ain, type, device);
            
            if (device) {
                // Existing accessory from cache
                this.accessory = device;
                this.accessory.context.ain = ain;
                this.accessory.context.type = type;
            } else {
                // New accessory
                const name = this.name;
                const uuid = this.platform.api.hap.uuid.generate(ain);
                this.accessory = new this.platform.api.platformAccessory(name, uuid);
                this.accessory.context.ain = ain;
                this.accessory.context.type = type;
            }
            
            this.platformAccessory = this.accessory; // For backward compatibility

            // Setup services
            if (!this.platformAccessory.getService(Service.AccessoryInformation)) {
                this.platformAccessory.addService(Service.AccessoryInformation);
            }
            
            // Update accessory information
            const infoService = this.platformAccessory.getService(Service.AccessoryInformation);
            infoService.setCharacteristic(Characteristic.SerialNumber, this.ain);
            
            if (this.device.manufacturer) {
                infoService.setCharacteristic(Characteristic.Manufacturer, this.device.manufacturer);
            }
            if (this.device.productname) {
                infoService.setCharacteristic(Characteristic.Model, this.device.productname);
            }
            if (this.device.fwversion) {
                infoService.setCharacteristic(Characteristic.FirmwareRevision, this.device.fwversion);
            }

            // Setup Outlet service
            let outletService = this.platformAccessory.getService(Service.Outlet);
            if (!outletService) {
                outletService = this.platformAccessory.addService(Service.Outlet, this.name);
            }

            // Outlet characteristics
            outletService.getCharacteristic(Characteristic.On)
                .on('get', this.getOn.bind(this))
                .on('set', this.setOn.bind(this));

            outletService.getCharacteristic(Characteristic.OutletInUse)
                .on('get', this.getInUse.bind(this));

            // Drop the pre-Eve power/energy characteristics that cached accessories
            // still carry. Without this the outlet would expose both the stale ones
            // (never updated again, so frozen at their last value) and the new ones.
            (FritzPlatform.LEGACY_CHARACTERISTIC_UUIDS || []).forEach(uuid => {
                const legacy = outletService.characteristics.find(c => c.UUID === uuid);
                if (legacy) {
                    outletService.removeCharacteristic(legacy);
                    this.platform.log(`[${this.name}] Removed legacy characteristic ${uuid} from outlet`);
                }
            });

            // Add PowerUsage characteristic if not exists
            // Check using characteristics array to avoid auto-adding by getCharacteristic
            const hasPowerUsage = outletService.characteristics.some(c => 
                c.UUID === FritzPlatform.PowerUsage.UUID || 
                (c.constructor && c.constructor.UUID === FritzPlatform.PowerUsage.UUID)
            );
            if (!hasPowerUsage) {
                outletService.addCharacteristic(FritzPlatform.PowerUsage);
            }
            outletService.getCharacteristic(FritzPlatform.PowerUsage)
                .on('get', this.getPowerUsage.bind(this));

            // Add EnergyConsumption characteristic if not exists
            const hasEnergyConsumption = outletService.characteristics.some(c => 
                c.UUID === FritzPlatform.EnergyConsumption.UUID || 
                (c.constructor && c.constructor.UUID === FritzPlatform.EnergyConsumption.UUID)
            );
            if (!hasEnergyConsumption) {
                outletService.addCharacteristic(FritzPlatform.EnergyConsumption);
            }
            outletService.getCharacteristic(FritzPlatform.EnergyConsumption)
                .on('get', this.getEnergyConsumption.bind(this));
                
            // Add Voltage characteristic if not exists
            const hasVoltage = outletService.characteristics.some(c => 
                c.UUID === FritzPlatform.Voltage.UUID || 
                (c.constructor && c.constructor.UUID === FritzPlatform.Voltage.UUID)
            );
            if (!hasVoltage) {
                outletService.addCharacteristic(FritzPlatform.Voltage);
            }
            outletService.getCharacteristic(FritzPlatform.Voltage)
                .on('get', this.getVoltage.bind(this));

            // TemperatureSensor - add only if device reports temperature in its XML data.
            // Fall back to context.features when device list hasn't been fetched yet
            // (i.e. during configureAccessory cache restore at startup).
            const deviceFeatures = (this.device && this.device.features) || this.accessory.context.features || {};
            const hasTemperature = !!deviceFeatures.hasTemperature;
            
            if (hasTemperature && 
                this.platform.deviceConfig(`${ain}.TemperatureSensor`, true)
            ) {
                let tempService = this.platformAccessory.getService(Service.TemperatureSensor);
                if (!tempService) {
                    tempService = this.platformAccessory.addService(Service.TemperatureSensor, this.name);
                }

                tempService.getCharacteristic(Characteristic.CurrentTemperature)
                    .setProps({minValue: -50})
                    .on('get', this.getCurrentTemperature.bind(this));
            } else {
                // Remove temperature service if it exists but device no longer supports it
                const tempService = this.platformAccessory.getService(Service.TemperatureSensor);
                if (tempService) {
                    this.platformAccessory.removeService(tempService);
                }
            }

            // Store references to services for quick access
            this.services = {
                AccessoryInformation: infoService,
                Outlet: outletService
            };

            if (hasTemperature && this.platform.deviceConfig(`${ain}.TemperatureSensor`, true)) {
                this.services.TemperatureSensor = this.platformAccessory.getService(Service.TemperatureSensor);
            }

            // Initialize state
            this.services.Outlet.fritzState = false;
            this.services.Outlet.fritzInUse = false;
            this.services.Outlet.fritzPowerUsage = 0;
            this.services.Outlet.fritzEnergyConsumption = 0;
            this.services.Outlet.fritzVoltage = 0;
            // The device list data is already available when we are created during
            // discovery, so seed the voltage instead of reporting 0 until the next run.
            this.updateVoltage(this.device);

            if (this.services.TemperatureSensor) {
                this.services.TemperatureSensor.fritzCurrentTemperature = 20;
            }

            // Log power meter capability
            const hasPowerMeter = !!(this.device && this.device.features && this.device.features.hasPowermeter);
            if (hasPowerMeter) {
                this.platform.log.debug(`Outlet ${ain} has power meter capability`);
            }

            // Polling is now handled centrally by platform
            // Initial update
            this.update();
        }

        // Override getServices to work with dynamic platform
        getServices() {
            // Not needed for dynamic platform - services are managed by PlatformAccessory
            return [];
        }

        // HomeKit "No Response": returned from getters while the Box reports the
        // outlet as unreachable ('inval'), instead of pretending it is off / 0 W.
        offlineError() {
            return new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }

        // Called with the result of every getswitchstate poll. Logs and pushes the
        // state to HomeKit only when reachability changes.
        setOnline(online) {
            const wasOffline = !!this.isOffline;
            this.isOffline = !online;
            if (wasOffline === this.isOffline) return;

            const service = this.services.Outlet;
            const chars = [Characteristic.On, Characteristic.OutletInUse,
                FritzPlatform.PowerUsage, FritzPlatform.EnergyConsumption, FritzPlatform.Voltage];
            if (this.isOffline) {
                this.platform.log.warn(`[${this.name}] Outlet went OFFLINE!`);
                chars.forEach(c => service.getCharacteristic(c).updateValue(this.offlineError()));
                if (this.services.TemperatureSensor) {
                    this.services.TemperatureSensor.getCharacteristic(Characteristic.CurrentTemperature)
                        .updateValue(this.offlineError());
                }
            } else {
                this.platform.log.info(`[${this.name}] Outlet is back ONLINE!`);
                // Real values follow from queryOn (this call) and the next polls
                this.queryPowerUsage();
                this.queryEnergyConsumption();
                this.updateVoltage(this.platform.getDevice(this.ain));
            }
        }

        getOn(callback) {
            this.platform.log.debug(`Getting ${this.type} ${this.ain} state`);
            if (this.isOffline) {
                callback(this.offlineError());
            } else {
                callback(null, this.services.Outlet.fritzState);
            }
            this.queryOn();
        }

        async setOn(state, callback) {
            if (this.isOffline) {
                this.platform.log.warn(`Cannot switch ${this.name}: outlet is offline`);
                callback(this.offlineError());
                return;
            }

            this.platform.log(`Switching ${this.name} (${this.ain}) to ${state ? 'ON' : 'OFF'}`);
            
            // Immediately tell HomeKit we're processing to avoid retries
            callback(null);

            try {
                // Send command to Fritz!Box with high priority
                await this.platform.fritz(state ? 'setSwitchOn' : 'setSwitchOff', this.ain, { priority: 10 });
                this.platform.log(`Successfully switched ${this.name} to ${state ? 'ON' : 'OFF'}`);
                
                // Update internal state
                this.services.Outlet.fritzState = state;
                
                // IMPORTANT: Proactively update HomeKit with the new state
                this.services.Outlet.getCharacteristic(Characteristic.On).updateValue(state);
            } catch (error) {
                this.platform.log.error(`Failed to switch ${this.name}:`, error);
                // Revert the state in HomeKit if the command failed
                this.services.Outlet.getCharacteristic(Characteristic.On).updateValue(!state);
            }
        }

        // Returns a promise (used by the platform's switch polling). Rejects on
        // request errors so the polling statistics count them.
        queryOn() {
            return this.platform.fritz('getSwitchState', this.ain).then(state => {
                if (state === null || state === undefined) {
                    this.setOnline(false);
                    return;
                }
                this.setOnline(true);

                const service = this.services.Outlet;
                if (service.fritzState !== undefined && service.fritzState !== state) {
                    this.platform.log(`${this.name} state changed: ${service.fritzState ? 'ON' : 'OFF'} → ${state ? 'ON' : 'OFF'}`);
                }
                service.fritzState = state;
                service.getCharacteristic(Characteristic.On).updateValue(state);
            });
        }

        getInUse(callback) {
            this.platform.log.debug(`Getting ${this.type} ${this.ain} in use`);
            if (this.isOffline) return callback(this.offlineError());

            callback(null, this.services.Outlet.fritzInUse);
            this.queryPowerUsage();
        }

        getPowerUsage(callback) {
            this.platform.log.debug(`Getting ${this.type} ${this.ain} power usage`);
            if (this.isOffline) return callback(this.offlineError());

            callback(null, this.services.Outlet.fritzPowerUsage);
            this.queryPowerUsage();
        }

        queryPowerUsage() {
            if (this.isOffline) return Promise.resolve();
            return this.platform.fritz('getSwitchPower', this.ain).then(power => {
                if (power === null || power === undefined) return; // offline: handled by queryOn
                const service = this.services.Outlet;

                service.fritzInUse = power > 0;
                service.fritzPowerUsage = power;

                service.getCharacteristic(Characteristic.OutletInUse).updateValue(service.fritzInUse);
                service.getCharacteristic(FritzPlatform.PowerUsage).updateValue(power);
            }).catch(error => {
                this.platform.log.debug(`Failed to query power usage for ${this.ain}:`, error.message);
            });
        }

        getEnergyConsumption(callback) {
            this.platform.log.debug(`Getting ${this.type} ${this.ain} energy consumption`);
            if (this.isOffline) return callback(this.offlineError());

            callback(null, this.services.Outlet.fritzEnergyConsumption);
            this.queryEnergyConsumption();
        }

        queryEnergyConsumption() {
            if (this.isOffline) return;
            this.platform.fritz('getSwitchEnergy', this.ain).then(energy => {
                if (energy === null || energy === undefined) return; // offline: handled by queryOn
                const service = this.services.Outlet;
                // getSwitchEnergy already converts Wh → kWh; do not divide again
                service.fritzEnergyConsumption = energy;
                service.getCharacteristic(FritzPlatform.EnergyConsumption).updateValue(energy);
            }).catch(error => {
                this.platform.log.debug(`Failed to query energy consumption for ${this.ain}:`, error.message);
            });
        }
        
        getVoltage(callback) {
            this.platform.log.debug(`Getting ${this.type} ${this.ain} voltage`);
            if (this.isOffline) return callback(this.offlineError());
            
            callback(null, this.services.Outlet.fritzVoltage);
            // Voltage is updated through device updates from platform
        }

        // Voltage is only reported in the device list (there is no AHA switchcmd for
        // it), so it is refreshed from the device data rather than by polling.
        updateVoltage(device) {
            if (this.isOffline) return;
            const voltage = device && device.powermeter && device.powermeter.voltage;
            if (typeof voltage !== 'number' || isNaN(voltage)) {
                return;
            }

            const service = this.services.Outlet;
            service.fritzVoltage = voltage;
            service.getCharacteristic(FritzPlatform.Voltage).updateValue(voltage);
        }

        async update(device) {
            this.platform.log.debug(`Updating ${this.type} ${this.ain}`);
            
            // Update device data if provided
            if (device) {
                this.device = device;
                this.updateVoltage(device);
            }

            // Outlet
            this.queryOn().catch(error => {
                this.platform.log.debug(`Failed to query switch state for ${this.ain}:`, error.message);
            });
            this.queryPowerUsage();
            this.queryEnergyConsumption();

            // TemperatureSensor
            if (this.services.TemperatureSensor) {
                this.queryCurrentTemperature();
            }
        }

        cleanup() {
            // Cleanup handled by platform
        }
    }

    return FritzOutletAccessory;
};