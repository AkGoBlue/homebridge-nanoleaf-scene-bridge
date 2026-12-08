// Runs the real platform against fake Essentials devices (no scene list in their info) and checks which
// call reads the scene list for each `sceneListMethod`, including the fallback of `auto`.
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
/** Tokens of devices that reject `effectsList`, as a future firmware might. */
const noEffectsList = new Set();
let server;
let port;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const [, , , token, ...rest] = req.url.split('/');
      const route = `/${rest.join('/')}`;
      if (!requests.has(token)) {
        res.writeHead(401).end();
        return;
      }
      const write = route === '/effects' && req.method === 'PUT' && JSON.parse(body).write?.command;
      requests.get(token).push(write ? `requestAll` : route);
      const json = (value) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      if (route === '/' && req.method === 'GET') {
        json({
          name: `Nanoleaf ${token}`, serialNo: `S-${token}`, manufacturer: 'Nanoleaf', firmwareVersion: '5.2.59',
          model: 'NL73K1', state: { on: { value: true } },
        });
      } else if (route === '/effects/effectsList' && !noEffectsList.has(token)) {
        json({ effectsList: ['Sky Dive', 'Northern Lights'] });
      } else if (write === 'requestAll') {
        json({
          animType: 'custom',
          animations: [
            { animName: 'Sky Dive', animType: 'plugin', palette: [] },
            { animName: 'Northern Lights', animType: 'plugin', palette: [] },
            { animName: 'Hawk Time', animType: 'plugin', palette: [] },
          ],
        });
      } else if (route === '/effects/select') {
        json({ select: 'Northern Lights' });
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

/**
 * Runs the platform with one device for `ms` and returns the calls the device got for its scene list,
 * the scenes published as switches, and the info log.
 */
async function run(token, config, ms) {
  requests.set(token, []);
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoleaf-scenelist-'));
  const handlers = {};
  const published = [];
  const logs = [];
  const quiet = () => {};
  const log = Object.assign(quiet, { debug: quiet, info: (message) => logs.push(message), warn: quiet, error: quiet, success: quiet });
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
  new NanoleafSceneBridgePlatform(log, {
    platform: 'NanoleafSceneBridge', discovery: false, ...rest,
    devices: devices.map((device) => ({ host: '127.0.0.1', port, token, ...device })),
  }, api);
  handlers.didFinishLaunching();
  try {
    await new Promise((resolve) => setTimeout(resolve, ms));
  } finally {
    handlers.shutdown();
    fs.rmSync(storage, { recursive: true, force: true });
  }
  const calls = requests.get(token).filter((call) => call === '/effects/effectsList' || call === 'requestAll');
  return { calls, scenes: published.map((accessory) => accessory.context.effect), logs };
}

test('scene list methods', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('default: effectsList as before, never requestAll', async () => {
      const { calls, scenes } = await run('auto', { pollInterval: 5 }, 5600);
      assert.deepEqual(calls, ['/effects/effectsList', '/effects/effectsList']);
      assert.deepEqual(scenes, ['Sky Dive', 'Northern Lights']);
    }),

    t.test('auto: a device that rejects effectsList is read with requestAll from then on', async () => {
      noEffectsList.add('fallback');
      const { calls, scenes, logs } = await run('fallback', { pollInterval: 5 }, 5600);
      assert.deepEqual(calls, ['/effects/effectsList', 'requestAll', 'requestAll']);
      assert.deepEqual(scenes, ['Sky Dive', 'Northern Lights', 'Hawk Time']);
      const switched = logs.filter((line) => line.includes('Reading the scene list with requestAll'));
      assert.equal(switched.length, 1, logs.join('\n'));
      assert.match(switched[0], /as effectsList failed: GET \/effects\/effectsList failed with HTTP 404/);
    }),

    t.test('effectsList: no fallback, as before (the device stays unavailable)', async () => {
      noEffectsList.add('strict');
      const { calls, scenes } = await run('strict', { sceneListMethod: 'effectsList' }, 600);
      assert.deepEqual(calls, ['/effects/effectsList']);
      assert.deepEqual(scenes, []);
    }),

    t.test('requestAll: only the documented call', async () => {
      const { calls, scenes } = await run('documented', { sceneListMethod: 'requestAll' }, 600);
      assert.deepEqual(calls, ['requestAll']);
      assert.deepEqual(scenes, ['Sky Dive', 'Northern Lights', 'Hawk Time']);
    }),

    t.test('a device can set its own method', async () => {
      const { calls } = await run('own', { sceneListMethod: 'effectsList', devices: [{ sceneListMethod: 'requestAll' }] }, 600);
      assert.deepEqual(calls, ['requestAll']);
    }),
  ]);
});
