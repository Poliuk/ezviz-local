'use strict';

// Two-way talk over the command port (TCP 8000): the host streams AAC audio to
// the camera's speaker and reads the camera's microphone on the same socket.
// One login socket carries a keepalive for as long as the camera keeps it open
// (about two minutes); a second socket asks which audio format the camera
// wants; a third carries the audio, and the call lasts as long as it does.
//
// Ported from pyezvizapi 2.9.1 by Renier Moorcroft (Apache-2.0,
// https://github.com/RenierM26/pyEzvizApi): streaming/local/hcnetsdk/talk.py
// (format query, START, the reply status rule, the receive record layout).
// Rewritten in JavaScript and modified; see NOTICE. The wire details are in
// docs/PROTOCOL.md.
//
// Dependency-free: node:events, node:buffer and the code in control.js.

const { EventEmitter } = require('node:events');
const { Buffer } = require('node:buffer');
const P = require('./protocol');
const { EzvizLanError, checkTimeout, checkConnection, logIn, open, defaultConnect, wrapSocketError } = require('./control');

const GET_TALK_FORMAT = 0x110044;
const START_TALK = 0x111030;
// The camera closes a login socket that carries nothing after 10 seconds, and
// closes it about 120 seconds after the login whatever it carries. This command
// keeps it open until then. The camera does not answer it.
const KEEPALIVE = 0x30006;
const KEEPALIVE_MS = 4000;
// AAC-LC, 16 kHz, 32 kbps: the only format this module sends.
const AAC_PROFILE = Buffer.from([7, 1, 3]);
const FORMAT = Object.freeze({ codec: 'aac', sampleRate: 16000, bitrate: 32000, frameSamples: 1024 });
// Login reply: the byte at this offset has bit 0 set when START takes the
// extended tail.
const CAPABILITY_OFFSET = 0x60;
const STATUS_HAS_EXTENSION = 0x80000000;
const STATUS_UNSPECIFIED_FAILURE = 0xffffffff;
const MAX_STATUS_EXTENSION = 12;
const ADTS_HEADER = 7;
const RECORD_HEADER = 8;
const MAX_RECORD = 32768;
const CONTROL_RECORD = 2;

// The length of the ADTS frame that starts at `offset`, or 0 when the bytes
// there are not an ADTS header.
function adtsLength(buf, offset) {
  if (buf.length - offset < ADTS_HEADER) return 0;
  if (buf[offset] !== 0xff || (buf[offset + 1] & 0xf6) !== 0xf0) return 0;
  const length = ((buf[offset + 3] & 3) << 11) | (buf[offset + 4] << 3) | (buf[offset + 5] >> 5);
  return length < ADTS_HEADER ? 0 : length;
}

/**
 * A stateful splitter for a byte stream of ADTS frames. Call it with each
 * chunk; it returns the complete frames now available and keeps the rest for
 * the next call. Bytes that do not start a frame are skipped.
 */
function adtsSplitter() {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const frames = [];
    let at = 0;
    while (rest.length - at >= ADTS_HEADER) {
      const length = adtsLength(rest, at);
      if (!length) {
        at += 1;
      } else if (rest.length - at < length) {
        break;
      } else {
        frames.push(Buffer.from(rest.subarray(at, at + length)));
        at += length;
      }
    }
    rest = Buffer.from(rest.subarray(at));
    return frames;
  };
}

// _validated_reply: the reply status is header word 8. With the 0x80000000 bit
// the body starts with a short extension (its first byte is its length) that
// is skipped. Status 1 is success.
function replyBody(frame, what, phase) {
  let status = frame.header.field8;
  let body = frame.body;
  if (status !== STATUS_UNSPECIFIED_FAILURE && (status & STATUS_HAS_EXTENSION) !== 0) {
    status = (status & ~STATUS_HAS_EXTENSION) >>> 0;
    if (!body.length || body[0] < 1 || body[0] > Math.min(body.length, MAX_STATUS_EXTENSION)) {
      throw new EzvizLanError('bad_response', `${phase}: ${what} reply has an invalid header extension`, { phase });
    }
    body = body.subarray(body[0]);
  }
  if (status !== 1) {
    throw new EzvizLanError('refused', `${phase}: ${what} refused (status ${status}, detail ${frame.header.field12})`, {
      phase,
    });
  }
  return body;
}

// The error for a socket that closed: the socket's own error if it had one.
function closedError(conn) {
  if (conn.error) return wrapSocketError(conn.error, 'talk');
  return new EzvizLanError('closed', 'talk: the camera closed the connection', { phase: 'talk' });
}

const closedPromise = (socket) => (socket.closed ? Promise.resolve() : new Promise((r) => socket.once('close', r)));

/**
 * One open call. Make it with openTalk().
 *
 * Events: 'audio' (adts) for each ADTS frame from the camera's microphone,
 * and 'close' (err) once, when the media socket ends; err is undefined after
 * close().
 */
class Talk extends EventEmitter {
  constructor(login, media, keepaliveFrame, keepaliveMs) {
    super();
    /** The audio format the camera expects. */
    this.format = FORMAT;
    this.login = login;
    this.media = media;
    this.closed = false;
    this.rx = Buffer.alloc(0);
    this.split = adtsSplitter();
    this.sockets = Promise.all([closedPromise(login.socket), closedPromise(media.socket)]);
    media.socket.on('close', () => this.end(closedError(media)));
    login.socket.on('close', () => clearInterval(this.keepalive));
    media.stream((d) => this.receive(d));
    this.keepalive = setInterval(() => login.socket.write(keepaliveFrame()), keepaliveMs);
    this.keepalive.unref();
  }

  end(err) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepalive);
    this.media.destroy();
    this.login.destroy();
    this.emit('close', err);
  }

  // Camera to host: BE32 total length (header included), LE32 kind, body.
  // Kind 2 is a control record; anything else carries ADTS audio.
  receive(chunk) {
    this.rx = this.rx.length ? Buffer.concat([this.rx, chunk]) : chunk;
    while (!this.closed && this.rx.length >= RECORD_HEADER) {
      const total = this.rx.readUInt32BE(0);
      if (total < RECORD_HEADER || total > MAX_RECORD) {
        this.end(new EzvizLanError('bad_response', `talk: record declares ${total} bytes`, { phase: 'talk' }));
        return;
      }
      if (this.rx.length < total) break;
      const kind = this.rx.readUInt32LE(4);
      const body = this.rx.subarray(RECORD_HEADER, total);
      this.rx = Buffer.from(this.rx.subarray(total));
      if (kind !== CONTROL_RECORD && this.listenerCount('audio') > 0) {
        for (const frame of this.split(body)) this.emit('audio', frame);
      }
    }
  }

  /**
   * Send one whole ADTS frame (AAC-LC, 16 kHz, mono). The caller sets the
   * pace: one frame per 64 ms. Returns what socket.write returns. Throws an
   * EzvizLanError with code 'closed' after the call has ended, and
   * 'invalid_argument' when the buffer is not exactly one ADTS frame.
   */
  sendFrame(frame) {
    if (this.closed) throw new EzvizLanError('closed', 'talk: the call is closed', { phase: 'talk' });
    if (!Buffer.isBuffer(frame) || adtsLength(frame, 0) !== frame.length || !frame.length) {
      throw new EzvizLanError('invalid_argument', 'frame must be exactly one ADTS frame');
    }
    const head = Buffer.alloc(4);
    head.writeUInt32BE(frame.length, 0);
    return this.media.socket.write(Buffer.concat([head, frame]));
  }

  /** End the call: close the media and login sockets. Safe to call again. */
  async close() {
    this.end();
    await this.sockets;
  }
}

/**
 * Log in, check the camera wants AAC-LC 16 kHz, start talk and keep the call
 * open. Resolves a Talk. Options and errors are those of control(); on top of
 * its codes, 'unsupported' means the camera asked for another audio format
 * (the bytes are in the message) and 'refused' means START was refused.
 *
 * keepaliveMs (default 4000) is how often the keepalive goes out on the login
 * socket while the camera keeps that socket open (about two minutes); the call
 * goes on after it.
 *
 * Both control frames are built right after login, because their auth word is
 * only valid for a few seconds.
 */
async function openTalk({
  host,
  port = 8000,
  password,
  username = P.DEFAULT_USERNAME,
  localIp,
  timeoutMs = 5000,
  rsaKey,
  connect = defaultConnect,
  keepaliveMs = KEEPALIVE_MS,
} = {}) {
  checkConnection({ host, port, password, username });
  checkTimeout(timeoutMs);
  checkTimeout(keepaliveMs, 'keepaliveMs');
  if (localIp !== undefined && localIp !== null) P.localIpWord(localIp); // validate early

  const key = rsaKey ? P.toPrivateKeyObject(rsaKey) : await P.generateRsaKey();
  const { login, ip, session, loginBody } = await logIn(connect, host, port, timeoutMs, {
    key,
    username,
    password,
    localIp,
  });
  const loggedInAt = Date.now();
  const conns = [login];
  try {
    const extended = loginBody.length > CAPABILITY_OFFSET && (loginBody[CAPABILITY_OFFSET] & 1) === 1;
    const frame = (commandId, bodyTail) =>
      P.controlFrame({
        sessionId: session.sessionId,
        authSeed: session.authSeed,
        commandId,
        key: session.challenge,
        localIp: ip,
        bodyTail,
      });
    // Channel 0 as BE32, then 1, then 31 zero bytes.
    const formatRequest = frame(GET_TALK_FORMAT, Buffer.from([0, 0, 0, 0, 1, ...Buffer.alloc(31)]));
    const startRequest = frame(START_TALK, Buffer.alloc(extended ? 64 : 4));

    const query = await open(connect, host, port, timeoutMs, 'control');
    conns.push(query);
    await query.write(formatRequest, timeoutMs);
    const format = replyBody(await query.readFrame(timeoutMs, 'talk format'), 'format query', 'control');
    query.destroy();
    if (!format.subarray(0, AAC_PROFILE.length).equals(AAC_PROFILE)) {
      throw new EzvizLanError(
        'unsupported',
        `control: the camera wants an audio format other than AAC-LC 16 kHz 32 kbps (format bytes ${format.toString('hex')})`,
        { phase: 'control' },
      );
    }

    const media = await open(connect, host, port, timeoutMs, 'talk');
    conns.push(media);
    media.socket.setNoDelay(true);
    await media.write(startRequest, timeoutMs);
    replyBody(await media.readFrame(timeoutMs, 'talk start'), 'start', 'talk');
    // The auth word's addend counts the whole seconds since the login.
    const keepaliveFrame = () => {
      const { sessionId, authSeed, challenge } = session;
      const addend = (sessionId.readUInt32BE(0) + Math.floor((Date.now() - loggedInAt) / 1000)) % 2 ** 32;
      const body = Buffer.concat([P.localIpWord(ip), sessionId, Buffer.alloc(8)]);
      const auth = P.authWord({ sessionId, authSeed, commandId: KEEPALIVE, key: challenge, addend });
      return P.buildFrame(body, P.CONTROL_FAMILY, auth, KEEPALIVE);
    };
    return new Talk(login, media, keepaliveFrame, keepaliveMs);
  } catch (err) {
    for (const conn of conns) conn.destroy();
    throw err;
  }
}

module.exports = { openTalk, adtsSplitter };
