/**
 * Button accessory fed by FRITZ!Box "URL aufrufen" templates (see lib/buttons.js).
 *
 * One StatelessProgrammableSwitch per button. Its valid press types follow
 * the templates that exist for it: single, and optionally double and long.
 *
 * @license MIT
 */

'use strict';

const { PRESS_TYPES } = require('../buttons');

let Service, Characteristic, FritzAccessory;

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    FritzAccessory = require('../accessory')(homebridge);

    const EVENT = {
        single: () => Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
        double: () => Characteristic.ProgrammableSwitchEvent.DOUBLE_PRESS,
        long: () => Characteristic.ProgrammableSwitchEvent.LONG_PRESS
    };

    class FritzUrlButton extends FritzAccessory {
        constructor(platform, accessory) {
            super(platform, accessory);
            this.slug = accessory.context.slug;
            this.name = accessory.context.name || accessory.displayName;

            const info = this.accessory.getService(Service.AccessoryInformation) ||
                this.accessory.addService(Service.AccessoryInformation);
            info.updateCharacteristic(Characteristic.Manufacturer, 'AVM');
            info.updateCharacteristic(Characteristic.Model, 'FRITZ!Box template button');
            info.updateCharacteristic(Characteristic.SerialNumber, `press/${this.slug}`);

            this.service = this.ensureService(Service.StatelessProgrammableSwitch, this.name);
            this.applyTypes(accessory.context.types || ['single']);
        }

        get types() {
            return this.accessory.context.types || ['single'];
        }

        applyTypes(types) {
            const values = PRESS_TYPES.filter(t => types.includes(t)).map(t => EVENT[t]());
            this.service.getCharacteristic(Characteristic.ProgrammableSwitchEvent)
                .setProps({ validValues: values.length ? values : [EVENT.single()] });
        }

        /** Apply what the template list says about this button. Returns true if the cache needs saving. */
        updateButton(button) {
            const ctx = this.accessory.context;
            const changed = ctx.name !== button.name || JSON.stringify(ctx.types) !== JSON.stringify(button.types);
            if (!changed) return false;
            if (ctx.name !== button.name) {
                this.log.info(`[${ctx.name}] Button renamed to "${button.name}"`);
                this.service.updateCharacteristic(Characteristic.Name, button.name);
            }
            ctx.name = button.name;
            ctx.types = button.types;
            this.name = button.name;
            this.applyTypes(button.types);
            return true;
        }

        /** @returns {'ok'|'unsupported-type'} */
        press(type) {
            if (!this.types.includes(type)) return 'unsupported-type';
            this.log.info(`[${this.name}] pressed${type === 'single' ? '' : ` (${type})`}`);
            this.service.updateCharacteristic(Characteristic.ProgrammableSwitchEvent, EVENT[type]());
            return 'ok';
        }
    }

    return FritzUrlButton;
};
