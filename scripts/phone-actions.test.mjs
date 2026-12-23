// 手机动作层离线验证：fake hub / android / ios / adb，不依赖真机或 iPhone 运行时。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createPhoneActions } from '../lib/phone/actions.js'
import { createScrcpyController } from '../lib/providers/android/control.js'
import { createAndroidDeviceTools, countScrcpyTextChunks, encodeAdbInputText, parseAdbDevicesList, parseDisplays, parseForegroundApp, parseInputRotation, parseLocked, parseWakefulness, parseWindowRotation, parseWmSize, validatePng } from '../lib/providers/android/device-tools.js'
import { firstUnmappableIosChar, iosPointToHid, iosScreen, iosSwipeSteps } from '../lib/providers/ios/device-tools.js'
import { ToolError } from '../lib/providers/device-errors.js'

let passed = 0
let failed = 0
const temps = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok - ${name}`)
    console.error(error?.stack || error)
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const okResult = (stdout = '', extra = {}) => ({ ok: true, code: 0, stdout, stderr: '', ...extra })
const failResult = (code, stderr = '', extra = {}) => ({ ok: false, code, stdout: '', stderr, ...extra })

function makePng(width = 320, height = 240) {
  const buffer = Buffer.alloc(40)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  buffer[24] = 8
  buffer[25] = 6
  return buffer
}

function windowFixture({ rotation = 0, keyguard = false, focusLine = 'mCurrentFocus=Window{cb9b38b u0 com.miui.home/com.miui.home.launcher.Launcher}', includeFocus = true } = {}) {
  const r = Math.round(rotation / 90) % 4
  const naturalW = 1080
  const naturalH = 2400
  const w = r % 2 === 1 ? naturalH : naturalW
  const h = r % 2 === 1 ? naturalW : naturalH
  return [
    'WINDOW MANAGER DISPLAY CONTENTS',
    'Display: mDisplayId=296',
    'mCurrentFocus=null',
    'DisplayFrames w=1600 h=992 r=0',
    'mShowingDream=false mDreamingLockscreen=false',
    'isKeyguardShowing=false',
    `mRotation=0 mDeferredRotationPauseCount=0`,
    'mImeWindow=null  Display: mDisplayId=0 (organized)',
    ...(includeFocus ? [focusLine] : []),
    'mFocusedApp=ActivityRecord{54357279 u0 com.miui.home/.launcher.Launcher t2}',
    `DisplayFrames w=${w} h=${h} r=${r}`,
    'DisplayPolicy',
    `mShowingDream=false mDreamingLockscreen=${keyguard}`,
    `isKeyguardShowing=${keyguard}`,
    'DisplayRotation',
    `mRotation=${r} mDeferredRotationPauseCount=0`
  ].join('\n')
}

function displayFixture({ builtIn = true, virtual = true } = {}) {
  const lines = []
  if (builtIn) {
    lines.push('DisplayDeviceInfo{"内置屏幕": uniqueId="local:123", 1080 x 2400, modeId 2, supportedModes [{id=1, width=1080, height=2400}], rotation 0, type INTERNAL, state ON, displayShape DisplayShape{type=2}}')
    lines.push('mCurrentOrientation=0')
  }
  if (virtual) {
    lines.push('DisplayDeviceInfo{"carlink-phone-display": uniqueId="virtual:easycast,294", 1600 x 992, modeId 300, supportedModes [{id=300, width=1600, height=992}], rotation 0, type VIRTUAL, state ON, owner easycast.shy.top (uid 10389)}')
  }
  lines.push('DisplayInfo{"内置屏幕", displayId 0, displayGroupId 0, real 1080 x 2400, rotation 0, state ON, type INTERNAL, uniqueId "local:123", density 440 (413 x 413) dpi}')
  lines.push('DisplayInfo{"carlink-phone-display", displayId 294, displayGroupId 0, real 1600 x 992, rotation 0, state ON, type VIRTUAL, uniqueId "virtual:easycast,294"}')
  return lines.join('\n')
}

function makeFakeAdb({ onRun = null, onExec = null } = {}) {
  const png = makePng(320, 240)
  const adb = {
    binary: 'fake-adb',
    calls: [],
    execCalls: [],
    png,
    state: {
      rotation: 0,
      awake: true,
      keyguard: false,
      wmSize: 'Physical size: 1080x2400\n'
    },
    async run(args, opts = {}) {
      adb.calls.push({ args: [...args], opts })
      if (onRun) {
        const custom = await onRun(args, opts, adb)
        if (custom !== undefined) return custom
      }
      if (args[0] === 'version') return okResult('Android Debug Bridge version 1.0.41')
      if (args[0] === '-s' && args[2] === 'shell') {
        const command = args[3]
        if (command === 'wm size') return okResult(adb.state.wmSize)
        if (command === 'dumpsys window displays') {
          if (adb.state.windowOverride !== undefined) return adb.state.windowOverride
          return okResult(windowFixture({ rotation: adb.state.rotation, keyguard: adb.state.keyguard, ...(adb.state.focusOptions ?? {}) }))
        }
        if (command === 'dumpsys window policy') {
          return okResult(`isKeyguardShowing=${Boolean(adb.state.keyguard)}\nmDreamingLockscreen=${Boolean(adb.state.keyguard)}\n`)
        }
        if (command === 'dumpsys power') {
          if (adb.state.powerOverride !== undefined) return adb.state.powerOverride
          return okResult(`  mWakefulness=${adb.state.awake ? 'Awake' : 'Asleep'}\n  mWakefulnessChanging=false\n`)
        }
        if (command === 'dumpsys display') {
          if (adb.state.displayOverride !== undefined) return adb.state.displayOverride
          return okResult(displayFixture())
        }
        if (command === 'dumpsys input') {
          return okResult(`Viewport INTERNAL: displayId=0, uniqueId=local:123, orientation=${Math.round(adb.state.rotation / 90)}, logicalFrame=[0, 0, 1080, 2400]\n`)
        }
        if (command === 'input keyevent 224') {
          adb.state.keyevent224 = (adb.state.keyevent224 ?? 0) + 1
          if (!adb.state.ignoreWake) adb.state.awake = true
          return okResult()
        }
        if (command === 'input keyevent 223') {
          adb.state.keyevent223 = (adb.state.keyevent223 ?? 0) + 1
          if (!adb.state.ignoreSleep) adb.state.awake = false
          return okResult()
        }
        if (command === 'wm dismiss-keyguard') {
          adb.state.dismissCalls = (adb.state.dismissCalls ?? 0) + 1
          if (adb.state.keyguardDismissible) adb.state.keyguard = false
          return okResult()
        }
        if (command.startsWith('input ') || command.startsWith('cmd statusbar ') || command.startsWith('rm -f ')) return okResult()
      }
      if (args[0] === '-s' && args[2] === 'install') return okResult('Performing Streamed Install\nSuccess\n')
      if (args[0] === '-s' && args[2] === 'uninstall') return okResult('Success\n')
      if (args[0] === '-s' && args[2] === 'push') return okResult('1 file pushed.\n')
      return okResult()
    },
    async execOut(serial, args, timeout) {
      const record = { serial, args: [...args], timeout }
      adb.execCalls.push(record)
      if (onExec) {
        const custom = await onExec(record, adb)
        if (custom !== undefined) return custom
      }
      return { ok: true, data: adb.png, stderr: '' }
    }
  }
  return adb
}

function androidEntry(serial, { state = 'running', mode = 'scrcpy', id = `android:${serial}`, controls = null, info = {}, handleControl = null, target = null } = {}) {
  const list = controls ?? []
  const liveTarget = target ?? {
    mode,
    deviceName: 'Fake Android',
    controls: list,
    async handleControl(message) {
      list.push(message)
      if (handleControl) return handleControl(message, liveTarget)
      return true
    }
  }
  return {
    id,
    platform: 'android',
    serial,
    state,
    target: state === 'running' || state === 'connecting' ? liveTarget : null,
    info: {
      state,
      platform: 'android',
      mode,
      serial,
      deviceId: id,
      deviceName: 'Fake Android',
      screen: { width: 1080, height: 1920 },
      audio: false,
      ...info
    }
  }
}

function iosEntry(serial, { state = 'running', rotation = 0, screen = { width: 390, height: 844 }, mode = 'coredevice', id = `ios:${serial}`, controls = null, swipeResult = true, handleControl = null, swipeBehavior = null, info = {} } = {}) {
  const controlList = controls ?? []
  const swipes = []
  const liveTarget = {
    mode,
    deviceName: 'Test iPhone',
    baseScreen: screen,
    rotation,
    controls: controlList,
    swipes,
    async handleControl(message) {
      controlList.push(message)
      if (handleControl) return handleControl(message, liveTarget)
      return true
    },
    async $swipeHid(x1, y1, x2, y2, opts = {}) {
      const record = { x1, y1, x2, y2, opts }
      swipes.push(record)
      if (swipeBehavior) return swipeBehavior(record, liveTarget)
      return swipeResult
    }
  }
  return {
    id,
    platform: 'ios',
    serial,
    state,
    target: state === 'running' || state === 'connecting' ? liveTarget : null,
    info: {
      state,
      platform: 'ios',
      mode,
      serial,
      deviceId: id,
      deviceName: 'Test iPhone',
      screen: { width: screen.width, height: screen.height },
      rotation,
      audio: false,
      ...info
    }
  }
}

function makeFakeHub({ entries = [], activeId = null, connectBehavior = null, dispatchImpl = null } = {}) {
  const hub = {
    entries: new Map(entries.map((entry) => [entry.id, entry])),
    activeId,
    connectCalls: [],
    activateCalls: [],
    dispatchCalls: [],
    async connect(params) {
      hub.connectCalls.push({ ...params })
      if (connectBehavior) return connectBehavior(params, hub)
      const serial = params.serial
      const id = `${params.platform}:${serial}`
      const existing = hub.entries.get(id)
      if (existing && existing.state === 'running') return { ...existing.info, deviceId: id }
      const mode = params.platform === 'ios' ? 'coredevice' : (params.mode === 'screencap' ? 'screencap' : 'scrcpy')
      const entry = params.platform === 'ios'
        ? iosEntry(serial, { mode })
        : androidEntry(serial, { mode })
      entry.info.mode = mode
      hub.entries.set(id, entry)
      // activate:false 的默认行为：不触碰 activeId。
      return { ...entry.info, deviceId: id }
    },
    activate(id) {
      hub.activateCalls.push(id)
      const entry = hub.entries.get(id)
      if (!entry) { const error = new Error('设备没有进行中的会话'); error.status = 404; throw error }
      if (entry.state !== 'running' && entry.state !== 'connecting') { const error = new Error('设备当前不可操作'); error.status = 409; throw error }
      hub.activeId = id
      return { ...entry.info, deviceId: id }
    },
    async dispatch(id, message) {
      hub.dispatchCalls.push({ id, message })
      if (dispatchImpl) return dispatchImpl(id, message, hub)
      const entry = hub.entries.get(id)
      if (!entry) { const error = new Error('设备没有进行中的会话'); error.status = 404; throw error }
      if (entry.state !== 'running' || !entry.target) { const error = new Error('设备当前不可操作'); error.status = 409; throw error }
      return Boolean(await entry.target.handleControl(message))
    }
  }
  return hub
}

async function setup(options = {}) {
  const temp = options.temp ?? await mkdtemp(join(tmpdir(), 'easycast-phone-test-'))
  if (!options.temp) temps.push(temp)
  const androidDevices = options.androidDevices ?? [{ serial: 'A1', state: 'device', model: 'Pixel 9', platform: 'android', connection: 'usb' }]
  const iosDevices = options.iosDevices ?? []
  const adb = options.adb ?? makeFakeAdb({ onRun: options.onRun, onExec: options.onExec })
  const preparing = { current: Boolean(options.preparing) }
  const android = {
    deviceTools: createAndroidDeviceTools({ getAdb: () => adb, getPreparing: () => preparing.current }),
    status: async () => options.androidStatus ?? { ok: true, error: '', preparing: preparing.current, devices: androidDevices.map((item) => ({ ...item })) }
  }
  const ios = {
    status: async () => options.iosStatus ?? { ok: true, error: '', preparing: false, devices: iosDevices.map((item) => ({ ...item })) }
  }
  const hub = options.hub ?? makeFakeHub({
    entries: options.entries ?? [],
    activeId: options.activeId ?? null,
    connectBehavior: options.connectBehavior ?? null,
    dispatchImpl: options.dispatchImpl ?? null
  })
  const settings = {
    mode: 'auto',
    allowedPaths: [],
    outputDir: join(temp, 'out'),
    ...(options.settings ?? {})
  }
  const env = options.env ?? {}
  const registry = createPhoneActions({ hub, android, ios, getSettings: () => settings, env, onEvent: options.onEvent ?? null })
  return { registry, hub, android, ios, adb, settings, env, temp, preparing }
}

async function callTool(registry, shortName, args, { expectError = false } = {}) {
  const name = shortName.replace(/_/g, '-')
  const result = await registry.call(name, args)
  assert.equal(typeof result?.ok, 'boolean', '动作结果 ok 应为布尔')
  assert.equal(result.action, name)
  assert.equal(result.ok, !expectError, expectError ? `预期失败(${name})，实际成功：${JSON.stringify(result).slice(0, 300)}` : `预期成功(${name})，实际失败：${JSON.stringify(result).slice(0, 500)}`)
  return { result, envelope: result }
}

const expectErrorCode = async (registry, name, args, code) => {
  const { envelope } = await callTool(registry, name, args, { expectError: true })
  assert.equal(envelope.error.code, code, JSON.stringify(envelope.error))
  return envelope.error
}

// ---------------------------------------------------------------------------
// 工具清单与 schema 契约
// ---------------------------------------------------------------------------

await test('工具发现：冻结的 18 个工具名、标题/描述/schema 与 additionalProperties:false', async () => {
  const { registry } = await setup()
  assert.equal(registry.actions.length, 18)
  const expected = ['list-devices', 'select-device', 'get-device-state', 'tap', 'long-press', 'swipe', 'screenshot', 'press-key', 'screen-on', 'screen-off', 'unlock', 'record-screen', 'install-app', 'uninstall-app', 'notification-panel', 'input-text', 'push-file', 'pull-file']
  assert.deepEqual(registry.actions.map((tool) => tool.name), expected)
  for (const tool of registry.actions) {
    assert.equal(typeof tool.title, 'string')
    assert.ok(tool.title.length > 0)
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20)
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.ok(Object.keys(tool.inputSchema.properties).length > 0 || tool.name === 'list-devices')
  }
  const byName = Object.fromEntries(registry.actions.map((tool) => [tool.name, tool.inputSchema]))
  assert.deepEqual(byName['list-devices'], { type: 'object', properties: {}, additionalProperties: false })
  assert.deepEqual(byName.tap.required, ['x', 'y'])
  assert.equal(byName.tap.properties.x.maximum, 65535)
  assert.equal(byName['long-press'].properties.durationMs.default, 800)
  assert.equal(byName.swipe.required.join(','), 'fromX,fromY,toX,toY')
  assert.equal(byName.swipe.properties.durationMs.minimum, 50)
  assert.equal(byName['press-key'].properties.key.enum.join(','), 'back,home,recents,volume_up,volume_down,volume_mute')
  assert.equal(byName['record-screen'].properties.durationSec.maximum, 180)
  assert.equal(byName['record-screen'].properties.bitRate.minimum, 1000000)
  assert.equal(byName['uninstall-app'].properties.packageName.pattern, '^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$')
  assert.equal(byName['push-file'].properties.remotePath.pattern, '^/[^\\u0000\\r\\n]*$')
  assert.equal(byName['notification-panel'].properties.panel.default, 'notifications')
  assert.equal(byName['pull-file'].required.join(','), 'remotePath')
})

await test('参数校验：未知字段、类型/整数/枚举/范围/空必填均返回 INVALID_PARAMS', async () => {
  const { registry, adb } = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  for (const [name, args] of [
    ['tap', { x: '12', y: 2 }],
    ['tap', { x: 1.5, y: 2 }],
    ['tap', { x: 1, y: 2, extra: true }],
    ['tap', { x: 1 }],
    ['tap', { x: -1, y: 2 }],
    ['tap', { x: 65536, y: 2 }],
    ['long_press', { x: 1, y: 2, durationMs: 499 }],
    ['long_press', { x: 1, y: 2, durationMs: 10001 }],
    ['long_press', { x: 1, y: 2, durationMs: 800.5 }],
    ['swipe', { fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 49 }],
    ['swipe', { fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 10001 }],
    ['press_key', { key: 'power' }],
    ['notification_panel', { panel: 'settings' }],
    ['notification_panel', { action: 'toggle' }],
    ['record_screen', { durationSec: 0 }],
    ['record_screen', { durationSec: 181 }],
    ['record_screen', { bitRate: 999999 }],
    ['input_text', { text: '' }],
    ['input_text', { text: 'x'.repeat(4097) }],
    ['select_device', {}],
    ['tap', { device: '', x: 1, y: 2 }],
    ['install_app', { apkPath: '' }],
    ['uninstall_app', { packageName: 'invalid' }],
    ['push_file', { localPath: 'C:\\a', remotePath: 'sdcard/a' }],
    ['pull_file', { remotePath: 'relative' }],
    ['pull_file', { remotePath: '/a/../b' }],
    ['pull_file', { remotePath: '/a/b/' }],
    ['pull_file', { remotePath: '/a\tb' }],
    ['list_devices', { device: 'x' }]
  ]) {
    await expectErrorCode(registry, name, args, 'INVALID_PARAMS')
  }
  // 未知工具不抛异常；非对象参数也是可读失败。
  const unknown = await registry.call('nope', {})
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'INVALID_PARAMS')
  const bad = await registry.call('tap', [])
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'INVALID_PARAMS')
  assert.equal(adb.calls.length, 0, '校验失败时不得触碰 adb')
})

// ---------------------------------------------------------------------------
// list_devices 与设备路由
// ---------------------------------------------------------------------------

await test('list_devices：合并/排序/去重、mDNS 修正为 wifi、默认设备、会话摘要，不建会话', async () => {
  const iosDevice = { serial: 'UDID1', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb', online: undefined }
  const entries = [
    androidEntry('A1', { info: { mode: 'scrcpy', deviceName: 'Pixel', audio: true } }),
    iosEntry('UDID1')
  ]
  const { registry, hub } = await setup({
    entries,
    activeId: 'android:A1',
    androidDevices: [
      { serial: 'adb-abc._adb-tls-connect._tcp', state: 'device', model: 'Wireless', platform: 'android', connection: 'usb' },
      { serial: 'A1', state: 'device', model: 'Pixel 9', platform: 'android', connection: 'usb' },
      { serial: 'A1', state: 'device', model: '重复', platform: 'android', connection: 'usb' }
    ],
    iosDevices: [iosDevice, { serial: 'UDID2', state: 'device', model: 'iPhone', platform: 'ios', connection: 'wifi', online: false }, { serial: 'UDID3', state: 'unauthorized', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  const { envelope } = await callTool(registry, 'list_devices', {})
  const { data } = envelope
  assert.equal(data.defaultDeviceId, 'android:A1')
  assert.deepEqual(data.providers.android, { ok: true, error: '', preparing: false })
  assert.deepEqual(data.providers.ios, { ok: true, error: '', preparing: false })
  assert.deepEqual(data.devices.map((device) => device.deviceId), ['android:A1', 'android:adb-abc._adb-tls-connect._tcp', 'ios:UDID1', 'ios:UDID2', 'ios:UDID3'])
  const wifi = data.devices.find((device) => device.serial.includes('_adb-tls-connect._tcp'))
  assert.equal(wifi.connection, 'wifi', '动作层应修正 mDNS 无线串的连接类型')
  const first = data.devices.find((device) => device.deviceId === 'android:A1')
  assert.deepEqual(Object.keys(first).sort(), ['available', 'connection', 'deviceId', 'model', 'platform', 'serial', 'session', 'state'].sort())
  assert.equal(first.session.state, 'running')
  assert.equal(first.session.mode, 'scrcpy')
  assert.equal(first.session.deviceName, 'Pixel')
  assert.equal(first.session.audio, true)
  assert.deepEqual(first.session.screen, { width: 1080, height: 1920 })
  const off = data.devices.find((device) => device.deviceId === 'ios:UDID2')
  assert.equal(off.available, false, 'iOS online=false 不可用')
  const unauth = data.devices.find((device) => device.deviceId === 'ios:UDID3')
  assert.equal(unauth.available, false)
  assert.equal(unauth.session, null)
  assert.equal(hub.connectCalls.length, 0)
  assert.equal(hub.activateCalls.length, 0)
  assert.equal(envelope.warnings, undefined)
})

await test('list_devices：单个 provider 失败保持 ok:true + warnings；两个都失败仍返回结构', async () => {
  const { registry } = await setup({
    androidStatus: { ok: false, error: 'adb 不可执行', preparing: true, devices: [] },
    iosStatus: { ok: true, error: '', preparing: false, devices: [{ serial: 'UDID1', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }] }
  })
  const { envelope } = await callTool(registry, 'list_devices', {})
  assert.equal(envelope.data.devices.length, 1)
  assert.deepEqual(envelope.data.providers.android, { ok: false, error: 'adb 不可执行', preparing: true })
  assert.deepEqual(envelope.warnings.map((item) => item.code), ['ANDROID_UNAVAILABLE'])
  assert.match(envelope.warnings[0].message, /ADB 正在准备/)

  const both = await setup({
    androidStatus: { ok: false, error: 'adb version 失败', preparing: false, devices: [] },
    iosStatus: { ok: false, error: '未检测到 Apple Mobile Device Service', preparing: false, devices: [] }
  })
  const second = await callTool(both.registry, 'list_devices', {})
  assert.equal(second.envelope.data.devices.length, 0)
  assert.equal(second.envelope.data.defaultDeviceId, null)
  assert.deepEqual(second.envelope.data.providers.ios, { ok: false, error: '未检测到 Apple Mobile Device Service', preparing: false })
  assert.deepEqual(second.envelope.warnings.map((item) => item.code), ['ANDROID_UNAVAILABLE', 'IOS_UNAVAILABLE'])

  const thrown = await setup({
    androidStatus: undefined,
    iosStatus: undefined
  })
  thrown.android.status = async () => { throw new Error('boom android') }
  thrown.ios.status = async () => { throw new Error('boom ios') }
  const third = await callTool(thrown.registry, 'list_devices', {})
  assert.equal(third.result.ok, true)
  assert.match(third.envelope.providers?.android?.error ?? third.envelope.data.providers.android.error, /状态读取异常/)
  assert.deepEqual(third.envelope.warnings.map((item) => item.code), ['ANDROID_UNAVAILABLE', 'IOS_UNAVAILABLE'])
})

await test('list_devices：含空格的 mDNS 无线 serial 由 动作层健壮恢复，不改变旧 provider.status 输出', async () => {
  const rawList = [
    'List of devices attached',
    '9429a549               device product:fuxi model:2211133C device:fuxi transport_id:7',
    'adb-AVXB6R5C16003206-ujROfe (2)._adb-tls-connect._tcp device product:AAP-AN00 model:AAP_AN00 device:HNAAP transport_id:166',
    'offline1               offline',
    'unauth1                unauthorized usb:1-2',
    'noperm1                no permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]',
    '* daemon not running; starting now',
    ''
  ].join('\r\n')
  const parsed = parseAdbDevicesList(rawList)
  assert.deepEqual(parsed, [
    { serial: '9429a549', state: 'device', model: '2211133C', platform: 'android', connection: 'usb' },
    { serial: 'adb-AVXB6R5C16003206-ujROfe (2)._adb-tls-connect._tcp', state: 'device', model: 'AAP_AN00', platform: 'android', connection: 'wifi' },
    { serial: 'offline1', state: 'offline', model: '', platform: 'android', connection: 'usb' },
    { serial: 'unauth1', state: 'unauthorized', model: '', platform: 'android', connection: 'usb' },
    { serial: 'noperm1', state: 'no permissions', model: '', platform: 'android', connection: 'usb' }
  ])
  const malformed = [{ serial: 'adb-AVXB6R5C16003206-ujROfe', state: '(2)._adb-tls-connect._tcp', model: 'AAP_AN00', platform: 'android', connection: 'usb' }]
  const ctx = await setup({
    androidStatus: { ok: true, error: '', preparing: false, devices: malformed },
    iosDevices: [],
    onRun: (args) => args[0] === 'devices' ? okResult(rawList) : undefined
  })
  // provider.status 的旧输出保持原样。
  assert.deepEqual((await ctx.android.status()).devices, malformed)
  const { envelope } = await callTool(ctx.registry, 'list_devices', {})
  const wifi = envelope.data.devices.find((device) => device.serial === 'adb-AVXB6R5C16003206-ujROfe (2)._adb-tls-connect._tcp')
  assert.ok(wifi, '完整含空格 mDNS serial 应被发现')
  assert.equal(wifi.connection, 'wifi')
  assert.equal(wifi.available, true)
  assert.equal(wifi.model, 'AAP_AN00')
  assert.ok(!envelope.data.devices.some((device) => device.serial === 'adb-AVXB6R5C16003206-ujROfe'))
  assert.equal(envelope.data.devices.length, 5)
})

await test('默认路由：activeId running 优先；显式 deviceId/裸 serial 不改 activeId；无默认时唯一 running/在线设备可用', async () => {
  const ctx = await setup({
    entries: [
      androidEntry('A1'),
      androidEntry('192.168.1.5:5555'),
      androidEntry('A2')
    ],
    activeId: 'android:A1',
    androidDevices: [
      { serial: '192.168.1.5:5555', state: 'device', model: 'Wifi', platform: 'android', connection: 'wifi' },
      { serial: 'A1', state: 'device', model: 'USB', platform: 'android', connection: 'usb' },
      { serial: 'A2', state: 'device', model: 'Other', platform: 'android', connection: 'usb' }
    ]
  })
  const { registry, hub, adb } = ctx
  let { envelope } = await callTool(registry, 'tap', { x: 11, y: 22 })
  assert.equal(envelope.device.deviceId, 'android:A1')
  assert.equal(adb.calls.filter((c) => c.args[2] === 'shell' && c.args[3].startsWith('input tap')).at(-1).args.join(' '), '-s A1 shell input tap 11 22')

  // 显式带平台前缀 + 无线端口保留：不改 activeId、不触发 hub.activate/connect。
  envelope = (await callTool(registry, 'tap', { device: 'android:192.168.1.5:5555', x: 1, y: 2 })).envelope
  assert.equal(envelope.device.deviceId, 'android:192.168.1.5:5555')
  assert.equal(envelope.device.connection, 'wifi')
  assert.equal(hub.activeId, 'android:A1')
  assert.equal(hub.activateCalls.length, 0)
  assert.equal(adb.calls.at(-1).args.join(' '), '-s 192.168.1.5:5555 shell input tap 1 2')

  // 裸 serial 精确匹配 Android 无线串。
  envelope = (await callTool(registry, 'tap', { device: '192.168.1.5:5555', x: 3, y: 4 })).envelope
  assert.equal(envelope.device.deviceId, 'android:192.168.1.5:5555')
  assert.equal(hub.activeId, 'android:A1')
  assert.equal(adb.calls.at(-1).args.join(' '), '-s 192.168.1.5:5555 shell input tap 3 4')

  // 显式 Android 入口精确 deviceId。
  envelope = (await callTool(registry, 'tap', { device: 'android:A2', x: 5, y: 6 })).envelope
  assert.equal(envelope.device.deviceId, 'android:A2')
  assert.equal(hub.activeId, 'android:A1')

  // 无 active、唯一 running 会话（即使在线设备有多台也先选 running）。
  const one = await setup({ entries: [androidEntry('A1')], activeId: null, androidDevices: [{ serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' }, { serial: 'B2', state: 'device', model: 'Q', platform: 'android', connection: 'usb' }] })
  envelope = (await callTool(one.registry, 'tap', { x: 9, y: 8 })).envelope
  assert.equal(envelope.device.deviceId, 'android:A1')
  assert.equal(one.hub.connectCalls.length, 0)

  // 无 running、唯一在线可用设备 -> 自动选择，不建立任何会话。
  const disc = await setup({ androidDevices: [{ serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' }] })
  envelope = (await callTool(disc.registry, 'tap', { x: 7, y: 6 })).envelope
  assert.equal(envelope.device.deviceId, 'android:A1')
  assert.equal(disc.hub.connectCalls.length, 0)
  assert.equal(disc.hub.activateCalls.length, 0)
})

await test('默认路由错误：多候选 DEVICE_AMBIGUOUS、同 serial 跨平台歧义、离线 DEVICE_OFFLINE、未知/无设备 DEVICE_NOT_FOUND、AMD 不可用', async () => {
  const multi = await setup({
    androidDevices: [
      { serial: 'A1', state: 'device', model: 'P1', platform: 'android', connection: 'usb' },
      { serial: 'A2', state: 'device', model: 'P2', platform: 'android', connection: 'usb' }
    ],
    iosDevices: [{ serial: 'UDID', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  let error = await expectErrorCode(multi.registry, 'tap', { x: 1, y: 1 }, 'DEVICE_AMBIGUOUS')
  assert.equal(error.retryable, false)
  assert.equal(error.details.candidates.length, 3)
  for (const item of error.details.candidates) assert.deepEqual(Object.keys(item).sort(), ['available', 'deviceId', 'model', 'platform', 'serial'].sort())
  assert.match(error.message, /device/)
  assert.match(error.message, /select-device/)
  assert.equal(multi.hub.activeId, null)
  assert.equal(multi.adb.calls.length, 0)

  const same = await setup({
    androidDevices: [{ serial: 'SAME', state: 'device', model: 'P', platform: 'android', connection: 'usb' }],
    iosDevices: [{ serial: 'SAME', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  error = await expectErrorCode(same.registry, 'tap', { device: 'SAME', x: 1, y: 1 }, 'DEVICE_AMBIGUOUS')
  assert.deepEqual(error.details.candidates.map((item) => item.platform).sort(), ['android', 'ios'])
  // 带前缀即可消歧（iOS 需要会话；这里只验证解析不报歧义：把它当 iOS 无会话 → 自动连接执行 tap）。
  const iosCtx = await setup({
    androidDevices: [{ serial: 'SAME', state: 'device', model: 'P', platform: 'android', connection: 'usb' }],
    iosDevices: [{ serial: 'SAME', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  const { envelope } = await callTool(iosCtx.registry, 'tap', { device: 'ios:SAME', x: 10, y: 20 })
  assert.equal(envelope.device.platform, 'ios')
  assert.equal(iosCtx.hub.connectCalls.length, 1)
  assert.equal(iosCtx.hub.connectCalls[0].activate, false)
  assert.equal(iosCtx.hub.activeId, null)

  error = await expectErrorCode(multi.registry, 'tap', { device: 'no-such', x: 1, y: 1 }, 'DEVICE_NOT_FOUND')
  assert.equal(error.retryable, false)
  assert.equal(error.details.candidates.length, 3)
  error = await expectErrorCode(multi.registry, 'tap', { device: 'android:no-such', x: 1, y: 1 }, 'DEVICE_NOT_FOUND')
  assert.equal(error.retryable, false)

  const offline = await setup({
    androidDevices: [{ serial: 'A1', state: 'unauthorized', model: 'P', platform: 'android', connection: 'usb' }],
    iosDevices: [{ serial: 'UDIDW', state: 'device', model: 'iPhone', platform: 'ios', connection: 'wifi', online: false }]
  })
  error = await expectErrorCode(offline.registry, 'tap', { x: 1, y: 1 }, 'DEVICE_OFFLINE')
  assert.equal(error.retryable, true)
  assert.equal(error.details.candidates.length, 2)
  error = await expectErrorCode(offline.registry, 'tap', { device: 'ios:UDIDW', x: 1, y: 1 }, 'DEVICE_OFFLINE')
  assert.equal(error.retryable, true)
  assert.equal(error.details.state, 'device')
  assert.equal(error.details.device.available, false)
  assert.match(error.message, /online=false/)
  error = await expectErrorCode(offline.registry, 'tap', { device: 'UDIDW', x: 1, y: 1 }, 'DEVICE_OFFLINE')
  assert.equal(error.details.candidates[0].platform, 'ios')

  const none = await setup({ androidDevices: [], iosDevices: [] })
  error = await expectErrorCode(none.registry, 'tap', { x: 1, y: 1 }, 'DEVICE_NOT_FOUND')
  assert.equal(error.retryable, false)
  error = await expectErrorCode(none.registry, 'tap', { device: 'android:A1', x: 1, y: 1 }, 'DEVICE_NOT_FOUND')
  assert.equal(error.retryable, false)

  const noAdb = await setup({
    androidStatus: { ok: false, error: '未找到 adb 可执行文件', preparing: false, devices: [] },
    iosStatus: { ok: true, error: '', preparing: false, devices: [] }
  })
  error = await expectErrorCode(noAdb.registry, 'tap', { x: 1, y: 1 }, 'ADB_UNAVAILABLE')
  assert.equal(error.retryable, true)
  error = await expectErrorCode(noAdb.registry, 'tap', { device: 'android:A1', x: 1, y: 1 }, 'ADB_UNAVAILABLE')
  assert.equal(error.retryable, true)
  const preparing = await setup({
    preparing: true,
    androidDevices: [],
    androidStatus: { ok: true, error: '', preparing: true, devices: [] },
    iosDevices: []
  })
  error = await expectErrorCode(preparing.registry, 'tap', { x: 1, y: 1 }, 'ADB_UNAVAILABLE')
  assert.match(error.message, /ADB 正在准备/)
})

// ---------------------------------------------------------------------------
// Android adb 原语与工具
// ---------------------------------------------------------------------------

await test('Android tap/long_press/swipe：真实命令、默认时长、边界坐标、越界 details 与实时旋转', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  const { registry, hub, adb } = ctx
  const tapResult = await callTool(registry, 'tap', { x: 1079, y: 2399 })
  assert.deepEqual(tapResult.envelope.data, { x: 1079, y: 2399, performed: true })
  assert.equal(tapResult.envelope.device.deviceId, 'android:A1')
  assert.equal(adb.calls.filter((c) => c.args[3]?.startsWith('input tap')).at(-1).args[3], 'input tap 1079 2399')
  assert.equal(hub.activateCalls.length, 0)

  let error = await expectErrorCode(registry, 'tap', { device: 'A1', x: 1080, y: 0 }, 'INVALID_PARAMS')
  assert.deepEqual(error.details, { x: 1080, y: 0, screen: { width: 1080, height: 2400, rotation: 0 } })
  assert.equal(error.retryable, false)
  error = await expectErrorCode(registry, 'tap', { device: 'android:A1', x: 0, y: 2400 }, 'INVALID_PARAMS')
  assert.equal(error.details.y, 2400)
  assert.equal(adb.calls.filter((c) => c.args[3]?.startsWith('input tap')).length, 1)

  let res = await callTool(registry, 'long_press', { device: 'A1', x: 10, y: 20 })
  assert.deepEqual(res.envelope.data, { x: 10, y: 20, durationMs: 800, performed: true })
  assert.equal(adb.calls.filter((c) => c.args[3]?.startsWith('input swipe')).at(-1).args[3], 'input swipe 10 20 10 20 800')
  res = await callTool(registry, 'long_press', { device: 'A1', x: 10, y: 20, durationMs: 500 })
  assert.equal(adb.calls.at(-1).args[3], 'input swipe 10 20 10 20 500')
  res = await callTool(registry, 'long_press', { device: 'A1', x: 10, y: 20, durationMs: 10000 })
  assert.equal(adb.calls.at(-1).args[3], 'input swipe 10 20 10 20 10000')
  await expectErrorCode(registry, 'long_press', { device: 'A1', x: 1080, y: 20 }, 'INVALID_PARAMS')

  res = await callTool(registry, 'swipe', { device: 'A1', fromX: 10, fromY: 20, toX: 300, toY: 400 })
  assert.deepEqual(res.envelope.data, { fromX: 10, fromY: 20, toX: 300, toY: 400, durationMs: 300, performed: true })
  assert.equal(adb.calls.filter((c) => c.args[3]?.startsWith('input swipe')).at(-1).args[3], 'input swipe 10 20 300 400 300')
  res = await callTool(registry, 'swipe', { device: 'A1', fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: 50 })
  assert.equal(adb.calls.at(-1).args[3], 'input swipe 0 0 1 1 50')
  await callTool(registry, 'swipe', { device: 'A1', fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: 10000 })
  assert.equal(adb.calls.at(-1).args[3], 'input swipe 0 0 1 1 10000')
  error = await expectErrorCode(registry, 'swipe', { device: 'A1', fromX: 10, fromY: 20, toX: 300, toY: 2400 }, 'INVALID_PARAMS')
  assert.equal(error.details.x, 300)
  assert.equal(error.details.y, 2400)
  assert.deepEqual(error.details.screen, { width: 1080, height: 2400, rotation: 0 })
  assert.equal(error.details.fromX, 10)
  assert.equal(error.details.toY, 2400)
  error = await expectErrorCode(registry, 'swipe', { device: 'A1', fromX: 1080, fromY: 20, toX: 3, toY: 4 }, 'INVALID_PARAMS')
  assert.equal(error.details.x, 1080)

  // 方向 90°：wm 自然尺寸 1080x2400 → 当前方向逻辑尺寸 2400x1080；input 直接使用该方向坐标。
  adb.state.rotation = 90
  adb.state.wmSize = 'Physical size: 1080x2400\n'
  res = await callTool(registry, 'tap', { device: 'A1', x: 2399, y: 1079 })
  assert.equal(res.envelope.data.performed, true)
  assert.equal(adb.calls.at(-1).args[3], 'input tap 2399 1079')
  error = await expectErrorCode(registry, 'tap', { device: 'A1', x: 2400, y: 100 }, 'INVALID_PARAMS')
  assert.deepEqual(error.details.screen, { width: 2400, height: 1080, rotation: 90 })
  error = await expectErrorCode(registry, 'tap', { device: 'A1', x: 100, y: 1080 }, 'INVALID_PARAMS')
  // Override size 优先于 Physical，并按旋转交换。
  adb.state.wmSize = 'Physical size: 1080x2400\nOverride size: 720x1600\n'
  adb.state.rotation = 180
  res = await callTool(registry, 'tap', { device: 'A1', x: 719, y: 1599 })
  assert.equal(res.envelope.data.performed, true)
  adb.state.rotation = 270
  error = await expectErrorCode(registry, 'tap', { device: 'A1', x: 1600, y: 100 }, 'INVALID_PARAMS')
  assert.deepEqual(error.details.screen, { width: 1600, height: 720, rotation: 270 })
})

await test('Android 命令失败映射：adb 非零 → COMMAND_FAILED（raw 截断）；超时 → TIMEOUT retryable；不可执行 → ADB_UNAVAILABLE', async () => {
  const huge = '错误输出'.repeat(1500)
  const failed = await setup({
    entries: [androidEntry('A1')],
    activeId: 'android:A1',
    onRun: (args) => {
      if (args[3] === 'input tap 5 6') return failResult(2, huge)
      if (args[3] === 'input swipe 7 8 7 8 800') return { ok: false, code: 1, stdout: '', stderr: '', timedOut: true }
      return undefined
    }
  })
  let error = await expectErrorCode(failed.registry, 'tap', { x: 5, y: 6 }, 'COMMAND_FAILED')
  assert.equal(error.retryable, false)
  assert.equal(error.details.exitCode, 2)
  assert.ok(error.details.stderr.length <= 2000)
  assert.ok(error.details.output.length <= 2000)
  assert.ok(error.details.stdout.length <= 2000)
  assert.match(error.message, /点击屏幕失败/)
  const result = await failed.registry.call('tap', { x: 5, y: 6 })
  assert.ok(JSON.stringify(result.error.details).length < 7000)
  error = await expectErrorCode(failed.registry, 'long_press', { x: 7, y: 8 }, 'TIMEOUT')
  assert.equal(error.retryable, true)
  assert.equal(error.details.timeoutMs, 6800)

  const noAdb = await setup({
    entries: [androidEntry('A1')],
    onRun: (args) => {
      if (args[0] === 'version') return { ok: false, code: 1, stdout: '', stderr: '未找到 adb 可执行文件', spawnError: 'ENOENT' }
      return undefined
    }
  })
  error = await expectErrorCode(noAdb.registry, 'tap', { x: 1, y: 2 }, 'ADB_UNAVAILABLE')
  assert.equal(error.retryable, true)
  const prepareLater = await setup({ entries: [androidEntry('A1')] })
  prepareLater.adb.calls.length = 0
  prepareLater.android.deviceTools = createAndroidDeviceTools({ getAdb: () => prepareLater.adb, getPreparing: () => true })
  error = await expectErrorCode(prepareLater.registry, 'tap', { x: 1, y: 2 }, 'ADB_UNAVAILABLE')
  assert.match(error.message, /ADB 正在准备/)
  assert.equal(prepareLater.adb.calls.length, 0)
})

await test('Android get_device_state：旋转后的尺寸、displays、屏幕亮灭、锁屏、跳过 null 焦点解析', async () => {
  const ctx = await setup({ entries: [androidEntry('A1', { info: { mode: 'scrcpy' } })], activeId: 'android:A1' })
  ctx.adb.state.rotation = 90
  ctx.adb.state.wmSize = 'Physical size: 1600x2560\n'
  ctx.adb.state.awake = true
  ctx.adb.state.keyguard = false
  const { envelope } = await callTool(ctx.registry, 'get_device_state', {})
  const data = envelope.data
  assert.equal(data.deviceId, 'android:A1')
  assert.equal(data.platform, 'android')
  assert.equal(data.serial, 'A1')
  assert.equal(data.model, 'Pixel 9')
  assert.equal(data.connection, 'usb')
  assert.deepEqual(data.session, { state: 'running', active: true, mode: 'scrcpy', deviceName: 'Fake Android', screen: { width: 1080, height: 1920 } })
  assert.equal(data.screen.rotation, 90)
  assert.equal(data.screen.width, 2560)
  assert.equal(data.screen.height, 1600)
  assert.deepEqual(data.screen.displays, [
    { id: 0, name: '内置屏幕', width: 1080, height: 2400, state: 'ON' },
    { id: 294, name: 'carlink-phone-display', width: 1600, height: 992, state: 'ON' }
  ])
  assert.equal(data.screenOn, true)
  assert.equal(data.locked, false)
  assert.deepEqual(data.foregroundApp, { package: 'com.miui.home', activity: 'com.miui.home.launcher.Launcher' })
  assert.equal(envelope.warnings, undefined)
  assert.equal(ctx.hub.connectCalls.length, 0, 'Android 状态读取不应建立会话')

  // 无会话也能读状态（session=null），且关屏/锁屏解析为 false/true。
  ctx.hub.entries.clear()
  ctx.hub.activeId = null
  ctx.adb.state.awake = false
  ctx.adb.state.keyguard = true
  ctx.adb.state.rotation = 0
  ctx.adb.state.wmSize = 'Physical size: 1080x2400\n'
  ctx.adb.state.focusOptions = { focusLine: 'mCurrentFocus=Window{4c7d59d u0 com.android.settings/.Settings}', includeFocus: true }
  const raw = await callTool(ctx.registry, 'get_device_state', { device: 'A1' })
  assert.equal(raw.envelope.data.session, null)
  assert.equal(raw.envelope.data.screen.width, 1080)
  assert.equal(raw.envelope.data.screenOn, false)
  assert.equal(raw.envelope.data.locked, true)
  assert.deepEqual(raw.envelope.data.foregroundApp, { package: 'com.android.settings', activity: '.Settings' })
})

await test('Android get_device_state：解析失败单项 null + STATE_PARTIAL，不假成功；纯解析函数覆盖常见格式', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  ctx.adb.state.windowOverride = failResult(1, 'dumpsys window fails')
  ctx.adb.state.powerOverride = okResult('  mWakefulness=SomethingNew\n')
  ctx.adb.state.displayOverride = failResult(1, 'dumpsys display fails')
  ctx.adb.state.wmSize = 'garbage'
  const { envelope } = await callTool(ctx.registry, 'get_device_state', {})
  assert.equal(envelope.ok, true)
  assert.equal(envelope.data.screen, null)
  assert.equal(envelope.data.screenOn, null)
  assert.equal(envelope.data.locked, false, '窗口状态失败时回退 dumpsys window policy，仍能确认未锁屏')
  assert.equal(envelope.data.foregroundApp, null)
  assert.ok(envelope.warnings.length >= 4)
  assert.ok(envelope.warnings.every((warning) => warning.code === 'STATE_PARTIAL' && typeof warning.message === 'string'))

  // 只缺前台/锁屏字段时其他项仍可用。
  const partial = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  partial.adb.state.windowOverride = okResult('Display: mDisplayId=0\nDisplayFrames w=1080 h=2400 r=0\nmCurrentFocus=null\n')
  partial.adb.state.pauseKeyguard = true
  partial.adb.run = (() => {
    const original = partial.adb.run
    return async (args, opts) => {
      if (args[3] === 'dumpsys window policy') return failResult(1, 'no policy')
      return original(args, opts)
    }
  })()
  const second = await callTool(partial.registry, 'get_device_state', {})
  assert.equal(second.envelope.data.screen.rotation, 0)
  assert.equal(second.envelope.data.locked, null)
  assert.equal(second.envelope.data.foregroundApp, null)
  assert.ok(second.envelope.warnings.some((warning) => /锁屏/.test(warning.message)))
  assert.ok(second.envelope.warnings.every((warning) => warning.code === 'STATE_PARTIAL'))

  assert.deepEqual(parseWmSize('Physical size: 1080x2400\nOverride size: 720x1600'), { width: 720, height: 1600 })
  assert.deepEqual(parseWmSize('Physical size: 1080x2400'), { width: 1080, height: 2400 })
  assert.equal(parseWmSize('nope'), null)
  assert.equal(parseWindowRotation(windowFixture({ rotation: 90 })), 90)
  assert.equal(parseWindowRotation(windowFixture({ rotation: 270 })), 270)
  assert.equal(parseInputRotation('Viewport INTERNAL: displayId=0, orientation=1'), 90)
  assert.equal(parseWakefulness('  mWakefulness=Awake\n'), true)
  assert.equal(parseWakefulness('  mWakefulness=Asleep\n'), false)
  assert.equal(parseWakefulness('  mWakefulness=Dreaming\n'), false)
  assert.equal(parseWakefulness('  mWakefulness=Dozing\n'), false)
  assert.equal(parseWakefulness('  mWakefulness=Future\n'), null)
  assert.equal(parseLocked('mDreamingLockscreen=false\nisKeyguardShowing=false'), false)
  assert.equal(parseLocked('mDreamingLockscreen=true\nisKeyguardShowing=true'), true)
  assert.equal(parseLocked('nothing'), null)
  assert.deepEqual(parseForegroundApp('mCurrentFocus=null\nmCurrentFocus=Window{1 u0 com.a.b/com.a.b.Main}\nmCurrentFocus=null'), { package: 'com.a.b', activity: 'com.a.b.Main' })
  assert.equal(parseForegroundApp('mCurrentFocus=null'), null)
  assert.deepEqual(parseDisplays(''), [])
})

await test('Android 按键/通知栏：keyevent 映射、statusbar 子命令与 control_center 不支持', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  const { registry, adb } = ctx
  const codes = { back: 4, home: 3, recents: 187, volume_up: 24, volume_down: 25, volume_mute: 164 }
  for (const [key, code] of Object.entries(codes)) {
    const { envelope } = await callTool(registry, 'press_key', { key })
    assert.deepEqual(envelope.data, { key, delivered: true })
    assert.equal(adb.calls.at(-1).args[3], `input keyevent ${code}`)
  }
  let res = await callTool(registry, 'notification_panel', {})
  assert.deepEqual(res.envelope.data, { panel: 'notifications', action: 'open', applied: true })
  assert.equal(adb.calls.at(-1).args[3], 'cmd statusbar expand-notifications')
  res = await callTool(registry, 'notification_panel', { panel: 'quick_settings' })
  assert.deepEqual(res.envelope.data, { panel: 'quick_settings', action: 'open', applied: true })
  assert.equal(adb.calls.at(-1).args[3], 'cmd statusbar expand-settings')
  res = await callTool(registry, 'notification_panel', { panel: 'notifications', action: 'close' })
  assert.deepEqual(res.envelope.data, { panel: 'notifications', action: 'close', applied: true })
  assert.equal(adb.calls.at(-1).args[3], 'cmd statusbar collapse')
  res = await callTool(registry, 'notification_panel', { panel: 'quick_settings', action: 'close' })
  assert.equal(adb.calls.at(-1).args[3], 'cmd statusbar collapse')
  const error = await expectErrorCode(registry, 'notification_panel', { panel: 'control_center' }, 'NOT_SUPPORTED')
  assert.deepEqual(error.details.platform, 'android')
  assert.equal(error.details.operation, 'notification_panel')
  assert.equal(error.retryable, false)
  assert.equal(adb.calls.at(-1).args[3], 'cmd statusbar collapse', '不支持的面板不应执行新命令')
  // statusbar 非零退出 → COMMAND_FAILED。
  ctx.adb.state.windowOverride = undefined
  const withFail = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args) => args[3] === 'cmd statusbar collapse' ? failResult(1, 'Unknown command: collapse') : undefined })
  const fail = await expectErrorCode(withFail.registry, 'notification_panel', { action: 'close' }, 'COMMAND_FAILED')
  assert.match(fail.details.stderr, /Unknown command/)
})

await test('Android 亮屏/熄屏：执行后查询 dumpsys power 验证；未达目标 COMMAND_FAILED', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  ctx.adb.state.awake = false
  ctx.adb.state.keyguard = true
  let res = await callTool(ctx.registry, 'screen_on', {})
  assert.deepEqual(res.envelope.data, { screenOn: true, locked: true })
  assert.equal(ctx.adb.state.keyevent224, 1)
  assert.ok(ctx.adb.calls.filter((c) => c.args[3] === 'dumpsys power').length >= 1)

  ctx.adb.state.awake = true
  res = await callTool(ctx.registry, 'screen_off', {})
  assert.deepEqual(res.envelope.data, { screenOn: false })
  assert.equal(ctx.adb.state.keyevent223, 1)

  const noWake = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args, opts, adb) => {
    if (args[3] === 'input keyevent 224') { adb.state.keyevent224 = (adb.state.keyevent224 ?? 0) + 1; return okResult() }
    return undefined
  } })
  noWake.adb.state.awake = false
  noWake.adb.state.ignoreWake = true
  let error = await expectErrorCode(noWake.registry, 'screen_on', {}, 'COMMAND_FAILED')
  assert.match(error.message, /未进入点亮状态/)
  assert.equal(error.retryable, false)
  assert.equal(noWake.adb.state.keyevent224, 1)
  noWake.adb.state.awake = true
  noWake.adb.state.ignoreSleep = true
  error = await expectErrorCode(noWake.registry, 'screen_off', {}, 'COMMAND_FAILED')
  assert.match(error.message, /未进入熄灭状态/)
})

await test('Android unlock：无安全锁屏成功；安全锁屏仍锁返回 UNLOCK_REQUIRES_USER 且不尝试绕过', async () => {
  const plain = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  plain.adb.state.awake = false
  plain.adb.state.keyguard = false
  let res = await callTool(plain.registry, 'unlock', {})
  assert.deepEqual(res.envelope.data, { unlocked: true, screenOn: true, locked: false })
  assert.equal(plain.adb.state.keyevent224, 1)
  assert.equal(plain.adb.state.dismissCalls, undefined, '无锁屏时无需 dismiss-keyguard')

  const dismissible = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  dismissible.adb.state.awake = false
  dismissible.adb.state.keyguard = true
  dismissible.adb.state.keyguardDismissible = true
  res = await callTool(dismissible.registry, 'unlock', {})
  assert.equal(res.envelope.data.unlocked, true)
  assert.equal(dismissible.adb.state.dismissCalls, 1)
  assert.equal(dismissible.adb.state.keyguard, false)

  const secure = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  secure.adb.state.awake = false
  secure.adb.state.keyguard = true
  const error = await expectErrorCode(secure.registry, 'unlock', {}, 'UNLOCK_REQUIRES_USER')
  assert.equal(error.retryable, false)
  assert.deepEqual(error.details, { screenOn: true, locked: true })
  assert.equal(secure.adb.state.dismissCalls, 1)
  assert.equal(secure.adb.state.keyguard, true)
  const commands = secure.adb.calls.map((call) => call.args[3])
  assert.ok(commands.includes('wm dismiss-keyguard'))
  assert.ok(commands.some((command) => /^input swipe \d+ \d+ \d+ \d+ 300$/.test(command)), '无凭据解除失败后应尝试普通上滑')
  assert.ok(!commands.some((command) => command && command.startsWith('input text')), '不得输入任何 PIN/密码/凭据')
})

await test('Android screenshot：托管与显式路径、PNG IHDR、sha256，结果不含 base64', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  ctx.adb.state.rotation = 90
  ctx.adb.state.wmSize = 'Physical size: 1080x2400\n'
  const { result, envelope } = await callTool(ctx.registry, 'screenshot', {})
  assert.equal(result.data.base64, undefined)
  assert.ok(!JSON.stringify(result).includes(ctx.adb.png.toString('base64')))
  const data = envelope.data
  assert.equal(data.mimeType, 'image/png')
  assert.equal(data.width, 320)
  assert.equal(data.height, 240)
  assert.equal(data.bytes, ctx.adb.png.length)
  assert.equal(data.sha256, sha256(ctx.adb.png))
  assert.equal(data.outputPath, await realpath(data.outputPath))
  assert.ok(data.outputPath.includes(`${join(ctx.temp, 'out')}${'/'}`) || data.outputPath.includes(`${join(ctx.temp, 'out')}\\`))
  assert.ok(data.outputPath.endsWith('.png'))
  assert.deepEqual(await readFile(data.outputPath), ctx.adb.png)
  assert.deepEqual(ctx.adb.execCalls.at(-1), { serial: 'A1', args: ['screencap', '-p'], timeout: 20000 })

  const explicit = join(ctx.temp, 'out', 'fresh', 'nested', 'shot.png')
  const second = await callTool(ctx.registry, 'screenshot', { outputPath: explicit })
  assert.equal(second.envelope.data.outputPath, await realpath(explicit))
  assert.deepEqual(await readFile(explicit), ctx.adb.png)

  // exec-out 超时/非零/坏 PNG 均明确失败。
  const timeoutCtx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onExec: () => ({ ok: false, data: Buffer.alloc(0), error: { killed: true, code: null, message: 'killed' }, stderr: '', timedOut: true }) })
  let error = await expectErrorCode(timeoutCtx.registry, 'screenshot', {}, 'TIMEOUT')
  assert.equal(error.retryable, true)
  const badCtx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onExec: () => ({ ok: true, data: Buffer.from('not a png'), stderr: '' }) })
  error = await expectErrorCode(badCtx.registry, 'screenshot', {}, 'COMMAND_FAILED')
  assert.match(error.message, /有效的 PNG/)
  const failCtx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onExec: () => ({ ok: false, data: Buffer.alloc(0), error: { code: 1, message: 'capture failed' }, stderr: 'capture failed', spawnError: undefined }) })
  error = await expectErrorCode(failCtx.registry, 'screenshot', {}, 'COMMAND_FAILED')
  assert.match(error.details.stderr, /capture failed/)
})

await test('Android scrcpy 控制器：旧 text 保持 INJECT_TEXT；forceClipboard 对 ASCII 也发 SET_CLIPBOARD', async () => {
  const dispatch = createScrcpyController()
  const sent = []
  const target = { screen: { width: 1080, height: 2400 }, send(buffer) { sent.push(buffer); return true } }
  assert.equal(dispatch(target, { kind: 'text', text: 'Hello world!' }), true)
  assert.equal(sent.at(-1)[0], 1, '旧消息未带 forceClipboard 时仍走 INJECT_TEXT(1)')
  sent.length = 0
  assert.equal(dispatch(target, { kind: 'text', text: 'Hello world! 123', forceClipboard: true }), true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], 9, '强制剪贴板：SET_CLIPBOARD(9) 而非 INJECT_TEXT')
  const payloadLength = sent[0].readUInt32BE(10)
  assert.equal(sent[0].subarray(14, 14 + payloadLength).toString('utf8'), 'Hello world! 123')
  sent.length = 0
  assert.equal(dispatch(target, { kind: 'text', text: '你好世界' }), true)
  assert.equal(sent[0][0], 9, '非 ASCII 旧行为仍为 SET_CLIPBOARD')
})

await test('Android input_text：优先 scrcpy 强制剪贴板粘贴（ASCII/中文同一路径）；特殊字符/中文在 screencap 下整拒', async () => {
  assert.equal(isAdbSafeAsciiForTest('line1\nline2'), false)
  assert.equal(encodeAdbInputText('abc def'), "'abc%sdef'")
  assert.equal(encodeAdbInputText("it's"), "'it'\\''s'")
  // 已有运行中的 scrcpy 会话：即使纯 ASCII 也优先 scrcpy INJECT_TEXT，避开输入法组字改写。
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  let res = await callTool(ctx.registry, 'input_text', { text: 'Hello world!' })
  assert.deepEqual(res.envelope.data, { characters: 12, delivered: true })
  assert.equal(res.envelope.warnings, undefined)
  assert.equal(ctx.hub.dispatchCalls.length, 1)
  assert.deepEqual(ctx.hub.dispatchCalls[0].message, { kind: 'text', text: 'Hello world!', forceClipboard: true })
  assert.equal(ctx.hub.connectCalls.length, 0)
  assert.equal(ctx.adb.calls.filter((call) => call.args[3]?.startsWith('input text')).length, 0)

  // 百分号/换行/制表符与中文共用会话分片粘贴。
  const scrcpyFields = androidEntry('A1')
  const scrcpyCtx = await setup({ entries: [scrcpyFields], activeId: 'android:A1' })
  const cjkText = '你'.repeat(120)
  assert.equal(countScrcpyTextChunks(cjkText), 2)
  res = await callTool(scrcpyCtx.registry, 'input_text', { text: cjkText })
  assert.equal(res.envelope.data.characters, 120)
  assert.equal(res.envelope.data.delivered, true)
  assert.equal(scrcpyCtx.hub.dispatchCalls[0].message.kind, 'text')
  assert.equal(scrcpyCtx.hub.dispatchCalls[0].message.text, cjkText)
  assert.equal(scrcpyCtx.hub.dispatchCalls[0].message.forceClipboard, true)
  assert.equal(scrcpyFields.target.controls[0].text, cjkText)
  assert.equal(scrcpyCtx.adb.calls.filter((call) => call.args[3]?.startsWith('input text')).length, 0)

  res = await callTool(scrcpyCtx.registry, 'input_text', { text: 'a\nb\t50%' })
  assert.equal(res.envelope.data.characters, 7)
  assert.equal(scrcpyFields.target.controls.at(-1).text, 'a\nb\t50%')
  assert.equal(scrcpyFields.target.controls.at(-1).forceClipboard, true)
  // 表情按 Unicode 码点计数，而不是 UTF-16 长度。
  res = await callTool(scrcpyCtx.registry, 'input_text', { text: '😀😀' })
  assert.equal(res.envelope.data.characters, 2)
})

await test('Android input_text：自动确保 scrcpy 会话；ASCII 在 screencap/会话失败时回退 adb 并 warning；特殊字符/中文降级 NOT_SUPPORTED', async () => {
  const connectScrcpy = async (params, hub) => {
    const entry = androidEntry(params.serial, { mode: 'scrcpy' })
    hub.entries.set(entry.id, entry)
    return { ...entry.info, deviceId: entry.id }
  }
  const ctx = await setup({
    entries: [androidEntry('OTHER')],
    activeId: 'android:OTHER',
    androidDevices: [
      { serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' },
      { serial: 'OTHER', state: 'device', model: 'P', platform: 'android', connection: 'usb' }
    ],
    connectBehavior: connectScrcpy,
    settings: { mode: 'auto' }
  })
  const res = await callTool(ctx.registry, 'input_text', { device: 'A1', text: '你好，世界！' })
  assert.equal(res.envelope.data.characters, 6)
  assert.equal(res.envelope.data.delivered, true)
  assert.equal(ctx.hub.connectCalls.length, 1)
  assert.deepEqual(ctx.hub.connectCalls[0], { platform: 'android', serial: 'A1', mode: 'auto', activate: false })
  assert.equal(ctx.hub.activeId, 'android:OTHER', '自动补会话不得抢占默认焦点')
  assert.equal(ctx.hub.activateCalls.length, 0)
  const created = ctx.hub.entries.get('android:A1')
  assert.equal(created.target.controls[0].text, '你好，世界！')
  assert.equal(res.envelope.device.deviceId, 'android:A1')

  // 降级 screencap：中文与特殊 ASCII 均整次 NOT_SUPPORTED，不 dispatch、不执行任何输入命令。
  const degraded = await setup({
    androidDevices: [{ serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' }],
    settings: { mode: 'screencap' }
  })
  let error = await expectErrorCode(degraded.registry, 'input_text', { device: 'android:A1', text: '中文' }, 'NOT_SUPPORTED')
  assert.equal(error.details.platform, 'android')
  assert.equal(error.details.operation, 'input_text')
  assert.match(error.details.reason, /scrcpy/)
  assert.equal(degraded.hub.dispatchCalls.length, 0)
  assert.equal(degraded.hub.activateCalls.length, 0)
  assert.equal(degraded.hub.activeId, null)
  assert.equal(degraded.hub.entries.get('android:A1').target.controls.length, 0)
  error = await expectErrorCode(degraded.registry, 'input_text', { device: 'android:A1', text: 'a\nb' }, 'NOT_SUPPORTED')
  assert.match(error.details.reason, /adb input text/)
  assert.equal(degraded.hub.dispatchCalls.length, 0)

  // 同一 screencap 降级场景：安全纯 ASCII 回退 adb input text，并在 warnings 明示输入法局限。
  const fallback = await callTool(degraded.registry, 'input_text', { device: 'android:A1', text: 'Hello world!' })
  assert.deepEqual(fallback.envelope.data, { characters: 12, delivered: true })
  assert.equal(degraded.hub.dispatchCalls.length, 0)
  assert.equal(degraded.hub.activateCalls.length, 0)
  assert.equal(degraded.hub.activeId, null)
  const adbInput = degraded.adb.calls.filter((call) => call.args[3]?.startsWith('input text ')).at(-1)
  assert.equal(adbInput.args[3], `input text ${encodeAdbInputText('Hello world!')}`)
  assert.deepEqual(fallback.envelope.warnings.map((item) => item.code), ['INPUT_FALLBACK'])
  assert.match(fallback.envelope.warnings[0].message, /输入法/)

  // 连 scrcpy 会话都无法建立时，安全 ASCII 仍可兜底；非 ASCII 则会话失败必须报 SESSION_ERROR，不静默走 adb。
  const failedConnect = await setup({
    androidDevices: [{ serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' }],
    connectBehavior: async () => { throw new Error('scrcpy 启动失败') }
  })
  const safeFallback = await callTool(failedConnect.registry, 'input_text', { device: 'android:A1', text: 'safe ascii 123' })
  assert.equal(safeFallback.envelope.data.delivered, true)
  assert.deepEqual(safeFallback.envelope.warnings.map((item) => item.code), ['INPUT_FALLBACK'])
  assert.equal(failedConnect.hub.connectCalls.length, 1)
  assert.equal(failedConnect.hub.activateCalls.length, 0)
  assert.equal(failedConnect.hub.activeId, null)
  assert.ok(failedConnect.adb.calls.some((call) => call.args[3] === `input text ${encodeAdbInputText('safe ascii 123')}`))
  const nonAsciiFail = await expectErrorCode(failedConnect.registry, 'input_text', { device: 'android:A1', text: '中文' }, 'SESSION_ERROR')
  assert.match(nonAsciiFail.details.reason, /scrcpy 启动失败/)
  assert.equal(failedConnect.adb.calls.filter((call) => call.args[3]?.startsWith('input text')).length, 1)

  // scrcpy dispatch 返回 false → COMMAND_FAILED，不静默成功。
  const refusing = androidEntry('A1', { handleControl: async () => false })
  const refused = await setup({ entries: [refusing], activeId: 'android:A1' })
  const fail = await expectErrorCode(refused.registry, 'input_text', { text: '中文' }, 'COMMAND_FAILED')
  assert.equal(fail.details.reason, '文本输入 返回 false')
})

await test('Android install/uninstall：Success 判定，exit 0 + Failure 仍失败；包名/APK 前置校验', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  const apkDir = join(ctx.temp, 'apk')
  await mkdir(apkDir, { recursive: true })
  const apk = join(apkDir, 'demo.apk')
  await writeFile(apk, 'PK fake apk')
  ctx.settings.allowedPaths = [apkDir]
  let res = await callTool(ctx.registry, 'install_app', { apkPath: apk })
  assert.equal(res.envelope.data.installed, true)
  assert.equal(res.envelope.data.apkPath, await realpath(apk))
  assert.match(res.envelope.data.output, /Success/)
  assert.deepEqual(ctx.adb.calls.filter((call) => call.args[2] === 'install').at(-1).args, ['-s', 'A1', 'install', '-r', await realpath(apk)])
  assert.ok(ctx.adb.calls.find((call) => call.args[2] === 'install').opts.timeout >= 180000)

  const failZero = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args) => args[2] === 'install' ? okResult('Performing Streamed Install\nFailure [INSTALL_FAILED_OLDER_SDK]\n') : undefined })
  failZero.settings.allowedPaths = [apkDir]
  let error = await expectErrorCode(failZero.registry, 'install_app', { apkPath: apk }, 'COMMAND_FAILED')
  assert.match(error.details.output, /Failure \[INSTALL_FAILED_OLDER_SDK\]/)
  assert.match(error.message, /安装应用失败/)
  const failNonZero = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args) => args[2] === 'install' ? failResult(1, 'adb: failed to install') : undefined })
  failNonZero.settings.allowedPaths = [apkDir]
  error = await expectErrorCode(failNonZero.registry, 'install_app', { apkPath: apk }, 'COMMAND_FAILED')
  assert.equal(error.details.exitCode, 1)

  const txt = join(apkDir, 'demo.txt')
  await writeFile(txt, 'not apk')
  error = await expectErrorCode(ctx.registry, 'install_app', { apkPath: txt }, 'INVALID_PARAMS')
  assert.match(error.message, /\.apk/)
  error = await expectErrorCode(ctx.registry, 'install_app', { apkPath: 'relative.apk' }, 'INVALID_PARAMS')
  error = await expectErrorCode(ctx.registry, 'install_app', { apkPath: join(apkDir, 'missing.apk') }, 'FILE_NOT_FOUND')

  let un = await callTool(ctx.registry, 'uninstall_app', { packageName: 'com.example.demo_app' })
  assert.deepEqual(un.envelope.data, { uninstalled: true, packageName: 'com.example.demo_app' })
  assert.deepEqual(ctx.adb.calls.filter((call) => call.args[2] === 'uninstall').at(-1).args, ['-s', 'A1', 'uninstall', 'com.example.demo_app'])
  const unFail = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args) => args[2] === 'uninstall' ? okResult('Failure [DELETE_FAILED_INTERNAL_ERROR]\n') : undefined })
  error = await expectErrorCode(unFail.registry, 'uninstall_app', { packageName: 'com.example.demo' }, 'COMMAND_FAILED')
  assert.match(error.details.output, /DELETE_FAILED_INTERNAL_ERROR/)
  error = await expectErrorCode(ctx.registry, 'uninstall_app', { packageName: 'com.example.demo;rm -rf /' }, 'INVALID_PARAMS')
  error = await expectErrorCode(ctx.registry, 'uninstall_app', { packageName: 'single' }, 'INVALID_PARAMS')
})

await test('Android record_screen：screenrecord→pull→校验→清理临时文件；输出为空/失败也清理；扩展名与范围校验', async () => {
  const remoteSeen = []
  const makeRecorder = async ({ pullContent = Buffer.from('fake-mp4-data-0001'), recordResult = okResult(), pullResult = null, writePull = true } = {}) => {
    return setup({
      entries: [androidEntry('A1')],
      activeId: 'android:A1',
      onRun: async (args, opts, adb) => {
        if (args[0] === '-s' && args[2] === 'shell' && args[3].startsWith('screenrecord ')) return recordResult === 'default' ? okResult() : recordResult
        if (args[0] === '-s' && args[2] === 'pull') {
          if (pullResult) return pullResult
          if (writePull) { await mkdir(dirname(args[4]), { recursive: true }); await writeFile(args[4], pullContent) }
          return okResult('1 file pulled, 0 skipped.\n')
        }
        if (args[0] === '-s' && args[2] === 'shell' && args[3].startsWith('rm -f ')) { remoteSeen.push(args[3]); return okResult() }
        return undefined
      }
    })
  }
  const ctx = await makeRecorder()
  const out = join(ctx.temp, 'out', 'videos', 'nested', 'rec.mp4')
  const res = await callTool(ctx.registry, 'record_screen', { durationSec: 2, bitRate: 4000000, outputPath: out })
  const data = res.envelope.data
  assert.equal(data.outputPath, await realpath(out))
  assert.equal(data.mimeType, 'video/mp4')
  assert.equal(data.durationSec, 2)
  assert.equal(data.bitRate, 4000000)
  const content = await readFile(out)
  assert.equal(data.bytes, content.length)
  assert.equal(data.sha256, sha256(content))
  assert.ok(!Number.isNaN(Date.parse(data.startedAt)))
  assert.ok(!Number.isNaN(Date.parse(data.endedAt)))
  const recordCall = ctx.adb.calls.find((call) => call.args[3]?.startsWith('screenrecord '))
  assert.ok(recordCall)
  assert.equal(recordCall.opts.timeout, 2 * 1000 + 15000)
  const remoteMatch = /^screenrecord --time-limit 2 --bit-rate 4000000 (\/data\/local\/tmp\/easycast-[0-9a-f-]+\.mp4)$/.exec(recordCall.args[3])
  assert.ok(remoteMatch, recordCall.args[3])
  const remote = remoteMatch[1]
  assert.deepEqual(ctx.adb.calls.find((call) => call.args[2] === 'pull').args, ['-s', 'A1', 'pull', remote, await realpath(out)])
  assert.ok(ctx.adb.calls.some((call) => call.args[3] === `rm -f ${remote}`))
  assert.ok(ctx.adb.calls.indexOf(ctx.adb.calls.find((call) => call.args[2] === 'pull')) < ctx.adb.calls.indexOf(ctx.adb.calls.find((call) => call.args[3] === `rm -f ${remote}`)))

  // 托管目录默认路径与默认时长/码率。
  remoteSeen.length = 0
  const managedCtx = await makeRecorder()
  const managed = await callTool(managedCtx.registry, 'record_screen', {})
  assert.equal(managed.envelope.data.durationSec, 5)
  assert.equal(managed.envelope.data.bitRate, 4000000)
  assert.equal(managedCtx.adb.calls.find((call) => call.args[3]?.startsWith('screenrecord ')).opts.timeout, 5 * 1000 + 15000)
  assert.ok(managed.envelope.data.outputPath.startsWith(join(managedCtx.temp, 'out', 'recordings')))
  assert.equal(managedCtx.adb.calls.filter((call) => call.args[3]?.startsWith('rm -f ')).length, 1)
  assert.ok(existsSync(managed.envelope.data.outputPath))

  // pull 返回空文件 → COMMAND_FAILED，仍执行清理。
  const emptyCtx = await makeRecorder({ pullContent: Buffer.alloc(0) })
  let error = await expectErrorCode(emptyCtx.registry, 'record_screen', { durationSec: 1, outputPath: join(emptyCtx.temp, 'out', 'empty.mp4') }, 'COMMAND_FAILED')
  assert.match(error.message, /为空/)
  assert.equal(emptyCtx.adb.calls.filter((call) => call.args[3]?.startsWith('rm -f ')).length, 1)

  // screenrecord 非零退出 → COMMAND_FAILED，仍然清理，不执行 pull。
  const failCtx = await makeRecorder({ recordResult: failResult(1, 'ERROR: unable to create encoder') })
  error = await expectErrorCode(failCtx.registry, 'record_screen', { durationSec: 1, outputPath: join(failCtx.temp, 'out', 'fail.mp4') }, 'COMMAND_FAILED')
  assert.match(error.details.stderr, /unable to create encoder/)
  assert.equal(failCtx.adb.calls.filter((call) => call.args[2] === 'pull').length, 0)
  assert.equal(failCtx.adb.calls.filter((call) => call.args[3]?.startsWith('rm -f ')).length, 1)

  // pull 非零退出 → COMMAND_FAILED，仍然清理。
  const pullFailCtx = await makeRecorder({ pullResult: failResult(1, 'remote object does not exist') })
  error = await expectErrorCode(pullFailCtx.registry, 'record_screen', { durationSec: 1, outputPath: join(pullFailCtx.temp, 'out', 'pullfail.mp4') }, 'COMMAND_FAILED')
  assert.match(error.details.stderr, /remote object does not exist/)
  assert.equal(pullFailCtx.adb.calls.filter((call) => call.args[3]?.startsWith('rm -f ')).length, 1)

  // pull 命令为整数参数数组，不使用 shell；路径追加到 adb pull 的独立参数。
  const pullCall = managedCtx.adb.calls.find((call) => call.args[2] === 'pull')
  assert.equal(pullCall.args.length, 5)
  assert.ok(pullCall.args[4].endsWith('.mp4'))

  // 扩展名/范围校验先于 adb 命令。
  const invalidCtx = await makeRecorder()
  await expectErrorCode(invalidCtx.registry, 'record_screen', { outputPath: join(invalidCtx.temp, 'bad.png') }, 'INVALID_PARAMS')
  await expectErrorCode(invalidCtx.registry, 'record_screen', { durationSec: 181 }, 'INVALID_PARAMS')
  await expectErrorCode(invalidCtx.registry, 'record_screen', { durationSec: 1.5 }, 'INVALID_PARAMS')
  await expectErrorCode(invalidCtx.registry, 'record_screen', { bitRate: 500000 }, 'INVALID_PARAMS')
  await expectErrorCode(invalidCtx.registry, 'record_screen', { bitRate: 20000001 }, 'INVALID_PARAMS')
  assert.equal(invalidCtx.adb.calls.length, 0)
})

// ---------------------------------------------------------------------------
// 主机路径白名单与文件传输
// ---------------------------------------------------------------------------

function isAdbSafeAsciiForTest(text) {
  // 与 tools 内部一致的可注入条件（通过 encode 结果间接验证）。
  return /^[\x20-\x7e]+$/.test(text) && !text.includes('%')
}

await test('路径白名单：托管目录、allowedPaths 存在目录、环境变量根；相对/越界/.. 逃逸/悬空/不存在/非法扩展名', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'easycast-phone-paths-'))
  temps.push(temp)
  const allowed = join(temp, 'allowed')
  const outside = join(temp, 'outside')
  const envAllowed = join(temp, 'env-allowed')
  const missing = join(temp, 'missing-config')
  for (const dir of [allowed, outside, envAllowed]) await mkdir(dir, { recursive: true })
  const envOut = join(temp, 'env-out')
  const ctx = await setup({
    temp,
    entries: [androidEntry('A1')],
    activeId: 'android:A1',
    settings: { outputDir: '', allowedPaths: [allowed, missing] },
    env: { EASYCAST_OUTPUT_DIR: envOut, EASYCAST_ALLOWED_PATHS: envAllowed }
  })
  assert.equal(ctx.settings.outputDir, '')
  // 托管目录来自 env；默认截图写入 env outputDir/screenshots。
  let res = await callTool(ctx.registry, 'screenshot', {})
  assert.ok(res.envelope.data.outputPath.startsWith(join(await realpath(envOut), 'screenshots')))
  assert.ok(existsSync(res.envelope.data.outputPath))

  // 显式路径可在配置的 allowed 子目录内自动创建父目录。
  const explicit = join(allowed, 'deep', 'new', 'a.png')
  res = await callTool(ctx.registry, 'screenshot', { outputPath: explicit })
  assert.equal(res.envelope.data.outputPath, await realpath(explicit))
  assert.ok(existsSync(explicit))

  for (const bad of [
    'relative\\path.png',
    join(allowed, 'deep', 'bad.jpg'),
    join(allowed, 'deep', '..', '..', 'outside', 'escape.png'),
    join(outside, 'not-allowed.png'),
    join(missing, 'ignored.png'),
    join(allowed, '..', 'outside', 'dotdot.png')
  ]) {
    const error = await expectErrorCode(ctx.registry, 'screenshot', { outputPath: bad }, /bad\.jpg/.test(bad) || /relative/.test(bad) ? 'INVALID_PARAMS' : 'PATH_NOT_ALLOWED')
    assert.equal(error.retryable, false)
  }

  // 目录作为输入 → FILE_NOT_FOUND；不存在于允许根 → FILE_NOT_FOUND；根外不存在 → PATH_NOT_ALLOWED。
  const pushBase = { remotePath: '/sdcard/a.txt' }
  let error = await expectErrorCode(ctx.registry, 'push_file', { ...pushBase, localPath: allowed }, 'FILE_NOT_FOUND')
  error = await expectErrorCode(ctx.registry, 'push_file', { ...pushBase, localPath: join(allowed, 'missing.txt') }, 'FILE_NOT_FOUND')
  error = await expectErrorCode(ctx.registry, 'push_file', { ...pushBase, localPath: join(outside, 'secret.txt') }, 'PATH_NOT_ALLOWED')
  error = await expectErrorCode(ctx.registry, 'push_file', { ...pushBase, localPath: 'relative.txt' }, 'INVALID_PARAMS')
  error = await expectErrorCode(ctx.registry, 'push_file', { ...pushBase, localPath: join(allowed, '..', 'outside', 'missing.txt') }, 'PATH_NOT_ALLOWED')

  // 环境变量根 envAllowed 生效；文件为普通文件时通过白名单进入 adb push。
  const envFile = join(envAllowed, 'from-env.txt')
  await writeFile(envFile, 'env allowed content')
  res = await callTool(ctx.registry, 'push_file', { localPath: envFile, remotePath: '/sdcard/Download/env.txt' })
  assert.equal(res.envelope.data.localPath, await realpath(envFile))

  // 指向根外的符号链接必须被 realpath 拒绝（平台不允许创建符号链接时跳过该断言）。
  const linkFile = join(allowed, 'escape-link.png')
  const outsideFile = join(outside, 'outside.png')
  await writeFile(outsideFile, makePng(8, 8))
  let linked = false
  try { await symlink(outside, join(allowed, 'escape-dir'), 'junction'); linked = true } catch {}
  if (linked) {
    error = await expectErrorCode(ctx.registry, 'screenshot', { outputPath: join(allowed, 'escape-dir', 'escape.png') }, 'PATH_NOT_ALLOWED')
    const outsideInput = join(outside, 'secret.txt')
    await writeFile(outsideInput, 'secret')
    try { await symlink(outsideInput, join(allowed, 'escape-input.txt')); linked = true } catch {}
    error = await expectErrorCode(ctx.registry, 'push_file', { localPath: join(allowed, 'escape-input.txt'), remotePath: '/sdcard/x' }, 'PATH_NOT_ALLOWED')
    try { await symlink(outsideFile, linkFile); } catch {}
    if (existsSync(linkFile)) {
      error = await expectErrorCode(ctx.registry, 'screenshot', { outputPath: linkFile }, 'PATH_NOT_ALLOWED')
    }
  }
  // 悬空符号链接指向根外同样拒绝。
  try {
    await symlink(join(outside, 'does-not-exist.png'), join(allowed, 'dangling.png'))
    error = await expectErrorCode(ctx.registry, 'screenshot', { outputPath: join(allowed, 'dangling.png') }, 'PATH_NOT_ALLOWED')
  } catch {}
})

await test('push_file/pull_file：adb 参数数组、sha256/bytes、remotePath 校验、托管 pulled 命名与清理非法字符', async () => {
  const ctx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1' })
  const inbox = join(ctx.temp, 'inbox')
  await mkdir(inbox, { recursive: true })
  ctx.settings.allowedPaths = [inbox]
  const local = join(inbox, 'upload.bin')
  const content = Buffer.from([0, 1, 2, 3, 255, 10, 13, 77, 88])
  await writeFile(local, content)

  // remotePath 校验（先于 adb）。
  for (const remotePath of ['relative/file', '/a/../b', '/endslash/', '/bad\tcontrol', '/bad\u0001control']) {
    await expectErrorCode(ctx.registry, 'push_file', { localPath: local, remotePath }, 'INVALID_PARAMS')
  }
  assert.equal(ctx.adb.calls.filter((call) => call.args[2] === 'push').length, 0)

  const pushed = await callTool(ctx.registry, 'push_file', { localPath: join(inbox, '.', 'upload.bin'), remotePath: '/sdcard/Download/a b;echo.bin' })
  assert.equal(pushed.envelope.data.direction, 'push')
  assert.equal(pushed.envelope.data.localPath, await realpath(local))
  assert.equal(pushed.envelope.data.remotePath, '/sdcard/Download/a b;echo.bin')
  assert.equal(pushed.envelope.data.bytes, content.length)
  assert.equal(pushed.envelope.data.sha256, sha256(content))
  const pushCall = ctx.adb.calls.find((call) => call.args[2] === 'push')
  assert.deepEqual(pushCall.args, ['-s', 'A1', 'push', await realpath(local), '/sdcard/Download/a b;echo.bin'])
  assert.ok(pushCall.opts.timeout >= 600000)

  // pull 到显式 outputPath（父目录自动创建），由 fake adb 写入文件。
  const pulled = Buffer.from('pulled file content 0123456789')
  const pullCtx = await setup({
    entries: [androidEntry('A1')],
    activeId: 'android:A1',
    onRun: async (args) => {
      if (args[2] === 'pull') {
        await mkdir(dirname(args[4]), { recursive: true })
        await writeFile(args[4], pulled)
        return okResult('1 file pulled, 0 skipped.\n')
      }
      return undefined
    }
  })
  const output = join(pullCtx.temp, 'out', 'pulled-out', 'sub', 'file.bin')
  const res = await callTool(pullCtx.registry, 'pull_file', { remotePath: '/sdcard/Download/a;b?.txt', outputPath: output })
  assert.equal(res.envelope.data.direction, 'pull')
  assert.equal(res.envelope.data.remotePath, '/sdcard/Download/a;b?.txt')
  assert.equal(res.envelope.data.outputPath, await realpath(output))
  assert.equal(res.envelope.data.bytes, pulled.length)
  assert.equal(res.envelope.data.sha256, sha256(pulled))
  const pullCall = pullCtx.adb.calls.find((call) => call.args[2] === 'pull')
  assert.deepEqual(pullCall.args, ['-s', 'A1', 'pull', '/sdcard/Download/a;b?.txt', await realpath(output)])
  assert.ok(pullCall.opts.timeout >= 600000)
  // 主机输出 sha256 与 bytes 来自实际文件。
  assert.deepEqual(await readFile(output), pulled)

  // 托管 pulled 目录：非法 Windows 文件名字符替换，返回根内绝对路径。
  const managedCtx = await setup({
    entries: [androidEntry('A1')],
    activeId: 'android:A1',
    onRun: async (args) => {
      if (args[2] === 'pull') { await writeFile(args[4], pulled); return okResult('1 file pulled.\n') }
      return undefined
    }
  })
  const managed = await callTool(managedCtx.registry, 'pull_file', { remotePath: '/sdcard/Download/report:2026?.pdf' })
  assert.equal(managed.envelope.data.direction, 'pull')
  const separator = managed.envelope.data.outputPath.includes('\\') ? '\\' : '/'
  const base = managed.envelope.data.outputPath.slice(managed.envelope.data.outputPath.lastIndexOf(separator) + 1)
  assert.ok(!/[<>:"/\\|?*\u0000-\u001f]/.test(base))
  assert.equal(managed.envelope.data.outputPath.slice(0, managed.envelope.data.outputPath.lastIndexOf(separator)), join(await realpath(join(managedCtx.temp, 'out')), 'pulled'))
  assert.equal(managed.envelope.data.outputPath, await realpath(managed.envelope.data.outputPath))
  assert.ok(existsSync(managed.envelope.data.outputPath))

  // pull 命令成功但主机文件缺失/为空文件处理：缺失 → COMMAND_FAILED；空文件可成功且 bytes=0。
  const missing = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args) => args[2] === 'pull' ? okResult('huh exit 0\n') : undefined })
  let error = await expectErrorCode(missing.registry, 'pull_file', { remotePath: '/sdcard/missing', outputPath: join(missing.temp, 'out', 'missing.bin') }, 'COMMAND_FAILED')
  assert.match(error.message, /未找到拉取文件/)
  const empty = await setup({
    entries: [androidEntry('A1')],
    activeId: 'android:A1',
    onRun: async (args) => { if (args[2] === 'pull') { await writeFile(args[4], Buffer.alloc(0)); return okResult('0 bytes\n') } return undefined }
  })
  const zero = await callTool(empty.registry, 'pull_file', { remotePath: '/sdcard/empty', outputPath: join(empty.temp, 'out', 'zero.bin') })
  assert.equal(zero.envelope.data.bytes, 0)
  assert.equal(zero.envelope.data.sha256, sha256(Buffer.alloc(0)))

  // pull 失败保留 adb 输出。
  const failCtx = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onRun: (args) => args[2] === 'pull' ? failResult(1, 'remote object does not exist') : undefined })
  error = await expectErrorCode(failCtx.registry, 'pull_file', { remotePath: '/sdcard/nope', outputPath: join(failCtx.temp, 'out', 'nope.bin') }, 'COMMAND_FAILED')
  assert.match(error.details.stderr, /remote object does not exist/)
})

// ---------------------------------------------------------------------------
// iOS 适配
// ---------------------------------------------------------------------------

await test('iOS 坐标/旋转纯函数：u=x/width,v=y/height，四向逆旋转、clamp、0..65535 取整', async () => {
  const base = { width: 390, height: 844 }
  const rot0 = iosScreen(iosEntry('U', { rotation: 0, screen: base }).info ? { info: { screen: base, rotation: 0 } } : null, { baseScreen: base })
  assert.deepEqual({ width: rot0.width, height: rot0.height, rotation: rot0.rotation }, { width: 390, height: 844, rotation: 0 })
  const r90 = { width: 844, height: 390, rotation: 90 }
  const r180 = { width: 390, height: 844, rotation: 180 }
  const r270 = { width: 844, height: 390, rotation: 270 }
  assert.deepEqual(iosPointToHid(r90, 100, 50), { x: Math.round((50 / 390) * 65535), y: Math.round((1 - 100 / 844) * 65535) })
  assert.deepEqual(iosPointToHid(r180, 100, 200), { x: Math.round((1 - 100 / 390) * 65535), y: Math.round((1 - 200 / 844) * 65535) })
  assert.deepEqual(iosPointToHid(r270, 100, 50), { x: Math.round((1 - 50 / 390) * 65535), y: Math.round((100 / 844) * 65535) })
  assert.deepEqual(iosPointToHid(rot0, 0, 0), { x: 0, y: 0 })
  assert.deepEqual(iosPointToHid(rot0, 390, 844), { x: 65535, y: 65535 })
  // 归一化到合法像素后不应产生负数或超过 65535。
  for (const screen of [rot0, r90, r180, r270]) {
    for (const [x, y] of [[0, 0], [screen.width - 1, screen.height - 1], [Math.floor(screen.width / 2), Math.floor(screen.height / 2)]]) {
      const point = iosPointToHid(screen, x, y)
      assert.ok(Number.isInteger(point.x) && Number.isInteger(point.y))
      assert.ok(point.x >= 0 && point.x <= 65535 && point.y >= 0 && point.y <= 65535)
    }
  }
  const entrySummary = iosEntry('U', { rotation: 270, screen: base })
  const oriented = iosScreen(entrySummary, entrySummary.target)
  assert.deepEqual({ width: oriented.width, height: oriented.height, rotation: oriented.rotation }, { width: 844, height: 390, rotation: 270 })
  // meta 事件更新 entry.info.rotation 后采用最新旋转，而不是旧 rotation。
  entrySummary.info.rotation = 90
  const latest = iosScreen(entrySummary, entrySummary.target)
  assert.equal(latest.rotation, 90)
  assert.equal(latest.width, 844)
  assert.equal(latest.height, 390)
  assert.equal(iosSwipeSteps(500), 31)
  assert.equal(firstUnmappableIosChar('Hello, 123!\n\r\t'), null)
  assert.equal(firstUnmappableIosChar('中文'), '中')
})

await test('iOS tap/long_press/swipe：按会话最新 rotation 换算 HID；$swipeHid 参数、越界 details 与失败映射', async () => {
  const entry = iosEntry('UDID1', { rotation: 90, screen: { width: 390, height: 844 } })
  const ctx = await setup({
    entries: [entry],
    activeId: 'ios:UDID1',
    androidDevices: [],
    iosDevices: [{ serial: 'UDID1', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  const screen = iosScreen(entry, entry.target)
  assert.equal(screen.width, 844)
  assert.equal(screen.height, 390)

  let res = await callTool(ctx.registry, 'tap', { x: 843, y: 389 })
  assert.deepEqual(res.envelope.data, { x: 843, y: 389, performed: true })
  assert.equal(res.envelope.device.deviceId, 'ios:UDID1')
  assert.equal(res.envelope.device.platform, 'ios')
  assert.equal(res.envelope.device.serial, 'UDID1')
  let call = entry.target.swipes.at(-1)
  const expected = iosPointToHid(screen, 843, 389)
  assert.equal(call.x1, expected.x)
  assert.equal(call.y1, expected.y)
  assert.equal(call.x2, expected.x)
  assert.equal(call.y2, expected.y)
  assert.equal(call.opts.steps, 1)
  assert.equal(call.opts.holdStartMs, 60)
  assert.equal(ctx.hub.dispatchCalls.length, 0)
  assert.equal(ctx.hub.connectCalls.length, 0)

  let error = await expectErrorCode(ctx.registry, 'tap', { x: 844, y: 0 }, 'INVALID_PARAMS')
  assert.deepEqual(error.details.screen, { width: 844, height: 390, rotation: 90 })
  assert.equal(error.details.x, 844)
  await expectErrorCode(ctx.registry, 'tap', { x: 0, y: 390 }, 'INVALID_PARAMS')

  // 模拟 meta 事件：旋转改为 270，下一次手势必须用新旋转和交换后的尺寸。
  entry.info.rotation = 270
  entry.target.rotation = 270
  res = await callTool(ctx.registry, 'long_press', { x: 100, y: 50, durationMs: 1500 })
  assert.deepEqual(res.envelope.data, { x: 100, y: 50, durationMs: 1500, performed: true })
  call = entry.target.swipes.at(-1)
  const expectedLong = iosPointToHid({ width: 844, height: 390, rotation: 270 }, 100, 50)
  assert.equal(call.x1, expectedLong.x)
  assert.equal(call.y1, expectedLong.y)
  assert.equal(call.x2, expectedLong.x)
  assert.equal(call.y2, expectedLong.y)
  assert.equal(call.opts.holdStartMs, 1500)
  assert.equal(call.opts.steps, 1)
  error = await expectErrorCode(ctx.registry, 'long_press', { x: 100, y: 390 }, 'INVALID_PARAMS')
  assert.deepEqual(error.details.screen, { width: 844, height: 390, rotation: 270 })

  res = await callTool(ctx.registry, 'swipe', { fromX: 100, fromY: 50, toX: 700, toY: 350, durationMs: 500, device: 'ios:UDID1' })
  assert.deepEqual(res.envelope.data, { fromX: 100, fromY: 50, toX: 700, toY: 350, durationMs: 500, performed: true })
  call = entry.target.swipes.at(-1)
  const from = iosPointToHid({ width: 844, height: 390, rotation: 270 }, 100, 50)
  const to = iosPointToHid({ width: 844, height: 390, rotation: 270 }, 700, 350)
  assert.deepEqual({ x1: call.x1, y1: call.y1, x2: call.x2, y2: call.y2, opts: call.opts }, { x1: from.x, y1: from.y, x2: to.x, y2: to.y, opts: { steps: iosSwipeSteps(500), durationMs: 500, holdStartMs: 20, holdEndMs: 0 } })
  error = await expectErrorCode(ctx.registry, 'swipe', { fromX: 10, fromY: 20, toX: 844, toY: 50 }, 'INVALID_PARAMS')
  assert.equal(error.details.fromX, 10)
  assert.equal(error.details.toX, 844)
  assert.equal(error.details.x, 844)

  // $swipeHid 返回 false → COMMAND_FAILED；抛异常同样 COMMAND_FAILED；不放行假成功。
  const falseEntry = iosEntry('UDID2', { swipeResult: false })
  const falseCtx = await setup({ entries: [falseEntry], activeId: 'ios:UDID2', androidDevices: [], iosDevices: [{ serial: 'UDID2', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }] })
  error = await expectErrorCode(falseCtx.registry, 'tap', { x: 1, y: 2 }, 'COMMAND_FAILED')
  assert.equal(error.retryable, false)
  assert.match(error.message, /未.*确认/)
  const throwEntry = iosEntry('UDID3', { swipeBehavior: async () => { throw new Error('socket closed') } })
  const throwCtx = await setup({ entries: [throwEntry], activeId: 'ios:UDID3', androidDevices: [], iosDevices: [{ serial: 'UDID3', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }] })
  error = await expectErrorCode(throwCtx.registry, 'swipe', { fromX: 1, fromY: 2, toX: 3, toY: 4 }, 'COMMAND_FAILED')
  assert.match(error.details.reason, /socket closed/)
})

await test('iOS press_key/notification_panel/input_text：复用 sidecar 控制，按平台矩阵返回 NOT_SUPPORTED', async () => {
  const entry = iosEntry('UDID1')
  const ctx = await setup({
    entries: [entry],
    activeId: 'ios:UDID1',
    androidDevices: [],
    iosDevices: [{ serial: 'UDID1', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  const expectedKinds = { home: 'home', recents: 'app-switcher', volume_up: 'volume-up', volume_down: 'volume-down' }
  for (const [key, kind] of Object.entries(expectedKinds)) {
    const res = await callTool(ctx.registry, 'press_key', { key })
    assert.deepEqual(res.envelope.data, { key, delivered: true })
    assert.deepEqual(resultLastDispatch(ctx.hub), { kind })
  }
  for (const key of ['back', 'volume_mute']) {
    const error = await expectErrorCode(ctx.registry, 'press_key', { key }, 'NOT_SUPPORTED')
    assert.equal(error.details.platform, 'ios')
    assert.equal(error.details.operation, 'press_key')
    assert.equal(error.retryable, false)
  }

  let res = await callTool(ctx.registry, 'notification_panel', {})
  assert.deepEqual(res.envelope.data, { panel: 'notifications', action: 'open', applied: true })
  assert.deepEqual(resultLastDispatch(ctx.hub), { kind: 'notifications' })
  res = await callTool(ctx.registry, 'notification_panel', { panel: 'control_center', action: 'open' })
  assert.deepEqual(res.envelope.data, { panel: 'control_center', action: 'open', applied: true })
  assert.deepEqual(resultLastDispatch(ctx.hub), { kind: 'control-center' })
  for (const args of [{ panel: 'quick_settings' }, { panel: 'notifications', action: 'close' }, { panel: 'control_center', action: 'close' }]) {
    const error = await expectErrorCode(ctx.registry, 'notification_panel', args, 'NOT_SUPPORTED')
    assert.equal(error.details.platform, 'ios')
    assert.equal(error.details.operation, 'notification_panel')
  }

  const before = ctx.hub.dispatchCalls.length
  res = await callTool(ctx.registry, 'input_text', { text: 'Hi, world!\n' })
  assert.deepEqual(res.envelope.data, { characters: 11, delivered: true })
  assert.deepEqual(resultLastDispatch(ctx.hub), { kind: 'text', text: 'Hi, world!\n' })
  assert.equal(ctx.hub.dispatchCalls.length, before + 1)

  for (const text of ['你好', 'abc中文def', '😀', 'ok\u0001bad']) {
    const error = await expectErrorCode(ctx.registry, 'input_text', { text }, 'NOT_SUPPORTED')
    assert.equal(error.details.platform, 'ios')
    assert.equal(error.details.operation, 'input_text')
    assert.match(error.message, /整次输入已拒绝/)
  }
  assert.equal(ctx.hub.dispatchCalls.length, before + 1, '不可映射整次拒绝时必须没有 dispatch / 部分输入')
  await expectErrorCode(ctx.registry, 'input_text', { text: '' }, 'INVALID_PARAMS')
  await expectErrorCode(ctx.registry, 'input_text', { text: 'a'.repeat(4097) }, 'INVALID_PARAMS')
  // 4096 个 ASCII 码点本身是合法边界，完整一次下发。
  const maxAscii = 'a'.repeat(4096)
  res = await callTool(ctx.registry, 'input_text', { text: maxAscii })
  assert.equal(res.envelope.data.characters, 4096)
  assert.equal(entry.target.controls.at(-1).text, maxAscii)

  // handleControl/dispatch 返回 false → COMMAND_FAILED；dispatch 抛会话错误 → SESSION_ERROR。
  const falseCtx = await setup({ entries: [iosEntry('UDIDF', { handleControl: async () => false })], activeId: 'ios:UDIDF', androidDevices: [], iosDevices: [{ serial: 'UDIDF', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }] })
  let error = await expectErrorCode(falseCtx.registry, 'press_key', { key: 'home' }, 'COMMAND_FAILED')
  assert.equal(error.retryable, false)
  error = await expectErrorCode(falseCtx.registry, 'input_text', { text: 'abc' }, 'COMMAND_FAILED')
  const brokenCtx = await setup({
    entries: [iosEntry('UDIDB')],
    activeId: 'ios:UDIDB',
    androidDevices: [],
    iosDevices: [{ serial: 'UDIDB', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }],
    dispatchImpl: async () => { const err = new Error('sidecar 会话已结束'); err.status = 409; throw err }
  })
  error = await expectErrorCode(brokenCtx.registry, 'press_key', { key: 'home' }, 'SESSION_ERROR')
  assert.equal(error.retryable, true)
  assert.match(error.details.reason, /sidecar 会话已结束/)
})

function resultLastDispatch(hub) {
  return hub.dispatchCalls.at(-1).message
}

await test('iOS 不支持矩阵：screenshot/record/install/uninstall/push/pull/screen_on/screen_off/unlock → NOT_SUPPORTED，不建会话不改焦点', async () => {
  const ctx = await setup({
    androidDevices: [],
    iosDevices: [{ serial: 'UDID1', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }]
  })
  const cases = [
    ['screenshot', { device: 'ios:UDID1' }],
    ['screenshot', { device: 'ios:UDID1', outputPath: join(ctx.temp, 'a.png') }],
    ['record_screen', { device: 'ios:UDID1', durationSec: 2, outputPath: join(ctx.temp, 'a.mp4') }],
    ['install_app', { device: 'ios:UDID1', apkPath: join(ctx.temp, 'missing.apk') }],
    ['uninstall_app', { device: 'ios:UDID1', packageName: 'com.example.app' }],
    ['push_file', { device: 'ios:UDID1', localPath: join(ctx.temp, 'missing.bin'), remotePath: '/sdcard/x' }],
    ['pull_file', { device: 'ios:UDID1', remotePath: '/sdcard/x', outputPath: join(ctx.temp, 'x.bin') }],
    ['screen_on', { device: 'ios:UDID1' }],
    ['screen_off', { device: 'ios:UDID1' }],
    ['unlock', { device: 'ios:UDID1' }]
  ]
  for (const [tool, args] of cases) {
    const error = await expectErrorCode(ctx.registry, tool, args, 'NOT_SUPPORTED')
    assert.equal(error.retryable, false)
    assert.deepEqual(Object.keys(error.details).sort(), ['operation', 'platform', 'reason'])
    assert.equal(error.details.platform, 'ios')
    assert.equal(error.details.operation, tool)
    assert.ok(error.details.reason.length > 4)
    assert.match(error.message, /iPhone 不支持/)
  }
  assert.equal(ctx.hub.connectCalls.length, 0)
  assert.equal(ctx.hub.activeId, null)
  assert.equal(ctx.hub.activateCalls.length, 0)
  assert.equal(ctx.adb.calls.length, 0)
})

await test('iOS get_device_state 与 select_device 自动确保会话（activate:false）；状态字段为 null + STATE_PARTIAL；无 rotation 变化时按最新元数据', async () => {
  const makeRotatingConnect = (params, hub) => {
    const entry = iosEntry(params.serial, { rotation: 0, screen: { width: 390, height: 844 } })
    // 模拟 sidecar ready 后收到 meta：rotation 变 270。
    entry.info.rotation = 270
    entry.target.rotation = 270
    hub.entries.set(entry.id, entry)
    return { ...entry.info, deviceId: entry.id }
  }
  const ctx = await setup({
    androidDevices: [],
    iosDevices: [{ serial: 'UDID1', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }],
    connectBehavior: makeRotatingConnect
  })
  const stateRes = await callTool(ctx.registry, 'get_device_state', { device: 'ios:UDID1' })
  const data = stateRes.envelope.data
  assert.equal(data.deviceId, 'ios:UDID1')
  assert.equal(data.platform, 'ios')
  assert.equal(data.serial, 'UDID1')
  assert.equal(data.model, 'iPhone')
  assert.equal(data.connection, 'usb')
  assert.deepEqual(data.screen, { width: 844, height: 390, rotation: 270 })
  assert.equal(data.screenOn, null)
  assert.equal(data.locked, null)
  assert.equal(data.foregroundApp, null)
  assert.deepEqual(data.session, { state: 'running', active: false, mode: 'coredevice', deviceName: 'Test iPhone', screen: { width: 390, height: 844 }, rotation: 270 })
  assert.ok(stateRes.envelope.warnings.some((warning) => warning.code === 'STATE_PARTIAL'))
  assert.equal(ctx.hub.connectCalls.length, 1)
  assert.deepEqual(ctx.hub.connectCalls[0], { platform: 'ios', serial: 'UDID1', mode: 'auto', activate: false })
  assert.equal(ctx.hub.activeId, null, 'get_device_state 自动补会话不得抢默认焦点')
  assert.equal(ctx.hub.activateCalls.length, 0)

  const selectRes = await callTool(ctx.registry, 'select_device', { device: 'ios:UDID1' })
  assert.equal(selectRes.envelope.data.selected, true)
  assert.equal(selectRes.envelope.data.activeId, 'ios:UDID1')
  assert.equal(selectRes.envelope.data.previousDeviceId, null)
  assert.equal(ctx.hub.activeId, 'ios:UDID1')
  assert.equal(selectRes.envelope.data.session.state, 'running')
  assert.equal(selectRes.envelope.data.session.platform, 'ios')
  assert.equal(selectRes.envelope.data.session.mode, 'coredevice')
  assert.equal(selectRes.envelope.data.session.rotation, 270)
  assert.deepEqual(selectRes.envelope.data.session.screen, { width: 390, height: 844 })
  // 第二次 select：已 running 直接复用，不重复 connect，previous 是旧 activeId。
  const again = await callTool(ctx.registry, 'select_device', { device: 'ios:UID1'.replace('UID1', 'UDID1') })
  assert.equal(again.envelope.data.previousDeviceId, 'ios:UDID1')
  assert.equal(again.envelope.data.activeId, 'ios:UDID1')
  assert.equal(ctx.hub.connectCalls.length, 1)

  // iOS 会话连接失败 → SESSION_ERROR retryable。
  const failCtx = await setup({
    androidDevices: [],
    iosDevices: [{ serial: 'UDIDX', state: 'device', model: 'iPhone', platform: 'ios', connection: 'usb' }],
    connectBehavior: async () => { const err = new Error('sidecar 启动失败：未找到 Python 运行时'); err.status = 500; throw err }
  })
  let error = await expectErrorCode(failCtx.registry, 'get_device_state', { device: 'ios:UDIDX' }, 'SESSION_ERROR')
  assert.equal(error.retryable, true)
  assert.match(error.details.reason, /sidecar 启动失败/)
  error = await expectErrorCode(failCtx.registry, 'select_device', { device: 'ios:UDIDX' }, 'SESSION_ERROR')
  assert.equal(failCtx.hub.activeId, null)
})

await test('select_device：解析→自动确保会话(activate:false)→activate；仅它修改默认焦点；返回 previousDeviceId 与 session', async () => {
  const entries = [androidEntry('A1', { info: { mode: 'scrcpy' } })]
  const ctx = await setup({
    entries,
    activeId: 'android:A1',
    androidDevices: [
      { serial: 'A1', state: 'device', model: 'P1', platform: 'android', connection: 'usb' },
      { serial: 'A2', state: 'device', model: 'P2', platform: 'android', connection: 'wifi' }
    ],
    settings: { mode: 'auto' }
  })
  const res = await callTool(ctx.registry, 'select_device', { device: 'A2' })
  const data = res.envelope.data
  assert.equal(data.selected, true)
  assert.equal(data.activeId, 'android:A2')
  assert.equal(data.previousDeviceId, 'android:A1')
  assert.equal(ctx.hub.activeId, 'android:A2')
  assert.equal(res.envelope.device.deviceId, 'android:A2')
  assert.equal(ctx.hub.connectCalls.length, 1)
  assert.deepEqual(ctx.hub.connectCalls[0], { platform: 'android', serial: 'A2', mode: 'auto', activate: false })
  assert.deepEqual(ctx.hub.activateCalls, ['android:A2'])
  assert.equal(data.session.state, 'running')
  assert.equal(data.session.platform, 'android')
  assert.equal(data.session.serial, 'A2')
  assert.equal(data.session.deviceId, 'android:A2')
  assert.equal(data.session.mode, 'scrcpy')
  assert.equal(data.session.deviceName, 'Fake Android')
  assert.deepEqual(data.session.screen, { width: 1080, height: 1920 })
  assert.equal(data.session.audio, false)
  // 再次 select 同一设备：previousDeviceId 是当前 activeId。
  const again = await callTool(ctx.registry, 'select_device', { device: 'android:A2' })
  assert.equal(again.envelope.data.previousDeviceId, 'android:A2')
  assert.equal(again.envelope.data.activeId, 'android:A2')
  assert.equal(ctx.hub.connectCalls.length, 1)

  // 自动连接失败不激活、不改焦点。
  const failCtx = await setup({
    entries: [androidEntry('A1')],
    activeId: 'android:A1',
    androidDevices: [{ serial: 'A1', state: 'device', model: 'P1', platform: 'android', connection: 'usb' }, { serial: 'A2', state: 'device', model: 'P2', platform: 'android', connection: 'usb' }],
    connectBehavior: async () => { throw new Error('scrcpy 启动失败') }
  })
  const error = await expectErrorCode(failCtx.registry, 'select_device', { device: 'android:A2' }, 'SESSION_ERROR')
  assert.equal(error.retryable, true)
  assert.equal(failCtx.hub.activeId, 'android:A1')
  assert.equal(failCtx.hub.activateCalls.length, 0)
})

await test('ensureSession 等待已有 connecting 任务完成；失败/取消/超时映射 SESSION_ERROR', async () => {
  const target = androidEntry('A1', { state: 'connecting' })
  let release
  target.task = new Promise((resolvePromise) => { release = resolvePromise })
  const ctx = await setup({ entries: [target], activeId: 'android:A1' })
  const pending = callTool(ctx.registry, 'input_text', { device: 'android:A1', text: '中文' })
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
  target.state = 'running'
  release({ deviceId: 'android:A1' })
  const res = await pending
  assert.deepEqual(res.envelope.data, { characters: 2, delivered: true })
  assert.equal(ctx.hub.connectCalls.length, 0, '已有 connecting 会话应等待其任务而不是重复 connect')

  const failing = androidEntry('A1', { state: 'connecting' })
  failing.task = Promise.reject(new Error('连接被拒绝'))
  failing.task.catch(() => {})
  const failCtx = await setup({ entries: [failing], activeId: 'android:A1' })
  const error = await expectErrorCode(failCtx.registry, 'select_device', { device: 'android:A1' }, 'SESSION_ERROR')
  assert.match(error.details.reason, /连接被拒绝/)
  assert.equal(failCtx.hub.connectCalls.length, 0)

  const cancelling = await setup({ entries: [], activeId: null, androidDevices: [{ serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' }], connectBehavior: async () => null })
  const cancelError = await expectErrorCode(cancelling.registry, 'select_device', { device: 'android:A1' }, 'SESSION_ERROR')
  assert.equal(cancelError.retryable, true)
  // Android 不需要会话的工具绝不自动 connect。
  await callTool(cancelling.registry, 'press_key', { device: 'android:A1', key: 'home' })
})

// ---------------------------------------------------------------------------
// 真实 SessionHub 兼容（activate:false 不抢焦点）
// ---------------------------------------------------------------------------

await test('与真实 SessionHub 兼容：activate:false 不写 activeId，普通 connect 旧语义不变，dispatch 不看焦点', async () => {
  const { SessionHub } = await import('../lib/core/session-hub.js')
  let active = false
  const provider = {
    android: {
      async startSession({ serial, wire }) {
        const target = Object.assign(new EventEmitter(), { platform: 'android', mode: 'scrcpy', serial, deviceName: 'Real-ISH', screen: { width: 1080, height: 1920 }, audioCodec: null, async handleControl(message) { target.last = message; return true }, async stop() { active = false } })
        wire?.(target, 'scrcpy')
        return { session: target, info: { state: 'running', platform: 'android', mode: 'scrcpy', serial, deviceName: target.deviceName, screen: target.screen, audio: false, deviceId: `android:${serial}` } }
      }
    },
    ios: { async startSession() { throw new Error('not used') } }
  }
  const hub = new SessionHub({ providers: provider, autoTimers: false, warn: () => {} })
  const adb = makeFakeAdb()
  const androidProvider = { status: async () => ({ ok: true, error: '', preparing: false, devices: [{ serial: 'A1', state: 'device', model: 'P', platform: 'android', connection: 'usb' }] }), deviceTools: createAndroidDeviceTools({ getAdb: () => adb }) }
  const iosProvider = { status: async () => ({ ok: true, error: '', preparing: false, devices: [] }) }
  const registry = createPhoneActions({ hub, android: androidProvider, ios: iosProvider, getSettings: () => ({ mode: 'auto', outputDir: join(temps[0], 'realhub') }), env: {} })
  // 通过真实 hub 自动确保会话：activeId 保持 null。
  const entry = androidEntry('OTHER_SHOULD_NOT_BE_USED')
  // android 输入中文需要 scrcpy；真实 provider 返回 scrcpy target（不启动 worker）。
  const res = await callTool(registry, 'input_text', { device: 'android:A1', text: '中文测试' })
  assert.equal(res.envelope.data.delivered, true)
  assert.equal(hub.activeId, null, 'activate:false 在真实 SessionHub 中也不能抢默认焦点')
  assert.equal(hub.entries.get('android:A1')?.state, 'running')
  assert.equal(hub.entries.get('android:A1').target.last.kind, 'text')
  // dispatch 可在非 activeId 上工作；旧 control 仍要求 activeId。
  const dispatched = await hub.dispatch('android:A1', { kind: 'text', text: 'x' })
  assert.equal(dispatched, true)
  await assert.rejects(() => hub.control('android:A1', { kind: 'text', text: 'x' }), /焦点/)
  // select 才切换 activeId。
  const selected = await callTool(registry, 'select_device', { device: 'android:A1' })
  assert.equal(selected.envelope.data.previousDeviceId, null)
  assert.equal(selected.envelope.data.activeId, 'android:A1')
  assert.equal(hub.activeId, 'android:A1')
  // 普通 connect 旧语义仍会设为 active：另一台设备直接 hub.connect。
  provider.android.startSession = async ({ serial, wire }) => {
    const target = Object.assign(new EventEmitter(), { platform: 'android', mode: 'scrcpy', serial, deviceName: 'B', screen: { width: 1080, height: 1920 }, async handleControl() { return true }, async stop() {} })
    wire?.(target, 'scrcpy')
    return { session: target, info: { state: 'running', platform: 'android', mode: 'scrcpy', serial, deviceName: 'B', screen: target.screen, audio: false, deviceId: `android:${serial}` } }
  }
  await hub.connect({ platform: 'android', serial: 'B2', mode: 'auto' })
  assert.equal(hub.activeId, 'android:B2', '普通 connect 旧语义：切换 activeId')
  assert.equal(entry.id, 'android:OTHER_SHOULD_NOT_BE_USED')
  await hub.dispose()
})

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

// 自动打开投屏事件：主动操作在开始前广播 operation-start（目标设备），只读动作与失败不广播 start；完成成功后广播 operation 并写入历史。
await test('自动打开事件：tap 在操作前广播 operation-start 与目标设备，完成后广播 operation；list-devices 不广播', async () => {
  const events = []
  const { registry } = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onEvent: (event) => events.push(event) })
  const listed = await registry.call('list-devices', {})
  assert.equal(listed.ok, true)
  assert.equal(events.length, 0, '只读动作不触发自动打开')
  const tapped = await registry.call('tap', { x: 10, y: 20 })
  assert.equal(tapped.ok, true)
  assert.equal(events.length, 2)
  assert.equal(events[0].type, 'operation-start')
  assert.equal(events[0].action, 'tap')
  assert.equal(events[0].device.deviceId, 'android:A1')
  assert.equal(events[1].type, 'operation')
  assert.equal(events[1].record.ok, true)
  assert.equal(events[1].record.action, 'tap')
  assert.equal(events[1].record.device.deviceId, 'android:A1')
})

await test('自动打开事件：失败操作不广播 operation-start，不把失败当作主动操作事件', async () => {
  const events = []
  const { registry } = await setup({ entries: [androidEntry('A1')], activeId: 'android:A1', onEvent: (event) => events.push(event) })
  const failed = await registry.call('tap', { x: 99999, y: 20 })
  assert.equal(failed.ok, false)
  assert.equal(events.length, 0, '参数校验失败/未解析到目标时不广播自动打开事件')
  // 历史仍记录失败（动作/错误码/无设备）。
  const history = registry.history.list()
  assert.equal(history.total, 1)
  assert.equal(history.records[0].ok, false)
})

for (const temp of temps) {
  try { await rm(temp, { recursive: true, force: true }) } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
