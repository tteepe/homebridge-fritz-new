'use strict';

const assert = require('node:assert/strict');
const {
    parseButtonTemplate, buttonsFromTemplates, parsePressPath, parseHeaderLines, tokenFrom, normalizeAddress
} = require('../../lib/buttons');

const TOKEN = 'abcdefghijklmnop0123';
const options = { port: 8582, token: TOKEN };
const template = (name, url, header = `Authorization: Bearer ${TOKEN}`) => ({ uid: `tmp-${name}`, name, url, header });

describe('buttons', function () {
    describe('parseButtonTemplate', function () {
        it('accepts a template that calls this plugin', function () {
            assert.deepEqual(parseButtonTemplate(template('A', 'http://192.168.10.10:8582/press/Licht'), options),
                { slug: 'licht', type: 'single' });
            assert.deepEqual(parseButtonTemplate(template('A', 'http://pi.fritz.box:8582/press/licht?type=long'), options),
                { slug: 'licht', type: 'long' });
        });

        it('ignores templates that call something else', function () {
            assert.equal(parseButtonTemplate(template('A', 'http://192.168.10.10:8080/press/licht'), options), null);
            assert.equal(parseButtonTemplate(template('A', 'http://192.168.10.10:8582/other/licht'), options), null);
            assert.equal(parseButtonTemplate(template('A', 'http://192.168.10.10/press/licht'), options), null);
            assert.equal(parseButtonTemplate(template('A', 'not a url'), options), null);
        });

        it('explains what is wrong with a template meant for this plugin', function () {
            assert.match(parseButtonTemplate(template('A', 'http://h:8582/press/a', ''), options).error, /no token/);
            assert.match(parseButtonTemplate(template('A', 'http://h:8582/press/a', 'Authorization: Bearer nope'), options).error, /wrong token/);
            assert.match(parseButtonTemplate(template('A', 'http://h:8582/press/a?type=triple'), options).error, /unknown type/);
            assert.match(parseButtonTemplate(template('A', 'https://h:8582/press/a'), options).error, /http:\/\//);
        });

        it('takes the token from either header or the URL', function () {
            assert.equal(parseButtonTemplate(template('A', 'http://h:8582/press/a', `X-Fritz-Token: ${TOKEN}`), options).error, undefined);
            assert.equal(parseButtonTemplate(template('A', `http://h:8582/press/a?token=${TOKEN}`, ''), options).error, undefined);
            assert.equal(parseButtonTemplate(template('A', 'http://h:8582/press/a', `Content-Type: text/plain\nauthorization:   bearer ${TOKEN}  `), options).error, undefined);
        });
    });

    describe('buttonsFromTemplates', function () {
        it('groups press types by URL and names the button after its single-press template', function () {
            const { buttons, problems } = buttonsFromTemplates([
                template('Licht lang', 'http://h:8582/press/licht?type=long'),
                template('Licht', 'http://h:8582/press/licht'),
                template('Kaffee doppelt', 'http://h:8582/press/kaffee?type=double'),
                template('Heizplan', 'http://h:1234/x')
            ], options);
            assert.deepEqual(problems, []);
            assert.deepEqual([...buttons.values()].map(b => [b.slug, b.name, b.types]), [
                ['kaffee', 'Kaffee doppelt', ['double']],
                ['licht', 'Licht', ['single', 'long']]
            ]);
        });

        it('reports two templates for the same URL and press type', function () {
            const { buttons, problems } = buttonsFromTemplates([
                template('Licht', 'http://h:8582/press/licht'),
                template('Licht 2', 'http://h:8582/press/Licht/')
            ], options);
            assert.equal(buttons.get('licht').name, 'Licht');
            assert.equal(problems.length, 1);
            assert.match(problems[0], /"Licht 2" calls the same URL/);
        });
    });

    describe('request parsing', function () {
        it('parses press paths', function () {
            const p = u => parsePressPath(new URL(u, 'http://x'));
            assert.deepEqual(p('/press/Licht%20Wohnzimmer'), { slug: 'licht wohnzimmer', type: 'single' });
            assert.deepEqual(p('/press/a?type=DOUBLE'), { slug: 'a', type: 'double' });
            assert.equal(p('/press/'), null);
            assert.equal(p('/press/a/b'), null);
            assert.equal(p('/press/%E0%A4%A'), null);
        });

        it('reads header lines as entered in the FRITZ!Box', function () {
            assert.deepEqual(parseHeaderLines('Authorization: Bearer x\r\nX-Other:  y \n\nbroken line'),
                { authorization: 'Bearer x', 'x-other': 'y' });
        });

        it('finds the token in a request', function () {
            assert.equal(tokenFrom({ authorization: 'Bearer abc' }), 'abc');
            assert.equal(tokenFrom({ authorization: 'Basic abc' }), null);
            assert.equal(tokenFrom({ 'x-fritz-token': ' abc ' }), 'abc');
            assert.equal(tokenFrom({}, new URLSearchParams('token=abc')), 'abc');
        });

        it('normalises IPv4-mapped addresses', function () {
            assert.equal(normalizeAddress('::ffff:192.168.10.1'), '192.168.10.1');
            assert.equal(normalizeAddress('::1'), '::1');
            assert.equal(normalizeAddress('fe80::1'), 'fe80::1');
        });
    });
});
