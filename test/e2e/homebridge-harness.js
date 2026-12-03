'use strict';

/**
 * Runs a real Homebridge child process with this plugin and talks to it over HAP.
 *
 * Homebridge is started in insecure mode (-I), which lets HAP requests through
 * without pairing when they carry the PIN as Authorization header. That is the
 * same mechanism homebridge-config-ui-x uses to control accessories, so reads
 * go through the plugin's onGet/onSet handlers exactly as they would for the
 * Home app.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
// E2E_PLUGIN_PATH runs the suite against another checkout (e.g. to compare versions)
const PLUGIN_PATH = process.env.E2E_PLUGIN_PATH || REPO_ROOT;
const HOMEBRIDGE_BIN = path.join(REPO_ROOT, 'node_modules', 'homebridge', 'bin', 'homebridge.js');
const PIN = '031-45-154';

// HAP status codes as returned in characteristic read/write responses
const HAP_STATUS = { SUCCESS: 0, SERVICE_COMMUNICATION_FAILURE: -70402, RESOURCE_BUSY: -70403 };

// Apple-defined types are reported in short form ("25") by HAP; expand them.
function fullUuid(type) {
    const t = String(type).toUpperCase();
    return t.length === 36 ? t : `${t.padStart(8, '0')}-0000-1000-8000-0026BB765291`;
}

// Short names for the types the tests look at.
const TYPES = {
    // services
    AccessoryInformation: '3E', Thermostat: '4A', Battery: '96', Outlet: '47', Switch: '49',
    TemperatureSensor: '8A', HumiditySensor: '82', ContactSensor: '80',
    StatelessProgrammableSwitch: '89', Lightbulb: '43', WindowCovering: '8C',
    // characteristics
    Name: '23', On: '25', OutletInUse: '26', CurrentTemperature: '11', TargetTemperature: '35',
    CurrentHeatingCoolingState: 'F', TargetHeatingCoolingState: '33', BatteryLevel: '68',
    StatusLowBattery: '79', CurrentRelativeHumidity: '10', ContactSensorState: '6A',
    StatusFault: '77', StatusActive: '75', ProgrammableSwitchEvent: '73', ServiceLabelIndex: 'CB',
    SerialNumber: '30', Model: '21', FirmwareRevision: '52', Manufacturer: '20',
    // Eve
    EvePower: 'E863F10D-079E-48FF-8F27-9C2605A29F52',
    EveEnergy: 'E863F10C-079E-48FF-8F27-9C2605A29F52',
    EveVoltage: 'E863F10A-079E-48FF-8F27-9C2605A29F52'
};
const typeUuid = name => fullUuid(TYPES[name] || name);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

function randomMac() {
    return Array.from(crypto.randomBytes(6)).map((b, i) => (i === 0 ? (b & 0xfc) : b).toString(16).padStart(2, '0').toUpperCase()).join(':');
}

async function waitFor(fn, { timeout = 10000, interval = 100, message = 'condition' } = {}) {
    const deadline = Date.now() + timeout;
    let lastError;
    while (Date.now() < deadline) {
        try {
            const result = await fn();
            if (result) return result;
        } catch (error) {
            lastError = error;
        }
        await sleep(interval);
    }
    throw new Error(`Timed out after ${timeout} ms waiting for ${message}${lastError ? `: ${lastError.message}` : ''}`);
}

class Homebridge {
    /**
     * @param {object} platformConfig the FRITZ!Box platform block
     * @param {object} [opts]
     * @param {string} [opts.storagePath] reuse a storage dir (to test restarts with cached accessories)
     */
    constructor(platformConfig, opts = {}) {
        this.platformConfig = platformConfig;
        this.storagePath = opts.storagePath || fs.mkdtempSync(path.join(os.tmpdir(), 'hb-fritz-e2e-'));
        this.ownsStorage = !opts.storagePath;
        this.mac = opts.mac || randomMac();
        this.output = '';
        this.exitCode = undefined;
    }

    get cachedAccessoriesPath() {
        return path.join(this.storagePath, 'accessories', 'cachedAccessories');
    }

    cachedAccessories() {
        try {
            return JSON.parse(fs.readFileSync(this.cachedAccessoriesPath, 'utf8'));
        } catch (e) {
            return [];
        }
    }

    async start({ waitForAccessories } = {}) {
        this.port = this.port || await freePort();
        const config = {
            bridge: { name: 'FRITZ E2E', username: this.mac, port: this.port, pin: PIN, advertiser: 'ciao', bind: ['127.0.0.1'] },
            accessories: [],
            platforms: [this.platformConfig]
        };
        fs.writeFileSync(path.join(this.storagePath, 'config.json'), JSON.stringify(config, null, 2));

        this.output = '';
        this.exitCode = undefined;
        this.proc = spawn(process.execPath, [HOMEBRIDGE_BIN, '-I', '-D', '-T', '-Q', '--strict-plugin-resolution',
            '-U', this.storagePath, '-P', PLUGIN_PATH], {
            env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const collect = chunk => {
            this.output += chunk.toString();
            if (process.env.E2E_VERBOSE) process.stdout.write(chunk);
        };
        this.proc.stdout.on('data', collect);
        this.proc.stderr.on('data', collect);
        this.proc.on('exit', code => { this.exitCode = code; });

        await this.waitForLog(/is running on port \d+/, 30000);
        if (waitForAccessories) {
            await waitFor(async () => {
                const names = (await this.accessories()).map(a => a.name);
                return waitForAccessories.every(n => names.includes(n));
            }, { timeout: 20000, message: `accessories ${waitForAccessories.join(', ')}` });
        }
        return this;
    }

    async stop() {
        if (!this.proc || this.exitCode !== undefined) return;
        const exited = new Promise(resolve => this.proc.once('exit', resolve));
        this.proc.kill('SIGTERM');
        const timer = setTimeout(() => this.proc.kill('SIGKILL'), 8000);
        await exited;
        clearTimeout(timer);
    }

    async dispose() {
        await this.stop();
        if (this.ownsStorage) fs.rmSync(this.storagePath, { recursive: true, force: true });
    }

    /** Log lines since the given offset (use logMark() to get one). */
    logSince(mark = 0) {
        return this.output.slice(mark);
    }

    logMark() {
        return this.output.length;
    }

    async waitForLog(pattern, timeout = 10000, since = 0) {
        return waitFor(() => {
            if (this.exitCode !== undefined) {
                throw new Error(`homebridge exited with code ${this.exitCode}:\n${this.output.slice(-3000)}`);
            }
            return pattern.test(this.output.slice(since));
        }, { timeout, message: `log ${pattern}` }).catch(error => {
            error.message += `\n--- homebridge output (tail) ---\n${this.output.slice(-4000)}`;
            throw error;
        });
    }

    // ---- HAP over HTTP ---------------------------------------------------

    request(method, urlPath, body) {
        return new Promise((resolve, reject) => {
            const payload = body ? JSON.stringify(body) : undefined;
            const req = http.request({
                host: '127.0.0.1', port: this.port, method, path: urlPath,
                headers: {
                    Authorization: PIN,
                    'Content-Type': 'application/hap+json',
                    ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
                },
                timeout: 15000
            }, res => {
                let data = '';
                res.on('data', c => { data += c; });
                res.on('end', () => {
                    let json = null;
                    try { json = data ? JSON.parse(data) : null; } catch (e) { /* not JSON */ }
                    resolve({ status: res.statusCode, body: json, raw: data });
                });
            });
            req.on('timeout', () => req.destroy(new Error(`HAP ${method} ${urlPath} timed out`)));
            req.on('error', reject);
            if (payload) req.write(payload);
            req.end();
        });
    }

    /**
     * All bridged accessories, flattened to
     *   { aid, name, services: [{ type, iid, name, characteristics: [{ type, iid, value, ... }] }] }
     * The bridge itself (aid 1) is left out.
     */
    async accessories() {
        const res = await this.request('GET', '/accessories');
        if (res.status !== 200) throw new Error(`GET /accessories -> ${res.status} ${res.raw}`);
        return res.body.accessories.filter(a => a.aid !== 1).map(a => {
            const services = a.services.map(s => {
                const nameChar = s.characteristics.find(c => fullUuid(c.type) === typeUuid('Name'));
                return {
                    type: fullUuid(s.type), iid: s.iid, name: nameChar && nameChar.value,
                    characteristics: s.characteristics.map(c => ({ ...c, type: fullUuid(c.type) }))
                };
            });
            const info = services.find(s => s.type === typeUuid('AccessoryInformation'));
            return { aid: a.aid, name: info && info.name, services };
        });
    }

    async accessory(name) {
        const all = await this.accessories();
        const acc = all.find(a => a.name === name);
        if (!acc) throw new Error(`No accessory named "${name}". Have: ${all.map(a => a.name).join(', ')}`);
        return acc;
    }

    /** Locate a characteristic: { aid, iid, ... } */
    async characteristic(accessoryName, serviceType, charType, serviceIndex = 0) {
        const acc = await this.accessory(accessoryName);
        const services = acc.services.filter(s => s.type === typeUuid(serviceType));
        const service = services[serviceIndex];
        if (!service) throw new Error(`"${accessoryName}" has no ${serviceType} service #${serviceIndex}`);
        const ch = service.characteristics.find(c => c.type === typeUuid(charType));
        if (!ch) throw new Error(`"${accessoryName}" ${serviceType} has no ${charType} characteristic`);
        return { aid: acc.aid, ...ch };
    }

    /** Read through the plugin's get handler. Returns { value, status }. */
    async read(accessoryName, serviceType, charType, serviceIndex = 0) {
        const { aid, iid, format } = await this.characteristic(accessoryName, serviceType, charType, serviceIndex);
        const res = await this.request('GET', `/characteristics?id=${aid}.${iid}`);
        const c = res.body && res.body.characteristics && res.body.characteristics[0];
        if (!c) throw new Error(`Bad read response ${res.status}: ${res.raw}`);
        // HAP sends booleans as 0/1
        const value = format === 'bool' && typeof c.value === 'number' ? c.value === 1 : c.value;
        return { value, status: c.status || 0 };
    }

    async value(accessoryName, serviceType, charType, serviceIndex = 0) {
        const r = await this.read(accessoryName, serviceType, charType, serviceIndex);
        if (r.status) throw new Error(`Read ${accessoryName}/${serviceType}/${charType} failed with HAP status ${r.status}`);
        return r.value;
    }

    /** Write through the plugin's set handler. Returns the HAP status (0 = ok). */
    async write(accessoryName, serviceType, charType, value, serviceIndex = 0) {
        const { aid, iid } = await this.characteristic(accessoryName, serviceType, charType, serviceIndex);
        const res = await this.request('PUT', '/characteristics', { characteristics: [{ aid, iid, value }] });
        if (res.status === 204) return 0;
        const c = res.body && res.body.characteristics && res.body.characteristics[0];
        return c ? c.status : res.status;
    }

    /** Poll a characteristic until it satisfies the predicate (or equals the value). */
    async waitForValue(accessoryName, serviceType, charType, expected, timeout = 10000, serviceIndex = 0) {
        const test = typeof expected === 'function' ? expected : v => v === expected;
        let last;
        try {
            return await waitFor(async () => {
                last = await this.read(accessoryName, serviceType, charType, serviceIndex);
                return last.status === 0 && test(last.value);
            }, { timeout, interval: 250, message: `${accessoryName}/${serviceType}/${charType}` });
        } catch (error) {
            error.message += ` (last: ${JSON.stringify(last)})`;
            throw error;
        }
    }

    /**
     * Subscribe to a characteristic's events the way a HomeKit controller does
     * (PUT /characteristics with ev: true on a kept-open connection). Needed for
     * event-only characteristics such as ProgrammableSwitchEvent.
     * Returns { events: [value, ...], waitForEvents(count, timeout), close() }.
     */
    async subscribe(accessoryName, serviceType, charType, serviceIndex = 0) {
        const { aid, iid } = await this.characteristic(accessoryName, serviceType, charType, serviceIndex);
        const socket = net.connect(this.port, '127.0.0.1');
        const events = [];
        let buffer = Buffer.alloc(0);
        let acknowledge;
        const acknowledged = new Promise((resolve, reject) => {
            acknowledge = resolve;
            socket.once('error', reject);
        });

        socket.on('data', chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            for (;;) {
                const end = buffer.indexOf('\r\n\r\n');
                if (end < 0) return;
                const head = buffer.slice(0, end).toString();
                const length = Number((/content-length:\s*(\d+)/i.exec(head) || [])[1] || 0);
                if (buffer.length < end + 4 + length) return;
                const body = buffer.slice(end + 4, end + 4 + length).toString();
                buffer = buffer.slice(end + 4 + length);
                if (head.startsWith('EVENT/1.0')) {
                    const parsed = JSON.parse(body);
                    parsed.characteristics
                        .filter(c => c.aid === aid && c.iid === iid)
                        .forEach(c => events.push(c.value));
                } else {
                    acknowledge(Number(head.split(' ')[1]));
                }
            }
        });

        const payload = JSON.stringify({ characteristics: [{ aid, iid, ev: true }] });
        socket.write(`PUT /characteristics HTTP/1.1\r\nHost: 127.0.0.1:${this.port}\r\nAuthorization: ${PIN}\r\n` +
            `Content-Type: application/hap+json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
        const status = await acknowledged;
        if (status !== 204 && status !== 207) {
            socket.destroy();
            throw new Error(`Subscribing to ${accessoryName}/${charType} failed with HTTP ${status}`);
        }
        return {
            events,
            waitForEvents: (count, timeout = 5000) => waitFor(() => events.length >= count,
                { timeout, interval: 50, message: `${count} event(s) from ${accessoryName}/${charType} (got ${events.length})` }),
            close: () => socket.destroy()
        };
    }

    async waitForStatus(accessoryName, serviceType, charType, status, timeout = 10000) {
        let last;
        try {
            return await waitFor(async () => {
                last = await this.read(accessoryName, serviceType, charType);
                return last.status === status;
            }, { timeout, interval: 250, message: `${accessoryName}/${charType} status ${status}` });
        } catch (error) {
            error.message += ` (last: ${JSON.stringify(last)})`;
            throw error;
        }
    }
}

module.exports = { Homebridge, HAP_STATUS, TYPES, typeUuid, waitFor, sleep, freePort, PIN };
