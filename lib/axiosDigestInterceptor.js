/**
 * HTTP Digest authentication (RFC 7616, MD5, qop=auth) for an axios instance,
 * as required by the FRITZ!Box TR-064 interface.
 *
 * @license MIT
 */

'use strict';

const crypto = require('crypto');

const md5 = s => crypto.createHash('md5').update(s).digest('hex');

function parseChallenge(header) {
    const fields = {};
    header.replace(/^Digest\s+/i, '').replace(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g, (m, key, quoted, bare) => {
        fields[key.toLowerCase()] = quoted !== undefined ? quoted : bare;
    });
    return fields;
}

/**
 * @param {import('axios').AxiosInstance} instance
 * @param {{username: string, password: string}} credentials
 */
function addDigestAuthInterceptor(instance, credentials) {
    let challenge = null;
    let nc = 0;

    const authorize = config => {
        nc += 1;
        const ncHex = nc.toString(16).padStart(8, '0');
        const cnonce = crypto.randomBytes(8).toString('hex');
        // digest-uri is the request target (path + query), not the absolute URL
        const target = new URL(config.url, config.baseURL || 'http://localhost');
        const uri = target.pathname + target.search;
        const qop = (challenge.qop || 'auth').split(',')[0].trim();
        const ha1 = md5(`${credentials.username}:${challenge.realm}:${credentials.password}`);
        const ha2 = md5(`${(config.method || 'get').toUpperCase()}:${uri}`);
        const response = md5(`${ha1}:${challenge.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`);
        let header = `Digest username="${credentials.username}", realm="${challenge.realm}", nonce="${challenge.nonce}", ` +
            `uri="${uri}", algorithm=MD5, qop=${qop}, nc=${ncHex}, cnonce="${cnonce}", response="${response}"`;
        if (challenge.opaque) header += `, opaque="${challenge.opaque}"`;
        config.headers.Authorization = header;
    };

    // Reuse the last challenge so most requests need a single round trip.
    instance.interceptors.request.use(config => {
        if (challenge && !config._digestRetry) authorize(config);
        return config;
    });

    instance.interceptors.response.use(undefined, error => {
        const { config, response } = error;
        const header = response && response.headers && response.headers['www-authenticate'];
        // Retry exactly once per request; a second 401 means wrong credentials.
        if (!config || config._digestRetry || !response || response.status !== 401 || !header || !/^Digest/i.test(header)) {
            return Promise.reject(error);
        }
        const next = parseChallenge(header);
        if (!challenge || challenge.nonce !== next.nonce) nc = 0;
        challenge = next;
        config._digestRetry = true;
        authorize(config);
        return instance.request(config);
    });
}

module.exports = { addDigestAuthInterceptor, parseChallenge };
