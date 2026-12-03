/**
 * FritzPlatform - dynamic platform for FRITZ!Box smart home devices
 *
 * Polling model: one getdevicelistinfos request per `polling.sensorData`
 * interval feeds every accessory (temperatures, targets, battery, power,
 * presence, buttons). Outlets additionally get a cheap getswitchstate every
 * `polling.switchStates` so switching at the device shows up quickly.
 * Accessories are added and removed from the same device list every
 * `polling.discovery`.
 *
 * @license MIT
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PQueue = require('p-queue').default;
const { FritzApi, LoginError, stripAin } = require('./fritz-api');
const { ButtonServer, buttonsFromTemplates, localAddressFacing, DEFAULT_PORT: DEFAULT_BUTTON_PORT } = require('./buttons');

const PLUGIN_NAME = require('../package.json').name;
const PLATFORM_NAME = 'FRITZ!Box';

const DEFAULT_INTERVALS = {
    discovery: 300000,   // add/remove accessories
    switchStates: 3000,  // getswitchstate per outlet
    sensorData: 10000,   // device list (all values)
    batteryStatus: 900000 // accepted for compatibility; battery comes with the device list
};
const MIN_INTERVAL = 1000;
const MAX_BACKOFF = 60000;
const LOGIN_RETRY = 30000;

let Homebridge, Characteristic, PlatformAccessory, Accessories;

module.exports = function (homebridge) {
    if (Homebridge === homebridge && FritzPlatform.PowerUsage) return FritzPlatform;
    Homebridge = homebridge;
    Characteristic = homebridge.hap.Characteristic;
    PlatformAccessory = homebridge.platformAccessory;
    defineEveCharacteristics(homebridge);

    Accessories = {
        thermostat: require('./accessories/thermostat')(homebridge),
        outlet: require('./accessories/outlet')(homebridge),
        temperaturesensor: require('./accessories/temperaturesensor')(homebridge),
        alarmsensor: require('./accessories/alarmsensor')(homebridge),
        wifi: require('./accessories/wifi')(homebridge),
        urlbutton: require('./accessories/urlbutton')(homebridge)
    };
    return FritzPlatform;
};

/**
 * HomeKit has no power or energy characteristics; these are Eve's, so the Eve
 * app shows them as a power meter. UUIDs, units and ranges follow
 * homebridge-lib's EveHomeKitTypes.
 */
function defineEveCharacteristics(homebridge) {
    const { Formats, Perms } = homebridge.hap;
    const define = (key, name, uuid, unit, maxValue, minStep) => {
        const Type = class extends Characteristic {
            constructor() {
                super(name, uuid, {
                    format: Formats.FLOAT, unit, minValue: 0, maxValue, minStep,
                    perms: [Perms.PAIRED_READ, Perms.NOTIFY]
                });
                this.value = this.getDefaultValue();
            }
        };
        Type.UUID = uuid;
        FritzPlatform[key] = Type;
    };
    define('PowerUsage', 'Consumption', 'E863F10D-079E-48FF-8F27-9C2605A29F52', 'W', 12000, 0.1);
    define('EnergyConsumption', 'Total Consumption', 'E863F10C-079E-48FF-8F27-9C2605A29F52', 'kWh', 1000000, 0.001);
    define('Voltage', 'Voltage', 'E863F10A-079E-48FF-8F27-9C2605A29F52', 'V', 380, 0.1);

    // Used by versions before the switch to Eve's UUIDs; removed from cached outlets.
    FritzPlatform.LEGACY_CHARACTERISTIC_UUIDS = [
        'AE48F447-E065-4B31-8050-8FB06DB9E087',
        'C4805C5B-45B7-4E5B-BFCB-FE43E0FBC1E5'
    ];
}

/** Map a device to the accessory types it needs. */
function accessoryTypesFor(device) {
    const types = [];
    if (device.hkr) types.push('thermostat');
    else if (device.switch) types.push('outlet');
    else if (device.temperature || device.humidity || (device.button && device.button.length)) types.push('temperaturesensor');
    if (device.alert) types.push('alarmsensor');
    return types;
}

class FritzPlatform {
    constructor(log, config, api) {
        this.log = log;
        this.api = api;
        if (!config) throw new Error('Missing configuration');
        if (!config.password) throw new Error('A password is required (FRITZ!Box user with Smart Home permission)');
        this.config = config;
        this.config.devices = this.config.devices || {};

        const url = String(config.url || 'http://fritz.box').replace(/\/+$/, '');
        if (!/^https?:\/\/[^/]+/.test(url)) {
            throw new Error('Invalid FRITZ!Box url - must start with http:// or https://');
        }
        this.options = { url, timeout: config.timeout || 15000 };
        this.interval = 1000 * (config.interval || 60); // guest WLAN polling

        const intervals = this.readIntervals(config.polling || {});
        this.discoveryInterval = intervals.discovery;
        this.statePollingInterval = intervals.switchStates;
        this.sensorPollingInterval = intervals.sensorData;

        this.accessories = new Map(); // UUID -> PlatformAccessory
        this.instances = new Map();   // UUID -> FritzAccessory
        this.devices = new Map();     // AIN -> device
        this.deviceList = [];
        this.ready = false;
        this.failures = 0;
        this.lastSync = 0;
        this.timers = {};
        this.reportedUnsupported = new Set();
        this.buttons = this.readButtonConfig(config.buttons);
        this.reportedButtonProblems = new Set();

        this.fritzApi = new FritzApi({
            url, username: config.username || '', password: config.password, timeout: this.options.timeout, log
        });
        // One request at a time; the box gets slow and unreliable under parallel load.
        this.requestQueue = new PQueue({ concurrency: 1, interval: 50, intervalCap: 1 });

        if (api) {
            api.on('didFinishLaunching', () => this.start());
            api.on('shutdown', () => this.stop());
        }
    }

    readIntervals(user) {
        const result = {};
        for (const [key, fallback] of Object.entries(DEFAULT_INTERVALS)) {
            const value = user[key];
            if (value === undefined) {
                result[key] = fallback;
            } else if (typeof value === 'number' && value >= MIN_INTERVAL) {
                result[key] = value;
            } else {
                this.log.warn(`polling.${key} must be a number >= ${MIN_INTERVAL} (ms); using ${fallback}`);
                result[key] = fallback;
            }
        }
        if (user.batteryStatus !== undefined) {
            this.log.debug('polling.batteryStatus is no longer needed: battery levels come with the device list');
        }
        return result;
    }

    /** config.buttons -> { enabled, port, token } (token may be filled in at start) */
    readButtonConfig(user) {
        const buttons = { enabled: false, port: DEFAULT_BUTTON_PORT, token: null };
        if (!user || typeof user !== 'object' || !user.enabled) return buttons;
        buttons.enabled = true;
        if (user.port !== undefined) {
            const port = Number(user.port);
            if (Number.isInteger(port) && port > 0 && port < 65536) {
                buttons.port = port;
            } else {
                this.log.warn(`buttons.port must be a port number; using ${DEFAULT_BUTTON_PORT}`);
            }
        }
        if (user.token !== undefined && user.token !== '') {
            if (typeof user.token === 'string' && /^[A-Za-z0-9._~-]{16,}$/.test(user.token)) {
                buttons.token = user.token;
            } else {
                this.log.warn('buttons.token must be at least 16 letters, digits or -._~; generating one instead');
            }
        }
        return buttons;
    }

    // ---- homebridge hooks ------------------------------------------------

    /** Called for every accessory restored from the cache, before didFinishLaunching. */
    configureAccessory(accessory) {
        const type = { 'temperature sensor': 'temperaturesensor', 'alarm sensor': 'alarmsensor' }[accessory.context.type];
        if (type) accessory.context.type = type;
        this.accessories.set(accessory.UUID, accessory);
        this.createInstance(accessory);
    }

    createInstance(accessory) {
        const Type = Accessories[accessory.context.type];
        if (!Type) return null; // e.g. 'button' from older versions; removed on the first sync
        try {
            const instance = new Type(this, accessory);
            this.instances.set(accessory.UUID, instance);
            return instance;
        } catch (error) {
            this.log.error(`Could not set up ${accessory.displayName}: ${error.message}`);
            return null;
        }
    }

    start() {
        this.log.info(`Connecting to ${this.options.url}`);
        this.pollDeviceList();
        if (this.buttons.enabled) {
            this.startButtons().catch(error => this.log.error(`Buttons: ${error.message}`));
        }
    }

    stop() {
        Object.values(this.timers).forEach(clearTimeout);
        this.timers = {};
        this.stopped = true;
        this.instances.forEach(instance => {
            try {
                instance.cleanup();
            } catch (error) {
                this.log.debug(`cleanup failed: ${error.message}`);
            }
        });
        if (this.buttonServer) this.buttonServer.stop();
        this.fritzApi.logout();
    }

    // ---- requests --------------------------------------------------------

    /**
     * Queue an API call: fritz('setSwitchOn', ain, { priority: 10 }).
     * A trailing { priority } object is taken off the arguments.
     */
    fritz(method, ...args) {
        let priority = 0;
        const last = args[args.length - 1];
        if (last && typeof last === 'object' && Object.keys(last).length === 1 && 'priority' in last) {
            priority = last.priority;
            args.pop();
        }
        if (typeof this.fritzApi[method] !== 'function') {
            return Promise.reject(new Error(`Unknown FRITZ!Box command ${method}`));
        }
        return this.requestQueue.add(() => this.fritzApi[method](...args), { priority });
    }

    // ---- polling ---------------------------------------------------------

    schedule(name, fn, delay) {
        if (this.stopped) return;
        clearTimeout(this.timers[name]);
        this.timers[name] = setTimeout(fn, delay);
    }

    async pollDeviceList() {
        const fetchedAt = Date.now();
        let list;
        try {
            list = await this.fritz('getDeviceList');
        } catch (error) {
            this.onPollFailure(error);
            return;
        }

        const firstRun = !this.ready;
        if (this.failures > 0 && !firstRun) this.log.info('FRITZ!Box reachable again');
        this.failures = 0;
        this.ready = true;
        this.deviceList = list;
        this.devices = new Map(list.map(d => [d.ain, d]));

        if (firstRun) {
            this.log.info(`Found ${list.length} smart home device${list.length === 1 ? '' : 's'}`);
        }
        if (firstRun || Date.now() - this.lastSync >= this.discoveryInterval) {
            this.syncAccessories(list);
            this.lastSync = Date.now();
            if (this.buttons.enabled) {
                this.syncButtons().catch(error => this.log.error(`Buttons: ${error.stack || error.message}`));
            }
        }

        this.instances.forEach(instance => {
            if (!instance.ain) return;
            try {
                instance.update(this.devices.get(instance.ain), { fetchedAt });
            } catch (error) {
                this.log.error(`[${instance.name}] update failed: ${error.stack || error.message}`);
            }
        });

        if (firstRun) this.pollSwitchStates();
        this.schedule('deviceList', () => this.pollDeviceList(), this.sensorPollingInterval);
    }

    onPollFailure(error) {
        this.failures++;
        let delay = Math.min(MAX_BACKOFF, this.sensorPollingInterval * Math.pow(2, this.failures - 1));
        if (error instanceof LoginError) {
            delay = Math.max(LOGIN_RETRY, (error.blockTime || 0) * 1000);
            this.log.error(`${error.message}. Retrying in ${Math.round(delay / 1000)} s.`);
        } else if (this.failures === 1) {
            this.log.warn(`Could not read the device list: ${error.message}. Retrying.`);
        } else {
            this.log.debug(`Device list still unavailable (${this.failures}x): ${error.message}`);
        }
        // After a few failures show "No Response" rather than stale values.
        if (this.failures === 3) {
            this.log.warn('FRITZ!Box not reachable - devices show "No Response" until it is back');
            this.instances.forEach(instance => instance.ain && instance.markBoxUnreachable());
        }
        this.schedule('deviceList', () => this.pollDeviceList(), delay);
    }

    async pollSwitchStates() {
        const outlets = [...this.instances.values()].filter(i => i.type === 'outlet' && this.devices.has(i.ain));
        await Promise.all(outlets.map(outlet => this.fritz('getSwitchState', outlet.ain)
            .then(state => outlet.updateSwitchState(state))
            .catch(error => this.log.debug(`[${outlet.name}] switch state: ${error.message}`))));
        this.schedule('switchStates', () => this.pollSwitchStates(), this.statePollingInterval);
    }

    // ---- accessories -----------------------------------------------------

    syncAccessories(list) {
        const cachedWithAin = [...this.accessories.values()].some(a => a.context.ain);
        if (list.length === 0 && cachedWithAin) {
            this.log.warn('FRITZ!Box returned no smart home devices - keeping the existing accessories');
            return;
        }

        const wanted = new Set();
        for (const device of list) {
            if (!device.ain) continue;
            if (!this.deviceConfig(`${device.ain}.display`, true)) continue;
            const types = accessoryTypesFor(device)
                .filter(type => type !== 'alarmsensor' || this.deviceConfig(`${device.ain}.ContactSensor`, true));
            if (types.length === 0) {
                this.reportUnsupported(device);
                continue;
            }
            types.forEach(type => wanted.add(this.ensureAccessory(type, device).UUID));
        }
        if (this.deviceConfig('wifi.display', true)) {
            wanted.add(this.ensureAccessory('wifi').UUID);
        }
        // Buttons come from the template list and are managed by syncButtons().
        if (this.buttons.enabled) {
            this.accessories.forEach(a => a.context.type === 'urlbutton' && wanted.add(a.UUID));
        }

        const stale = [...this.accessories.values()].filter(a => !wanted.has(a.UUID));
        if (stale.length > 0) {
            this.log.info(`Removing ${stale.length} stale accessor${stale.length === 1 ? 'y' : 'ies'}: ${stale.map(a => a.displayName).join(', ')}`);
            stale.forEach(a => {
                const instance = this.instances.get(a.UUID);
                if (instance) instance.cleanup();
                this.instances.delete(a.UUID);
                this.accessories.delete(a.UUID);
            });
            this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
        }
    }

    ensureAccessory(type, device) {
        const uuid = Homebridge.hap.uuid.generate(type === 'wifi' ? 'wifi' : `${type}-${device.ain}`);
        let accessory = this.accessories.get(uuid);
        if (accessory) {
            // Persist what services need on the next start, but only write the
            // cache when something actually changed.
            if (device && JSON.stringify(accessory.context.features) !== JSON.stringify(device.features)) {
                accessory.context.features = device.features;
                this.api.updatePlatformAccessories([accessory]);
            }
            return accessory;
        }

        const name = type === 'wifi' ? this.deviceConfig('wifi.name', 'Guest WLAN') : device.name;
        const category = {
            thermostat: Homebridge.hap.Categories.THERMOSTAT,
            outlet: Homebridge.hap.Categories.OUTLET,
            wifi: Homebridge.hap.Categories.SWITCH
        }[type] || Homebridge.hap.Categories.SENSOR;

        accessory = new PlatformAccessory(name, uuid, category);
        accessory.context.type = type;
        if (device) {
            accessory.context.ain = device.ain;
            accessory.context.features = device.features;
        }
        this.accessories.set(uuid, accessory);
        this.createInstance(accessory);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        const label = { temperaturesensor: 'sensor', alarmsensor: 'contact sensor', wifi: 'guest WLAN' }[type] || type;
        this.log.info(`Added ${label} accessory: ${name}`);
        return accessory;
    }

    // ---- buttons (FRITZ!Box "URL aufrufen" templates) ---------------------

    async startButtons() {
        const { port } = this.buttons;
        this.buttons.token = this.buttons.token || this.storedButtonToken();
        const boxHost = new URL(this.options.url).hostname.replace(/^\[|\]$/g, '');
        const server = new ButtonServer({
            port, token: this.buttons.token, boxHost, log: this.log,
            onPress: (slug, type) => this.pressButton(slug, type)
        });
        try {
            await server.start();
        } catch (error) {
            const reason = error.code === 'EADDRINUSE' ? `port ${port} is already in use - set another buttons.port` : error.message;
            this.log.error(`Buttons are not available: ${reason}`);
            this.buttons.failed = true;
            return;
        }
        if (this.stopped) return server.stop();
        this.buttonServer = server;
        const address = await localAddressFacing(boxHost) || '<homebridge address>';
        this.log.info(`Buttons: listening on port ${port}. To add a button, create a FRITZ!Box template "URL aufrufen" ` +
            `with the URL http://${address}:${port}/press/<name> and the header "Authorization: Bearer ${this.buttons.token}". ` +
            'A second template for the same URL with ?type=double or ?type=long fires that slot of the same HomeKit button.');
    }

    /** A random token, created once and kept in Homebridge's storage folder. */
    storedButtonToken() {
        const file = path.join(this.api.user.storagePath(), 'fritzbox-smarthome.json');
        let stored = {};
        try {
            stored = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
            // first start
        }
        if (typeof stored.buttonToken === 'string' && stored.buttonToken.length >= 16) return stored.buttonToken;
        stored.buttonToken = crypto.randomBytes(16).toString('hex');
        fs.writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
        return stored.buttonToken;
    }

    /** Read the box's templates and add, update or remove button accessories. */
    async syncButtons() {
        if (this.syncingButtons || !this.buttons.token || this.buttons.failed) return;
        this.syncingButtons = true;
        try {
            let templates;
            try {
                templates = await this.fritz('getHttpTemplates');
                this.buttonTemplateError = null;
            } catch (error) {
                const message = error.status === 404
                    ? 'Buttons need FRITZ!OS 8 or later (the FRITZ!Box has no REST API) - keeping existing buttons'
                    : `Could not read the FRITZ!Box templates (${error.message}) - keeping existing buttons`;
                if (this.buttonTemplateError !== message) this.log.warn(message);
                this.buttonTemplateError = message;
                return;
            }
            if (this.buttonServer) await this.buttonServer.refreshBoxAddresses();

            const { buttons, problems } = buttonsFromTemplates(templates, this.buttons);
            problems.filter(p => !this.reportedButtonProblems.has(p)).forEach(p => {
                this.log.warn(`${p}. Expected header: "Authorization: Bearer ${this.buttons.token}"`);
            });
            this.reportedButtonProblems = new Set(problems);

            const wanted = new Set();
            const hidden = new Set();
            for (const button of buttons.values()) {
                if (this.buttonHidden(button)) {
                    hidden.add(button.slug);
                    continue;
                }
                wanted.add(this.ensureButtonAccessory(button).UUID);
            }
            this.hiddenButtons = hidden;

            const stale = [...this.accessories.values()].filter(a => a.context.type === 'urlbutton' && !wanted.has(a.UUID));
            if (stale.length > 0) {
                this.log.info(`Removing button${stale.length === 1 ? '' : 's'} without a template: ${stale.map(a => a.context.name || a.displayName).join(', ')}`);
                stale.forEach(a => {
                    this.instances.delete(a.UUID);
                    this.accessories.delete(a.UUID);
                });
                this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
            }
        } finally {
            this.syncingButtons = false;
        }
    }

    ensureButtonAccessory(button) {
        const uuid = Homebridge.hap.uuid.generate(`urlbutton-${button.slug}`);
        let accessory = this.accessories.get(uuid);
        if (accessory) {
            const instance = this.instances.get(uuid);
            if (instance && instance.updateButton(button)) this.api.updatePlatformAccessories([accessory]);
            return accessory;
        }
        accessory = new PlatformAccessory(button.name, uuid, Homebridge.hap.Categories.PROGRAMMABLE_SWITCH);
        accessory.context.type = 'urlbutton';
        accessory.context.slug = button.slug;
        accessory.context.name = button.name;
        accessory.context.types = button.types;
        this.accessories.set(uuid, accessory);
        this.createInstance(accessory);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        const extra = button.types.filter(t => t !== 'single');
        this.log.info(`Added button accessory: ${button.name} (/press/${button.slug}${extra.length ? `, also ${extra.join(' and ')} press` : ''})`);
        return accessory;
    }

    /**
     * devices["<template name>"].display or devices["press/<name>"].display set
     * to false hides a button, like any other device.
     */
    buttonHidden(button) {
        const devices = this.config.devices || {};
        return [devices[button.name], devices[`press/${button.slug}`]]
            .some(entry => entry && typeof entry === 'object' && entry.display === false);
    }

    /** Called by the button listener. */
    pressButton(slug, type) {
        if (this.hiddenButtons && this.hiddenButtons.has(slug)) {
            this.log.debug(`Button /press/${slug} pressed, but hidden in the configuration`);
            return 'hidden';
        }
        const instance = [...this.instances.values()].find(i => i.type === 'urlbutton' && i.slug === slug);
        return instance ? instance.press(type) : 'unknown';
    }

    reportUnsupported(device) {
        if (this.reportedUnsupported.has(device.ain)) return;
        this.reportedUnsupported.add(device.ain);
        const kind = device.features.hasBlind ? 'blind' : device.features.hasLight ? 'light' : 'device';
        this.log.info(`${device.name} (${device.productname}) is a ${kind}, which this plugin does not support yet - skipped`);
    }

    // ---- lookups ---------------------------------------------------------

    getDevice(ain) {
        return this.devices.get(stripAin(ain)) || {};
    }

    getName(ain) {
        return this.getDevice(ain).name || ain;
    }

    /**
     * Per-device options from config.devices, looked up by AIN (without
     * spaces) or by the device name shown in the FRITZ!Box: deviceConfig('<ain>.display', true).
     * Other keys (e.g. 'wifi.name') are plain paths.
     */
    deviceConfig(key, defaultValue) {
        const dot = key.indexOf('.');
        const id = dot < 0 ? key : key.slice(0, dot);
        const prop = dot < 0 ? undefined : key.slice(dot + 1);
        const devices = this.config.devices || {};
        const candidates = [devices[id]];
        const device = this.devices.get(stripAin(id));
        if (device && device.name) candidates.push(devices[device.name]);
        for (const entry of candidates) {
            if (entry === undefined || entry === null) continue;
            if (prop === undefined) return entry;
            if (typeof entry === 'object' && entry[prop] !== undefined) return entry[prop];
        }
        return defaultValue;
    }
}
