/**
 * FRITZ!Box AHA HTTP client
 *
 * Talks to the FRITZ!Box smart home interface (/webservices/homeautoswitch.lua)
 * and the web UI login (/login_sid.lua). One instance per platform; it owns its
 * session and logs in again transparently when the box drops it.
 *
 * Reference: AVM "AHA-HTTP-Interface" and "Session-ID" technical notes.
 */

'use strict';

const axios = require('axios');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const xml2js = require('xml2js');

const AHA_PATH = '/webservices/homeautoswitch.lua';
const LOGIN_PATH = '/login_sid.lua';
const INVALID_SID = '0000000000000000';

/** The box rejected our session (expired, logged out, box rebooted). */
class SessionError extends Error {
    constructor(message = 'FRITZ!Box session is no longer valid') {
        super(message);
        this.name = 'SessionError';
    }
}

/** Login was refused (wrong credentials, missing smart home permission, blocked). */
class LoginError extends Error {
    constructor(message, blockTime = 0) {
        super(message);
        this.name = 'LoginError';
        this.blockTime = blockTime;
    }
}

const toInt = value => {
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? null : n;
};
const toBool = value => String(value) === '1';
const stripAin = ain => String(ain || '').replace(/\s/g, '');

/** First error code of a REST API error body ({"errors":[{"code":3001,...}]}), or null. */
function restErrorCode(body) {
    try {
        const parsed = typeof body === 'string' ? JSON.parse(body) : body;
        const first = parsed && Array.isArray(parsed.errors) && parsed.errors[0];
        return first && typeof first.code === 'number' ? first.code : null;
    } catch (e) {
        return null;
    }
}

/**
 * hkr temperatures are encoded in 0.5 °C steps (16 = 8 °C ... 56 = 28 °C);
 * 253 means "off" (valve closed) and 254 "on" (valve fully open).
 */
function hkrTemperature(raw) {
    const n = toInt(raw);
    if (n === null) return null;
    if (n === 253) return 'off';
    if (n === 254) return 'on';
    return n / 2;
}

/**
 * Turn the xml2js representation of a <device> into plain values with units:
 * °C, %, W, Wh, V and booleans. Only elements that exist are set, so the
 * presence of a key tells what the device can do.
 */
function normalizeDevice(raw) {
    const device = {
        identifier: raw.identifier || '',
        ain: stripAin(raw.identifier),
        id: raw.id || '',
        fwversion: raw.fwversion || '',
        manufacturer: raw.manufacturer || '',
        productname: raw.productname || '',
        name: raw.name || stripAin(raw.identifier),
        present: toBool(raw.present),
        txbusy: toBool(raw.txbusy),
        functionbitmask: toInt(raw.functionbitmask) || 0
    };

    if (raw.battery !== undefined && raw.battery !== '') {
        device.battery = toInt(raw.battery);
        device.batterylow = toBool(raw.batterylow);
    }

    if (raw.temperature) {
        const celsius = toInt(raw.temperature.celsius);
        device.temperature = {
            celsius: celsius === null ? null : celsius / 10,
            offset: (toInt(raw.temperature.offset) || 0) / 10
        };
    }

    if (raw.humidity) {
        device.humidity = { relHumidity: toInt(raw.humidity.rel_humidity) };
    }

    if (raw.switch) {
        const state = String(raw.switch.state);
        device.switch = {
            state: state === '1' ? true : state === '0' ? false : null,
            mode: raw.switch.mode || '',
            lock: toBool(raw.switch.lock),
            devicelock: toBool(raw.switch.devicelock)
        };
    }

    if (raw.simpleonoff) {
        device.simpleonoff = { state: toBool(raw.simpleonoff.state) };
    }

    if (raw.powermeter) {
        const power = toInt(raw.powermeter.power);
        const voltage = toInt(raw.powermeter.voltage);
        device.powermeter = {
            power: power === null ? null : power / 1000,        // mW -> W
            energy: toInt(raw.powermeter.energy),                // Wh
            voltage: voltage === null ? null : voltage / 1000    // mV -> V
        };
    }

    if (raw.hkr) {
        const h = raw.hkr;
        // AVM spells it 'windowopenactiv'; accept the obvious spelling too
        const windowOpen = h.windowopenactiv !== undefined ? h.windowopenactiv : h.windowopenactive;
        device.hkr = {
            tist: hkrTemperature(h.tist),
            tsoll: hkrTemperature(h.tsoll),
            absenk: hkrTemperature(h.absenk),
            komfort: hkrTemperature(h.komfort),
            lock: toBool(h.lock),
            devicelock: toBool(h.devicelock),
            errorcode: toInt(h.errorcode) || 0,
            windowopenactive: toBool(windowOpen),
            windowopenactiveendtime: toInt(h.windowopenactiveendtime) || 0,
            boostactive: toBool(h.boostactive),
            boostactiveendtime: toInt(h.boostactiveendtime) || 0,
            summeractive: toBool(h.summeractive),
            holidayactive: toBool(h.holidayactive),
            adaptiveheatingactive: toBool(h.adaptiveheatingactive),
            adaptiveheatingrunning: toBool(h.adaptiveheatingrunning)
        };
        if (h.battery !== undefined && device.battery === undefined) {
            device.battery = toInt(h.battery);
            device.batterylow = toBool(h.batterylow);
        }
        if (h.nextchange) {
            device.hkr.nextchange = {
                endperiod: toInt(h.nextchange.endperiod) || 0,
                tchange: hkrTemperature(h.nextchange.tchange)
            };
        }
    }

    if (raw.alert) {
        device.alert = {
            state: toBool(raw.alert.state),
            lastalertchgtimestamp: toInt(raw.alert.lastalertchgtimestamp)
        };
    }

    if (raw.button) {
        const buttons = Array.isArray(raw.button) ? raw.button : [raw.button];
        device.button = buttons.map((b, index) => ({
            identifier: b.identifier || `${device.identifier}-${index}`,
            id: b.id || String(index),
            name: b.name || `${device.name} ${index + 1}`,
            lastpressedtimestamp: toInt(b.lastpressedtimestamp)
        }));
    }

    // Recognised but not (yet) exposed to HomeKit
    if (raw.levelcontrol) device.levelcontrol = { level: toInt(raw.levelcontrol.level), levelpercentage: toInt(raw.levelcontrol.levelpercentage) };
    if (raw.colorcontrol) device.colorcontrol = {};
    if (raw.blind) device.blind = { mode: raw.blind.mode || '' };

    device.features = {
        hasTemperature: !!device.temperature,
        hasHumidity: !!device.humidity,
        hasSwitch: !!device.switch,
        hasPowermeter: !!device.powermeter,
        hasThermostat: !!device.hkr,
        hasAlarm: !!device.alert,
        hasButton: !!(device.button && device.button.length),
        hasBattery: device.battery !== undefined && device.battery !== null,
        hasLight: !device.switch && !!(device.simpleonoff || device.levelcontrol || device.colorcontrol) && !device.blind,
        hasBlind: !!device.blind
    };

    return device;
}

class FritzApi {
    /**
     * @param {object} options
     * @param {string} options.url        e.g. http://fritz.box (no trailing slash)
     * @param {string} options.username
     * @param {string} options.password
     * @param {number} [options.timeout]  per request, ms
     * @param {object} [options.log]      homebridge logger
     */
    constructor(options) {
        this.url = String(options.url || 'http://fritz.box').replace(/\/+$/, '');
        this.username = options.username || '';
        this.password = options.password || '';
        this.log = options.log || { debug() {}, info() {}, warn() {}, error() {} };
        this.sid = null;
        this.loginPromise = null;

        this.http = axios.create({
            baseURL: this.url,
            timeout: options.timeout || 15000,
            responseType: 'text',
            transformResponse: [data => data],
            // the box uses a self-signed certificate
            httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }),
            httpAgent: new http.Agent({ keepAlive: true }),
            validateStatus: () => true
        });

        this.parser = new xml2js.Parser({
            explicitArray: false,
            mergeAttrs: true,
            normalizeTags: true,
            explicitRoot: true
        });
    }

    // ---- session ---------------------------------------------------------

    /** Log in (once, even if called concurrently) and return the SID. */
    login() {
        if (!this.loginPromise) {
            this.loginPromise = this.doLogin()
                .then(sid => {
                    this.sid = sid;
                    return sid;
                })
                .finally(() => { this.loginPromise = null; });
        }
        return this.loginPromise;
    }

    async doLogin() {
        const info = await this.sessionInfo({ version: 2 });
        if (info.blockTime > 0) {
            throw new LoginError(`FRITZ!Box blocks logins for another ${info.blockTime} s after failed attempts`, info.blockTime);
        }
        if (!info.challenge) {
            throw new Error('FRITZ!Box sent no login challenge - is this a FRITZ!Box?');
        }

        const response = info.challenge.startsWith('2$')
            ? FritzApi.pbkdf2Response(info.challenge, this.password)
            : FritzApi.md5Response(info.challenge, this.password);

        const result = await this.sessionInfo({ username: this.username, response }, 'post');
        if (!result.sid || result.sid === INVALID_SID) {
            throw new LoginError('FRITZ!Box login failed - check username and password, and that the user may access Smart Home', result.blockTime);
        }
        this.log.debug('FRITZ!Box login successful');
        return result.sid;
    }

    async sessionInfo(params, method = 'get') {
        const res = method === 'post'
            ? await this.http.post(LOGIN_PATH, new URLSearchParams(params).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
            : await this.http.get(LOGIN_PATH, { params });
        if (res.status !== 200) {
            throw new Error(`FRITZ!Box login page answered HTTP ${res.status}`);
        }
        let parsed;
        try {
            parsed = await this.parser.parseStringPromise(res.data);
        } catch (error) {
            throw new Error(`Unexpected answer from ${LOGIN_PATH}: ${String(res.data).slice(0, 80)}`);
        }
        const s = parsed.sessioninfo || {};
        return { sid: s.sid, challenge: s.challenge, blockTime: toInt(s.blocktime) || 0 };
    }

    /** PBKDF2 challenge-response (FRITZ!OS 7.24+): "2$<iter1>$<salt1>$<iter2>$<salt2>" */
    static pbkdf2Response(challenge, password) {
        const [, iter1, salt1, iter2, salt2] = challenge.split('$');
        const hash1 = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), Buffer.from(salt1, 'hex'), parseInt(iter1, 10), 32, 'sha256');
        const hash2 = crypto.pbkdf2Sync(hash1, Buffer.from(salt2, 'hex'), parseInt(iter2, 10), 32, 'sha256');
        return `${salt2}$${hash2.toString('hex')}`;
    }

    /** Legacy MD5 challenge-response. Characters above U+00FF are replaced by '.' as the box does. */
    static md5Response(challenge, password) {
        const safe = password.replace(/[^\u0000-ÿ]/g, '.');
        const hash = crypto.createHash('md5').update(`${challenge}-${safe}`, 'utf16le').digest('hex');
        return `${challenge}-${hash}`;
    }

    async logout() {
        if (!this.sid) return;
        const sid = this.sid;
        this.sid = null;
        try {
            await this.http.get(LOGIN_PATH, { params: { logout: 1, sid }, timeout: 2000 });
        } catch (error) {
            // shutting down anyway
        }
    }

    // ---- requests --------------------------------------------------------

    /**
     * Run an authenticated GET. Logs in first if needed, and once more if the
     * box rejects the session. Returns the response body.
     */
    async authenticated(path, params) {
        if (!this.sid) await this.login();
        try {
            return await this.get(path, params);
        } catch (error) {
            if (!(error instanceof SessionError)) throw error;
            this.log.debug('FRITZ!Box session expired, logging in again');
            this.sid = null;
            await this.login();
            return this.get(path, params);
        }
    }

    async get(path, params) {
        const res = await this.http.get(path, { params: { ...params, sid: this.sid } });
        const finalUrl = res.request && res.request.res && res.request.res.responseUrl;
        if (res.status === 403 || (finalUrl && /login(_sid)?\.lua/.test(finalUrl) && path !== LOGIN_PATH)) {
            throw new SessionError();
        }
        if (res.status !== 200) {
            const error = new Error(`FRITZ!Box answered HTTP ${res.status} to ${params.switchcmd || path}`);
            error.status = res.status;
            throw error;
        }
        const body = typeof res.data === 'string' ? res.data : String(res.data);
        if (body.trim() === INVALID_SID) throw new SessionError();
        return body;
    }

    /** AHA command; returns the trimmed text answer ('' when it does not apply to the device). */
    async aha(switchcmd, ain, extra = {}) {
        const params = { switchcmd, ...extra };
        if (ain !== undefined && ain !== null) params.ain = stripAin(ain);
        const body = await this.authenticated(AHA_PATH, params);
        return body.trim();
    }

    // ---- device list -----------------------------------------------------

    /** All smart home devices, normalised. Throws on anything that is not a device list. */
    async getDeviceList() {
        const body = await this.aha('getdevicelistinfos');
        let parsed;
        try {
            parsed = await this.parser.parseStringPromise(body);
        } catch (error) {
            throw new Error(`Device list is not valid XML: ${body.slice(0, 80)}`);
        }
        if (!parsed || parsed.devicelist === undefined) {
            throw new Error(`Unexpected device list answer: ${body.slice(0, 80)}`);
        }
        const list = parsed.devicelist || {};
        const raw = list.device ? (Array.isArray(list.device) ? list.device : [list.device]) : [];
        return raw.map(normalizeDevice);
    }

    // ---- switches --------------------------------------------------------

    /** true / false, or null while the device is unreachable ('inval'). */
    async getSwitchState(ain) {
        const answer = await this.aha('getswitchstate', ain);
        if (answer === '1') return true;
        if (answer === '0') return false;
        return null;
    }

    async setSwitchOn(ain) {
        return this.setSwitch(ain, 'setswitchon');
    }

    async setSwitchOff(ain) {
        return this.setSwitch(ain, 'setswitchoff');
    }

    async setSwitch(ain, cmd) {
        const answer = await this.aha(cmd, ain);
        if (answer !== '1' && answer !== '0') {
            throw new Error(`${cmd} for ${stripAin(ain)} failed (box answered '${answer}')`);
        }
        return answer === '1';
    }

    /** W, or null when unknown */
    async getSwitchPower(ain) {
        const n = toInt(await this.aha('getswitchpower', ain));
        return n === null ? null : n / 1000;
    }

    /** kWh, or null when unknown */
    async getSwitchEnergy(ain) {
        const n = toInt(await this.aha('getswitchenergy', ain));
        return n === null ? null : n / 1000;
    }

    // ---- temperatures ----------------------------------------------------

    /** °C, or null when unknown */
    async getTemperature(ain) {
        const n = toInt(await this.aha('gettemperature', ain));
        return n === null ? null : n / 10;
    }

    /** °C, 'off', 'on', or null when unknown */
    async getTempTarget(ain) {
        return hkrTemperature(await this.aha('gethkrtsoll', ain));
    }

    /**
     * @param {string} ain
     * @param {number|'on'|'off'} value °C (clamped to 8..28 in 0.5 steps), or on/off
     */
    async setTempTarget(ain, value) {
        let param;
        if (value === 'off') {
            param = 253;
        } else if (value === 'on') {
            param = 254;
        } else {
            const celsius = parseFloat(String(value).replace(',', '.'));
            if (Number.isNaN(celsius)) throw new Error(`Invalid target temperature: ${value}`);
            param = Math.round(Math.min(28, Math.max(8, celsius)) * 2);
        }
        const answer = await this.aha('sethkrtsoll', ain, { param });
        return answer === '' ? param : toInt(answer);
    }

    // ---- REST API (FRITZ!OS 8) -----------------------------------------------

    /**
     * GET from the FRITZ!OS 8 REST API (/api/v0/...) and return the parsed JSON.
     * The box answers an invalid session with HTTP 400 and error code 3001
     * ("permission denied"); that triggers one new login. Boxes without the
     * API answer 404, which surfaces as an error with status 404.
     */
    async rest(path) {
        if (!this.sid) await this.login();
        const request = () => this.http.get(path, { headers: { Authorization: `AVM-SID ${this.sid}`, Accept: 'application/json' } });
        const permissionDenied = res => res.status === 400 && restErrorCode(res.data) === 3001;

        let res = await request();
        if (res.status === 401 || res.status === 403 || permissionDenied(res)) {
            this.log.debug('FRITZ!Box session not accepted by the REST API, logging in again');
            this.sid = null;
            await this.login();
            res = await request();
        }
        if (res.status !== 200) {
            const reason = permissionDenied(res) ? 'permission denied' : `HTTP ${res.status}`;
            const error = new Error(`FRITZ!Box REST API ${path}: ${reason}`);
            error.status = res.status;
            throw error;
        }
        try {
            return JSON.parse(res.data);
        } catch (e) {
            throw new Error(`FRITZ!Box REST API ${path} sent no JSON: ${String(res.data).slice(0, 80)}`);
        }
    }

    /**
     * Smart home templates of the kind "URL aufrufen" (call a URL), with the
     * request the box sends when one is applied:
     *   [{ uid, name, url, method, header, body }]
     */
    async getHttpTemplates() {
        const overview = await this.rest('/api/v0/smarthome/overview/templates');
        if (!Array.isArray(overview)) throw new Error('FRITZ!Box REST API: unexpected template list');
        const result = [];
        for (const entry of overview) {
            if (!entry || !Array.isArray(entry.applyType) || !entry.applyType.includes('httpRequest')) continue;
            const uid = entry.UID || entry.ain;
            const config = await this.rest(`/api/v0/smarthome/configuration/templates/${encodeURIComponent(uid)}`);
            const request = config && config.template && config.template.interfaces &&
                config.template.interfaces.httpRequestInterface;
            if (!request || !request.url) continue;
            result.push({
                uid,
                name: config.name || entry.name || uid,
                url: String(request.url),
                method: request.method || 'GET',
                header: request.header || '',
                body: request.body || ''
            });
        }
        return result;
    }

    // ---- guest WLAN via the web UI (fallback when TR-064 is unavailable) ---

    async webUi(params) {
        if (!this.sid) await this.login();
        const post = () => this.http.post('/data.lua', new URLSearchParams({ ...params, sid: this.sid }).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });
        let res = await post();
        if (res.status === 403) {
            this.sid = null;
            await this.login();
            res = await post();
        }
        if (res.status !== 200) throw new Error(`data.lua answered HTTP ${res.status}`);
        return JSON.parse(res.data);
    }

    async getGuestWlan() {
        const data = await this.webUi({ page: 'wGuest', xhr: 1 });
        return !!(data && data.data && data.data.active === '1');
    }

    async setGuestWlan(enable) {
        await this.webUi({ page: 'wGuest', xhr: 1, active: enable ? '1' : '0', apply: '' });
        return enable;
    }
}

module.exports = { FritzApi, SessionError, LoginError, normalizeDevice, hkrTemperature, stripAin };
