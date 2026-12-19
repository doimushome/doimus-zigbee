// SPDX-License-Identifier: Apache-2.0
//
// Pins the zigbee-herdsman / zigbee-herdsman-converters API contract the plugin
// depends on. Both packages moved breaking API between the versions the plugin
// was written against (herdsman 0.55 -> 11, converters 16 -> 26), and the plugin
// has no ZigBee dongle in CI, so this drives the real plugin code with the SDK
// modules stubbed and asserts the contract at the seams:
//
//   * the Controller options v11 expects (transport carries the adapter name,
//     network spells it panID, adapter is an option object)
//   * v11's own Controller constructor accepting those options
//   * permitJoin taking a duration in seconds, not the old (permit, device, time)
//   * findByDevice being awaited (it became async in converters 26)
//   * exposes resolved when converters 26 returns a function instead of an array
//
// The last two are discriminated: stub findByDevice returns a Promise and the
// stub exposes is a function, so dropping either fix fails these tests.
//
// The climate fixtures also pin the thermostat / air-conditioner split: the
// class comes from the exposes at registration, with a one-shot re-registration
// only for devices that advertise no mode at all.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert");

const pluginDir = path.join(__dirname, "..");
const RealController = require(require.resolve("zigbee-herdsman", { paths: [pluginDir] })).Controller;

const captured = {
  controllerOpts: null,
  permitJoinCalls: [],
  registered: [],
  updates: [],
  writes: [],
  commandHandler: null,
};

const STUB_DEVICES = [
  {
    ieeeAddr: "0x00158d0001234567",
    type: "EndDevice",
    manufacturerName: "LUMI",
    modelID: "lumi.sensor_magnet.aq2",
    endpoints: [{ ID: 1, deviceID: 5 }],
  },
  { ieeeAddr: "0x0000000000000000", type: "Coordinator", endpoints: [] },
  {
    ieeeAddr: "0x0000000000000001",
    type: "EndDevice",
    manufacturerName: "Stub",
    modelID: "heat-only-trv",
    endpoints: [{ ID: 1, deviceID: 0x0201 }],
  },
  {
    ieeeAddr: "0x0000000000000002",
    type: "EndDevice",
    manufacturerName: "Stub",
    modelID: "cool-ac",
    endpoints: [{ ID: 1, deviceID: 0x0201 }],
  },
  {
    ieeeAddr: "0x0000000000000003",
    type: "EndDevice",
    manufacturerName: "Stub",
    modelID: "mode-less-climate",
    endpoints: [{ ID: 1, deviceID: 0x0201 }],
  },
];

function climateExposes(modes, running) {
  return [
    {
      name: "climate",
      features: [
        { name: "local_temperature", property: "local_temperature" },
        { name: "current_heating_setpoint", property: "current_heating_setpoint" },
        ...(modes
          ? [{ name: "system_mode", property: "system_mode", values: modes }]
          : []),
        ...(running
          ? [{ name: "running_state", property: "running_state", values: running }]
          : []),
      ],
    },
  ];
}

function climateDefinition(description, exposes) {
  return {
    model: "stub-climate",
    description,
    exposes,
    fromZigbee: [
      {
        cluster: 0x0201,
        type: "attributeReport",
        convert: (definition, data, emit) => ({
          [data.data.property]: data.data.value,
        }),
      },
    ],
    toZigbee: [
      {
        key: ["system_mode"],
        convertGet: async () => {},
        convertSet: async (endpoint, key, value) =>
          captured.writes.push({ key, value }),
      },
    ],
  };
}

function report(deviceId, property, value) {
  const device = STUB_DEVICES.find((d) => d.ieeeAddr === deviceId);
  captured.handler_message({
    device,
    type: "attributeReport",
    cluster: 0x0201,
    data: { property, value },
  });
}

function stub(name, exports) {
  const resolved = require.resolve(name, { paths: [pluginDir] });
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
    children: [],
    paths: [],
  };
}

stub("zigbee-herdsman", { Controller: FakeController });
stub("serialport", { SerialPort: { list: async () => [] } });
stub("zigbee-herdsman-converters", {
  findByDevice: async (device) => {
    switch (device.ieeeAddr) {
      case "0x0000000000000001":
        // `auto` here is the TRV's schedule, not cooling.
        return climateDefinition(
          "Heat-only TRV",
          climateExposes(["off", "heat", "auto"], ["idle", "heat"]),
        );
      case "0x0000000000000002":
        return climateDefinition(
          "Cooling air conditioner",
          climateExposes(["off", "heat", "cool", "auto"], ["idle", "heat", "cool"]),
        );
      case "0x0000000000000003":
        return climateDefinition("Climate without mode exposes", climateExposes());
      default:
        return {
          model: "lumi.sensor_magnet.aq2",
          description: "Aqara contact sensor",
          exposes: () => [
            { name: "binary", property: "contact" },
            { name: "numeric", property: "battery" },
          ],
          fromZigbee: [],
          toZigbee: [],
        };
    }
  },
});

function FakeController(opts) {
  captured.controllerOpts = opts;
}
FakeController.prototype.on = function (event, handler) {
  captured["handler_" + event] = handler;
};
FakeController.prototype.start = async function () {};
FakeController.prototype.permitJoin = function (time) {
  captured.permitJoinCalls.push(time);
  return Promise.resolve();
};
FakeController.prototype.stop = async function () {};
FakeController.prototype.getDevices = function () {
  return STUB_DEVICES;
};

const plugin = require(path.join(pluginDir, "index.js"));

before(async () => {
  await plugin.start(
    {
      port: "/dev/ttyFAKE",
      database: path.join(require("os").tmpdir(), "doimus-zigbee-test.db"),
      adapter: "zstack",
      channel: 11,
      autoPairDuration: 120,
      disableRouterPolling: true,
    },
    {
      log: () => {},
      registerDevice: (d) => captured.registered.push(d),
      updateDeviceState: (id, updates) => captured.updates.push({ id, updates }),
      onCommand: (handler) => {
        captured.commandHandler = handler;
      },
    },
  );
});

after(() => plugin.stop());

const registeredAs = (id) =>
  captured.registered.filter((d) => d.id === `zigbee-${id}`);

const descriptorSection = (device) => device.metadata.ui.sections[0];

const MODE_OPTIONS = [
  { value: 0, label: "Off" },
  { value: 1, label: "Heat" },
  { value: 2, label: "Cool" },
  { value: 3, label: "Auto" },
];

test("hands zigbee-herdsman 11 the options it expects", () => {
  const opts = captured.controllerOpts;
  assert.ok(opts, "Controller was constructed");
  assert.strictEqual(opts.transport.path, "/dev/ttyFAKE", "port travels on transport");
  assert.strictEqual(opts.transport.adapter, "zstack", "the adapter name moved onto transport");
  assert.strictEqual(typeof opts.network.panID, "number", "v11 spells it panID");
  assert.deepStrictEqual(opts.network.channelList, [11]);
  assert.strictEqual(typeof opts.adapter, "object", "adapter is an option object, not a string");
  assert.strictEqual(opts.adapter.disableLED, false);
});

test("v11's own Controller constructor accepts those options", () => {
  assert.doesNotThrow(() => new RealController(captured.controllerOpts));
});

test("permitJoin is called with a duration, never the old boolean form", () => {
  assert.ok(captured.permitJoinCalls.length > 0, "pairing mode was opened at startup");
  for (const call of captured.permitJoinCalls) {
    assert.strictEqual(typeof call, "number", `permitJoin(${JSON.stringify(call)}) must be a duration in seconds`);
  }
  assert.ok(captured.permitJoinCalls.includes(120), "the configured 120s auto-pair duration was used");
});

test("awaits findByDevice and resolves exposes-as-function", () => {
  const device = registeredAs("0x00158d0001234567").at(-1);
  assert.ok(device, "the device was registered — only possible if findByDevice was awaited");
  assert.ok(device.capabilities.includes("contact"), "binary/contact expose mapped");
  assert.ok(device.capabilities.includes("battery"), "numeric/battery expose mapped");
  assert.strictEqual(device.type, "sensor", "a contact sensor is classified as a sensor");
});

test("never registers the coordinator", () => {
  assert.ok(!captured.registered.some((d) => d.id === "zigbee-0000000000000000"));
});

test("registers the message handler the converters are driven from", () => {
  assert.strictEqual(typeof captured["handler_message"], "function");
});

test("heat-only TRVs stay thermostats even when they expose auto", () => {
  const device = registeredAs("0x0000000000000001").at(-1);
  assert.strictEqual(device.type, "thermostat");
  assert.strictEqual(descriptorSection(device).title, "Thermostat");
  assert.deepStrictEqual(descriptorSection(device).rows[0].options, MODE_OPTIONS);

  report("0x0000000000000001", "system_mode", "auto");
  assert.strictEqual(registeredAs("0x0000000000000001").length, 1, "auto schedule is not a cooling upgrade");
});

test("cool-capable climate nodes register as air_conditioner", () => {
  const device = registeredAs("0x0000000000000002").at(-1);
  assert.strictEqual(device.type, "air_conditioner");
  assert.deepStrictEqual(device.capabilities, [
    "temperature",
    "target_temp",
    "heating_state",
    "heating_mode",
  ]);
  assert.strictEqual(descriptorSection(device).title, "Air conditioner");
  assert.deepStrictEqual(descriptorSection(device).rows[0].options, MODE_OPTIONS);
  assert.strictEqual(descriptorSection(device).rows[0].key, "heating_mode");
});

test("re-registers a mode-less climate node once when cool is first observed", () => {
  const id = "0x0000000000000003";
  assert.strictEqual(registeredAs(id).length, 1);
  assert.strictEqual(registeredAs(id)[0].type, "thermostat");

  report(id, "system_mode", "cool");
  const afterCool = registeredAs(id);
  assert.strictEqual(afterCool.length, 2, "one re-registration");
  assert.strictEqual(afterCool[0].id, afterCool[1].id, "device id stays stable");
  assert.strictEqual(afterCool[1].type, "air_conditioner");
  assert.strictEqual(descriptorSection(afterCool[1]).title, "Air conditioner");
  assert.deepStrictEqual(descriptorSection(afterCool[1]).rows[0].options, MODE_OPTIONS);

  const stateUpdate = captured.updates.find(
    (u) => u.id === `zigbee-${id}` && u.updates.heating_mode === 2,
  );
  assert.ok(stateUpdate, "cool system_mode maps to heating_mode 2");

  report(id, "system_mode", "cool");
  assert.strictEqual(registeredAs(id).length, 2, "no registration churn on later reports");
});

test("mode values and commands still drive heat/cool/auto over system_mode", () => {
  const id = "zigbee-0x0000000000000002";
  for (const [value, expected] of [["heat", 1], ["cool", 2], ["auto", 3]]) {
    report("0x0000000000000002", "system_mode", value);
    assert.ok(
      captured.updates.some((u) => u.id === id && u.updates.heating_mode === expected),
      `${value} maps to heating_mode ${expected}`,
    );
  }

  for (const [mode, expected] of [[1, "heat"], [2, "cool"], [3, "auto"]]) {
    captured.commandHandler(id, "heating_mode", mode);
  }
  return new Promise((resolve) => setTimeout(resolve, 10)).then(() => {
    assert.deepStrictEqual(
      captured.writes.map((w) => [w.key, w.value]),
      [["system_mode", "heat"], ["system_mode", "cool"], ["system_mode", "auto"]],
      "heating_mode commands translate to system_mode values",
    );
  });
});
