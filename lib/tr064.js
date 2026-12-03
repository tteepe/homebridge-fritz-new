/**
 * Minimal TR-064 (SOAP) client for the FRITZ!Box
 *
 * Discovers services from /tr64desc.xml and calls actions with Digest auth.
 * Only the WLANConfiguration services are exposed (GetInfo, SetEnable), which
 * is all the guest WLAN switch needs.
 *
 * @license MIT
 */

'use strict';

const axios = require('axios');
const https = require('https');
const xml2js = require('xml2js');
const { addDigestAuthInterceptor } = require('./axiosDigestInterceptor');

class TR064Service {
    constructor(serviceType, controlURL, client) {
        this.serviceType = serviceType;
        this.controlURL = controlURL;
        this.client = client;
        this.actions = {};
    }

    addAction(name) {
        this.actions[name] = (params = {}) => this.client.callAction(this, name, params);
    }
}

class TR064Client {
    constructor(options = {}) {
        this.host = options.host || 'fritz.box';
        this.port = options.port || 49443;
        this.ssl = options.ssl !== false;
        this.user = options.user || options.username || '';
        this.password = options.password || '';
        this.log = options.log || { debug() {} };
        this.services = {};

        this.http = axios.create({
            baseURL: `${this.ssl ? 'https' : 'http'}://${this.host}:${this.port}`,
            timeout: options.timeout || 10000,
            responseType: 'text',
            transformResponse: [data => data],
            headers: { 'User-Agent': `homebridge-fritzbox-smarthome/${require('../package.json').version}` },
            httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false })
        });
        addDigestAuthInterceptor(this.http, { username: this.user, password: this.password });

        this.parser = new xml2js.Parser({
            explicitArray: false,
            ignoreAttrs: true,
            tagNameProcessors: [xml2js.processors.stripPrefix]
        });
    }

    async initTR064Device() {
        let res;
        try {
            res = await this.http.get('/tr64desc.xml');
        } catch (error) {
            throw new Error(`TR-064 not reachable at ${this.http.defaults.baseURL} (${error.code || error.message}). ` +
                'Is "Allow access for applications" enabled in the FRITZ!Box network settings?');
        }
        const desc = await this.parser.parseStringPromise(res.data);
        if (!desc.root || !desc.root.device) throw new Error('Unexpected TR-064 device description');
        this.parseDevice(desc.root.device);
        this.log.debug('TR-064 services:', Object.keys(this.services).join(', '));
        return this;
    }

    parseDevice(device) {
        const list = device.serviceList && device.serviceList.service;
        for (const service of list ? (Array.isArray(list) ? list : [list]) : []) {
            if (service.serviceType && service.controlURL && service.serviceType.includes('WLANConfiguration')) {
                const svc = new TR064Service(service.serviceType, service.controlURL, this);
                svc.addAction('GetInfo');
                svc.addAction('SetEnable');
                this.services[service.serviceType] = svc;
            }
        }
        const children = device.deviceList && device.deviceList.device;
        for (const child of children ? (Array.isArray(children) ? children : [children]) : []) {
            this.parseDevice(child);
        }
    }

    async callAction(service, action, params = {}) {
        const args = Object.entries(params).map(([k, v]) => `<${k}>${String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</${k}>`).join('');
        const body = '<?xml version="1.0" encoding="utf-8"?>' +
            '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
            `<s:Body><u:${action} xmlns:u="${service.serviceType}">${args}</u:${action}></s:Body></s:Envelope>`;

        let res;
        try {
            res = await this.http.post(service.controlURL, body, {
                headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `${service.serviceType}#${action}` }
            });
        } catch (error) {
            if (error.response && error.response.status === 401) {
                throw new Error('TR-064 authentication failed - check username/password and that the user has the "FRITZ!Box settings" permission');
            }
            throw new Error(`TR-064 ${action} failed: ${error.response ? `HTTP ${error.response.status}` : (error.code || error.message)}`);
        }

        const parsed = await this.parser.parseStringPromise(res.data);
        const envelope = parsed.Envelope || {};
        const result = (envelope.Body || {})[`${action}Response`];
        return result && typeof result === 'object' ? result : {};
    }
}

module.exports = { Fritzbox: TR064Client };
