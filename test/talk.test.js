'use strict';

// openTalk(): native LAN two-way talk. No real camera: every test talks to a
// fake one on 127.0.0.1.

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

const { openTalk, adtsSplitter, EzvizLanError } = require('../lib');
const P = require('../lib/protocol');
const { fakeCommandPort, takeOver } = require('./support/fakes');

const GET_TALK_FORMAT = 0x110044;
const START_TALK = 0x111030;
const AAC_FORMAT = Buffer.from('0701030000000000', 'hex');

// One ADTS frame of `length` bytes: AAC-LC, 16 kHz, mono. `fill` marks the payload.
function adts(length, fill = 0) {
  const f = Buffer.alloc(length, fill);
  f[0] = 0xff;
  f[1] = 0xf1;
  f[2] = (1 << 6) | (8 << 2);
  f[3] = (1 << 6) | (length >> 11);
  f[4] = (length >> 3) & 0xff;
  f[5] = ((length & 7) << 5) | 0x1f;
  f[6] = 0xfc;
  return f;
}

// A record the camera sends on the media socket: BE32 total, LE32 kind, body.
function record(kind, body) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.writeUInt32LE(kind, 4);
  return Buffer.concat([head, body]);
}

const status = (value, body = Buffer.alloc(0), detail = 0) => P.buildFrame(body, 0, value, detail);

/**
 * A camera that does the talk handshake. options.format is the format reply
 * body; options.start is the whole START reply frame; options.loginFlags as in
 * fakeCommandPort. .tails holds the body tail of each command, .received the
 * ADTS frames the host sent (length prefix removed), .media the media socket.
 */
async function talkCamera(options = {}) {
  const cam = {
    tails: {},
    received: [],
    media: null,
    mediaClosed: false,
    commands: [],
  };
  let rx = Buffer.alloc(0);
  const port = await fakeCommandPort({
    loginFlags: options.loginFlags,
    onCommand: ({ commandId, tail, sock }) => {
      cam.commands.push(commandId);
      cam.tails[commandId] = tail;
      if (commandId === GET_TALK_FORMAT) {
        sock.write(status(1, options.format || AAC_FORMAT));
      } else if (commandId === START_TALK) {
        sock.write(options.start || status(1));
        if (options.start && options.start.readUInt32BE(8) !== 1) return;
        cam.media = sock;
        sock.on('close', () => {
          cam.mediaClosed = true;
        });
        takeOver(sock, (d) => {
          rx = Buffer.concat([rx, d]);
          while (rx.length >= 4 && rx.length >= 4 + rx.readUInt32BE(0)) {
            const n = rx.readUInt32BE(0);
            cam.received.push(rx.subarray(4, 4 + n));
            rx = rx.subarray(4 + n);
          }
        });
      }
    },
  });
  return Object.assign(cam, { port: port.port, stop: port.stop, fake: port });
}

const until = async (fn, what) => {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};

async function withTalk(options, fn) {
  const cam = await talkCamera(options);
  let talk;
  try {
    talk = await openTalk({ host: '127.0.0.1', port: cam.port, password: 'ABCDEF', timeoutMs: 2000 });
    await fn(talk, cam);
  } finally {
    if (talk) await talk.close();
    await cam.stop();
  }
}

test('happy path: format query, START, frames arrive length-prefixed', async () => {
  await withTalk({}, async (talk, cam) => {
    assert.deepEqual(talk.format, { codec: 'aac', sampleRate: 16000, bitrate: 32000, frameSamples: 1024 });
    assert.deepEqual(cam.commands, [GET_TALK_FORMAT, START_TALK]);
    // channel 0 (BE32), then 1, then 31 zeros
    assert.equal(cam.tails[GET_TALK_FORMAT].toString('hex'), '0000000001' + '00'.repeat(31));
    assert.equal(cam.tails[START_TALK].toString('hex'), '00000000');
    const frames = [adts(120, 1), adts(95, 2), adts(300, 3)];
    for (const f of frames) assert.equal(typeof talk.sendFrame(f), 'boolean');
    await until(() => cam.received.length === 3, 'three frames');
    assert.deepEqual(cam.received, frames);
  });
});

test('the extended tail is used when the login reply sets the voice capability bit', async () => {
  await withTalk({ loginFlags: 1 }, async (talk, cam) => {
    assert.equal(cam.tails[START_TALK].toString('hex'), '00'.repeat(64));
    talk.sendFrame(adts(80));
    await until(() => cam.received.length === 1, 'a frame');
  });
});

test('a login reply without the capability bit keeps the short tail', async () => {
  await withTalk({ loginFlags: 0xfe }, async (talk, cam) => {
    assert.equal(cam.tails[START_TALK].length, 4);
  });
});

test('an unsupported format is rejected, with the bytes in the message, before START', async () => {
  const cam = await talkCamera({ format: Buffer.from('0801030000000000', 'hex') });
  try {
    await assert.rejects(
      openTalk({ host: '127.0.0.1', port: cam.port, password: 'ABCDEF', timeoutMs: 2000 }),
      (err) => err instanceof EzvizLanError && err.code === 'unsupported' && /080103/.test(err.message),
    );
    assert.deepEqual(cam.commands, [GET_TALK_FORMAT]);
  } finally {
    await cam.stop();
  }
});

test('START refused rejects with the status', async () => {
  const cam = await talkCamera({ start: status(0xffffffff, Buffer.alloc(0), 7) });
  try {
    await assert.rejects(
      openTalk({ host: '127.0.0.1', port: cam.port, password: 'ABCDEF', timeoutMs: 2000 }),
      (err) => err instanceof EzvizLanError && err.code === 'refused' && /status 4294967295/.test(err.message) && /detail 7/.test(err.message),
    );
  } finally {
    await cam.stop();
  }
});

test('a START status with the extension bit is accepted when the extension is valid', async () => {
  // status 0x80000001: body starts with the extension length (4 bytes here)
  const start = status(0x80000001, Buffer.from([4, 0, 0, 0, 9, 9]));
  await withTalk({ start }, async (talk) => {
    assert.ok(talk);
  });
});

test('a START status with a broken extension is refused', async () => {
  const cam = await talkCamera({ start: status(0x80000001, Buffer.from([0, 0, 0, 0])) });
  try {
    await assert.rejects(
      openTalk({ host: '127.0.0.1', port: cam.port, password: 'ABCDEF', timeoutMs: 2000 }),
      (err) => err instanceof EzvizLanError && err.code === 'bad_response',
    );
  } finally {
    await cam.stop();
  }
});

test('a wrong password rejects with auth_failed in the login phase', async () => {
  const fake = await fakeCommandPort({ authFail: true });
  try {
    await assert.rejects(
      openTalk({ host: '127.0.0.1', port: fake.port, password: 'nope', timeoutMs: 2000 }),
      (err) => err.code === 'auth_failed' && err.phase === 'login',
    );
  } finally {
    await fake.stop();
  }
});

test('the camera closing mid-call emits close once, with an error', async () => {
  await withTalk({}, async (talk, cam) => {
    const closes = [];
    talk.on('close', (err) => closes.push(err));
    cam.media.destroy();
    await until(() => closes.length === 1, 'close');
    assert.ok(closes[0] instanceof EzvizLanError);
    assert.throws(() => talk.sendFrame(adts(80)), (err) => err.code === 'closed');
    await talk.close();
    assert.equal(closes.length, 1);
  });
});

test('the camera closing the login socket does not end the call', async () => {
  const cam = await talkCamera();
  const talk = await openTalk({ host: '127.0.0.1', port: cam.port, password: 'ABCDEF', timeoutMs: 2000, keepaliveMs: 30 });
  try {
    const closes = [];
    talk.on('close', (err) => closes.push(err));
    cam.fake.sockets[0].destroy();
    await until(() => talk.login.socket.closed, 'login socket closed');
    let writes = 0;
    const write = talk.login.socket.write.bind(talk.login.socket);
    talk.login.socket.write = (...args) => {
      writes += 1;
      return write(...args);
    };
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(writes, 0);
    assert.deepEqual(closes, []);
    assert.equal(talk.closed, false);
    talk.sendFrame(adts(80));
    await until(() => cam.received.length === 1, 'a frame');
    await talk.close();
    assert.deepEqual(closes, [undefined]);
    await until(() => cam.mediaClosed, 'media socket closed');
  } finally {
    await talk.close();
    await cam.stop();
  }
});

test('a keepalive goes out on the login socket, and stops with the call', async () => {
  const cam = await talkCamera();
  const talk = await openTalk({ host: '127.0.0.1', port: cam.port, password: 'ABCDEF', timeoutMs: 2000, keepaliveMs: 30 });
  try {
    const seen = [];
    cam.fake.sockets[0].on('data', (d) => seen.push(d));
    await until(() => seen.length >= 2, 'two keepalives');
    assert.equal(seen[0].length, 32);
    assert.equal(seen[0].readUInt32BE(0), 32);
    assert.equal(seen[0].readUInt32BE(12), 0x30006);
    await talk.close();
    const count = seen.length;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen.length, count);
  } finally {
    await talk.close();
    await cam.stop();
  }
});

test('close() is idempotent and emits close once with no error', async () => {
  await withTalk({}, async (talk, cam) => {
    const closes = [];
    talk.on('close', (err) => closes.push(err));
    await talk.close();
    await talk.close();
    assert.deepEqual(closes, [undefined]);
    await until(() => cam.mediaClosed, 'media socket closed');
  });
});

test('sendFrame after close throws EzvizLanError closed', async () => {
  await withTalk({}, async (talk) => {
    await talk.close();
    assert.throws(
      () => talk.sendFrame(adts(80)),
      (err) => err instanceof EzvizLanError && err.code === 'closed',
    );
  });
});

test('sendFrame rejects what is not exactly one ADTS frame', async () => {
  await withTalk({}, async (talk, cam) => {
    for (const bad of [Buffer.alloc(0), Buffer.alloc(40), 'text', Buffer.concat([adts(80), adts(80)])]) {
      assert.throws(() => talk.sendFrame(bad), (err) => err.code === 'invalid_argument');
    }
    assert.equal(cam.received.length, 0);
  });
});

test('microphone records are parsed, control records skipped, frames split', async () => {
  await withTalk({}, async (talk, cam) => {
    const heard = [];
    talk.on('audio', (f) => heard.push(f));
    const a = adts(90, 7);
    const b = adts(100, 8);
    const c = adts(70, 9);
    const wire = Buffer.concat([record(2, Buffer.from('ctl')), record(1, Buffer.concat([a, b])), record(1, c)]);
    // Dribble the bytes out in odd pieces, so records straddle TCP chunks.
    for (let i = 0; i < wire.length; i += 13) {
      cam.media.write(wire.subarray(i, i + 13));
      await new Promise((r) => setTimeout(r, 2));
    }
    await until(() => heard.length === 3, 'three audio frames');
    assert.deepEqual(heard, [a, b, c]);
  });
});

test('a record with an impossible length ends the call with bad_response', async () => {
  await withTalk({}, async (talk, cam) => {
    const closed = once(talk, 'close');
    const head = Buffer.alloc(8);
    head.writeUInt32BE(3, 0);
    cam.media.write(head);
    const [err] = await closed;
    assert.equal(err.code, 'bad_response');
  });
});

test('options are validated like control()', async () => {
  const bad = [
    {},
    { host: '127.0.0.1' },
    { host: '127.0.0.1', password: 'x', port: 0 },
    { host: '127.0.0.1', password: 'x', timeoutMs: 0 },
    { host: '127.0.0.1', password: 'x', username: '' },
    { host: '127.0.0.1', password: 'x', localIp: 'nope' },
  ];
  for (const opts of bad) {
    await assert.rejects(openTalk(opts), (err) => err instanceof EzvizLanError && err.code === 'invalid_argument');
  }
});

test('connect can be injected', async () => {
  const cam = await talkCamera();
  const net = require('node:net');
  let calls = 0;
  try {
    const talk = await openTalk({
      host: 'camera.invalid',
      password: 'ABCDEF',
      timeoutMs: 2000,
      connect: () => {
        calls++;
        return net.connect({ host: '127.0.0.1', port: cam.port });
      },
    });
    assert.equal(calls, 3); // login, format query, media
    await talk.close();
  } finally {
    await cam.stop();
  }
});

test('adtsSplitter returns whole frames and keeps the remainder', () => {
  const split = adtsSplitter();
  const a = adts(50, 1);
  const b = adts(64, 2);
  const c = adts(33, 3);
  const all = Buffer.concat([a, b, c]);
  assert.deepEqual(split(all.subarray(0, 20)), []);
  assert.deepEqual(split(all.subarray(20, 60)), [a]);
  assert.deepEqual(split(all.subarray(60, 61)), []);
  assert.deepEqual(split(all.subarray(61, 100)), []);
  assert.deepEqual(split(all.subarray(100, 120)), [b]);
  assert.deepEqual(split(all.subarray(120)), [c]);
  assert.deepEqual(split(Buffer.alloc(0)), []);
});

test('adtsSplitter returns several frames from one chunk and works a byte at a time', () => {
  const a = adts(41);
  const b = adts(42);
  assert.deepEqual(adtsSplitter()(Buffer.concat([a, b])), [a, b]);
  const split = adtsSplitter();
  const out = [];
  for (const byte of Buffer.concat([a, b])) out.push(...split(Buffer.from([byte])));
  assert.deepEqual(out, [a, b]);
});

test('adtsSplitter skips bytes until the next sync word', () => {
  const a = adts(45);
  assert.deepEqual(adtsSplitter()(Buffer.concat([Buffer.from([1, 2, 3, 0xff]), a])), [a]);
});
