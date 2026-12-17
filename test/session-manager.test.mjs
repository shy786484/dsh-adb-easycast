// 回归测试：不依赖真实手机/adb，使用可观察的假 target 验证多会话隔离与旧接口兼容。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import * as frames from '../lib/core/frames.js'

// 会话中心现已从宿主入口提取到零外部依赖的 lib/core/session-hub.js，
// 这里直接加载该核心模块的源码；仍不依赖 DSH 私有包，并覆盖宿主与 standalone 共用的同一实现。
const frameModule = frames
const { KIND } = frameModule
const entry = new URL('../lib/core/session-hub.js', import.meta.url)
const source = readFileSync(entry, 'utf8')
  .replace(/\r\n/g, '\n')
  .replace(/^import .*\n/gm, '')
  .replace(/^export /gm, '')
  .replaceAll('import.meta.url', 'entry')
const schema = new Proxy(() => schema, { get: () => schema })
const { HubError, SessionHub, deviceKey } = runInNewContext(`${source}\n({ HubError, SessionHub, deviceKey })`, {
  entry, URL, readFileSync, z: schema, ...frameModule,
  clearInterval() {}, setInterval() { return 1 },
  createAndroidProvider: () => ({ status: async () => ({ devices: [] }) }),
  createIosProvider: () => ({ status: async () => ({ devices: [] }) }),
  queryUsbmuxDevices: async () => ({ ok: true, devices: [] })
})
const plain = (value) => JSON.parse(JSON.stringify(value))

class FakeTarget extends EventEmitter {
  constructor(platform, serial, mode = 'scrcpy') {
    super()
    this.platform = platform
    this.serial = serial
    this.mode = mode
    this.messages = []
    this.keepalives = 0
    this.keyRequests = 0
    this.stopCalls = 0
    this.stopped = false
  }
  async handleControl(message) {
    this.messages.push(message)
    return message.type !== 'ignored'
  }
  keepalive() { this.keepalives += 1 }
  requestKeyframe() { this.keyRequests += 1 }
  async stop() {
    this.stopCalls += 1
    if (this.stopped) return
    this.stopped = true
    this.emit('close')
  }
  emitError(message) { this.emit('error', new Error(message)) }
  emitClose() { this.emit('close') }
}

function createFakeProvider(platform, { devices = [], canRecover = true, manualSerials = {} } = {}) {
  const provider = {
    platform,
    starts: [],
    targets: [],
    canRecover,
    failNext: null,
    async status() { return { devices: devices.map((serial) => ({ serial, platform })) } },
    async canRecoverWireless() { return provider.canRecover },
    async startSession(params) {
      const target = new FakeTarget(platform, platform === 'ios' && manualSerials[params.serial] ? manualSerials[params.serial] : params.serial, params.mode)
      provider.starts.push(params.serial)
      provider.targets.push(target)
      params.wire(target, params.mode)
      if (provider.failNext) {
        const error = provider.failNext
        provider.failNext = null
        throw error
      }
      const info = {
        deviceName: `${platform}-${target.serial}`,
        screen: { width: 1080, height: 2400 },
        audio: platform === 'ios',
        videoPort: 20000 + provider.targets.length
      }
      target.emit('ready', info)
      return { session: target, info }
    }
  }
  return provider
}

class FakeRes extends EventEmitter {
  constructor() {
    super()
    this.chunks = []
    this.writableEnded = false
    this.destroyed = false
    this.writableLength = 0
  }
  write(bytes) { this.chunks.push(Buffer.from(bytes)); return true }
  end() {
    if (this.writableEnded) return
    this.writableEnded = true
    this.emit('close')
  }
  frames() {
    const result = []
    for (const bytes of this.chunks) {
      let offset = 0
      while (offset + 5 <= bytes.length) {
        const size = bytes.readUInt32BE(offset)
        const kind = bytes.readUInt8(offset + 4)
        const payload = bytes.subarray(offset + 5, offset + 4 + size)
        result.push({ kind, payload })
        offset += 4 + size
      }
    }
    return result
  }
  metas() {
    return this.frames().filter((item) => item.kind === KIND.META).map((item) => JSON.parse(item.payload.toString('utf8')))
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function setup(options = {}) {
  const android = createFakeProvider('android')
  const ios = createFakeProvider('ios', { devices: ['IOS-1'], manualSerials: { 'wifi:manual': 'wifi:192.168.1.77:49152' } })
  let clock = options.clock ?? 10_000
  const hub = new SessionHub({
    providers: { android, ios },
    autoTimers: false,
    now: () => clock,
    warn: () => {},
    log: () => {},
    recoverWindowMs: options.recoverWindowMs ?? 90_000
  })
  return { hub, android, ios, advance: (ms) => { clock += ms }, now: () => clock }
}

test('两台设备并行连接，激活切换只修改焦点且输入只发给焦点设备', async () => {
  const { hub, android } = setup()
  const results = await Promise.all([
    hub.connect({ platform: 'android', serial: 'A', tabId: 't1' }),
    hub.connect({ platform: 'android', serial: 'B', tabId: 't1' })
  ])
  const [a, b] = android.targets
  assert.equal(results.length, 2)
  assert.equal(hub.entries.size, 2)
  assert.equal(hub.snapshot().sessions.length, 2)
  assert.deepEqual(plain(hub.snapshot().sessions.map((item) => item.deviceId)).sort(), [deviceKey('android', 'A'), deviceKey('android', 'B')])
  assert.equal(hub.activeId, deviceKey('android', 'B'))

  // 旧式无 deviceId 控制跟随焦点 B。
  assert.equal(await hub.control(null, { type: 'key', key: 'HOME' }), true)
  assert.equal(b.messages.length, 1)
  assert.equal(a.messages.length, 0)

  // 切到 A：只更新 activeId，不调用任何 target.stop，也不重新 startSession。
  hub.activate(deviceKey('android', 'A'))
  assert.equal(hub.activeId, deviceKey('android', 'A'))
  assert.equal(android.targets.length, 2)
  assert.equal(android.starts.length, 2)
  assert.equal(a.stopCalls, 0)
  assert.equal(b.stopCalls, 0)
  assert.equal(a.stopped, false)
  assert.equal(b.stopped, false)

  assert.equal(await hub.control(deviceKey('android', 'A'), { type: 'key', key: 'BACK' }), true)
  assert.equal(a.messages.length, 1)
  assert.equal(b.messages.length, 1)
  // 显式指定未获焦点的 B 会被宿主拒绝，且不能落到 A。
  await assert.rejects(
    () => hub.control(deviceKey('android', 'B'), { type: 'key', key: 'BACK' }),
    (error) => error instanceof HubError && error.status === 409
  )
  assert.equal(a.messages.length, 1)
  assert.equal(b.messages.length, 1)

  assert.equal(await hub.control(null, { type: 'key', key: 'APP_SWITCH' }), true)
  assert.equal(a.messages.length, 2)
  assert.equal(b.messages.length, 1)

  // 切回 B 仍然不停止/重建任何一台。
  hub.activate(deviceKey('android', 'B'))
  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(a.stopCalls, 0)
  assert.equal(b.stopCalls, 0)
  assert.equal(android.starts.length, 2)
  assert.equal(b.messages.length, 2)
  assert.equal(a.messages.length, 2)
})

test('每台设备的流独立订阅，视频和错误元数据不会串到其他设备', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: 'A' })
  await hub.connect({ platform: 'android', serial: 'B' })
  const [a, b] = android.targets
  const resA = new FakeRes()
  const resB = new FakeRes()
  hub.attachStream({ deviceId: deviceKey('android', 'A'), res: resA })
  hub.attachStream({ deviceId: deviceKey('android', 'B'), res: resB })
  assert.equal(resA.metas().at(-1).deviceId, deviceKey('android', 'A'))
  assert.equal(resB.metas().at(-1).deviceId, deviceKey('android', 'B'))
  const beforeA = resA.chunks.length
  const beforeB = resB.chunks.length

  a.emit('video', { config: false, key: true, pts: 123, data: Buffer.from([1, 2, 3]) })
  assert.equal(resA.frames().filter((item) => item.kind === KIND.VIDEO).length, 1)
  assert.equal(resB.chunks.length, beforeB)
  assert.ok(resB.chunks.length > 0)

  b.emit('video', { config: false, key: false, pts: 456, data: Buffer.from([9, 8]) })
  assert.equal(resA.frames().filter((item) => item.kind === KIND.VIDEO).length, 1)
  assert.equal(resB.frames().filter((item) => item.kind === KIND.VIDEO).length, 1)

  // 关闭其中一条流不结束另一条流。
  resA.end()
  assert.equal(resA.writableEnded, true)
  assert.equal(resB.writableEnded, false)
  const beforeMeta = resB.chunks.length
  b.emit('meta', { rotation: 1 })
  assert.ok(resB.chunks.length > beforeMeta)

  // 同一设备可以有多个订阅（旧客户端/新客户端、重连的旧流）；都不影响其他设备。
  const resA2 = new FakeRes()
  hub.attachStream({ deviceId: deviceKey('android', 'A'), res: resA2 })
  assert.equal(resA2.writableEnded, false)
  assert.equal(resB.writableEnded, false)
  assert.equal(hub.entries.get(deviceKey('android', 'A')).subscribers.size, 1)
  assert.equal(hub.entries.get(deviceKey('android', 'B')).subscribers.size, 1)
})

test('断开 A 只清理 A，B 保持原 target、原订阅和可操作性', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: 'A', tabId: 'tab-multi' })
  await hub.connect({ platform: 'android', serial: 'B', tabId: 'tab-multi' })
  const [a, b] = android.targets
  hub.activate(deviceKey('android', 'A'))
  const resA = new FakeRes()
  const resB = new FakeRes()
  hub.attachStream({ deviceId: deviceKey('android', 'A'), res: resA })
  hub.attachStream({ deviceId: deviceKey('android', 'B'), res: resB })

  const outcome = await hub.disconnect({ deviceId: deviceKey('android', 'A') })
  await tick()
  assert.deepEqual(plain(outcome.disconnected), [deviceKey('android', 'A')])
  assert.equal(a.stopCalls, 1)
  assert.equal(b.stopCalls, 0)
  assert.equal(b.stopped, false)
  assert.equal(android.starts.length, 2)
  assert.deepEqual([...hub.entries.keys()], [deviceKey('android', 'B')])
  assert.equal(hub.activeId, deviceKey('android', 'B'))
  assert.equal(hub.snapshot().sessions.length, 1)
  assert.equal(resB.writableEnded, false)
  assert.equal(resB.destroyed, false)
  assert.ok(resB.metas().at(-1).state === 'running')
  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(b.messages.length, 1)
  assert.equal(a.messages.length, 0)

  // 断开最后 B 后回到空闲，旧接口语义不变。
  await hub.disconnect({ deviceId: deviceKey('android', 'B') })
  assert.equal(b.stopCalls, 1)
  assert.equal(hub.entries.size, 0)
  assert.equal(hub.snapshot().session.state, 'idle')
  assert.equal(hub.snapshot().activeId, null)
  await assert.rejects(() => hub.control(null, { type: 'key' }), /没有进行中的会话/)
})

test('A 异常退出只清理 A；若 A 是焦点则焦点回退到仍在运行的 B', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: 'A' })
  await hub.connect({ platform: 'android', serial: 'B' })
  const [a, b] = android.targets
  hub.activate(deviceKey('android', 'A'))
  const resA = new FakeRes()
  const resB = new FakeRes()
  hub.attachStream({ deviceId: deviceKey('android', 'A'), res: resA })
  hub.attachStream({ deviceId: deviceKey('android', 'B'), res: resB })

  a.emitError('scrcpy 意外退出')
  await tick()
  assert.equal(a.stopCalls, 1)
  assert.equal(b.stopCalls, 0)
  assert.equal(b.stopped, false)
  assert.equal(android.starts.length, 2)
  assert.deepEqual([...hub.entries.keys()], [deviceKey('android', 'B')])
  assert.equal(hub.activeId, deviceKey('android', 'B'))
  assert.equal(resA.writableEnded, true)
  assert.equal(resB.writableEnded, false)
  // A 收到错误并最终 idle，B 的流只收到自身的 running 元数据。
  assert.ok(resA.metas().some((meta) => meta.state === 'error' && /意外退出/.test(meta.error)))
  assert.ok(resA.metas().some((meta) => meta.state === 'idle'))
  assert.ok(resB.metas().every((meta) => meta.deviceId === deviceKey('android', 'B')))
  assert.ok(resB.metas().every((meta) => meta.state === 'running' || meta.state === 'connecting'))

  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(b.messages.length, 1)
  assert.equal(a.messages.length, 0)

  // B 只是 close（无 error 事件）也只清理 B。
  b.emitClose()
  await tick()
  assert.equal(b.stopCalls, 1)
  assert.equal(hub.entries.size, 0)
})

test('同设备重复连接只替换该设备，B 的 target 与订阅保持不变', async () => {
  const { hub, android } = setup()
  const tabId = 'tab-multi'
  await hub.connect({ platform: 'android', serial: 'A', tabId })
  await hub.connect({ platform: 'android', serial: 'B', tabId })
  const oldA = android.targets[0]
  const b = android.targets[1]
  const resA = new FakeRes()
  hub.attachStream({ deviceId: deviceKey('android', 'A'), res: resA })
  const rebuilt = await hub.connect({ platform: 'android', serial: 'A', tabId })
  assert.equal(rebuilt.deviceId, deviceKey('android', 'A'))
  assert.equal(oldA.stopCalls, 1)
  assert.equal(b.stopCalls, 0)
  assert.equal(b.stopped, false)
  assert.equal(android.starts.filter((serial) => serial === 'B').length, 1)
  assert.equal(android.starts.filter((serial) => serial === 'A').length, 2)
  assert.equal(hub.entries.size, 2)
  const newA = android.targets[2]
  assert.equal(hub.entries.get(deviceKey('android', 'A')).target, newA)
  // 旧客户端保持同一条宿主流，重连后继续收到新的 running 元数据。
  assert.equal(resA.writableEnded, false)
  assert.ok(resA.metas().some((meta) => meta.state === 'running' && meta.videoPort === 20003))
  await hub.control(deviceKey('android', 'A'), { type: 'key', key: 'HOME' })
  assert.equal(newA.messages.length, 1)
  assert.equal(oldA.messages.length, 0)
})

test('并行连接中一台失败不会影响另一台', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: 'A' })
  android.failNext = new Error('设备离线')
  await assert.rejects(() => hub.connect({ platform: 'android', serial: 'B' }), /设备离线/)
  assert.deepEqual([...hub.entries.keys()], [deviceKey('android', 'A')])
  assert.equal(hub.activeId, deviceKey('android', 'A'))
  assert.equal(hub.snapshot().sessions.length, 1)
  const a = android.targets[0]
  assert.equal(a.stopCalls, 0)
  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(a.messages.length, 1)
})

test('旧单设备流程兼容：tabId 断连、旧式默认流、焦点 session 状态', async () => {
  const { hub, ios } = setup()
  // 旧客户端可能先打开流再连接。
  const legacyRes = new FakeRes()
  hub.attachStream({ deviceId: null, res: legacyRes })
  assert.equal(legacyRes.metas()[0].state, 'idle')

  const info = await hub.connect({ serial: 'IOS-1', tabId: 'legacy-tab' })
  assert.equal(info.deviceId, deviceKey('ios', 'IOS-1'))
  assert.equal(info.platform, 'ios')
  assert.equal(info.state, 'running')
  assert.equal(info.tabId, 'legacy-tab')
  assert.equal(hub.snapshot().session.serial, 'IOS-1')
  assert.equal(hub.snapshot().session.state, 'running')
  assert.equal(hub.snapshot().activeId, deviceKey('ios', 'IOS-1'))
  assert.ok(legacyRes.metas().some((meta) => meta.state === 'running' && meta.serial === 'IOS-1'))
  const iosTarget = ios.targets[0]

  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(iosTarget.messages.length, 1)
  const res = await hub.disconnect({ tabId: 'legacy-tab' })
  assert.deepEqual(plain(res.disconnected), [deviceKey('ios', 'IOS-1')])
  assert.equal(iosTarget.stopCalls, 1)
  assert.equal(hub.entries.size, 0)
  assert.equal(hub.snapshot().session.state, 'idle')
  assert.equal(legacyRes.writableEnded, true)

  // 无 tabId 的旧式 /disconnect {} 继续清理所有会话，仅用于单设备流程。
  await hub.connect({ platform: 'android', serial: 'A', tabId: 'one' })
  await hub.connect({ platform: 'android', serial: 'B', tabId: 'two' })
  const stopped = await hub.disconnect({})
  assert.equal(stopped.disconnected.length, 2)
  assert.equal(hub.entries.size, 0)
})

test('无线设备异常后仅该设备进入恢复并自动重开，不抢当前焦点', async () => {
  const { hub, android, advance } = setup()
  const wirelessId = deviceKey('android', '192.168.1.20:5555')
  await hub.connect({ platform: 'android', serial: '192.168.1.20:5555' })
  await hub.connect({ platform: 'android', serial: 'USB-B' })
  const firstWireless = android.targets[0]
  const b = android.targets[1]
  assert.equal(hub.activeId, deviceKey('android', 'USB-B'))

  firstWireless.emitError('无线连接被重置')
  await tick()
  assert.equal(firstWireless.stopCalls, 1)
  assert.equal(b.stopCalls, 0)
  assert.equal(hub.entries.get(wirelessId).state, 'recovering')
  assert.equal(hub.activeId, deviceKey('android', 'USB-B'))
  assert.equal(hub.snapshot().autoConnecting, true)
  assert.deepEqual(plain(hub.snapshot().recoveryTarget), { platform: 'android', serial: '192.168.1.20:5555', tabId: null })
  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(b.messages.length, 1)

  // 立即重试：只重开无线设备，保持 B 活跃。
  await hub.recoverTick()
  assert.equal(android.starts.filter((serial) => serial === '192.168.1.20:5555').length, 2)
  assert.equal(android.starts.filter((serial) => serial === 'USB-B').length, 1)
  assert.equal(b.stopCalls, 0)
  const entry = hub.entries.get(wirelessId)
  assert.equal(entry.state, 'running')
  assert.notEqual(entry.target, firstWireless)
  assert.equal(hub.activeId, deviceKey('android', 'USB-B'))
  assert.equal(hub.snapshot().autoConnecting, false)
  assert.equal(hub.entries.size, 2)
  assert.equal(hub.entries.get(deviceKey('android', 'USB-B')).target, b)
  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(b.messages.length, 2)
  assert.equal(entry.target.messages.length, 0)

  // 另一个无线设备失败的待重试时间不影响手动断开。
  await hub.disconnect({ deviceId: wirelessId })
  assert.equal(hub.entries.has(wirelessId), false)
  assert.equal(b.stopCalls, 0)
  advance(100)
})

test('USB 异常导致无线会话结束时按拔线处理，不自动恢复', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: '192.168.1.21:5555' })
  const target = android.targets[0]
  target.emitError('USB 已拔除，连接已断开')
  await tick()
  assert.equal(hub.entries.size, 0)
  assert.equal(hub.activeId, null)
  assert.equal(hub.snapshot().autoConnecting, false)
})

test('iOS 手填地址哨兵在连接后迁移为真实 UDID 的 deviceId', async () => {
  const { hub, ios } = setup()
  const info = await hub.connect({ platform: 'ios', serial: 'wifi:manual', mode: 'usb', tabId: 't' })
  assert.equal(info.serial, 'wifi:192.168.1.77:49152')
  assert.equal(info.deviceId, deviceKey('ios', 'wifi:192.168.1.77:49152'))
  assert.deepEqual([...hub.entries.keys()], [deviceKey('ios', 'wifi:192.168.1.77:49152')])
  assert.equal(hub.activeId, deviceKey('ios', 'wifi:192.168.1.77:49152'))
  assert.equal(hub.snapshot().sessions.length, 1)
  // 旧哨兵 ID 已不可控制，真实 ID 可正常激活控制。
  await assert.rejects(() => hub.control(deviceKey('ios', 'wifi:manual'), { type: 'key' }), /没有进行中的会话/)
  await hub.control(deviceKey('ios', 'wifi:192.168.1.77:49152'), { type: 'key', key: 'HOME' })
  assert.equal(ios.targets[0].messages.length, 1)
})

test('插件卸载 dispose 统一清理所有 target、定时器与订阅', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: 'A' })
  await hub.connect({ platform: 'android', serial: 'B' })
  const [a, b] = android.targets
  const resA = new FakeRes()
  const resB = new FakeRes()
  hub.attachStream({ deviceId: deviceKey('android', 'A'), res: resA })
  hub.attachStream({ deviceId: deviceKey('android', 'B'), res: resB })
  await hub.dispose()
  await tick()
  assert.equal(a.stopCalls, 1)
  assert.equal(b.stopCalls, 1)
  assert.equal(hub.entries.size, 0)
  assert.equal(hub.activeId, null)
  assert.equal(hub.snapshot().sessions.length, 0)
  assert.equal(resA.writableEnded, true)
  assert.equal(resB.writableEnded, true)
  await assert.rejects(() => hub.connect({ platform: 'android', serial: 'C' }), /插件正在卸载/)
})

test('连接建立中断开只结束正在建立的该设备，不误伤已运行设备', async () => {
  const { hub, android } = setup()
  await hub.connect({ platform: 'android', serial: 'A' })
  const a = android.targets[0]
  // 暂停 B 的 startSession，模拟连接建立中。
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const originalStart = android.startSession
  let bTarget = null
  android.startSession = async (params) => {
    const target = new FakeTarget('android', params.serial, params.mode)
    bTarget = target
    android.starts.push(params.serial)
    android.targets.push(target)
    params.wire(target, params.mode)
    await gate
    const info = { deviceName: 'B', screen: { width: 100, height: 200 }, audio: false, videoPort: 22222 }
    target.emit('ready', info)
    return { session: target, info }
  }
  const pendingB = hub.connect({ platform: 'android', serial: 'B' })
  await tick()
  assert.equal(hub.snapshot().sessions.length, 2)
  const pendingDisconnect = hub.disconnect({ deviceId: deviceKey('android', 'B') })
  release()
  await Promise.all([pendingB, pendingDisconnect])
  await tick()
  assert.equal(bTarget.stopCalls, 1)
  assert.equal(a.stopCalls, 0)
  assert.deepEqual([...hub.entries.keys()], [deviceKey('android', 'A')])
  assert.equal(hub.activeId, deviceKey('android', 'A'))
  android.startSession = originalStart
  await hub.control(null, { type: 'key', key: 'HOME' })
  assert.equal(a.messages.length, 1)
})
