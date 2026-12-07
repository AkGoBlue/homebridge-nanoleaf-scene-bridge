// Runs the real platform against fake devices that are unreachable, unpaired or come online late, and checks what
// the log says: "cannot reach" for an address problem, "not paired yet" only for a device that answers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';

import platformModule from '../dist/platform.js';

const { PlatformAccessory } = await import('../node_modules/homebridge/dist/platformAccessory.js');
const { NanoleafSceneBridgePlatform } = platformModule;

const GOOD = 'goodtoken0123456789';
const OTHER = 'othertoken0123456789';

/** A fake Essentials device that accepts only GOOD and is not in pairing mode. Listens on `port` (0: any free one). */
async function startDevice(port = 0) {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/v1/new') {
      res.writeHead(403).end();
    } else if (req.url === `/api/v1/${GOOD}/`) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        name: 'Nanoleaf OSL A1B', serialNo: 'S-pair', manufacturer: 'Nanoleaf', firmwareVersion: '5.2.59',
        model: 'NL73K1', state: { on: { value: true } },
      }));
    } else if (req.url === `/api/v1/${GOOD}/effects/effectsList`) {
      res.writeHead(200).end(JSON.stringify({ effectsList: ['Sky Dive'] }));
    } else if (req.url === `/api/v1/${GOOD}/effects/select`) {
      res.writeHead(200).end(JSON.stringify({ select: 'Sky Dive' }));
    } else if (req.url.startsWith(`/api/v1/${GOOD}/`)) {
      res.writeHead(404).end();
    } else {
      res.writeHead(401).end();
    }
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return server;
}

/** A port nothing listens on, so connections are refused. */
async function closedPort() {
  const server = await startDevice();
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Runs the platform for `ms` and returns every log line as "level message". */
async function run(devices, ms, during) {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoleaf-pairing-'));
  const logs = [];
  const at = (level) => (message) => logs.push(`${level} ${message}`);
  const log = Object.assign(at('log'), { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error'), success: at('info') });
  const handlers = {};
  const api = {
    hap, platformAccessory: PlatformAccessory, user: { storagePath: () => storage },
    on: (event, handler) => (handlers[event] = handler),
    registerPlatformAccessories() {}, updatePlatformAccessories() {}, unregisterPlatformAccessories() {},
  };
  new NanoleafSceneBridgePlatform(log, { platform: 'NanoleafSceneBridge', discovery: false, devices }, api);
  handlers.didFinishLaunching();
  try {
    await during?.();
    await new Promise((resolve) => setTimeout(resolve, ms));
  } finally {
    handlers.shutdown();
    fs.rmSync(storage, { recursive: true, force: true });
  }
  return logs;
}

const of = (logs, name) => logs.filter((line) => line.includes(`[${name}]`));
const noTokens = (logs) => assert.ok(logs.every((line) => !line.includes(GOOD) && !line.includes(OTHER)), logs.join('\n'));

test('pairing messages', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('an unreachable device is reported as unreachable, not as unpaired', async () => {
      const port = await closedPort();
      const logs = await run([{ host: '127.0.0.1', port, name: 'Porch' }], 600);
      const porch = of(logs, 'Porch');
      assert.ok(porch.some((line) => line.startsWith(`warn [Porch] Cannot reach 127.0.0.1:${port} to pair`)), porch.join('\n'));
      assert.ok(!porch.some((line) => line.includes('Not paired yet')), porch.join('\n'));
    }),

    t.test('a device that answers but has no token is reported as not paired, with the token checks logged', async () => {
      const device = await startDevice();
      const unreachable = await closedPort();
      try {
        const logs = await run([
          { host: '127.0.0.1', port: device.address().port, name: 'Porch' },
          { host: '127.0.0.1', port: unreachable, name: 'Garage', token: OTHER },
        ], 600);
        const porch = of(logs, 'Porch');
        assert.ok(porch.includes('debug [Porch] Saved token 1 of 1 is not this device\'s (GET / failed with HTTP 401).'), porch.join('\n'));
        assert.ok(porch.some((line) => line.startsWith('warn [Porch] Not paired yet')), porch.join('\n'));
        assert.ok(!porch.some((line) => line.includes('Cannot reach')), porch.join('\n'));
        noTokens(logs);
      } finally {
        device.close();
      }
    }),

    t.test('a device that comes online later uses a saved token instead of asking to pair', async () => {
      const port = await closedPort();
      const other = await closedPort();
      let device;
      try {
        const logs = await run([
          { host: '127.0.0.1', port, name: 'Porch' },
          // Another entry holds the token this device accepts (e.g. the same device added by another address).
          { host: '127.0.0.1', port: other, name: 'Garage', token: GOOD },
        ], 5800, async () => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          device = await startDevice(port);
        });
        const porch = of(logs, 'Porch');
        assert.ok(porch.some((line) => line.startsWith('debug [Porch] Saved token 1 of 1 could not be checked')), porch.join('\n'));
        assert.ok(porch.some((line) => line.startsWith(`warn [Porch] Cannot reach 127.0.0.1:${port} to pair`)), porch.join('\n'));
        assert.ok(porch.includes(`info [Porch] Reachable again (127.0.0.1:${port}).`), porch.join('\n'));
        assert.ok(porch.includes('debug [Porch] Saved token 1 of 1 is accepted by this device.'), porch.join('\n'));
        // Once connected the log may name the device as it reports itself, so look in every line.
        assert.ok(logs.some((line) => line.startsWith('info [') && line.includes('] Connected to Nanoleaf OSL A1B')), logs.join('\n'));
        assert.ok(!logs.some((line) => line.includes('Not paired yet')), logs.join('\n'));
        noTokens(logs);
      } finally {
        device?.close();
      }
    }),
  ]);
});
