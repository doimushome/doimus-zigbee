// SPDX-License-Identifier: Apache-2.0
//
// Ported from homebridge-zigbee-nt (Apache-2.0) — https://github.com/madchicken/homebridge-zigbee-nt
// Modified for Doimus: The device-type mapping was rewritten against the zigbee-herdsman-converters definitions and adapted to the Doimus native plugin API.
//
// Full attribution and the upstream licence text: see NOTICE.

const path = require("path");
const fs = require("fs");
const os = require("os");

// ── State ──────────────────────────────────────────────────────────
let log = null;
let controller = null;
// Heavy SDK handles — required lazily in startController() so an
// unconfigured/disabled plugin does not pay their load cost at module load.
let Controller = null;
let findByDevice = null;
let devices = new Map(); // ieeeAddr -> { definition, state, friendlyName, ... }
let pollTimer = null;
let pollInFlight = false;
let savedApi = null;

// ── Helpers ────────────────────────────────────────────────────────

const { setTimeout } = require("timers/promises");

function getDatabasePath(cfg) {
  if (cfg.database) return cfg.database;
  const dataDir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, "zigbee.db");
}

// Stable device ID from IEEE address (colons removed)
function makeDeviceId(ieeeAddr) {
  return `zigbee-${ieeeAddr.replace(/:/g, "")}`;
}

// Converters expect a logger on the meta they are handed; nothing to report.
const NOOP_LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

// ── Permit Join ──────────────────────────────────────────────────

async function permitJoin(durationSeconds) {
  if (!controller) return;
  try {
    // zigbee-herdsman 11 takes the duration itself, in seconds, and asserts
    // it fits in a uint8 — clamp so a long configured duration cannot throw.
    await controller.permitJoin(Math.min(durationSeconds, 254));
    log("info", `ZigBee pairing mode enabled for ${durationSeconds}s`);
  } catch (e) {
    log("error", `Failed to enable pairing mode: ${e.message}`);
  }
}

// Color temperature conversion is inlined at call sites (mireds <-> Kelvin).

// ── Device type mapping from zigbee-herdsman-converters exposes ────

// Data-driven expose → capability maps (used by mapExposesToCapabilities)
const EXPOSE_CAPS_MAP = {
  lock: { caps: ["locked"], state: { locked: false } },
  climate: {
    caps: ["temperature", "target_temp", "heating_state", "heating_mode"],
    state: { temperature: 20, target_temp: 20, heating_state: 0, heating_mode: 0 },
  },
  cover: { caps: ["position"], state: { position: 0 } },
  fan: { caps: ["on", "rotation_speed"], state: { on: false, rotation_speed: 0 } },
};

// Property → capability map, looked up by both the `binary` and the `numeric`
// expose kinds.
const PROP_MAP = {
  contact: { cap: "contact", state: false },
  occupancy: { cap: "motion", state: false },
  water_leak: { cap: "leak", state: false },
  smoke: { cap: "smoke", state: false },
  gas: { cap: "gas", state: false },
  tamper: { cap: "tamper", state: false },
  battery_low: { cap: "battery_low", state: false },
  temperature: { cap: "temperature", state: 0 },
  humidity: { cap: "humidity", state: 0 },
  illuminance: { cap: "illuminance", state: 0 },
  illuminance_lux: { cap: "illuminance", state: 0 },
  power: { cap: "power", state: 0 },
  voltage: { cap: "voltage", state: 0 },
  current: { cap: "current", state: 0 },
  energy: { cap: "energy", state: 0 },
  battery: { cap: "battery", state: 100 },
  action: { cap: "action", state: "" },
  click: { cap: "click", state: "" },
  state: { cap: "on", state: false },
};

// A `numeric` expose only carries a measurement property; the remaining
// PROP_MAP entries belong to `binary` (on/off style) exposes.
const NUMERIC_PROPS = new Set([
  "temperature",
  "humidity",
  "battery",
  "illuminance_lux",
  "power",
  "voltage",
  "current",
  "energy",
]);

const ENUM_PROP_MAP = {
  action: { cap: "action", state: "" },
  click: { cap: "click", state: "" },
  lock_state: { cap: "locked", state: false },
};

const FEATURE_CAPS_MAP = {
  brightness: { cap: "brightness", state: 100 },
  color_temp: { cap: "color_temp", state: 2700 },
  color_xy: { caps: ["hue", "saturation"], state: { hue: 0, saturation: 0 } },
};

function mapExposesToCapabilities(exposes) {
  const caps = [];
  const state = {};

  for (const exp of exposes) {
    const name = exp.name;

    if (EXPOSE_CAPS_MAP[name]) {
      const m = EXPOSE_CAPS_MAP[name];
      caps.push(...m.caps);
      Object.assign(state, m.state);
    } else if (name === "light") {
      caps.push("on");
      state.on = false;
      for (const f of exp.features || []) {
        const fm = FEATURE_CAPS_MAP[f.name];
        if (!fm) continue;
        if (fm.cap) {
          caps.push(fm.cap);
          state[fm.cap] = fm.state;
        } else if (fm.caps) {
          caps.push(...fm.caps);
          Object.assign(state, fm.state);
        }
      }
    } else if (name === "switch") {
      caps.push("on");
      state.on = false;
      for (const f of exp.features || []) {
        if (f.name === "brightness") {
          caps.push("brightness");
          state.brightness = 100;
        }
      }
    } else if (name === "binary") {
      const m = PROP_MAP[exp.property];
      if (m) {
        caps.push(m.cap);
        state[m.cap] = m.state;
      }
    } else if (name === "numeric" && NUMERIC_PROPS.has(exp.property)) {
      const m = PROP_MAP[exp.property];
      caps.push(m.cap);
      state[m.cap] = m.state;
    } else if (name === "enum") {
      const m = ENUM_PROP_MAP[exp.property];
      if (m) {
        caps.push(m.cap);
        state[m.cap] = m.state;
      }
    }
    // composite and text are skipped
  }

  // Deduplicate
  const uniqueCaps = [...new Set(caps)];
  const uniqueState = {};
  for (const c of uniqueCaps) uniqueState[c] = state[c];
  return { caps: uniqueCaps, state: uniqueState };
}

// Modes / exposes that only exist on a cooling-capable climate device.
const COOLING_MODES = new Set(["cool", "fan_only", "dry"]);
const CLIMATE_MODE_PROPS = new Set(["system_mode", "running_state", "running_mode"]);
const COOLING_EXPOSE_PROPS = new Set([
  "occupied_cooling_setpoint",
  "unoccupied_cooling_setpoint",
  "pi_cooling_demand",
]);

// Converter enums are usually string arrays, but can be value objects or
// label maps — accept all three shapes.
function exposeValues(values) {
  if (Array.isArray(values)) {
    return values.map((v) => (v && typeof v === "object" ? v.value ?? v.name ?? v.id : v));
  }
  if (values && typeof values === "object") return Object.keys(values);
  return [];
}

function climateModeValues(exposes) {
  const found = new Set();
  const visit = (list) => {
    for (const exp of list || []) {
      if (CLIMATE_MODE_PROPS.has(exp.name) || CLIMATE_MODE_PROPS.has(exp.property)) {
        for (const value of exposeValues(exp.values)) {
          if (typeof value === "string") found.add(value.toLowerCase());
        }
      }
      if (Array.isArray(exp.features)) visit(exp.features);
    }
  };
  visit(exposes);
  return found;
}

function hasCoolingExpose(exposes) {
  let found = false;
  const visit = (list) => {
    for (const exp of list || []) {
      if (COOLING_EXPOSE_PROPS.has(exp.name) || COOLING_EXPOSE_PROPS.has(exp.property)) {
        found = true;
      }
      if (Array.isArray(exp.features)) visit(exp.features);
    }
  };
  visit(exposes);
  return found;
}

/**
 * Whether a climate node can cool. Decided from the exposes at registration;
 * observed values are accepted as a fallback for devices that advertise no
 * mode at all. `auto` alone is not proof of cooling — heat-only TRVs commonly
 * expose it for their weekly schedule — so it only counts when no heat mode
 * is advertised.
 */
function supportsCooling(exposes, observed = []) {
  if (hasCoolingExpose(exposes)) return true;
  const modes = climateModeValues(exposes);
  const reported = observed
    .filter((v) => typeof v === "string")
    .map((v) => v.toLowerCase());
  const all = [...modes, ...reported];
  if (all.some((mode) => COOLING_MODES.has(mode))) return true;
  return (all.includes("auto") && !modes.has("heat"));
}

function determineDeviceType(exposes) {
  const names = exposes.map((e) => e.name);
  if (names.includes("light")) return "light";
  if (names.includes("switch")) return "switch";
  if (names.includes("lock")) return "lock";
  if (names.includes("climate")) {
    return supportsCooling(exposes) ? "air_conditioner" : "thermostat";
  }
  if (names.includes("cover")) return "blind";
  if (names.includes("fan")) return "fan";
  return "sensor"; // default
}

// ── ZigBee Controller Setup ───────────────────────────────────────

async function startController(cfg, api) {
  Controller = require("zigbee-herdsman").Controller;
  findByDevice = require("zigbee-herdsman-converters").findByDevice;

  const port = cfg.port;
  if (!port) throw new Error("ZigBee serial port is required");

  log("info", `Opening ZigBee dongle on ${port}`);

  const databasePath = getDatabasePath(cfg);
  const channel = cfg.channel || 11;
  const panId = cfg.panId && cfg.panId < 0xffff ? cfg.panId : 0x1a62;
  const adapter = cfg.adapter || "zstack";

  const channels = [channel];

  controller = new Controller({
    // zigbee-herdsman 11 moved the adapter name onto the transport and made
    // `adapter` the adapter's own option object.
    transport: { path: port, adapter },
    databasePath,
    // 11 also spells it panID — the old `panId` was silently ignored.
    network: { panID: panId, channelList: channels },
    adapter: { disableLED: false },
  });

  // ── Event handlers ──

  controller.on("deviceJoined", async (device) => {
    log(
      "info",
      `Device joined: ${device.ieeeAddr} (${device.manufacturerName} ${device.modelID})`,
    );
    await setTimeout(1500); // wait for DB sync
    await initDevice(device, cfg, api);
  });

  controller.on("deviceInterview", async (device, status) => {
    if (status === "successful") {
      log(
        "info",
        `Interview successful: ${device.manufacturerName} ${device.modelID}`,
      );
      await initDevice(device, cfg, api);
    } else if (status === "failed") {
      log("error", `Interview failed: ${device.ieeeAddr}`);
    }
  });

  controller.on("deviceLeave", (device) => {
    log("info", `Device left: ${device.ieeeAddr}`);
    const did = makeDeviceId(device.ieeeAddr);
    devices.delete(did);
  });

  controller.on("message", async (data) => {
    const { device, type: msgType, cluster, data: msgData } = data;
    if (!device || msgType !== "attributeReport" || !cluster) return;

    const did = makeDeviceId(device.ieeeAddr);
    const devInfo = devices.get(did);
    if (!devInfo) return;

    // Decode the message using zigbee-herdsman-converters
    const state = {};
    const definition = devInfo.definition;
    if (definition?.fromZigbee) {
      const converters = definition.fromZigbee.filter(
        (c) =>
          c.cluster === cluster &&
          (Array.isArray(c.type)
            ? c.type.includes(msgType)
            : c.type === msgType),
      );
      for (const converter of converters) {
        try {
          const result = converter.convert(
            definition,
            data,
            (s) => Object.assign(state, s),
            {},
            {
              // converters 26 read the running state off the meta they get.
              state: devInfo.state,
              device,
              logger: NOOP_LOGGER,
            },
          );
          if (result) Object.assign(state, result);
        } catch (e) {
          // ignore converter errors
        }
      }
    }

    if (Object.keys(state).length > 0) {
      Object.assign(devInfo.state, state);
      maybeUpgradeClimateType(did, state, devInfo, api);
      updateDeviceState(did, state, devInfo, api);
    }
  });

  await controller.start();
  log(
    "info",
    `ZigBee controller started (PAN ID: ${panId}, channels: ${channels.join(", ")})`,
  );
}

// ── Device init ───────────────────────────────────────────────────

async function initDevice(device, cfg, api) {
  // findByDevice became async in zigbee-herdsman-converters 26.
  const definition = await findByDevice(device);
  if (!definition) {
    log(
      "warn",
      `Unsupported device: ${device.manufacturerName} ${device.modelID} (${device.ieeeAddr})`,
    );
    return;
  }

  // exposes is either the array itself or a function of the interviewed
  // device, which is how 26 describes endpoints that vary per device.
  const exposes =
    typeof definition.exposes === "function"
      ? definition.exposes(device, {}) || []
      : definition.exposes || [];
  if (!exposes.length) {
    log("warn", `Device has no exposes: ${device.ieeeAddr}`);
    return;
  }

  const friendlyName =
    cfg.customDeviceSettings?.find((s) => s.ieeeAddr === device.ieeeAddr)
      ?.friendlyName ||
    `${definition.description || definition.model} (${device.ieeeAddr})`;

  const { caps, state } = mapExposesToCapabilities(exposes);
  if (!caps.length) {
    log("warn", `No capabilities mapped for: ${device.ieeeAddr}`);
    return;
  }

  const type = determineDeviceType(exposes);
  const did = makeDeviceId(device.ieeeAddr);

  // Check if device should be hidden
  if (cfg.hideDeviceIds?.includes(did)) return;

  const devInfo = {
    ieeeAddr: device.ieeeAddr,
    device,
    definition,
    friendlyName,
    type,
    caps,
    state,
    exposes,
  };

  devices.set(did, devInfo);

  api.registerDevice({
    id: did,
    name: friendlyName,
    type,
    capabilities: caps,
    state,
    metadata: buildDescriptor(type, caps),
  });

  log("info", `Registered ${type}: ${friendlyName} [${caps.join(", ")}]`);
}

// A few converters describe climate nodes without any mode exposes. If such a
// node later reports a cooling value, switch it once to the air-conditioner
// class — same device id and capabilities, so no duplicate node is created.
function maybeUpgradeClimateType(did, zigbeeState, devInfo, api) {
  if (devInfo.type !== "thermostat") return;
  const observed = [
    zigbeeState.system_mode,
    zigbeeState.running_state,
    zigbeeState.running_mode,
  ];
  if (!supportsCooling(devInfo.exposes || [], observed)) return;

  devInfo.type = "air_conditioner";
  api.registerDevice({
    id: did,
    name: devInfo.friendlyName,
    type: devInfo.type,
    capabilities: devInfo.caps,
    state: devInfo.state,
    metadata: buildDescriptor(devInfo.type, devInfo.caps),
  });
  log("info", `Re-registered ${devInfo.friendlyName} as ${devInfo.type}`);
}

// Declarative UI descriptor — rendered generically by the mobile app.
function buildDescriptor(type, caps) {
  const has = (k) => caps.includes(k);
  const rows = [];
  let title = "Device";

  if (type === "thermostat" || type === "air_conditioner") {
    title = type === "air_conditioner" ? "Air conditioner" : "Thermostat";
    rows.push({
      type: "segment",
      key: "heating_mode",
      label: "Mode",
      options: [
        { value: 0, label: "Off" },
        { value: 1, label: "Heat" },
        { value: 2, label: "Cool" },
        { value: 3, label: "Auto" },
      ],
    });
    rows.push({
      type: "stepper",
      key: "target_temp",
      label: "Target temperature",
      min: 5,
      max: 35,
      step: 0.5,
      unit: "celsius",
    });
    if (has("temperature"))
      rows.push({ type: "value", key: "temperature", label: "Temperature", unit: "celsius" });
  } else if (type === "fan") {
    title = "Fan";
    rows.push({ type: "toggle", key: "on", label: "On/Off" });
    rows.push({
      type: "slider",
      key: "rotation_speed",
      label: "Fan speed",
      min: 0,
      max: 100,
      step: 25,
      unit: "%",
    });
  } else if (type === "sensor") {
    // Only override the built-in sensor hero when there are non-standard
    // numeric readouts it can't render; include temp/humidity/battery too.
    const extras = ["illuminance", "power", "voltage", "current", "energy"];
    if (extras.some(has)) {
      title = "Sensor";
      const readouts = [
        ["temperature", "Temperature", "celsius"],
        ["humidity", "Humidity", "%"],
        ["illuminance", "Illuminance", "lux"],
        ["power", "Power", "W"],
        ["voltage", "Voltage", "V"],
        ["current", "Current", "A"],
        ["energy", "Energy", "kWh"],
        ["battery", "Battery", "%"],
      ];
      for (const [key, label, unit] of readouts) {
        if (has(key)) rows.push({ type: "value", key, label, unit });
      }
    }
  }

  if (rows.length === 0) return undefined;
  return { ui: { sections: [{ title, rows }] } };
}

// ── State update ──────────────────────────────────────────────────

// Capability → zigbee property key. Shared by the state-copy table and the
// poll-read table.
const CAP_KEY = {
  contact: "contact", motion: "occupancy", leak: "water_leak", smoke: "smoke",
  gas: "gas", battery: "battery", humidity: "humidity", power: "power",
  voltage: "voltage", current: "current", tamper: "tamper",
  battery_low: "battery_low", energy: "energy", action: "action", click: "click",
};

// Data-driven zigbee→doimus state mapping (used by updateDeviceState)
const STATE_UPDATE_MAP = {
  on: (zs, u) => {
    if (zs.state === "ON") u.on = true;
    else if (zs.state === "OFF") u.on = false;
  },
  brightness: (zs, u) => {
    if (zs.brightness != null) u.brightness = Math.round(Number(zs.brightness) / 2.55);
    else if (zs.brightness_percent != null) u.brightness = zs.brightness_percent;
  },
  color_temp: (zs, u) => {
    if (zs.color_temp != null) {
      const m = zs.color_temp;
      u.color_temp = m <= 0 ? 2700 : Math.round(1000000 / m);
    }
  },
  hue: (zs, u) => {
    if (zs.color?.hue != null) u.hue = zs.color.hue;
    else if (zs.color?.x != null) {
      const { hue, saturation } = xyToHsb(zs.color.x, zs.color.y);
      u.hue = hue;
      u.saturation = saturation;
    }
  },
  saturation: (zs, u) => {
    if (zs.color?.s != null) u.saturation = zs.color.s;
  },
  locked: (zs, u) => {
    if (zs.state === "LOCK") u.locked = true;
    else if (zs.state === "UNLOCK") u.locked = false;
    else if (zs.lock_state === "locked") u.locked = true;
    else if (zs.lock_state === "unlocked") u.locked = false;
  },
  temperature: (zs, u) => {
    if (zs.temperature != null) u.temperature = zs.temperature;
    else if (zs.local_temperature != null) u.temperature = zs.local_temperature;
  },
  target_temp: (zs, u) => {
    if (zs.current_heating_setpoint != null) u.target_temp = zs.current_heating_setpoint;
  },
  heating_state: (zs, u) => {
    if (zs.running_state === "heat") u.heating_state = 1;
    else if (zs.running_state === "cool") u.heating_state = 2;
    else u.heating_state = 0;
  },
  heating_mode: (zs, u) => {
    if (zs.system_mode === "heat") u.heating_mode = 1;
    else if (zs.system_mode === "cool") u.heating_mode = 2;
    else if (zs.system_mode === "auto") u.heating_mode = 3;
    else u.heating_mode = 0;
  },
  position: (zs, u) => {
    if (zs.position != null) u.position = zs.position;
  },
  rotation_speed: (zs, u) => {
    if (zs.fan_mode != null) {
      const fanMap = { low: 25, medium: 50, high: 75, on: 100, off: 0 };
      u.rotation_speed = fanMap[zs.fan_mode] ?? 0;
    }
  },
  illuminance: (zs, u) => {
    if (zs.illuminance_lux != null) u.illuminance = zs.illuminance_lux;
    else if (zs.illuminance != null) u.illuminance = zs.illuminance;
  },
};

function updateDeviceState(did, zigbeeState, devInfo, api) {
  const updates = {};
  const caps = devInfo.caps;

  for (const cap of caps) {
    const srcKey = CAP_KEY[cap];
    if (srcKey !== undefined) {
      if (zigbeeState[srcKey] != null) updates[cap] = zigbeeState[srcKey];
    } else {
      const updater = STATE_UPDATE_MAP[cap];
      if (updater) updater(zigbeeState, updates);
    }
  }

  if (Object.keys(updates).length > 0) {
    api.updateDeviceState(did, updates);
  }
}

// XY → hue/saturation. Compact XY→RGB→HSB in one pass.
function xyToHsb(x, y) {
  const X = x / y, Z = (1 - x - y) / y;
  const gamma = (c) => (c > 0.0031308 ? 1.055 * Math.pow(c, 1 / 2.4) - 0.055 : 12.92 * c);
  const r = Math.max(0, Math.min(1, gamma(X * 3.2406 - 1.5372 - Z * 0.4986)));
  const g = Math.max(0, Math.min(1, gamma(-X * 0.9689 + 1.8758 + Z * 0.0415)));
  const b = Math.max(0, Math.min(1, gamma(X * 0.0557 - 0.204 + Z * 1.057)));
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return { hue: Math.round(h * 360), saturation: Math.round((max === 0 ? 0 : d / max) * 100) };
}

// ── Command handler ───────────────────────────────────────────────

// Data-driven command→zigbee mapping (used by handleCommand)
const COMMAND_MAP = {
  on: {
    toZigbee: (value) => ({ state: value ? "ON" : "OFF" }),
    update: (value) => ({ on: value }),
  },
  brightness: {
    toZigbee: (value) => ({ brightness: Math.round(Number(value) * 2.55) }),
    update: (value) => ({ brightness: value }),
  },
  color_temp: {
    toZigbee: (value) => ({
      color_temp:
        value == null || value <= 0 ? 370 : Math.round(1000000 / value),
    }),
    update: (value) => ({ color_temp: value }),
  },
  hue: {
    toZigbee: (value) => ({ color: { hue: value } }),
    update: (value) => ({ hue: value }),
  },
  saturation: {
    toZigbee: (value) => ({ color: { s: value } }),
    update: (value) => ({ saturation: value }),
  },
  locked: {
    toZigbee: (value) => ({ state: value ? "LOCK" : "UNLOCK" }),
    update: (value) => ({ locked: value }),
  },
  target_temp: {
    toZigbee: (value) => ({ current_heating_setpoint: value }),
    update: (value) => ({ target_temp: value }),
  },
  heating_mode: {
    toZigbee: (value) => {
      const modeMap = { 0: "off", 1: "heat", 2: "cool", 3: "auto" };
      return { system_mode: modeMap[value] || "off" };
    },
    update: (value) => ({ heating_mode: value }),
  },
  position: {
    toZigbee: (value) => ({ position: value }),
    update: (value) => ({ position: value }),
  },
  rotation_speed: {
    toZigbee: (value) => {
      const speed = Number(value);
      let fanMode;
      if (speed === 0) fanMode = "off";
      else if (speed <= 33) fanMode = "low";
      else if (speed <= 66) fanMode = "medium";
      else if (speed <= 99) fanMode = "high";
      else fanMode = "on";
      return { fan_mode: fanMode };
    },
    update: (value) => ({ rotation_speed: value }),
  },
};

async function handleCommand(did, key, value, api) {
  const devInfo = devices.get(did);
  if (!devInfo) return;

  const { device, definition } = devInfo;
  if (!device || !definition) return;

  const cmd = COMMAND_MAP[key];
  if (!cmd) return;

  try {
    await writeZigbee(device, definition, cmd.toZigbee(value));
    api.updateDeviceState(did, cmd.update(value));
  } catch (e) {
    log("error", `Command failed ${did}/${key}: ${e.message}`);
  }
}

async function writeZigbee(device, definition, state) {
  const keys = Object.keys(state);

  for (const key of keys) {
    const converter = definition.toZigbee?.find((c) => c.key.includes(key));
    if (!converter?.convertSet) continue;

    // Find the right endpoint: converter may specify an endpoint,
    // otherwise fall back to the first endpoint that supports the cluster
    let endpoint = null;
    if (converter.endpoint) {
      endpoint = device.endpoints.find(
        (ep) =>
          ep.ID === converter.endpoint || ep.deviceID === converter.endpoint,
      );
    }
    if (!endpoint) {
      // Use the first endpoint (most single-endpoint devices)
      endpoint = device.endpoints[0];
    }
    if (!endpoint) continue;

    try {
      const meta = {
        options: {},
        message: state,
        logger: { ...NOOP_LOGGER, error: (m) => log("error", m) },
        device,
        state,
        mapped: definition,
      };
      const result = await converter.convertSet(
        endpoint,
        key,
        state[key],
        meta,
      );
      if (result?.readAfterWriteTime) {
        await setTimeout(result.readAfterWriteTime);
        if (converter.convertGet) {
          await converter.convertGet(endpoint, key, meta);
        }
      }
    } catch (e) {
      log("debug", `Write ${key} failed: ${e.message}`);
    }
  }
}

// ── Polling ───────────────────────────────────────────────────────

// Capabilities that are polled but not copied verbatim.
const POLL_READ_EXTRAS = {
  on: "state", brightness: "brightness", color_temp: "color_temp",
  temperature: "temperature", illuminance: "illuminance_lux",
  target_temp: "current_heating_setpoint", locked: "lock_state",
};

// Capabilities that only a battery-powered sensor reports, keyed by the
// *capability* name as the plugin's mapping produces it.
//
// A contact, motion, leak or smoke sensor is a coin cell or a battery pack: it
// sleeps between reports and re-transmits when something happens, so asking it
// on a timer wakes the radio and the device for no information — the device
// already pushes these states when they change.
const BATTERY_ONLY_CAPS = new Set([
  "contact",
  "motion",
  "water_leak",
  "smoke",
  "gas",
  "battery",
  "illuminance",
  "temperature",
  "humidity",
]);

/**
 * Whether a device is battery-powered, judged from what it exposes.
 *
 * A device is taken as battery-powered when every one of its readable
 * capabilities is a sensor-style one — i.e. it has no actuator to keep alive.
 * A mains light with a temperature probe still exposes `on`, so it is not
 * misclassified; a standalone contact or motion sensor is.
 */
function isBatteryPoweredDevice(caps) {
  const readable = caps.filter((c) => POLL_READ_EXTRAS[c] ?? CAP_KEY[c]);
  if (readable.length === 0) return false;
  if (readable.some((c) => !BATTERY_ONLY_CAPS.has(c))) return false;
  return true;
}

function readKeysFor(caps) {
  const readKeys = [];
  for (const cap of caps) {
    const key = POLL_READ_EXTRAS[cap] ?? CAP_KEY[cap];
    if (key) readKeys.push(key);
  }
  return readKeys;
}

async function pollDevices() {
  for (const [did, devInfo] of devices) {
    try {
      const { device, definition, caps } = devInfo;
      if (!device || !definition) continue;

      // A battery sensor pushes its own state changes; polling it just wakes
      // it. Its value is read on demand instead — see the command handler.
      if (isBatteryPoweredDevice(caps)) {
        continue;
      }

      const readKeys = readKeysFor(caps);

      await readDeviceKeys(device, definition, readKeys);
    } catch (e) {
      log("debug", `Poll error ${did}: ${e.message}`);
    }
  }
}

/**
 * Ask a device for each readable key. Shared by the periodic poll and the
 * on-demand read so both take exactly the same path.
 */
async function readDeviceKeys(device, definition, readKeys) {
  for (const key of readKeys) {
    const converter = definition.toZigbee?.find((c) => c.key.includes(key));
    if (!converter?.convertGet) continue;
    try {
      const endpoint = device.endpoints[0];
      const meta = {
        options: {},
        message: {},
        logger: NOOP_LOGGER,
        device,
        state: {},
        mapped: definition,
      };
      await converter.convertGet(endpoint, key, meta);
    } catch (e) {
      // ignore read errors
    }
  }
}

/**
 * Read one device now, regardless of whether it is polled.
 *
 * Battery sensors are deliberately left out of the periodic sweep, so this is
 * how their value is still fetched when something actually needs it — the same
 * trade the tapo-kasa plugin makes for battery cameras. The responses land in
 * the existing Zigbee event handlers, which is what pushes them to the hub.
 */
async function readDeviceNow(did) {
  const devInfo = devices.get(did);
  if (!devInfo) return;
  const { device, definition, caps } = devInfo;
  if (!device || !definition) return;
  const readKeys = readKeysFor(caps);
  log("debug", `On-demand read for "${devInfo.friendlyName || did}" (${readKeys.length} key(s))`);
  await readDeviceKeys(device, definition, readKeys);
}

// ── Plugin entry points ───────────────────────────────────────────

async function start(config, api) {
  savedApi = api;
  log = (level, msg) => api.log(level, `[ZigBee] ${msg}`);
  log("info", "Starting ZigBee plugin...");

  await startController(config, api);

  // Init all already-paired devices
  const pairedDevices = controller
    .getDevices()
    .filter((d) => d.type !== "Coordinator");
  for (const device of pairedDevices) {
    await initDevice(device, config, api);
  }

  log("info", `Initialized ${devices.size} ZigBee devices`);

  // Auto-enable pairing mode on startup (default off)
  const autoPairDuration = config.autoPairDuration || 0;
  if (autoPairDuration > 0) {
    await permitJoin(autoPairDuration);
  }

  // Command handler
  api.onCommand((deviceId, key, value) => {
    // Acting on a device means asking it anyway, so this is the moment to take
    // a fresh reading. Battery sensors are outside the periodic sweep, so this
    // is the only thing that keeps their displayed value current — and the
    // device is awake regardless because the user just touched it.
    readDeviceNow(deviceId).catch((e) =>
      log("debug", `On-demand read failed: ${e.message}`),
    );
    handleCommand(deviceId, key, value, api).catch((e) =>
      log("error", `Command error: ${e.message}`),
    );
  });

  // Polling interval (default 60s)
  const pollInterval = (config.routerPollingInterval || 60) * 1000;
  if (!config.disableRouterPolling) {
    pollTimer = setInterval(() => {
      if (pollInFlight) return; // skip if the previous poll is still running
      pollInFlight = true;
      pollDevices()
        .catch((e) => log("error", `Poll error: ${e.message}`))
        .finally(() => {
          pollInFlight = false;
        });
    }, pollInterval);
    pollTimer.unref();

    const batteryDevices = [...devices.entries()].filter(([, info]) =>
      isBatteryPoweredDevice(info.caps || []),
    );
    if (batteryDevices.length > 0) {
      log(
        "info",
        `${batteryDevices.length} battery-powered sensor(s) excluded from the ${Math.round(pollInterval / 1000)}s poll: they report their own state changes and are read on demand`,
      );
    }
  }
}

function stop() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  pollInFlight = false;
  if (controller) {
    controller.permitJoin(0).catch(() => {});
    controller.stop().catch(() => {});
    controller = null;
  }
  devices.clear();
}

module.exports = {
  start,
  stop,
  async setConfig(cfg) {
    stop();
    await start(cfg, savedApi);
  },
};
