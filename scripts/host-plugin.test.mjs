// 宿主插件回归：投屏配置、旧路由兼容、skill provider 注册与 SessionHub 显式路由。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isIPv4 } from 'node:net'
import { runInNewContext } from 'node:vm'
import { installSkillProvider } from '../lib/skill-provider.js'
import { SessionHub, HubError } from '../lib/core/session-hub.js'
import { createPhoneActions } from '../lib/phone/actions.js'
import { createEventLog, createHistoryStore, eventsPathFor, historyOptionsFromSettings } from '../lib/phone/history.js'

const flush = () => new Promise((resolve) => setImmediate(resolve))
// 每次宿主测试使用独立临时 DSH_HOME，绝不读写真实用户历史/事件文件。
const testHome = mkdtempSync(join(tmpdir(), 'easycast-host-'))
test.after(() => { try { rmSync(testHome, { recursive: true, force: true }) } catch {} })

class FakeTarget extends EventEmitter {
  constructor(platform, serial, mode = 'scrcpy') {
    super()
    this.platform = platform
    this.serial = serial
    this.mode = mode
    this.messages = []
    this.stopCalls = 0
    this.stopped = false
  }
  async handleControl(message) { this.messages.push(message); return message.type !== 'ignored' }
  keepalive() {}
  requestKeyframe() {}
  async stop() { this.stopCalls += 1; if (this.stopped) return; this.stopped = true; this.emit('close') }
}

function createFakeProvider(platform, { canRecover = false } = {}) {
  const provider = {
    platform, starts: [], targets: [], canRecover,
    async status() { return { ok: true, devices: [] } },
    async canRecoverWireless() { return provider.canRecover },
    async startSession(params) {
      const target = new FakeTarget(platform, params.serial, params.mode)
      provider.starts.push(params.serial)
      provider.targets.push(target)
      params.wire(target, params.mode ?? 'scrcpy')
      target.emit('ready', { deviceName: `${platform}-${params.serial}`, screen: { width: 1080, height: 2400 } })
      return { session: target, info: { deviceName: target.deviceName, screen: target.screen } }
    }
  }
  return provider
}

function setupHub(options = {}) {
  const android = createFakeProvider('android', options)
  const ios = createFakeProvider('ios', options)
  const hub = new SessionHub({ providers: { android, ios }, autoTimers: false, warn: () => {}, log: () => {}, now: () => 1000 })
  return { hub, android, ios }
}

test('SessionHub.connect({activate:false}) 绝不占用 activeId；显式 activate/control 旧语义不变', async () => {
  const { hub, android } = setupHub()
  const info = await hub.connect({ platform: 'android', serial: 'BG-1', activate: false })
  assert.equal(info.deviceId, 'android:BG-1')
  assert.equal(hub.activeId, null)
  assert.equal(hub.entries.get('android:BG-1').state, 'running')
  assert.equal(hub.snapshot().session.state, 'idle')
  await assert.rejects(() => hub.control(null, { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 409)
  const bgTarget = android.targets[0]
  assert.equal(await hub.dispatch('android:BG-1', { type: 'key', key: 'HOME' }), true)
  assert.equal(bgTarget.messages.length, 1)
  assert.equal(hub.activeId, null)
  hub.activate('android:BG-1')
  assert.equal(hub.activeId, 'android:BG-1')
  assert.equal(await hub.control(null, { type: 'key', key: 'BACK' }), true)
  await hub.dispose()
})

test('普通 connect 仍自动成为焦点；activate:false 的第二台设备不抢焦点；dispatch 按 deviceId 直达且不改 activeId', async () => {
  const { hub, android } = setupHub()
  const firstInfo = await hub.connect({ platform: 'android', serial: 'A', activate: true })
  assert.equal(firstInfo.deviceId, 'android:A')
  assert.equal(hub.activeId, 'android:A')
  const aTarget = android.targets[0]
  const secondInfo = await hub.connect({ platform: 'android', serial: 'B', activate: false })
  assert.equal(secondInfo.deviceId, 'android:B')
  assert.equal(hub.activeId, 'android:A')
  assert.equal(hub.snapshot().sessions.length, 2)
  const bTarget = android.targets[1]
  assert.equal(await hub.dispatch('android:B', { type: 'key', key: 'HOME' }), true)
  assert.deepEqual(bTarget.messages, [{ type: 'key', key: 'HOME' }])
  assert.equal(aTarget.messages.length, 0)
  assert.equal(hub.activeId, 'android:A')
  await assert.rejects(() => hub.control('android:B', { type: 'key', key: 'BACK' }), (error) => error instanceof HubError && error.status === 409)
  assert.equal(bTarget.messages.length, 1)
  assert.equal(await hub.control(null, { type: 'key', key: 'APP_SWITCH' }), true)
  assert.deepEqual(aTarget.messages, [{ type: 'key', key: 'APP_SWITCH' }])
  hub.activate('android:B')
  assert.equal(await hub.dispatch('android:A', { type: 'key', key: 'BACK' }), true)
  assert.equal(aTarget.messages.length, 2)
  assert.equal(hub.activeId, 'android:B')
  bTarget.handleControl = async () => false
  assert.equal(await hub.dispatch('android:B', { type: 'key', key: 'BACK' }), false)
  await assert.rejects(() => hub.dispatch('android:missing', { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 404)
  await assert.rejects(() => hub.dispatch(null, { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 404)
  await hub.disconnect({ deviceId: 'android:B' })
  await assert.rejects(() => hub.dispatch('android:B', { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 404)
  await hub.dispose()
})

test('activate:false 的无线会话自动恢复后仍不占用 activeId', async () => {
  const { hub, android } = setupHub({ canRecover: true })
  const serial = '192.168.50.10:5555'
  await hub.connect({ platform: 'android', serial, activate: false })
  assert.equal(hub.activeId, null)
  const first = android.targets[0]
  first.emit('error', new Error('无线连接中断'))
  assert.equal(hub.entries.get(`android:${serial}`).state, 'recovering')
  assert.equal(hub.activeId, null)
  await hub.recoverTick()
  assert.equal(android.targets.length, 2)
  const entry = hub.entries.get(`android:${serial}`)
  assert.equal(entry.state, 'running')
  assert.equal(hub.activeId, null)
  const second = android.targets[1]
  assert.equal(await hub.dispatch(entry.id, { type: 'key', key: 'HOME' }), true)
  assert.equal(second.messages.length, 1)
  assert.equal(hub.activeId, null)
  await hub.dispose()
})

test('宿主 apply 注册旧路由与 skill provider：Config 仅保留投屏字段、settings 兼容、可清理', async () => {
  const coreHttp = await import('../lib/core/http.js')
  const coreHub = await import('../lib/core/session-hub.js')
  const indexUrl = new URL('../lib/index.js', import.meta.url)
  const source = readFileSync(indexUrl, 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^import .*\n/gm, '')
    .replace(/^export /gm, '')
    .replaceAll('import.meta.url', 'entry')
  const canonicalPaths = [
    '/dsh-adb-easycast/api/status', '/dsh-adb-easycast/api/connect', '/dsh-adb-easycast/api/disconnect',
    '/dsh-adb-easycast/api/activate', '/dsh-adb-easycast/api/select', '/dsh-adb-easycast/api/control',
    '/dsh-adb-easycast/api/adb/connect', '/dsh-adb-easycast/api/adb/tcpip', '/dsh-adb-easycast/api/adb/pair',
    '/dsh-adb-easycast/api/adb/disconnect', '/dsh-adb-easycast/api/stream',
    '/dsh-adb-easycast/api/history', '/dsh-adb-easycast/api/events',
    '/dsh-adb-easycast/api/config',
    '/dsh-adb-easycast/audio-worklet.js', '/dsh-adb-easycast/engine-worker.js'
  ]
  const legacyPaths = canonicalPaths.map((path) => path.replace('/dsh-adb-easycast/', '/dsh-phone-mirror/'))

  function runHost(config) {
    let configShape = null
    function schema(kind, extra = {}) {
      const node = { kind, ...extra }
      for (const method of ['step', 'min', 'max']) node[method] = () => node
      node.default = (value) => { node.defaultValue = value; return node }
      node.description = (text) => { node.description = text; return node }
      node.volatile = () => { node.volatile = true; return node }
      return node
    }
    const z = {
      string: () => schema('string'), number: () => schema('number'), boolean: () => schema('boolean'),
      const: (value) => schema('const', { value }), union: (...options) => schema('union', { options }),
      array: (inner) => schema('array', { inner }), object: (shape) => { configShape = shape; return schema('object', { shape }) }
    }
    const registered = new Map()
    const disposed = []
    const injectCalls = []
    let cleanup = null
    let skillCleanup = null
    let settingsCleanup = null
    let settingsConfigure = null
    const settingsPages = []
    let loaderEntry = null
    let provider = null
    let getSettingsFromAndroid = null
    const warnings = []
    const providerCalls = { android: 0, ios: 0 }
    // 使用临时目录作为 DSH_HOME，避免测试读写真实用户的历史文件；记录宿主轮询定时器回调以便驱动事件。
    const fakeProcess = { env: { DSH_HOME: testHome }, argv: [], platform: process.platform }
    const intervals = []
    const context = {
      ...coreHttp, ...coreHub, installSkillProvider, entry: indexUrl, URL, readFileSync, existsSync, join, process: fakeProcess, isIPv4, z,
      createPhoneActions,
      createHistoryStore,
      historyOptionsFromSettings,
      createEventLog,
      eventsPathFor,
      createAndroidProvider: ({ getSettings }) => { providerCalls.android += 1; getSettingsFromAndroid = getSettings; return { binary: 'adb-stub', status: async () => ({ ok: true, version: 'stub', devices: [] }) } },
      createIosProvider: () => { providerCalls.ios += 1; return { status: async () => ({ ok: true, devices: [] }) } },
      queryUsbmuxDevices: async () => ({ ok: true, devices: [] }), clearInterval() {}, setInterval(fn, ms) { intervals.push({ fn, ms }); return { unref() {} } }
    }
    const loaded = runInNewContext(`${source}\n({ apply, Config, normalizeMaxSize })`, context)
    const skills = { registerProvider: (factory) => { provider = factory({}); return () => { provider = null } } }
    const ctxFiber = {}
    const ctx = {
      fiber: ctxFiber,
      logger: { info() {}, warn: (message) => warnings.push(String(message)) },
      effect: (callback) => { cleanup = callback() },
      loader: { entries: () => [loaderEntry ?? { options: { id: 'dsh-adb-easycast' }, fiber: ctxFiber }] },
      inject: (deps, callback) => {
        injectCalls.push([...deps])
        if (deps.includes('settings')) {
          callback({ settings: { configure: (value, owner) => { settingsConfigure = { value, owner }; settingsPages.push(value) } }, effect: (callback) => { settingsCleanup = callback(); return settingsCleanup } })
          return
        }
        callback({ skills, effect: (callback) => { skillCleanup = callback(); return skillCleanup } })
      },
      webServer: { register: ({ kind, path, handler }) => { if (registered.has(path)) throw new Error(`duplicate exact route: ${path}`); registered.set(path, { kind, handler }); return () => { disposed.push(path); registered.delete(path) } } }
    }
    loaded.apply(ctx, config)
    const tick = () => { for (const entry of intervals) if (entry.ms === 1000) entry.fn() }
    return { loaded, configShape: () => configShape, registered, disposed, injectCalls, warnings, providerCalls, getSettings: getSettingsFromAndroid, getProvider: () => provider, settingsPages, tick, intervals, cleanup: () => cleanup?.(), cleanupSkill: () => skillCleanup?.(), cleanupSettings: () => settingsCleanup?.() }
  }

  const enabled = runHost({})
  assert.deepEqual(enabled.warnings, [])
  const shape = enabled.configShape()
  assert.deepEqual(Object.keys(shape), ['adbPath', 'mode', 'maxSize', 'maxFps', 'videoBitRate', 'audio', 'iosWirelessHost', 'screencapIntervalMs', 'serverJar', 'autoOpenScreenOnAction'])
  assert.equal(shape.adbPath.defaultValue, '')
  assert.equal(shape.mode.defaultValue, 'auto')
  assert.equal(shape.maxSize.defaultValue, 1280)
  assert.equal(shape.maxFps.defaultValue, 60)
  assert.equal(shape.videoBitRate.defaultValue, 8_000_000)
  assert.equal(shape.audio.defaultValue, true)
  assert.equal(shape.iosWirelessHost.defaultValue, '')
  assert.equal(shape.screencapIntervalMs.defaultValue, 260)
  assert.equal(shape.serverJar.defaultValue, '')
  assert.equal(shape.autoOpenScreenOnAction.defaultValue, false)
  assert.equal(enabled.loaded.normalizeMaxSize(0), 0)
  assert.equal(enabled.loaded.normalizeMaxSize(720), 720)
  assert.equal(enabled.loaded.normalizeMaxSize(1080), 1080)
  assert.equal(enabled.loaded.normalizeMaxSize(1600), 1600)
  assert.equal(enabled.loaded.normalizeMaxSize(100), 240)
  assert.equal(enabled.loaded.normalizeMaxSize(5000), 2048)
  assert.equal(enabled.loaded.normalizeMaxSize(undefined), undefined)
  const settings = enabled.getSettings()
  assert.equal(settings.adbPath, '')
  assert.equal(settings.mode, 'auto')
  assert.equal(settings.maxSize, 1280)
  assert.equal(settings.maxFps, 60)
  assert.equal(settings.videoBitRate, 8_000_000)
  assert.equal(settings.audio, true)
  assert.equal(settings.screencapIntervalMs, 260)
  assert.equal(settings.serverJar, '')
  assert.equal(settings.iosWirelessHost, '')
  assert.equal(settings.autoOpenScreenOnAction, false)
  assert.deepEqual(enabled.providerCalls, { android: 1, ios: 1 })
  for (const path of canonicalPaths) assert.ok(enabled.registered.has(path), `缺少规范路由 ${path}`)
  for (const path of legacyPaths) assert.ok(enabled.registered.has(path), `缺少兼容路由 ${path}`)
  assert.equal(enabled.registered.size, canonicalPaths.length * 2)
  assert.ok(enabled.injectCalls.some((deps) => deps.length === 1 && deps[0] === 'skills'))
  assert.ok(enabled.injectCalls.some((deps) => deps.length === 1 && deps[0] === 'settings'))
  assert.equal(enabled.settingsPages.length, 1)
  assert.equal(enabled.settingsPages[0]?.auto, false, '自带设置页，关闭自动生成表单')

  // /history 与 /events：开关关闭时只读请求正常但不广播操作事件；开启后由事件日志驱动 operation-start 广播。
  const callRoute = async (host, method, rawUrl, body) => {
    const path = rawUrl.split('?')[0]
    const handler = host.registered.get(path)?.handler
    assert.equal(typeof handler, 'function', `缺少路由处理器 ${path}`)
    const listeners = {}
    let status = 0
    const response = {
      headersSent: false, writeHead(code) { status = code; this.headersSent = true },
      write(chunk) { this.body = (this.body ?? '') + chunk }, end(value) { this.body = (this.body ?? '') + (value ?? '') }, on(event, fn) { (listeners[event] ??= []).push(fn) }, once(event, fn) { (listeners[event] ??= []).push(fn) },
    }
    const request = { method, url: rawUrl, headers: { host: '127.0.0.1:51507', origin: 'http://127.0.0.1:51507' }, socket: { remoteAddress: '127.0.0.1' }, on(event, fn) { (listeners[event] ??= []).push(fn) }, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)) } }
    await handler(request, response)
    return { status, headers: response.headers, body: response.body, response }
  }
  // 预置历史文件（模拟 CLI 进程写入）：验证 /history 的筛选与搜索生效。
  const historyForTest = createHistoryStore({ filePath: join(testHome, 'tmp', 'easycast', 'history.json'), persist: true, now: () => 500 })
  historyForTest.record({ action: 'tap', title: '点击屏幕', device: { deviceId: 'android:A', platform: 'android', serial: 'A', model: 'Pixel 8' }, ok: true })
  historyForTest.record({ action: 'swipe', title: '滑动屏幕', device: { deviceId: 'android:B', platform: 'android', serial: 'B', model: 'Mi 14' }, ok: false, errorCode: 'DEVICE_OFFLINE' })
  historyForTest.record({ action: 'tap', title: '点击屏幕', device: { deviceId: 'android:B', platform: 'android', serial: 'B', model: 'Mi 14' }, ok: true })
  const allHistory = JSON.parse(await (async () => {
    const handler = enabled.registered.get('/dsh-adb-easycast/api/history').handler
    let payload = ''
    const res = { headersSent: false, writeHead() { this.headersSent = true }, end(value) { payload = value }, on() {} }
    await handler({ method: 'GET', url: '/dsh-adb-easycast/api/history', headers: { host: '127.0.0.1:51507', origin: 'http://127.0.0.1:51507' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, res)
    return payload
  })())
  assert.equal(allHistory.ok, true)
  assert.equal(allHistory.total, 3)
  const filteredHistory = JSON.parse(await (async () => {
    const handler = enabled.registered.get('/dsh-adb-easycast/api/history').handler
    let payload = ''
    const res = { headersSent: false, writeHead() { this.headersSent = true }, end(value) { payload = value }, on() {} }
    await handler({ method: 'GET', url: '/dsh-adb-easycast/api/history?device=android:B&action=tap&q=mi', headers: { host: '127.0.0.1:51507', origin: 'http://127.0.0.1:51507' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, res)
    return payload
  })())
  assert.equal(filteredHistory.total, 1, 'device+action+q 组合筛选命中 1 条')
  assert.equal(filteredHistory.records[0].device.deviceId, 'android:B')
  assert.equal(filteredHistory.records[0].action, 'tap')
  const failedHistory = JSON.parse(await (async () => {
    const handler = enabled.registered.get('/dsh-adb-easycast/api/history').handler
    let payload = ''
    const res = { headersSent: false, writeHead() { this.headersSent = true }, end(value) { payload = value }, on() {} }
    await handler({ method: 'GET', url: '/dsh-adb-easycast/api/history?ok=false', headers: { host: '127.0.0.1:51507', origin: 'http://127.0.0.1:51507' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, res)
    return payload
  })())
  assert.equal(failedHistory.total, 1)
  assert.equal(failedHistory.records[0].errorCode, 'DEVICE_OFFLINE')
  // 事件日志位于 testHome/tmp/easycast/events.jsonl；用与运行时相同的 createEventLog 写入新操作。
  const eventLog = createEventLog(eventsPathFor(join(testHome, 'tmp', 'easycast', 'history.json')))

  // 开关关闭：SSE 连接收到 ready(关闭)，新操作事件写入后轮询不广播 operation-start。
  enabled.tick()
  const sseClosed = await callRoute(enabled, 'GET', '/dsh-adb-easycast/api/events')
  assert.equal(sseClosed.status, 200)
  assert.match(String(sseClosed.response.body), /"type":"ready"/)
  assert.match(String(sseClosed.response.body), /"autoOpenScreenOnAction":false/)
  eventLog.emit({ type: 'operation-start', action: 'swipe', title: '滑动屏幕', device: { deviceId: 'android:A', platform: 'android', serial: 'A' }, time: 2 })
  enabled.tick()
  assert.equal(String(sseClosed.response.body).includes('"action":"swipe"'), false, '开关关闭时不广播操作事件')

  // 开启开关的新宿主实例：写入事件日志后轮询会把 operation-start 广播给订阅的 SSE 连接。
  const autoHost = runHost({ autoOpenScreenOnAction: true })
  const sseOpen = await callRoute(autoHost, 'GET', '/dsh-adb-easycast/api/events')
  assert.match(String(sseOpen.response.body), /"autoOpenScreenOnAction":true/)
  autoHost.tick()
  eventLog.emit({ type: 'operation-start', action: 'tap', title: '点击屏幕', device: { deviceId: 'android:A', platform: 'android', serial: 'A' }, time: 3 })
  autoHost.tick()
  assert.match(String(sseOpen.response.body), /"type":"operation-start"/, '开启后广播新操作事件')
  assert.match(String(sseOpen.response.body), /"action":"tap"/)
  autoHost.cleanupSkill()
  autoHost.cleanup()
  await flush()
  assert.equal(autoHost.warnings.some((line) => line.includes('残留')), false)
  const provider = enabled.getProvider()
  assert.ok(provider, '应注册 skill provider')
  const candidates = await provider.list({})
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].name, 'easycast-phone')
  const loaded = await provider.get(candidates[0], {})
  assert.match(loaded.content, /操作手机/)
  assert.equal(loaded.resourceBase.kind, 'directory')
  enabled.cleanupSkill()
  assert.equal(enabled.getProvider(), null)
  enabled.cleanup()
  await flush()
  assert.equal(enabled.registered.size, 0)
  assert.deepEqual(enabled.disposed.sort(), [...canonicalPaths, ...legacyPaths].sort())

  const getter = runHost({ mode: { get: () => 'screencap' }, maxSize: { get: () => 0 } })
  assert.deepEqual(getter.warnings, [])
  const getterSettings = getter.getSettings()
  assert.equal(getterSettings.mode, 'screencap')
  assert.equal(getterSettings.maxSize, 0)
  getter.cleanupSkill()
  getter.cleanup()
  await flush()
})
