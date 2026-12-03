/**
 * Guest WLAN switch
 *
 * Uses TR-064 (WLANConfiguration, Digest auth) by default. With
 * "wifi": { "tr64Fallback": true } it uses the web UI (data.lua) instead.
 *
 * @license MIT
 */

'use strict';

const { Fritzbox: TR064 } = require('../tr064');

let Service, Characteristic, FritzAccessory;

const WLAN_SERVICE = 'urn:dslforum-org:service:WLANConfiguration';

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    FritzAccessory = require('../accessory')(homebridge);

    class FritzWifiAccessory extends FritzAccessory {
        constructor(platform, accessory) {
            super(platform, accessory);
            this.name = platform.deviceConfig('wifi.name', 'Guest WLAN');
            this.on = false;
            this.fallback = !!platform.deviceConfig('wifi.tr64Fallback', false);

            const info = this.accessory.getService(Service.AccessoryInformation);
            info.updateCharacteristic(Characteristic.Manufacturer, 'AVM');
            info.updateCharacteristic(Characteristic.Model, 'FRITZ!Box');
            info.updateCharacteristic(Characteristic.SerialNumber, 'guest-wlan');

            const sw = this.ensureService(Service.Switch, this.name);
            sw.getCharacteristic(Characteristic.On)
                .onGet(() => this.on)
                .onSet(value => this.setOn(!!value));
            this.services.Switch = sw;

            this.timer = setInterval(() => this.poll(), platform.interval);
            setImmediate(() => this.poll());
        }

        /** Lazily set up TR-064; retried on every poll until it works. */
        async service() {
            if (this.tr64service) return this.tr64service;
            if (!this.initPromise) {
                const box = new URL(this.platform.options.url);
                const client = new TR064({
                    host: box.hostname || 'fritz.box',
                    port: this.platform.deviceConfig('wifi.tr64Port', 49443),
                    ssl: this.platform.deviceConfig('wifi.tr64Ssl', true),
                    user: this.platform.config.username,
                    password: this.platform.config.password,
                    log: this.log
                });
                this.initPromise = client.initTR064Device().then(() => {
                    // WLANConfiguration:3 is the guest network on dual-band boxes, :2 on single-band ones
                    const svc = client.services[`${WLAN_SERVICE}:3`] || client.services[`${WLAN_SERVICE}:2`];
                    if (!svc) throw new Error('the FRITZ!Box offers no guest WLAN service via TR-064');
                    this.tr64service = svc;
                    this.log.debug(`Guest WLAN via TR-064 ${svc.serviceType}`);
                    return svc;
                }).finally(() => { this.initPromise = null; });
            }
            return this.initPromise;
        }

        async read() {
            if (this.fallback) return this.platform.fritz('getGuestWlan');
            const res = await (await this.service()).actions.GetInfo();
            return String(res.NewEnable) === '1';
        }

        async poll() {
            if (!this.platform.ready) return;
            try {
                const on = await this.read();
                if (on !== this.on && this.known) this.log.info(`[${this.name}] switched ${on ? 'on' : 'off'}`);
                this.known = true;
                this.on = on;
                this.services.Switch.updateCharacteristic(Characteristic.On, on);
                this.failing = false;
            } catch (error) {
                // log once per failure streak, not every poll
                if (!this.failing) this.log.warn(`[${this.name}] Could not read guest WLAN state: ${error.message}`);
                this.failing = true;
            }
        }

        async setOn(on) {
            try {
                if (this.fallback) {
                    await this.platform.fritz('setGuestWlan', on, { priority: 10 });
                } else {
                    await (await this.service()).actions.SetEnable({ NewEnable: on ? '1' : '0' });
                }
            } catch (error) {
                this.log.error(`[${this.name}] Could not switch ${on ? 'on' : 'off'}: ${error.message}`);
                setImmediate(() => this.services.Switch.updateCharacteristic(Characteristic.On, this.on));
                throw FritzAccessory.communicationFailure();
            }
            this.log.info(`[${this.name}] switched ${on ? 'on' : 'off'} from HomeKit`);
            this.on = on;
            this.known = true;
        }

        cleanup() {
            clearInterval(this.timer);
        }
    }

    return FritzWifiAccessory;
};
