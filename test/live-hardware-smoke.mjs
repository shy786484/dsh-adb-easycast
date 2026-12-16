// 可选真机冒烟：node test/live-hardware-smoke.mjs <序列号A> <序列号B>
// 仅建立/切换/断开投屏会话并读取视频流，不向真机注入触控或按键。
// 可通过 ADB_PATH 指定 adb；系统 PATH 已有 adb 时可省略。
import { createAndroidProvider } from '../lib/providers/android/index.js';
import { SessionHub } from '../lib/session-manager.js';
import { KIND } from '../lib/core/frames.js';

const serials = process.argv.slice(2);
if (serials.length < 2) throw new Error('usage: node test/live-hardware-smoke.mjs <serialA> <serialB>');
const cfg = { adbPath: process.env.ADB_PATH ?? '', mode: 'scrcpy', maxSize: 720, maxFps: 30, videoBitRate: 4_000_000, audio: false, screencapIntervalMs: 260, serverJar: '' };
const android = createAndroidProvider({ getSettings: () => cfg, warn: (m) => console.error('[warn]', m) });
const hub = new SessionHub({ providers: { android }, autoTimers: false, warn: (m) => console.error('[hub]', m), log: (m) => console.log('[log]', m) });
const buffers = new Map();
try {
  const started = await Promise.all(serials.map((serial) => hub.connect({ platform: 'android', serial, mode: 'scrcpy', maxSize: 720 })));
  for (const info of started) {
    console.log('CONNECTED', JSON.stringify(info));
    if (info.state !== 'running' || !(info.videoPort > 0)) throw new Error(`session not running: ${info.serial}`);
  }
  if (started[0].videoPort === started[1].videoPort) throw new Error('duplicate video ports');
  if (hub.entries.size !== serials.length) throw new Error(`expected ${serials.length} entries, got ${hub.entries.size}`);
  for (const info of started) {
    const chunks = [];
    buffers.set(info.deviceId, chunks);
    hub.attachStream({ deviceId: info.deviceId, res: {
      destroyed: false, writableEnded: false, writableLength: 0,
      write(bytes) { chunks.push(Buffer.from(bytes)); return true; },
      once() {}, end() { this.writableEnded = true; }
    } });
  }
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const ready = started.every((info) => {
      const bytes = Buffer.concat(buffers.get(info.deviceId));
      let offset = 0, video = 0;
      while (offset + 5 <= bytes.length) {
        const length = bytes.readUInt32BE(offset);
        const kind = bytes[offset + 4];
        if (length < 1 || offset + 4 + length > bytes.length) break;
        if (kind === KIND.VIDEO) video++;
        if (kind === KIND.IMAGE) video++;
        offset += 4 + length;
      }
      return video > 0;
    });
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  for (const info of started) {
    const bytes = Buffer.concat(buffers.get(info.deviceId));
    let offset = 0, kinds = {};
    while (offset + 5 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const kind = bytes[offset + 4];
      if (length < 1 || offset + 4 + length > bytes.length) break;
      kinds[kind] = (kinds[kind] || 0) + 1;
      offset += 4 + length;
    }
    const probe = await fetch(`http://127.0.0.1:${info.videoPort}/frames.bin`, { signal: AbortSignal.timeout(5000) });
    const reader = probe.body.getReader();
    let directBytes = 0;
    let chunks = 0;
    const directDeadline = Date.now() + 8000;
    while (Date.now() < directDeadline && directBytes < 65536) {
      const next = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000))]);
      if (next.timeout || next.done || !next.value) break;
      directBytes += next.value.byteLength;
      chunks++;
      if (chunks >= 8 && directBytes >= 4096) break;
    }
    reader.cancel().catch(() => {});
    console.log('STREAM', info.serial, 'port', info.videoPort, 'hostFrames', JSON.stringify(kinds), 'hostBytes', bytes.length, 'direct', probe.status, 'chunks', chunks, 'directBytes', directBytes);
    if (!(kinds[KIND.META] > 0)) throw new Error(`no host metadata stream for ${info.serial}`);
    if (!(directBytes > 0)) throw new Error(`no direct video for ${info.serial}`);
  }
  hub.activate(started[1].deviceId);
  console.log('ACTIVATED', hub.activeId);
  await hub.disconnect({ deviceId: started[0].deviceId });
  const survivor = hub.entries.get(started[1].deviceId);
  if (!survivor || survivor.state !== 'running') throw new Error('second device did not survive first disconnect');
  console.log('AFTER_DISCONNECT_A', JSON.stringify(hub.snapshot().sessions.map((s) => [s.deviceId, s.state])), 'active', hub.activeId);
  if (hub.activeId !== started[1].deviceId) throw new Error('focus was not preserved on survivor');
  console.log('LIVE_SMOKE_PASS');
} finally {
  await hub.dispose();
  console.log('DISPOSED', hub.entries.size, hub.activeId);
}
process.exit(0);
