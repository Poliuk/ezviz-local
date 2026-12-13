# Changelog

## 0.3.1

- `openTalk()` calls no longer end at about two minutes. The camera closes the
  login socket about 120 seconds after the login, whatever it carries, and the
  call was ended with it. Now a call goes on until the audio socket closes or
  `close()` is called, and the keepalive stops when the login socket goes.

## 0.3.0

- `openTalk()`: two-way talk on the command port. The host sends AAC-LC
  (16 kHz, mono, 32 kbps, one ADTS frame per 64 ms) to the camera's speaker and
  gets the camera's microphone back as `'audio'` events. It keeps the call
  alive with a keepalive on the login socket; without one the camera hangs up
  after 10 seconds. `adtsSplitter()` cuts an ADTS byte stream into frames.
  Heard on a real EZVIZ C6N, in calls of up to 44 seconds. See the README and
  docs/PROTOCOL.md.

## 0.2.0

- `cloud`: a new module to control the device features an EZVIZ camera does not
  expose on the LAN, through the EZVIZ account session. Login (`cloudLogin`,
  `setDeviceSwitch`), the feature switches (`setSwitch` with the
  `DeviceSwitchType` ids), and reading current state (`getDevices`,
  `getSwitchStates`, `getDefenceMode`, `getSensitivity`, `getDevConfig`). Plus
  session-only setters — `setDefenceMode`, `setCameraDefence`, `setDoNotDisturb`,
  `setNightVision`, `setDisplayMode`, `setOsd`, `setMirror`, `setDetectionType`,
  `setSensitivity`, `setIntelligentApp`, `setAlarmSound`,
  `setFloodlightBrightness` and a generic `setDevConfig` — and the destructive
  `soundSiren`, `reboot`, `upgradeFirmware` and `remoteUnlock` (gate these behind
  a confirm). Login, the reads and twelve setters (both arm modes,
  do-not-disturb, night vision, display mode, detection type, sensitivity,
  alarm sound, floodlight brightness, the generic devconfig, mirror and reboot)
  are verified against a real EZVIZ C6N; `setOsd`, `setIntelligentApp` and
  `soundSiren` are accepted by the API but have no effect on that model, and
  `upgradeFirmware` / `remoteUnlock` are untested. Cloud-only; see
  docs/CLOUD.md.

## 0.1.1

- `move()`: the run time now counts from when the start frame is written, not
  from its ack. A slow or lost start ack no longer delays the stop: the stop
  goes out at the deadline either way. The result has a new `startAcked` field,
  and `durationMs` is measured from the write. A missing start ack is no
  longer an error; the move runs its time, stops and reports
  `startAcked: false`.
- `control()`: new `onFrameSent`, `ackTimeoutMs` and `ackSignal` options, and
  `err.frameSent` on errors from the control socket.
- CLI: `move` says when the camera did not acknowledge the start.
- `move()` and `control()` time their deadlines with the monotonic clock, so
  a wall-clock step during a move no longer stretches it.
- `control()` closes a socket whose frame was written but got no ack with a
  TCP reset, so a start packet lost on the network is not retransmitted after
  the stop.

## 0.1.0

- First release.
