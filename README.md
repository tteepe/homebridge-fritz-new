# homebridge-fritzbox-smarthome

[![npm](https://img.shields.io/npm/v/homebridge-fritzbox-smarthome.svg)](https://www.npmjs.com/package/homebridge-fritzbox-smarthome)
[![CI](https://github.com/tteepe/homebridge-fritzbox-smarthome/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tteepe/homebridge-fritzbox-smarthome/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A [Homebridge](https://homebridge.io) plugin that brings AVM FRITZ!Box smart home devices into Apple HomeKit: radiator thermostats, smart plugs, temperature/humidity sensors, window contacts, push buttons, and the guest WLAN.

It talks to the FRITZ!Box directly over its local AHA HTTP and TR-064 interfaces. No cloud service is involved.

## Supported devices

| Device | HomeKit services |
| --- | --- |
| FRITZ!DECT 301 / 302, FRITZ!Smart Thermo 301 / 302, Comet DECT | Thermostat (current/target temperature, off/heat, fault), Battery |
| FRITZ!DECT 200 / 210, FRITZ!Smart Energy 200 / 250, FRITZ!Powerline 546E | Outlet (on/off, in use), power, energy and voltage in the Eve app, Temperature sensor |
| FRITZ!Smart Control 440, FRITZ!DECT 440 / 400 | Temperature and humidity sensor (where available), Battery, one programmable switch per button |
| FRITZ!DECT 350, HAN-FUN door/window contacts | Contact sensor, Battery |
| FRITZ!Box guest WLAN | Switch |
| FRITZ!Box templates of the kind *URL aufrufen* (FRITZ!OS 8) | Programmable switch, see [Buttons](#buttons-via-fritzbox-templates) |

Lights (FRITZ!DECT 500) and blinds are recognised but not yet exposed; they are skipped with a log message.

What HomeKit shows follows the FRITZ!Box closely:

- **Unreachable devices** (for example a thermostat while you change its batteries) show *No Response* instead of stale values, and recover by themselves. They are not removed.
- **Window open, summer mode and boost** are reflected in the thermostat's current heating state. Errors the FRITZ!Box reports for a thermostat (not mounted, adaptation failed) set *Status Fault*.
- **Turning a thermostat back on** restores the last target temperature, including one set in the FRITZ!Box UI or on the device.
- **Button presses** on devices that report them trigger *single press* events, so they can run HomeKit automations. The FRITZ!Smart Control 440 does not report presses; its widgets can drive HomeKit through [templates](#buttons-via-fritzbox-templates) instead.

## Requirements

- Homebridge 2, Node.js 24 or 26
- A FRITZ!Box with FRITZ!OS 7 or later. FRITZ!OS 7.24+ uses the PBKDF2 login; older versions fall back to MD5.
- A FRITZ!Box user for Homebridge (*System → FRITZ!Box Users*) with the **Smart Home** permission
- For the guest WLAN switch, additionally:
  - the **FRITZ!Box Settings** permission for that user
  - *Home Network → Network → Network Settings → Allow access for applications* enabled (TR-064)

## Installation

Search for `homebridge-fritzbox-smarthome` in the Plugins tab of the Homebridge UI, or install it from the command line:

```bash
npm install -g homebridge-fritzbox-smarthome
```

### Upgrading from homebridge-fritz-new or homebridge-fritz

This plugin continues `homebridge-fritz-new` (and the original `homebridge-fritz`) and registers the same `FRITZ!Box` platform, so only one of them can be installed at a time.

1. Uninstall the old plugin, but keep its `FRITZ!Box` platform block in `config.json`.
2. Install `homebridge-fritzbox-smarthome` and restart Homebridge.

Homebridge hands the cached accessories over to the new plugin (the log says *"it seems like the plugin name changed"*), so rooms, scenes and automations in the Home app are kept. Options the new version no longer uses (`polling.batteryStatus`, `concurrent`, `strictSSL`) are ignored.

## Configuration

Minimal configuration in the `platforms` section of Homebridge's `config.json`:

```json
{
  "platform": "FRITZ!Box",
  "name": "FRITZ!Box",
  "username": "homebridge",
  "password": "your-password"
}
```

### Options

| Option | Default | Description |
| --- | --- | --- |
| `username` | – | FRITZ!Box user. Can be empty on boxes that log in with a password only. |
| `password` | – | **Required.** |
| `url` | `http://fritz.box` | Address of the FRITZ!Box, e.g. `http://192.168.178.1` or `https://fritz.box` (self-signed certificates are accepted). |
| `timeout` | `15000` | Timeout per request in ms. |
| `interval` | `60` | Guest WLAN polling interval in seconds. |
| `polling.sensorData` | `10000` | How often the device list is read, in ms. Every value (temperatures, targets, power, battery, reachability) comes from this one request. |
| `polling.switchStates` | `3000` | How often outlets are asked for their on/off state, in ms, so switching at the device shows up quickly. |
| `polling.discovery` | `300000` | How often accessories are added or removed for devices added to or removed from the FRITZ!Box, in ms. |
| `devices` | `{}` | Per-device options, see below. |

All polling intervals have a minimum of 1000 ms. `polling.batteryStatus` from older versions is accepted and ignored: battery levels now come with the device list.

### Per-device options

Options in `devices` are keyed by the device's AIN (without spaces, as shown in the FRITZ!Box under *Smart Home → device → Edit*) or by its name in the FRITZ!Box:

```json
"devices": {
  "099950000101": { "display": false },
  "Siebträger": { "TemperatureSensor": false, "inUseThreshold": 5 },
  "Fenster Küche": { "invert": true },
  "wifi": { "display": true, "name": "Guest WLAN" }
}
```

| Option | Applies to | Default | Description |
| --- | --- | --- | --- |
| `display` | all, buttons | `true` | `false` hides the device in HomeKit. Buttons are keyed by template name or by `press/<name>`. |
| `TemperatureSensor` | outlets, sensors | `true` | `false` hides the temperature sensor. |
| `ContactSensor` | contacts | `true` | `false` hides the contact sensor. |
| `invert` | contacts | `false` | Swap open and closed. |
| `inUseThreshold` | outlets with power meter | `0` | Power in W above which the outlet reports *In Use*. |

Guest WLAN options go under the key `wifi`:

| Option | Default | Description |
| --- | --- | --- |
| `display` | `true` | `false` removes the guest WLAN switch. |
| `name` | `Guest WLAN` | Name of the switch. |
| `tr64Port` | `49443` | TR-064 port (`49000` for plain HTTP). |
| `tr64Ssl` | `true` | Use HTTPS for TR-064. |
| `tr64Fallback` | `false` | Use the FRITZ!Box web interface instead of TR-064. |

### Buttons via FRITZ!Box templates

Widgets on a FRITZ!Smart Control 440 can apply FRITZ!Box templates, and FRITZ!OS 8 has templates that call a URL (*URL aufrufen*). The plugin can listen for those calls and turn each one into a HomeKit button press, so a widget can run any Home app automation. Presses arrive straight away; nothing is polled.

```json
"buttons": { "enabled": true }
```

| Option | Default | Description |
| --- | --- | --- |
| `buttons.enabled` | `false` | Listen for button requests from the FRITZ!Box. |
| `buttons.port` | `8582` | Port to listen on. |
| `buttons.token` | generated | Secret the FRITZ!Box must send. If empty, the plugin generates one and keeps it in Homebridge's storage folder (`fritzbox-smarthome.json`). |

Setting up a button:

1. Enable buttons and restart Homebridge. The log shows what to enter in the FRITZ!Box:

   ```text
   Buttons: listening on port 8582. To add a button, create a FRITZ!Box template "URL aufrufen" with the URL
   http://192.168.178.10:8582/press/<name> and the header "Authorization: Bearer 3f9c…"
   ```

2. In the FRITZ!Box, create a template under *Smart Home → Automatisierung → Vorlagen* with the function *URL aufrufen*. Use the URL from the log with a name of your choice in place of `<name>`, method `GET`, and the header under *Weitere Einstellungen*. The template's name becomes the button's name in HomeKit.
3. Put a widget for the template on the FRITZ!Smart Control 440.

The plugin reads the template list at every discovery (`polling.discovery`), adds a button for each template that calls it, and removes buttons whose template is gone.

Requests are accepted only from the FRITZ!Box's address (as resolved from `url`) and only with the right token, sent as `Authorization: Bearer <token>`, `X-Fritz-Token: <token>`, or `?token=<token>` in the URL. Templates that call the plugin with a missing or wrong token, or two templates for the same URL and press type, are reported in the log.

To remove a button, delete its template in the FRITZ!Box, or hide it in Homebridge with `"devices": { "Licht Wohnzimmer": { "display": false } }` (or `"press/licht-wohnzimmer"`, which survives renaming the template). Either way the button and its Home app automations are removed at the next discovery; presses of a hidden button are ignored.

The FRITZ!Box calls the address you enter, so Homebridge needs a fixed IP address (a DHCP reservation in the FRITZ!Box is enough).

#### Several widgets on one HomeKit button

The FRITZ!Smart Control 440 has no double or long press: each widget does one thing when tapped. HomeKit buttons, however, have three slots for actions: *single press*, *double press* and *long press*. To use the extra slots, give a second or third widget its own template that calls the same URL with `?type=double` or `?type=long`:

| Widget | Template | URL | Fires in HomeKit |
| --- | --- | --- | --- |
| Licht | Licht Wohnzimmer | `…/press/licht-wohnzimmer` | *Licht Wohnzimmer*, single press |
| Aus | Licht Wohnzimmer aus | `…/press/licht-wohnzimmer?type=double` | *Licht Wohnzimmer*, double press |

Both widgets are a normal tap on the 440; the `type` only decides which slot of the HomeKit button they trigger. This keeps related actions on one tile in the Home app. If you prefer one tile per widget, give each template its own name in the URL instead.

## How it works

The plugin reads the FRITZ!Box device list (`getdevicelistinfos`) once per `polling.sensorData` interval. That list carries every value HomeKit needs, so each poll is a single request regardless of how many devices you have. Outlets also get a lightweight `getswitchstate` request every `polling.switchStates`.

All requests go through one queue, one at a time. Commands from HomeKit, such as switching an outlet or setting a temperature, jump the queue. When the FRITZ!Box ends the session (after a reboot, for example), the plugin logs in again and retries the request once. If the box is unreachable, the plugin backs off up to one minute between attempts, and after three failures devices show *No Response* until the box answers again.

Writes are confirmed. If the FRITZ!Box rejects a change, HomeKit is told, and the Home app returns to the previous value instead of showing a setting that was never applied.

## Troubleshooting

**"FRITZ!Box login failed"**: Check username and password, and that the user has the Smart Home permission. After several failed logins the FRITZ!Box blocks further attempts for a while; the plugin waits for that block to expire.

**A device shows "No Response"**: The FRITZ!Box reports the device as unreachable (check *Smart Home* in the FRITZ!Box UI). This is normal while batteries are being changed or when a device is out of DECT range.

**A template button does not appear**: Buttons need FRITZ!OS 8. New templates are picked up at the next discovery (`polling.discovery`, 5 minutes by default) or after a restart. Check the log for warnings about the template's token or URL. The URL's port must match `buttons.port` and its path must start with `/press/`.

**A button appears but presses do nothing**: The log names rejected requests and the reason. If nothing is logged, the FRITZ!Box cannot reach Homebridge: check the IP address in the URL and that no firewall on the Homebridge host blocks the port.

**Guest WLAN switch does nothing**: Enable *Allow access for applications* in the FRITZ!Box network settings and give the user the *FRITZ!Box Settings* permission. If TR-064 is not an option, set `"wifi": { "tr64Fallback": true }`.

**Debug logging**: Start Homebridge with `-D` (in the Homebridge UI: *Settings → Homebridge Debug Mode*) to log each request.

## Development

```bash
npm install
npm test            # lint, unit tests, end-to-end tests
npm run test:unit   # fast: API client against the FRITZ!Box stub
npm run test:e2e    # starts real Homebridge instances against the stub
```

The end-to-end tests start Homebridge with this plugin against [a FRITZ!Box stub](test/e2e/fritzbox-stub.js). The stub implements the login (MD5 and PBKDF2), the AHA HTTP interface and TR-064 with Digest authentication, using device data recorded from FRITZ!OS 8.51. The tests read and write characteristics over HAP the same way the Home app does. They cover each device type, the box going offline, expired sessions, hanging or malformed responses, restarts with cached accessories, and how many requests the plugin sends. `E2E_VERBOSE=1` streams the Homebridge log.

Pull requests run the full suite on GitHub Actions.

To release, bump `version` in `package.json`, add the changes to `CHANGELOG.md`, and publish a GitHub release tagged `v<version>`. The *Publish to npm* workflow runs the tests and publishes the package with npm trusted publishing and a provenance attestation; no npm token is stored in the repository.

## Credits

Originally written by Andreas Götz ([@andig](https://github.com/andig)) as [homebridge-fritz](https://github.com/andig/homebridge-fritz), continued by [@glowf1sh](https://github.com/glowf1sh) as [homebridge-fritz-new](https://github.com/glowf1sh/homebridge-fritz-new). This version is a rewrite of the latter with a new FRITZ!Box client, end-to-end tests and the changes listed in the [changelog](CHANGELOG.md).

FRITZ!Box and FRITZ!DECT are trademarks of AVM GmbH. This project is not affiliated with AVM.

## License

[MIT](LICENSE)
