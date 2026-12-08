import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';

import client from '../dist/client.js';
import device from '../dist/device.js';

const {
  NanoleafClient, NanoleafHttpError, isNoAnswer, parseEffectsList, parsePower, parseRequestAll, parseSelectedEffect, requestToken,
} = client;
const { toHomeKitName } = device;

const TOKEN = 'testtoken';
const requests = [];
const connectionHeaders = [];
let pairingMode = false;
/** Answer the effects endpoints like firmware 5.x (wrapped in an object). */
let wrapped = false;
let active = 0;
let maxActive = 0;
let server;
let port;

before(async () => {
  server = http.createServer((req, res) => {
    active++;
    maxActive = Math.max(maxActive, active);
    res.on('close', () => active--);
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      connectionHeaders.push(req.headers.connection);
      if (req.url === '/api/v1/new' && req.method === 'POST') {
        if (!pairingMode) {
          res.writeHead(403).end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ auth_token: TOKEN }));
        }
        return;
      }
      if (!req.url.startsWith(`/api/v1/${TOKEN}/`)) {
        res.writeHead(401).end();
        return;
      }
      const path = req.url.slice(`/api/v1/${TOKEN}`.length);
      if (path === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          name: 'Test', serialNo: 'S1', manufacturer: 'Nanoleaf', firmwareVersion: '1.0.0', model: 'NL00',
          state: { on: { value: true } },
          effects: { select: 'Forest', effectsList: ['Forest', 'Ocean'] },
        }));
      } else if (path === '/effects/effectsList') {
        const list = ['Forest', 'Ocean'];
        setTimeout(() => res.writeHead(200).end(JSON.stringify(wrapped ? { effectsList: list } : list)), 20);
      } else if (path === '/effects/select') {
        setTimeout(() => res.writeHead(200).end(JSON.stringify(wrapped ? { select: 'Ocean' } : 'Ocean')), 20);
      } else if (path === '/state/on') {
        res.writeHead(200).end(JSON.stringify(wrapped ? { on: { value: true } } : { value: false }));
      } else if ((path === '/effects' || path === '/state') && req.method === 'PUT') {
        res.writeHead(204).end();
      } else if (path.startsWith('/events')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // Split a message across chunks and use CRLF line endings to exercise the parser.
        res.write('id: 1\r\ndata: {"events":[{"attr":1,"va');
        res.write('lue":false}]}\r\n\r\n');
        res.write('id: 3\ndata: {"events":[{"attr":1,"value":"Ocean"}]}\n\n');
        res.end('data: not an event\n\n');
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(() => server.close());

test('requestToken fails with 403 outside pairing mode and returns the token in pairing mode', async () => {
  pairingMode = false;
  await assert.rejects(requestToken('127.0.0.1', port), (err) => err instanceof NanoleafHttpError && err.status === 403);
  pairingMode = true;
  assert.equal(await requestToken('127.0.0.1', port), TOKEN);
});

test('getInfo returns the device state and scene list', async () => {
  const info = await new NanoleafClient('127.0.0.1', port, TOKEN).getInfo();
  assert.equal(info.effects.select, 'Forest');
  assert.deepEqual(info.effects.effectsList, ['Forest', 'Ocean']);
  assert.equal(info.state.on.value, true);
});

test('selectEffect and setOn send the expected requests', async () => {
  const c = new NanoleafClient('127.0.0.1', port, TOKEN);
  await c.selectEffect('Ocean');
  await c.setOn(false);
  const [select, state] = requests.slice(-2);
  assert.deepEqual(select, { method: 'PUT', url: `/api/v1/${TOKEN}/effects`, body: '{"select":"Ocean"}' });
  assert.deepEqual(state, { method: 'PUT', url: `/api/v1/${TOKEN}/state`, body: '{"on":{"value":false}}' });
});

test('requests to one device are sent one at a time and the effects endpoints are read', async () => {
  const c = new NanoleafClient('127.0.0.1', port, TOKEN);
  maxActive = 0;
  const [list, selected] = await Promise.all([c.getEffectsList(), c.getSelectedEffect(), c.getInfo()]);
  assert.deepEqual(list, ['Forest', 'Ocean']);
  assert.equal(selected, 'Ocean');
  assert.equal(maxActive, 1);
});

test('the effects endpoints of firmware 5.x (wrapped answers) are read', async () => {
  wrapped = true;
  try {
    const c = new NanoleafClient('127.0.0.1', port, TOKEN);
    assert.deepEqual(await c.getEffectsList(), ['Forest', 'Ocean']);
    assert.equal(await c.getSelectedEffect(), 'Ocean');
  } finally {
    wrapped = false;
  }
});

test('scene list and selection parsing accepts both firmware formats', () => {
  assert.deepEqual(parseEffectsList(['A', 'B']), ['A', 'B']);
  assert.deepEqual(parseEffectsList({ effectsList: ['A', 'B'] }), ['A', 'B']);
  assert.deepEqual(parseEffectsList({ effectsList: ['A', 7, '', null] }), ['A']);
  assert.throws(() => parseEffectsList({ scenes: {} }), /Unexpected scene list/);
  assert.equal(parseSelectedEffect('A'), 'A');
  assert.equal(parseSelectedEffect({ select: 'A' }), 'A');
  assert.equal(parseSelectedEffect({ select: 3 }), '');
  assert.equal(parseSelectedEffect(null), '');
});

test('requestAll answers give the scene names', () => {
  assert.deepEqual(parseRequestAll({
    animType: 'custom',
    animations: [{ animName: 'Forest', palette: [] }, { animName: ' ' }, { palette: [] }, 'junk', { animName: 'Sky Dive' }],
  }), ['Forest', 'Sky Dive']);
  assert.deepEqual(parseRequestAll({ animType: 'custom', animations: [] }), []);
  assert.throws(() => parseRequestAll(['Forest']), /Unexpected scene list/);
  assert.throws(() => parseRequestAll({ animType: 'custom' }), /Unexpected scene list/);
});

test('isNoAnswer tells a device that gave no answer from one that rejected the request', async () => {
  const unreachable = await fetch('http://127.0.0.1:9/').catch((err) => err);
  assert.equal(isNoAnswer(unreachable), true);
  const timedOut = await fetch('http://192.0.2.1/', { signal: AbortSignal.timeout(1) }).catch((err) => err);
  assert.equal(isNoAnswer(timedOut), true);
  assert.equal(isNoAnswer(new NanoleafHttpError('GET / failed with HTTP 404', 404)), false);
  assert.equal(isNoAnswer(new SyntaxError('Unexpected token')), false);
  assert.equal(isNoAnswer(new Error('Unexpected scene list from the device')), false);
});

test('getPower reads both power formats', async () => {
  const c = new NanoleafClient('127.0.0.1', port, TOKEN);
  assert.equal(await c.getPower(), false);
  wrapped = true;
  try {
    assert.equal(await c.getPower(), true);
  } finally {
    wrapped = false;
  }
  assert.equal(parsePower({ value: true }), true);
  assert.equal(parsePower({ on: { value: false } }), false);
  assert.throws(() => parsePower({ on: true }), /Unexpected power state/);
});

test('every request closes its connection, so no idle connection is left on the device', async () => {
  const c = new NanoleafClient('127.0.0.1', port, TOKEN);
  connectionHeaders.length = 0;
  await c.getInfo();
  await c.getEffectsList();
  await c.getSelectedEffect();
  await c.getPower();
  await c.selectEffect('Forest');
  await assert.rejects(new NanoleafClient('127.0.0.1', port, 'wrong').getInfo());
  pairingMode = false;
  await assert.rejects(requestToken('127.0.0.1', port));
  assert.deepEqual(connectionHeaders, Array(7).fill('close'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const open = await new Promise((resolve, reject) => server.getConnections((err, n) => (err ? reject(err) : resolve(n))));
  assert.equal(open, 0);
});

test('an invalid token is reported as HTTP 401', async () => {
  await assert.rejects(
    new NanoleafClient('127.0.0.1', port, 'wrong').getInfo(),
    (err) => err instanceof NanoleafHttpError && err.status === 401,
  );
});

test('streamEvents parses split and CRLF messages and skips malformed ones', async () => {
  const received = [];
  await new NanoleafClient('127.0.0.1', port, TOKEN)
    .streamEvents([1, 3], (id, events) => received.push({ id, events }), new AbortController().signal);
  assert.deepEqual(received, [
    { id: 1, events: [{ attr: 1, value: false }] },
    { id: 3, events: [{ attr: 1, value: 'Ocean' }] },
  ]);
});

test('toHomeKitName removes characters HomeKit does not accept', () => {
  assert.equal(toHomeKitName('Northern Lights'), 'Northern Lights');
  assert.equal(toHomeKitName('Sunset 🌅'), 'Sunset');
  assert.equal(toHomeKitName('*Solid*'), 'Solid');
  assert.equal(toHomeKitName('Rock\'n\'Roll  #2'), 'Rock\'n\'Roll 2');
  assert.equal(toHomeKitName('Ébredés - reggel'), 'Ébredés - reggel');
  assert.equal(toHomeKitName('Relax & Refresh'), 'Relax & Refresh');
  assert.equal(toHomeKitName('Nanoleaf - Sky Dive'), 'Nanoleaf - Sky Dive');
  assert.equal(toHomeKitName('Party! (Night)'), 'Party! (Night');
  assert.equal(toHomeKitName('🎉🎉'), 'Nanoleaf Scene');
});
