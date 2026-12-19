# doimus-zigbee

Doimus native plugin for ZigBee devices via zigbee-herdsman and zigbee-herdsman-converters.

## Setup

Install via hub:
- `POST /api/v1/plugins/install` with `"package": "@doimus/zigbee", "native": true, "config": { "port": "/dev/ttyACM0", "channel": 11 }`
- `POST /api/v1/plugins/install` with `"package": "matteocrippa/doimus-zigbee", "source": "github", "native": true, "config": { "channel": 11 }`

Requires a ZigBee USB coordinator (Z-Stack, deCONZ, ZiGate, or EZSP).

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `port` | string | required | USB stick serial port |
| `channel` | integer | `11` | ZigBee channel (11-25) |
| `adapter` | string | `zstack` | Adapter type: zstack, deconz, zigate, ezsp |
| `panId` | integer | random | PAN ID (1-65534) |
| `database` | string | `~/.doimus/zigbee.db` | Network database path |
| `routerPollingInterval` | integer | `60` | Router polling interval (seconds) |
| `disableRouterPolling` | boolean | `false` | Disable router polling |
| `hideDeviceIds` | string[] | `[]` | Device IDs to hide |
| `customDeviceSettings` | array | `[]` | Custom friendly names for devices |

## Devices

| ZigBee Device | Doimus Type | Capabilities |
|---|---|---|
| Light / Bulb | `light` | `on`, `brightness`, `color_temp`, `hue`, `saturation` |
| Switch | `switch` | `on` |
| Outlet | `switch` | `on` |
| Lock | `lock` | `locked` |
| Thermostat | `thermostat` | `temperature`, `target_temp`, `heating_state`, `heating_mode` |
| Air conditioner | `air_conditioner` | `temperature`, `target_temp`, `heating_state`, `heating_mode` |
| Blind / Cover | `blind` | `position` |
| Fan | `fan` | `on`, `rotation_speed` |
| Contact Sensor | `sensor` | `contact`, `battery`, `battery_low` |
| Motion Sensor | `sensor` | `motion`, `battery`, `battery_low` |
| Leak Sensor | `sensor` | `leak`, `battery`, `battery_low` |
| Smoke Sensor | `sensor` | `smoke`, `battery`, `battery_low` |
| Gas Sensor | `sensor` | `gas`, `battery`, `battery_low` |
| Temp/Humidity Sensor | `sensor` | `temperature`, `humidity`, `battery` |
| Light Sensor | `sensor` | `illuminance`, `battery` |
| Button / Remote | `sensor` | `action`, `click`, `battery` |

Climate nodes that advertise a cooling mode register as `air_conditioner`; heat-only thermostats and TRVs stay `thermostat`. Both use the same `heating_mode` values (0 Off, 1 Heat, 2 Cool, 3 Auto).

## License

Released under the [Apache License 2.0](LICENSE.md).
Based on [homebridge-zigbee-nt](https://github.com/madchicken/homebridge-zigbee-nt) (Apache-2.0), using [zigbee-herdsman](https://github.com/Koenkk/zigbee-herdsman) and [zigbee-herdsman-converters](https://github.com/Koenkk/zigbee-herdsman-converters) (MIT) as dependencies.
The Doimus name and logo are trademarks and are not licensed under this license.