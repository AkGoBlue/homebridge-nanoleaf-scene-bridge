// Runs the real platform against a fake Homebridge API and a fake Nanoleaf device, and uses the
// scene switches the way HomeKit does, to check what they show while a scene is being selected.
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
/** How long selecting a scene takes on the fake device, and whether it fails. */
let selectDelayMs = 0;
let selectFails = false;
const requests = [];
let server;
let port;

before(async () => {
  // Answers like an Essentials device (firmware 5.x): no event stream, so changes are only seen by polling.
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
        json({ effectsList: ['Sky Dive', 'Northern Lights'] });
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

after(() => {
  server.closeAllConnections();
  server.close();
});

const quietLog = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {}, success() {} });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs the platform with one device, one accessory per scene, and keeps it running while `fn` uses the switches. */
async function withRunningDevice(fn) {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoleaf-switches-'));
  const handlers = {};
  const published = [];
  const api = {
    hap,
    platformAccessory: PlatformAccessory,
    user: { storagePath: () => storage },
    on: (event, handler) => (handlers[event] = handler),
    registerPlatformAccessories: (plugin, platform, accessories) => published.push(...accessories),
    updatePlatformAccessories() {},
    unregisterPlatformAccessories() {},
  };
  new NanoleafSceneBridgePlatform(quietLog, {
    platform: 'NanoleafSceneBridge', discovery: false, pollInterval: 60,
    devices: [{ host: '127.0.0.1', port, token: TOKEN }],
  }, api);
  handlers.didFinishLaunching();
  try {
    const deadline = Date.now() + 5000;
    while (published.length < 2) {
      assert.ok(Date.now() < deadline, 'the scene switches were not published in time');
      await sleep(10);
    }
    const byScene = (scene) => published.find((accessory) => accessory.context.effect === scene)
      .getService(hap.Service.Switch).getCharacteristic(hap.Characteristic.On);
    await fn(byScene);
  } finally {
    // Always stop the device loop, or a failing test keeps the process alive.
    handlers.shutdown();
    selectDelayMs = 0;
    selectFails = false;
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

test('turning on a scene switch selects its scene on the device', async () => {
  await withRunningDevice(async (byScene) => {
    requests.length = 0;
    await byScene('Sky Dive').handleSetRequest(true);
  });
  const selects = requests.filter((request) => request.method === 'PUT' && request.url.endsWith('/effects'));
  assert.deepEqual(selects.map((request) => JSON.parse(request.body)), [{ select: 'Sky Dive' }]);
});

test('the other scene switches turn off right away, before the device has answered', async () => {
  await withRunningDevice(async (byScene) => {
    assert.equal(byScene('Northern Lights').value, true);
    selectDelayMs = 400;
    const set = byScene('Sky Dive').handleSetRequest(true);
    await sleep(50);
    assert.equal(byScene('Northern Lights').value, false, 'the previous scene is off while the device is still busy');
    assert.equal(byScene('Sky Dive').value, true);
    await set;
    await sleep(150);
    assert.equal(byScene('Northern Lights').value, false);
    assert.equal(byScene('Sky Dive').value, true);
  });
});

test('the switches go back to the active scene when selecting a scene fails', async () => {
  await withRunningDevice(async (byScene) => {
    selectDelayMs = 100;
    selectFails = true;
    const set = byScene('Sky Dive').handleSetRequest(true);
    await sleep(30);
    assert.equal(byScene('Northern Lights').value, false);
    await assert.rejects(set);
    await sleep(150);
    assert.equal(byScene('Northern Lights').value, true, 'the scene still active on the device is shown again');
    assert.equal(byScene('Sky Dive').value, false);
  });
});
