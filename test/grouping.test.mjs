// Runs the real platform against a fake Homebridge API and a fake Nanoleaf device, then checks
// the accessories that would be published to HomeKit for each `grouping` setting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import platformModule from '../dist/platform.js';

// Homebridge does not export PlatformAccessory through its package exports, so load the file directly.
const { PlatformAccessory } = await import('../node_modules/homebridge/dist/platformAccessory.js');
const { NanoleafSceneBridgePlatform } = platformModule;

const TOKEN = 'testtoken';
const PLUGIN = 'homebridge-nanoleaf-scene-bridge';
let scenes = ['Sky Dive', 'Northern Lights', 'Hawk Time'];
/** How long selecting a scene takes on the fake device, and whether it fails. */
let selectDelayMs = 0;
let selectFails = false;
const requests = [];
let server;
let port;

before(async () => {
  // Answers like an Essentials device (firmware 5.x): no scenes in the info, wrapped effect answers, no event stream.
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      const prefix = `/api/v1/${TOKEN}`;
      if (!req.url.startsWith(`${prefix}/`)) {
        res.writeHead(401).end();
        return;
      }
      const route = req.url.slice(prefix.length);
      const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      if (route === '/' && req.method === 'GET') {
        json({
          name: 'Nanoleaf OSL A1B', serialNo: 'S73K1', manufacturer: 'Nanoleaf', firmwareVersion: '5.2.59',
          model: 'NL73K1', state: { on: { value: true } },
        });
      } else if (route === '/effects/effectsList') {
        json({ effectsList: scenes });
      } else if (route === '/effects/select') {
        json({ select: 'Northern Lights' });
      } else if (route === '/effects' && req.method === 'PUT') {
        setTimeout(() => res.writeHead(selectFails ? 500 : 204).end(), selectDelayMs);
      } else if (route === '/state' && req.method === 'PUT') {
        res.writeHead(204).end();
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(() => server.close());

const quietLog = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {}, success() {} });

/**
 * Starts the platform with `config` and the given cached accessories, waits until every device
 * synced, stops it, and returns what it registered, updated and unregistered.
 */
async function run(config, cached = [], logs = []) {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoleaf-grouping-'));
  const handlers = {};
  const published = new Map(cached.map((accessory) => [accessory.UUID, accessory]));
  const result = { registered: [], updated: [], unregistered: [] };
  const log = Object.assign(() => {}, quietLog, { info: (message) => logs.push(message) });
  const api = {
    hap,
    platformAccessory: PlatformAccessory,
    user: { storagePath: () => storage },
    on: (event, handler) => (handlers[event] = handler),
    registerPlatformAccessories(plugin, platform, accessories) {
      assert.equal(plugin, PLUGIN);
      accessories.forEach((accessory) => published.set(accessory.UUID, accessory));
      result.registered.push(...accessories);
    },
    updatePlatformAccessories: (accessories) => result.updated.push(...accessories),
    unregisterPlatformAccessories(plugin, platform, accessories) {
      accessories.forEach((accessory) => published.delete(accessory.UUID));
      result.unregistered.push(...accessories);
    },
  };
  const platform = new NanoleafSceneBridgePlatform(log, {
    platform: 'NanoleafSceneBridge', discovery: false, ...config,
    devices: (config.devices ?? [{}]).map((device) => ({ host: '127.0.0.1', port, token: TOKEN, ...device })),
  }, api);
  cached.forEach((accessory) => platform.configureAccessory(accessory));
  handlers.didFinishLaunching();
  try {
    await waitForSync(platform);
  } finally {
    // Always stop the device loops, or a failing test keeps the process alive.
    handlers.shutdown();
    fs.rmSync(storage, { recursive: true, force: true });
  }
  return { ...result, published: [...published.values()], platform };
}

async function waitForSync(platform) {
  const deadline = Date.now() + 5000;
  while (!platform.devices.every((device) => device.hasSynced)) {
    assert.ok(Date.now() < deadline, 'devices did not sync in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const switchesOf = (accessory) => accessory.services.filter((service) => service.UUID === hap.Service.Switch.UUID);
const nameOf = (service) => service.getCharacteristic(hap.Characteristic.ConfiguredName).value;
const isOn = (service) => service.getCharacteristic(hap.Characteristic.On).value;

test('default: one accessory per scene, named with the prefix (the original layout)', async () => {
  scenes = ['Sky Dive', 'Northern Lights', 'Hawk Time'];
  const { registered, published } = await run({});
  assert.equal(registered.length, 3);
  assert.deepEqual(published.map((accessory) => accessory.displayName),
    ['Nanoleaf - Sky Dive', 'Nanoleaf - Northern Lights', 'Nanoleaf - Hawk Time']);
  for (const accessory of published) {
    assert.equal(switchesOf(accessory).length, 1);
    assert.equal(accessory.context.kind, 'scene');
  }
  const active = published.find((accessory) => accessory.context.effect === 'Northern Lights');
  assert.equal(isOn(switchesOf(active)[0]), true);
  // The UUIDs are the ones every earlier version used, so existing accessories keep working.
  assert.equal(active.UUID, hap.uuid.generate(`${PLUGIN}:S73K1:Northern Lights`));
});

test('grouping "device": one accessory per device with a switch per scene, using the configured name', async () => {
  scenes = ['Sky Dive', 'Northern Lights', 'Hawk Time'];
  const { registered, published } = await run({ grouping: 'device', devices: [{ name: 'Balcony Lights' }] });
  assert.equal(registered.length, 1);
  const [group] = published;
  assert.equal(group.displayName, 'Balcony Lights Scenes');
  assert.equal(group.UUID, hap.uuid.generate(`${PLUGIN}:S73K1:scenes`));
  assert.equal(group.context.kind, 'group');
  assert.equal(group.getService(hap.Service.AccessoryInformation).getCharacteristic(hap.Characteristic.Name).value,
    'Balcony Lights Scenes');
  const switches = switchesOf(group);
  assert.deepEqual(switches.map((service) => service.subtype), ['Sky Dive', 'Northern Lights', 'Hawk Time']);
  assert.deepEqual(switches.map(nameOf),
    ['Balcony Lights Scenes - Sky Dive', 'Balcony Lights Scenes - Northern Lights', 'Balcony Lights Scenes - Hawk Time']);
  assert.deepEqual(switches.map(isOn), [false, true, false]);
});

test('grouping "device" without a configured name uses the name the device reports', async () => {
  const { published } = await run({ grouping: 'device' });
  assert.equal(published[0].displayName, 'Nanoleaf OSL A1B Scenes');
  assert.equal(nameOf(switchesOf(published[0])[0]), 'Nanoleaf OSL A1B Scenes - Sky Dive');
});

test('a device setting overrides the global grouping', async () => {
  const grouped = await run({ devices: [{ grouping: 'device' }] });
  assert.equal(grouped.published.length, 1);
  const separate = await run({ grouping: 'device', devices: [{ grouping: 'none' }] });
  assert.equal(separate.published.length, 3);
});

test('an unknown grouping value falls back to the original layout', async () => {
  const { published } = await run({ grouping: 'tiles' });
  assert.equal(published.length, 3);
});

test('switching the layout removes the accessories of the previous one', async () => {
  scenes = ['Sky Dive', 'Northern Lights'];
  const first = await run({});
  const toGroup = await run({ grouping: 'device' }, first.published);
  assert.equal(toGroup.unregistered.length, 2);
  assert.deepEqual(toGroup.published.map((accessory) => accessory.context.kind), ['group']);

  const back = await run({}, toGroup.published);
  assert.equal(back.unregistered.length, 1);
  assert.equal(back.unregistered[0].context.kind, 'group');
  assert.equal(back.published.length, 2);
});

test('a restored group gains and loses switches as the scene list changes', async () => {
  scenes = ['Sky Dive', 'Northern Lights', 'Hawk Time'];
  const first = await run({ grouping: 'device' });
  const [cachedGroup] = first.published;

  scenes = ['Northern Lights', 'Fireworks'];
  const logs = [];
  const second = await run({ grouping: 'device' }, [cachedGroup], logs);
  assert.equal(second.registered.length, 0, 'the cached group is reused, not registered again');
  assert.equal(second.updated.length, 1);
  const [group] = second.published;
  assert.equal(group, cachedGroup);
  assert.deepEqual(switchesOf(group).map((service) => service.subtype), ['Northern Lights', 'Fireworks']);
  assert.deepEqual(Object.keys(group.context.switchNames).sort(), ['Fireworks', 'Northern Lights']);
  assert.ok(logs.some((message) => message.includes('Scene list changed: 1 added, 2 removed.')), logs.join('\n'));
});

test('a switch renamed in the Home app keeps its name until the plugin naming changes', async () => {
  scenes = ['Sky Dive'];
  const first = await run({ grouping: 'device', devices: [{ name: 'Porch' }] });
  const [group] = first.published;
  switchesOf(group)[0].getCharacteristic(hap.Characteristic.ConfiguredName).updateValue('My Sky Dive');

  await run({ grouping: 'device', devices: [{ name: 'Porch' }] }, [group]);
  assert.equal(nameOf(switchesOf(group)[0]), 'My Sky Dive');

  await run({ grouping: 'device', devices: [{ name: 'Front Porch' }] }, [group]);
  assert.equal(group.displayName, 'Front Porch Scenes');
  assert.equal(nameOf(switchesOf(group)[0]), 'Front Porch Scenes - Sky Dive');
});

test('groupSuffix changes the word after the device name; empty or a space leaves just the device name', async () => {
  scenes = ['Sky Dive'];
  const custom = await run({ grouping: 'device', groupSuffix: ' Effects ', devices: [{ name: 'Balcony Lights' }] });
  assert.equal(custom.published[0].displayName, 'Balcony Lights Effects');
  assert.equal(nameOf(switchesOf(custom.published[0])[0]), 'Balcony Lights Effects - Sky Dive');

  const none = await run({ grouping: 'device', groupSuffix: '', devices: [{ name: 'Balcony Lights' }] });
  assert.equal(none.published[0].displayName, 'Balcony Lights');
  assert.equal(nameOf(switchesOf(none.published[0])[0]), 'Balcony Lights - Sky Dive');

  // The settings page drops an empty field, so a single space is how it is cleared there.
  const space = await run({ grouping: 'device', groupSuffix: ' ', devices: [{ name: 'Balcony Lights' }] });
  assert.equal(space.published[0].displayName, 'Balcony Lights');
  assert.equal(nameOf(switchesOf(space.published[0])[0]), 'Balcony Lights - Sky Dive');
});

test('changing groupSuffix renames the same group accessory instead of replacing it', async () => {
  scenes = ['Sky Dive', 'Northern Lights'];
  const first = await run({ grouping: 'device', devices: [{ name: 'Balcony Lights' }] });
  const [group] = first.published;

  const renamed = await run({ grouping: 'device', groupSuffix: '', devices: [{ name: 'Balcony Lights' }] }, [group]);
  assert.equal(renamed.registered.length, 0);
  assert.equal(renamed.unregistered.length, 0);
  assert.deepEqual(renamed.published, [group]);
  assert.equal(group.displayName, 'Balcony Lights');
  assert.equal(group.getService(hap.Service.AccessoryInformation).getCharacteristic(hap.Characteristic.Name).value,
    'Balcony Lights');
  assert.deepEqual(switchesOf(group).map(nameOf), ['Balcony Lights - Sky Dive', 'Balcony Lights - Northern Lights']);
});

/** Runs a grouped device and keeps it running while `fn` uses its switches. */
async function withRunningGroup(fn) {
  scenes = ['Sky Dive', 'Northern Lights'];
  const first = await run({ grouping: 'device' });
  const [group] = first.published;
  const handlers = {};
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoleaf-grouping-'));
  const api = {
    hap, platformAccessory: PlatformAccessory, user: { storagePath: () => storage },
    on: (event, handler) => (handlers[event] = handler),
    registerPlatformAccessories() {}, updatePlatformAccessories() {}, unregisterPlatformAccessories() {},
  };
  const platform = new NanoleafSceneBridgePlatform(quietLog, {
    platform: 'NanoleafSceneBridge', discovery: false, grouping: 'device', devices: [{ host: '127.0.0.1', port, token: TOKEN }],
  }, api);
  platform.configureAccessory(group);
  handlers.didFinishLaunching();
  try {
    await waitForSync(platform);
    const byScene = (scene) => switchesOf(group).find((service) => service.subtype === scene);
    await fn(byScene);
  } finally {
    handlers.shutdown();
    selectDelayMs = 0;
    selectFails = false;
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('turning on a grouped switch selects its scene on the device', async () => {
  await withRunningGroup(async (byScene) => {
    requests.length = 0;
    await byScene('Sky Dive').getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
  });
  const selects = requests.filter((request) => request.method === 'PUT' && request.url.endsWith('/effects'));
  assert.deepEqual(selects.map((request) => JSON.parse(request.body)), [{ select: 'Sky Dive' }]);
});

test('the other scene switches turn off right away, before the device has answered', async () => {
  await withRunningGroup(async (byScene) => {
    assert.equal(isOn(byScene('Northern Lights')), true);
    selectDelayMs = 400;
    const set = byScene('Sky Dive').getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
    await sleep(50);
    assert.equal(isOn(byScene('Northern Lights')), false, 'the previous scene is off while the device is still busy');
    assert.equal(isOn(byScene('Sky Dive')), true);
    await set;
    await sleep(150);
    assert.equal(isOn(byScene('Northern Lights')), false);
    assert.equal(isOn(byScene('Sky Dive')), true);
  });
});

test('the switches go back to the active scene when selecting a scene fails', async () => {
  await withRunningGroup(async (byScene) => {
    selectDelayMs = 100;
    selectFails = true;
    const set = byScene('Sky Dive').getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
    await sleep(30);
    assert.equal(isOn(byScene('Northern Lights')), false);
    await assert.rejects(set);
    await sleep(150);
    assert.equal(isOn(byScene('Northern Lights')), true, 'the scene still active on the device is shown again');
    assert.equal(isOn(byScene('Sky Dive')), false);
  });
});
