/**
 * homebridge-fritzbox-smarthome: FRITZ!Box smart home devices in Apple HomeKit.
 *
 * Based on homebridge-fritz by Andreas Götz and homebridge-fritz-new by glowf1sh.
 * https://github.com/tteepe/homebridge-fritzbox-smarthome
 *
 * @license MIT
 */
'use strict';

const { name: PLUGIN_NAME } = require('./package.json');

// The platform name stays "FRITZ!Box" so existing config.json entries keep working.
module.exports = function (homebridge) {
    const FritzPlatform = require('./lib/platform')(homebridge);
    homebridge.registerPlatform(PLUGIN_NAME, 'FRITZ!Box', FritzPlatform);
};
