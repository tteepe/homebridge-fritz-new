/**
 * Buttons via FRITZ!Box templates of the kind "URL aufrufen" (call a URL).
 *
 * A widget on a FRITZ!Smart Control 440 (or anything else that applies a
 * template) makes the FRITZ!Box send an HTTP request. The plugin listens for
 * it and fires a HomeKit button press, without polling.
 *
 *   URL:    http://<homebridge>:<port>/press/<name>[?type=double|long]
 *   Header: Authorization: Bearer <token>      (or X-Fritz-Token: <token>)
 *
 * Which buttons exist is read from the box's template list (REST API,
 * FRITZ!OS 8), so a button appears in HomeKit before its first press and
 * disappears with its template. Requests are only accepted from the
 * FRITZ!Box's address and with the right token.
 *
 * @license MIT
 */

'use strict';

const http = require('http');
const crypto = require('crypto');
const dgram = require('dgram');
const dns = require('dns').promises;
const net = require('net');

const PRESS_PATH = '/press/';
const PRESS_TYPES = ['single', 'double', 'long'];
const DEFAULT_PORT = 8582;

/** '::ffff:192.168.1.1' -> '192.168.1.1' */
function normalizeAddress(address) {
    const a = String(address || '');
    return a.startsWith('::ffff:') && net.isIPv4(a.slice(7)) ? a.slice(7) : a;
}

/** Constant-time comparison of two token strings. */
function tokenMatches(given, expected) {
    if (typeof given !== 'string' || !expected) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Token from header lines ("Name: value", one per line, as entered in the
 * template) and the URL's query string.
 */
function tokenFrom(headers, searchParams) {
    const auth = headers.authorization;
    if (auth) {
        const match = /^Bearer\s+(\S+)\s*$/i.exec(auth);
        if (match) return match[1];
    }
    if (headers['x-fritz-token']) return String(headers['x-fritz-token']).trim();
    if (searchParams && searchParams.get('token')) return searchParams.get('token');
    return null;
}

/** "A: 1\nB: 2" -> { a: '1', b: '2' } */
function parseHeaderLines(text) {
    const headers = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
    return headers;
}

/**
 * Parse the path of a button request: '/press/licht-wohnzimmer?type=double'
 * -> { slug: 'licht-wohnzimmer', type: 'double' }, or null if it is not one.
 */
function parsePressPath(url) {
    if (!url.pathname.startsWith(PRESS_PATH)) return null;
    let slug;
    try {
        slug = decodeURIComponent(url.pathname.slice(PRESS_PATH.length)).replace(/\/+$/, '').trim();
    } catch (e) {
        return null;
    }
    if (!slug || slug.includes('/')) return null;
    const type = (url.searchParams.get('type') || 'single').toLowerCase();
    return { slug: slug.toLowerCase(), type };
}

/**
 * Decide whether a template from the box is one of our buttons.
 * Returns null if it points somewhere else, or { slug, type, error? }.
 */
function parseButtonTemplate(template, { port, token }) {
    let url;
    try {
        url = new URL(template.url);
    } catch (e) {
        return null;
    }
    const urlPort = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (urlPort !== port) return null;
    const press = parsePressPath(url);
    if (!press) return null;
    if (url.protocol !== 'http:') return { ...press, error: 'must use http://, not https://' };
    if (!PRESS_TYPES.includes(press.type)) {
        return { ...press, error: `unknown type "${press.type}" (use single, double or long)` };
    }
    const given = tokenFrom(parseHeaderLines(template.header), url.searchParams);
    if (!given) return { ...press, error: 'has no token header' };
    if (!tokenMatches(given, token)) return { ...press, error: 'has a wrong token' };
    return press;
}

/**
 * Group the box's templates into buttons:
 *   { buttons: Map(slug -> { slug, name, types: [...], templates: [uid] }), problems: [msg] }
 */
function buttonsFromTemplates(templates, options) {
    const buttons = new Map();
    const problems = [];
    const sorted = [...templates].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const template of sorted) {
        const parsed = parseButtonTemplate(template, options);
        if (!parsed) continue;
        if (parsed.error) {
            problems.push(`Template "${template.name}" ${parsed.error} - ignored`);
            continue;
        }
        let button = buttons.get(parsed.slug);
        if (!button) {
            button = { slug: parsed.slug, name: template.name, nameType: parsed.type, types: [], templates: [] };
            buttons.set(parsed.slug, button);
        }
        if (button.types.includes(parsed.type)) {
            problems.push(`Template "${template.name}" calls the same URL as another template (/press/${parsed.slug}, ${parsed.type} press) - ignored`);
            continue;
        }
        button.types.push(parsed.type);
        button.templates.push(template.uid);
        // the single-press template names the button
        if (parsed.type === 'single' && button.nameType !== 'single') {
            button.name = template.name;
            button.nameType = 'single';
        }
    }
    for (const button of buttons.values()) {
        button.types.sort((a, b) => PRESS_TYPES.indexOf(a) - PRESS_TYPES.indexOf(b));
        delete button.nameType;
    }
    return { buttons, problems };
}

/** The local address the FRITZ!Box can reach us at (the one we use to reach it). */
function localAddressFacing(host) {
    return new Promise(resolve => {
        const family = net.isIPv6(host) ? 'udp6' : 'udp4';
        const socket = dgram.createSocket(family);
        const done = address => {
            try { socket.close(); } catch (e) { /* already closed */ }
            resolve(address);
        };
        socket.on('error', () => done(null));
        try {
            socket.connect(80, host, () => done(normalizeAddress(socket.address().address)));
        } catch (e) {
            done(null);
        }
    });
}

/**
 * HTTP listener for button presses.
 *   onPress(slug, type) -> 'ok' | 'hidden' | 'unknown' | 'unsupported-type'
 */
class ButtonServer {
    constructor({ port, token, boxHost, log, onPress }) {
        this.port = port;
        this.token = token;
        this.boxHost = boxHost;
        this.log = log;
        this.onPress = onPress;
        this.allowed = new Set();
        this.lastWarning = new Map();
    }

    async start() {
        await this.refreshBoxAddresses();
        this.server = http.createServer((req, res) => this.handle(req, res));
        this.server.keepAliveTimeout = 2000;
        await new Promise((resolve, reject) => {
            const onError = error => reject(error);
            this.server.once('error', onError);
            this.server.listen(this.port, () => {
                this.server.removeListener('error', onError);
                this.server.on('error', error => this.log.error(`Button listener: ${error.message}`));
                resolve();
            });
        });
        return this;
    }

    async stop() {
        if (!this.server) return;
        const server = this.server;
        this.server = null;
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise(resolve => server.close(() => resolve()));
    }

    /** Requests are accepted from these addresses only (the box's, resolved from its URL). */
    async refreshBoxAddresses() {
        const addresses = new Set();
        if (net.isIP(this.boxHost)) {
            addresses.add(normalizeAddress(this.boxHost));
        } else {
            try {
                const found = await dns.lookup(this.boxHost, { all: true });
                found.forEach(entry => addresses.add(normalizeAddress(entry.address)));
            } catch (error) {
                this.log.debug(`Button listener: could not resolve ${this.boxHost}: ${error.message}`);
            }
        }
        if (addresses.size > 0) this.allowed = addresses;
        return this.allowed;
    }

    /** Warn at most once a minute per kind of problem, so a misconfigured template cannot flood the log. */
    warn(key, message) {
        const now = Date.now();
        if (now - (this.lastWarning.get(key) || 0) < 60000) return;
        this.lastWarning.set(key, now);
        this.log.warn(message);
    }

    handle(req, res) {
        const reply = (status, text) => {
            res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' });
            res.end(`${text}\n`);
        };
        // the body (if the template sends one) is not used
        req.resume();

        let url;
        try {
            url = new URL(req.url, 'http://localhost');
        } catch (e) {
            return reply(400, 'bad request');
        }
        const press = parsePressPath(url);
        if (!press) return reply(404, 'not found');

        const from = normalizeAddress(req.socket.remoteAddress);
        if (!this.allowed.has(from)) {
            this.warn(`from:${from}`, `Button request from ${from} rejected: only the FRITZ!Box (${[...this.allowed].join(', ') || this.boxHost}) may press buttons`);
            return reply(403, 'forbidden');
        }
        if (!tokenMatches(tokenFrom(req.headers, url.searchParams), this.token)) {
            this.warn(`token:${press.slug}`, `Button request for /press/${press.slug} rejected: missing or wrong token. ` +
                `The template needs the header "Authorization: Bearer ${this.token}"`);
            return reply(403, 'forbidden');
        }
        if (!PRESS_TYPES.includes(press.type)) {
            this.warn(`type:${press.type}`, `Button request for /press/${press.slug} has unknown type "${press.type}" (use single, double or long)`);
            return reply(400, 'unknown type');
        }

        const result = this.onPress(press.slug, press.type);
        if (result === 'ok') return reply(200, 'ok');
        if (result === 'hidden') return reply(200, 'ignored');
        this.warn(`unknown:${press.slug}:${press.type}`, result === 'unsupported-type'
            ? `Button /press/${press.slug} was pressed (${press.type}) but has no ${press.type}-press template yet. ` +
              'New templates are picked up at the next discovery.'
            : `No button for /press/${press.slug} yet. New templates are picked up at the next discovery.`);
        return reply(404, 'unknown button');
    }
}

module.exports = {
    ButtonServer, buttonsFromTemplates, parseButtonTemplate, parsePressPath, parseHeaderLines,
    tokenFrom, tokenMatches, normalizeAddress, localAddressFacing, PRESS_TYPES, DEFAULT_PORT
};
