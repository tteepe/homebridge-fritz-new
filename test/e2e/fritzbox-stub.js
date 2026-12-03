'use strict';

/**
 * A FRITZ!Box stand-in for end-to-end tests.
 *
 * Implements the parts of FRITZ!OS the plugin talks to:
 *   - /login_sid.lua          MD5 (legacy) and PBKDF2 (version=2) challenge-response login
 *   - /webservices/homeautoswitch.lua   AHA HTTP interface (device list, switch, thermostat commands)
 *   - /data.lua (page=wGuest) guest WLAN via the web UI (the plugin's "tr64Fallback")
 *   - TR-064 on a second port: /tr64desc.xml and WLANConfiguration SOAP actions with Digest auth
 *   - /api/v0/smarthome/... (FRITZ!OS 8 REST API): template list and template configuration
 *   - applying a "URL aufrufen" template: the stub sends the template's HTTP request (applyTemplate)
 *
 * Behaviour copied from a real FRITZ!OS 8.51 box:
 *   - an invalid or expired SID gets HTTP 403
 *   - a command that does not apply to a device (e.g. gethkrtsoll on a sensor) gets HTTP 500
 *   - an unreachable device answers switch/power queries with "inval"
 *   - the REST API answers an invalid session with HTTP 400 and error code 3001
 *   - a "URL aufrufen" template is sent as a plain request with the template's
 *     header lines and "Connection: close", from the box's own address
 *
 * Tests change `devices` directly and use the fault helpers to simulate a
 * misbehaving box. Every request is recorded in `requests`.
 */

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { defaultDevices } = require('./fixtures');

const AHA_PATH = '/webservices/homeautoswitch.lua';
const TR64_REALM = 'F!Box SOAP-Auth';

const md5 = (s, enc) => crypto.createHash('md5').update(s, enc).digest('hex');
const stripAin = ain => String(ain || '').replace(/\s/g, '');
const escapeXml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function renderElement(tag, value) {
    if (Array.isArray(value)) return value.map(v => renderElement(tag, v)).join('');
    if (value !== null && typeof value === 'object') {
        const attrs = value.$ ? Object.entries(value.$).map(([k, v]) => ` ${k}="${escapeXml(v)}"`).join('') : '';
        const children = Object.entries(value).filter(([k]) => k !== '$').map(([k, v]) => renderElement(k, v)).join('');
        return `<${tag}${attrs}>${children}</${tag}>`;
    }
    return `<${tag}>${escapeXml(value === undefined || value === null ? '' : value)}</${tag}>`;
}

class FritzBoxStub {
    constructor({ username = 'homebridge', password = 'secret', devices = defaultDevices(), restApi = true } = {}) {
        this.username = username;
        this.password = password;
        this.devices = devices;
        this.guestWlan = { enabled: false, ssid: 'FRITZ!Box Gastzugang' };
        this.restApi = restApi;
        this.templates = [];
        this.nextTemplate = 1;
        this.sessions = new Set();
        this.requests = [];
        this.faults = [];
        this.logins = { md5: 0, pbkdf2: 0, failed: 0 };
        this.challenge = null;
        this.nonce = crypto.randomBytes(8).toString('hex').toUpperCase();
    }

    // ---- lifecycle -------------------------------------------------------

    async start() {
        this.server = http.createServer((req, res) => this.handle(req, res, 'http'));
        this.tr64Server = http.createServer((req, res) => this.handle(req, res, 'tr64'));
        for (const s of [this.server, this.tr64Server]) {
            s.keepAliveTimeout = 1000;
            await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
        }
        this.port = this.server.address().port;
        this.tr64Port = this.tr64Server.address().port;
        this.url = `http://127.0.0.1:${this.port}`;
        return this;
    }

    async stop() {
        for (const s of [this.server, this.tr64Server]) {
            if (!s) continue;
            s.closeAllConnections();
            await new Promise(resolve => s.close(resolve));
        }
    }

    // ---- test helpers ----------------------------------------------------

    device(ain) {
        const d = this.devices.find(dev => stripAin(dev.$.identifier) === stripAin(ain));
        if (!d) throw new Error(`stub: no device ${ain}`);
        return d;
    }

    /** Drop all sessions, as a box reboot or a 20-minute idle timeout would. */
    expireSessions() {
        this.sessions.clear();
    }

    /**
     * Make matching requests misbehave.
     *   match:  { cmd, ain, path } (all optional) or a predicate (req) => boolean
     *   action: 'empty' | 'status:<code>' | 'hang' | 'reset' | 'garbage'
     *   times:  how often (default: until removed)
     */
    addFault(match, action, times = Infinity) {
        const fault = { match, action, times };
        this.faults.push(fault);
        return () => { this.faults = this.faults.filter(f => f !== fault); };
    }

    clearFaults() {
        this.faults = [];
    }

    resetRequests() {
        this.requests = [];
    }

    countRequests(filter = {}) {
        return this.requests.filter(r =>
            (filter.cmd === undefined || r.cmd === filter.cmd) &&
            (filter.ain === undefined || r.ain === stripAin(filter.ain)) &&
            (filter.path === undefined || r.path === filter.path)
        ).length;
    }

    // ---- templates -----------------------------------------------------------

    /** Add a "URL aufrufen" template; returns its UID. */
    addUrlTemplate({ name, url, header = '', method = 'GET', body = '' }) {
        const uid = `tmp000000-${String(this.nextTemplate++).padStart(9, '0')}`;
        this.templates.push({ uid, name, applyType: ['httpRequest'], request: { url, method, header, body } });
        return uid;
    }

    /** A template of another kind (e.g. thermostat schedule), which buttons must ignore. */
    addOtherTemplate(name, applyType = ['thermostatTimetable']) {
        const uid = `tmp000000-${String(this.nextTemplate++).padStart(9, '0')}`;
        this.templates.push({ uid, name, applyType });
        return uid;
    }

    template(uid) {
        const t = this.templates.find(x => x.uid === uid);
        if (!t) throw new Error(`stub: no template ${uid}`);
        return t;
    }

    removeTemplate(uid) {
        this.templates = this.templates.filter(t => t.uid !== uid);
    }

    /**
     * Apply a template as a widget press would: send its HTTP request.
     * Resolves to { status, body } of the answer (or { error }).
     */
    applyTemplate(uid, { localAddress = '127.0.0.1' } = {}) {
        const { request } = this.template(uid);
        const url = new URL(request.url);
        const headers = { Connection: 'close' };
        for (const line of String(request.header || '').split(/\r?\n/)) {
            const colon = line.indexOf(':');
            if (colon > 0) headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
        }
        if (request.body) headers['Content-Length'] = Buffer.byteLength(request.body);
        return new Promise(resolve => {
            const req = http.request({
                host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 80, path: url.pathname + url.search,
                method: request.method || 'GET', headers, localAddress, agent: false, timeout: 5000
            }, res => {
                let data = '';
                res.on('data', c => { data += c; });
                res.on('end', () => resolve({ status: res.statusCode, body: data.trim() }));
            });
            req.on('timeout', () => req.destroy(new Error('timeout')));
            req.on('error', error => resolve({ error: error.message }));
            if (request.body) req.write(request.body);
            req.end();
        });
    }

    commands(cmd) {
        return this.requests.filter(r => r.cmd === cmd);
    }

    // ---- request handling ------------------------------------------------

    async handle(req, res, kind) {
        const url = new URL(req.url, 'http://stub');
        const body = await new Promise(resolve => {
            let data = '';
            req.on('data', c => { data += c; });
            req.on('end', () => resolve(data));
        });
        const params = Object.fromEntries(url.searchParams);
        if (req.method === 'POST' && /x-www-form-urlencoded/.test(req.headers['content-type'] || '')) {
            Object.assign(params, Object.fromEntries(new URLSearchParams(body)));
        }

        const entry = {
            kind, method: req.method, path: url.pathname,
            cmd: params.switchcmd || (url.pathname.startsWith('/api/v0/') ? `rest:${url.pathname.slice(8)}` : undefined),
            ain: params.ain !== undefined ? stripAin(params.ain) : undefined,
            param: params.param, sid: params.sid, time: Date.now()
        };
        if (kind === 'tr64' && req.headers.soapaction) {
            entry.cmd = String(req.headers.soapaction).split('#')[1];
        }
        this.requests.push(entry);

        const fault = this.faults.find(f => f.times > 0 && (typeof f.match === 'function' ? f.match(entry) :
            Object.entries(f.match).every(([k, v]) => (k === 'ain' ? stripAin(v) : v) === entry[k])));
        if (fault) {
            fault.times--;
            if (fault.action === 'hang') return; // never answer; the client must time out
            if (fault.action === 'reset') return req.socket.destroy();
            if (fault.action === 'empty') return this.send(res, 200, '');
            if (fault.action === 'garbage') return this.send(res, 200, '<html><body>Bitte warten</body></html>', 'text/html');
            const status = /^status:(\d+)$/.exec(fault.action);
            if (status) return this.send(res, Number(status[1]), '');
        }

        try {
            if (kind === 'tr64') return this.handleTr64(req, res, url, body);
            if (url.pathname === '/login_sid.lua') return this.handleLogin(res, params);
            if (url.pathname === AHA_PATH) return this.handleAha(res, params);
            if (url.pathname === '/data.lua') return this.handleDataLua(res, params);
            if (url.pathname.startsWith('/api/v0/')) return this.handleRest(req, res, url);
            return this.send(res, 404, 'Not found');
        } catch (error) {
            return this.send(res, 500, String(error && error.stack || error));
        }
    }

    send(res, status, body, type = 'text/plain; charset=utf-8') {
        res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
    }

    // ---- REST API (FRITZ!OS 8) -------------------------------------------

    handleRest(req, res, url) {
        if (!this.restApi) return this.send(res, 404, '<html><body>404 Not Found</body></html>', 'text/html');
        const json = (status, value) => this.send(res, status, JSON.stringify(value), 'application/json; charset=utf-8');
        const denied = () => json(400, { errors: [{ message: `permission denied: ${url.pathname}`, code: 3001 }] });
        const sid = /^AVM-SID\s+(\S+)$/.exec(req.headers.authorization || '');
        if (!sid || !this.sessions.has(sid[1])) return denied();

        const summary = t => ({
            name: t.name, ain: t.uid, UID: t.uid, applyType: t.applyType,
            template: { memberUnitUids: [], isAutoCreated: false, memberType: 'none' }
        });
        if (url.pathname === '/api/v0/smarthome/overview/templates') {
            return json(200, this.templates.map(summary));
        }
        const config = /^\/api\/v0\/smarthome\/configuration\/templates\/(.+)$/.exec(url.pathname);
        if (config) {
            const t = this.templates.find(x => x.uid === decodeURIComponent(config[1]));
            if (!t) return denied();
            const result = { availableDestinations: {}, delayTime: 0, ...summary(t) };
            if (t.request) result.template.interfaces = { httpRequestInterface: { ...t.request } };
            return json(200, result);
        }
        return denied();
    }

    // ---- login_sid.lua ---------------------------------------------------

    sessionInfo(sid, challenge) {
        return '<?xml version="1.0" encoding="utf-8"?><SessionInfo>' +
            `<SID>${sid}</SID><Challenge>${challenge}</Challenge><BlockTime>0</BlockTime><Rights></Rights>` +
            `<Users><User last="1">${escapeXml(this.username)}</User></Users></SessionInfo>`;
    }

    handleLogin(res, params) {
        if (params.logout !== undefined) {
            this.sessions.delete(params.sid);
            return this.send(res, 200, this.sessionInfo('0000000000000000', this.newChallenge(false)), 'text/xml');
        }
        if (params.sid && this.sessions.has(params.sid)) {
            return this.send(res, 200, this.sessionInfo(params.sid, this.challenge || this.newChallenge(false)), 'text/xml');
        }
        if (params.response !== undefined) {
            const ok = (params.username || '') === this.username && this.checkResponse(params.response);
            if (!ok) {
                this.logins.failed++;
                return this.send(res, 200, this.sessionInfo('0000000000000000', this.newChallenge(false)), 'text/xml');
            }
            const sid = crypto.randomBytes(8).toString('hex');
            this.sessions.add(sid);
            return this.send(res, 200, this.sessionInfo(sid, this.challenge), 'text/xml');
        }
        return this.send(res, 200, this.sessionInfo('0000000000000000', this.newChallenge(params.version === '2')), 'text/xml');
    }

    newChallenge(pbkdf2) {
        if (pbkdf2) {
            const salt1 = crypto.randomBytes(16).toString('hex');
            const salt2 = crypto.randomBytes(16).toString('hex');
            // Real boxes use ~10000 / 1000 iterations; fewer keep the tests fast.
            this.challenge = `2$1000$${salt1}$100$${salt2}`;
        } else {
            this.challenge = crypto.randomBytes(4).toString('hex');
        }
        return this.challenge;
    }

    checkResponse(response) {
        const challenge = this.challenge;
        if (!challenge) return false;
        if (challenge.startsWith('2$')) {
            const [, iter1, salt1, iter2, salt2] = challenge.split('$');
            const hash1 = crypto.pbkdf2Sync(Buffer.from(this.password, 'utf8'), Buffer.from(salt1, 'hex'), Number(iter1), 32, 'sha256');
            const hash2 = crypto.pbkdf2Sync(hash1, Buffer.from(salt2, 'hex'), Number(iter2), 32, 'sha256');
            const ok = response === `${salt2}$${hash2.toString('hex')}`;
            if (ok) this.logins.pbkdf2++;
            return ok;
        }
        // Legacy MD5: response = challenge-md5(utf16le("challenge-password"))
        const ok = response === `${challenge}-${md5(`${challenge}-${this.password}`, 'utf16le')}`;
        if (ok) this.logins.md5++;
        return ok;
    }

    // ---- homeautoswitch.lua ----------------------------------------------

    handleAha(res, params) {
        if (!params.sid || !this.sessions.has(params.sid)) {
            return this.send(res, 403, '');
        }
        const cmd = params.switchcmd;
        const reply = text => this.send(res, 200, `${text}\n`);
        // FRITZ!OS 8.51 answers commands that do not apply to a device with HTTP 500 and no body
        const notApplicable = () => this.send(res, 500, '');

        if (cmd === 'getdevicelistinfos') {
            return this.send(res, 200, `<devicelist version="1" fwversion="8.51">${this.devices.map(d => renderElement('device', d)).join('')}</devicelist>`, 'text/xml');
        }
        if (cmd === 'getswitchlist') {
            return reply(this.devices.filter(d => d.switch).map(d => stripAin(d.$.identifier)).join(','));
        }
        if (cmd === 'gettriggerlistinfos') {
            return this.send(res, 200, '<triggerlist version="1"></triggerlist>', 'text/xml');
        }

        let device;
        try {
            device = this.device(params.ain);
        } catch (e) {
            return this.send(res, 400, '');
        }
        const online = String(device.present) === '1';

        switch (cmd) {
        case 'getdeviceinfos':
            return this.send(res, 200, renderElement('device', device), 'text/xml');
        case 'getswitchpresent':
            return reply(online ? '1' : '0');
        case 'getswitchname':
            return reply(device.name);
        case 'getswitchstate':
            if (!device.switch) return notApplicable();
            return reply(online ? String(device.switch.state) : 'inval');
        case 'setswitchon':
        case 'setswitchoff':
        case 'setswitchtoggle': {
            if (!device.switch) return notApplicable();
            if (!online) return reply('inval');
            const next = cmd === 'setswitchon' ? 1 : cmd === 'setswitchoff' ? 0 : 1 - Number(device.switch.state);
            device.switch.state = next;
            if (device.simpleonoff) device.simpleonoff.state = next;
            return reply(String(next));
        }
        case 'getswitchpower':
            if (!device.powermeter) return notApplicable();
            return reply(online ? String(device.powermeter.power) : 'inval');
        case 'getswitchenergy':
            if (!device.powermeter) return notApplicable();
            return reply(online ? String(device.powermeter.energy) : 'inval');
        case 'gettemperature':
            if (!device.temperature) return notApplicable();
            return reply(online ? String(device.temperature.celsius) : 'inval');
        case 'gethkrtsoll':
            if (!device.hkr) return notApplicable();
            return reply(String(device.hkr.tsoll));
        case 'gethkrkomfort':
            if (!device.hkr) return notApplicable();
            return reply(String(device.hkr.komfort));
        case 'gethkrabsenk':
            if (!device.hkr) return notApplicable();
            return reply(String(device.hkr.absenk));
        case 'sethkrtsoll': {
            if (!device.hkr) return notApplicable();
            const value = Number(params.param);
            const valid = value === 253 || value === 254 || (Number.isInteger(value) && value >= 16 && value <= 56);
            if (!valid) return this.send(res, 400, '');
            device.hkr.tsoll = value;
            return reply(String(value));
        }
        default:
            return this.send(res, 400, '');
        }
    }

    // ---- data.lua (web UI guest WLAN) ------------------------------------

    handleDataLua(res, params) {
        if (!params.sid || !this.sessions.has(params.sid)) return this.send(res, 403, '');
        if (params.page !== 'wGuest') return this.send(res, 404, '');
        if (params.apply !== undefined && params.active !== undefined) {
            this.guestWlan.enabled = params.active === '1';
        }
        return this.send(res, 200, JSON.stringify({ data: { active: this.guestWlan.enabled ? '1' : '0' } }), 'application/json');
    }

    // ---- TR-064 ----------------------------------------------------------

    handleTr64(req, res, url, body) {
        if (url.pathname === '/tr64desc.xml') {
            const svc = n => '<service>' +
                `<serviceType>urn:dslforum-org:service:WLANConfiguration:${n}</serviceType>` +
                `<serviceId>urn:WLANConfiguration-com:serviceId:WLANConfiguration${n}</serviceId>` +
                `<controlURL>/upnp/control/wlanconfig${n}</controlURL>` +
                `<eventSubURL>/upnp/control/wlanconfig${n}</eventSubURL>` +
                `<SCPDURL>/wlanconfigSCPD.xml</SCPDURL></service>`;
            const xml = '<?xml version="1.0"?><root xmlns="urn:dslforum-org:device-1-0">' +
                '<device><deviceType>urn:dslforum-org:device:InternetGatewayDevice:1</deviceType>' +
                '<friendlyName>FRITZ!Box Stub</friendlyName><serviceList></serviceList>' +
                '<deviceList><device><deviceType>urn:dslforum-org:device:LANDevice:1</deviceType>' +
                `<serviceList>${svc(1)}${svc(2)}${svc(3)}</serviceList></device></deviceList>` +
                '</device></root>';
            return this.send(res, 200, xml, 'text/xml');
        }

        const match = /^\/upnp\/control\/wlanconfig(\d)$/.exec(url.pathname);
        if (!match || req.method !== 'POST') return this.send(res, 404, '');

        if (!this.checkDigest(req)) {
            res.writeHead(401, {
                'WWW-Authenticate': `Digest realm="${TR64_REALM}", nonce="${this.nonce}", algorithm=MD5, qop="auth"`,
                'Content-Length': 0
            });
            return res.end();
        }

        const action = String(req.headers.soapaction || '').split('#')[1];
        const guest = match[1] === '3';
        let out = {};
        if (action === 'GetInfo') {
            out = { NewEnable: guest && this.guestWlan.enabled ? 1 : (guest ? 0 : 1), NewStatus: 'Up', NewSSID: guest ? this.guestWlan.ssid : 'FRITZ!Box' };
        } else if (action === 'SetEnable') {
            const enable = /<NewEnable>\s*([01])\s*<\/NewEnable>/.exec(body);
            if (!enable) return this.send(res, 500, '');
            if (guest) this.guestWlan.enabled = enable[1] === '1';
        } else {
            return this.send(res, 500, '');
        }
        const inner = Object.entries(out).map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`).join('');
        const xml = '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
            's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
            `<u:${action}Response xmlns:u="urn:dslforum-org:service:WLANConfiguration:${match[1]}">${inner}</u:${action}Response>` +
            '</s:Body></s:Envelope>';
        return this.send(res, 200, xml, 'text/xml; charset="utf-8"');
    }

    checkDigest(req) {
        const header = req.headers.authorization || '';
        if (!header.startsWith('Digest ')) return false;
        const fields = {};
        header.slice(7).replace(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g, (m, k, quoted, bare) => {
            fields[k] = quoted !== undefined ? quoted : bare;
        });
        if (fields.username !== this.username || fields.realm !== TR64_REALM || fields.nonce !== this.nonce) return false;
        const ha1 = md5(`${fields.username}:${TR64_REALM}:${this.password}`);
        // The box validates against the uri the client put into the header.
        const ha2 = md5(`${req.method}:${fields.uri}`);
        const expected = md5(`${ha1}:${fields.nonce}:${fields.nc}:${fields.cnonce}:${fields.qop}:${ha2}`);
        return fields.response === expected;
    }
}

module.exports = { FritzBoxStub, stripAin };
