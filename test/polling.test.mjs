// Runs the real platform against fake Nanoleaf devices for a few seconds and checks which requests
// it sends: full checks, the lighter state checks between them, and none while an event stream is open.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import platformModule from '../dist/platform.js';

const { PlatformAccessory } = await import('../node_modules/homebridge/dist/platformAccessory.js');
const { NanoleafSceneBridgePlatform } = platformModule;

/** Requests per token, so devices run side by side can be told apart. */
const requests = new Map();
/** The active scene per token; a test changes it to simulate a change made in the Nanoleaf app. */
const selected = new Map();
/** Tokens of devices that push changes (panels) rather than only being polled (Essentials). */
const pushing = new Set();
let server;
let port;

before(async () => {
  server = http.createServer((req, res) => {
    const [, , , token, ...rest] = req.url.split('/');
    const route = `/${rest.join('/')}`;
    if (!requests.has(token)) {
      res.writeHead(401).end();
      return;
    }
    requests.get(token).push({ route, connection: req.headers.connection });
    const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (route === '/' && req.method === 'GET') {
      json({
        name: `Nanoleaf ${token}`, serialNo: `S-${token}`, manufacturer: 'Nanoleaf', firmwareVersion: '5.2.59',
        model: 'NL73K1', state: { on: { value: true } },
      });
    } else if (route === '/effects/effectsList') {
      json({ effectsList: ['Sky Dive', 'Northern Lights'] });
    } else if (route === '/effects/select') {
      json({ select: selected.get(token) });
    } else if (route === '/state/on') {
      json({ on: { value: true } });
    } else if (route.startsWith('/events') && pushing.has(token)) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('\n');
      req.on('close', () => res.end());
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

const quietLog = Object.assign(() => {}, { debug() {}, info() {}, warn() {}, error() {}, success() {} });

/** Runs the platform with one device for `ms` and returns the routes the device was asked for, and the platform's accessories. */
async function run(token, config, ms, during) {
  requests.set(token, []);
  selected.set(token, 'Northern Lights');
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoleaf-polling-'));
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
  const { devices = [{}], ...rest } = config;
  new NanoleafSceneBridgePlatform(quietLog, {
    platform: 'NanoleafSceneBridge', discovery: false, ...rest,
    devices: devices.map((device) => ({ host: '127.0.0.1', port, token, ...device })),
  }, api);
  handlers.didFinishLaunching();
  try {
    await during?.(published);
    await new Promise((resolve) => setTimeout(resolve, ms));
  } finally {
    handlers.shutdown();
    fs.rmSync(storage, { recursive: true, force: true });
  }
  return { routes: requests.get(token).map((request) => request.route), requests: requests.get(token), published };
}

const FULL = ['/', '/effects/effectsList', '/effects/select'];
const STATE = ['/state/on', '/effects/select'];
const isOn = (accessory) => accessory.getService(hap.Service.Switch).getCharacteristic(hap.Characteristic.On).value;
const accessoryFor = (published, effect) => published.find((accessory) => accessory.context.effect === effect);

// The scenarios run side by side, each against its own fake device, to keep the suite short.
test('polling schedules', { concurrency: true }, async (t) => {
  await Promise.all([t.test('default: only full checks, as before state checks existed', async () => {
    const { routes } = await run('default', { pollInterval: 5 }, 4500);
    // The event stream request, then one full check; the next is due at 5 s.
    assert.deepEqual(routes.filter((route) => !route.startsWith('/events')), FULL);
  }),

  t.test('statePollInterval: state checks between full checks', async () => {
    const { routes, requests } = await run('state', { pollInterval: 5, statePollInterval: 2 }, 6800);
    // 5 / 2 rounds to a full check every 3rd check: full at 0 s, state at 2 s and 4 s, full at 6 s.
    assert.deepEqual(routes.filter((route) => !route.startsWith('/events')), [...FULL, ...STATE, ...STATE, ...FULL]);
    assert.ok(requests.every((request) => request.connection === 'close'), JSON.stringify(requests));
  }),

  t.test('a device can set its own intervals', async () => {
    const { routes } = await run('perdevice', { pollInterval: 60, devices: [{ statePollInterval: 2 }] }, 2800);
    assert.deepEqual(routes.filter((route) => !route.startsWith('/events')), [...FULL, ...STATE]);
  }),

  t.test('a scene changed on the device shows up at the next state check', async () => {
    const { published } = await run('change', { pollInterval: 60, statePollInterval: 2 }, 2800, async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      selected.set('change', 'Sky Dive');
    });
    assert.equal(isOn(accessoryFor(published, 'Sky Dive')), true);
    assert.equal(isOn(accessoryFor(published, 'Northern Lights')), false);
  }),

  t.test('no state checks while the device pushes changes', async () => {
    pushing.add('push');
    const { routes } = await run('push', { pollInterval: 60, statePollInterval: 2 }, 4500);
    assert.deepEqual(routes.filter((route) => !route.startsWith('/events')), FULL);
  })]);
});
