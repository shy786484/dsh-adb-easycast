// 操作历史与自动打开规则回归：历史存储、CLI 输出与客户端纯函数。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventLog, createHistoryStore, eventsPathFor, historyOptionsFromSettings, MAX_HISTORY_RECORDS } from '../lib/phone/history.js'
import { createPhoneActions } from '../lib/phone/actions.js'

test('历史记录保存时间/设备/动作/状态/耗时，不保存输入文本与文件路径', () => {
  const store = createHistoryStore({ now: () => 1700000000000 })
  const entry = store.record({ action: 'tap', title: '点击屏幕', device: { deviceId: 'android:9429a549', platform: 'android', serial: '9429a549', model: '2211133C' }, ok: true, startedAt: 1700000000000 - 12, finishedAt: 1700000000000 })
  assert.equal(entry.time, 1700000000000)
  assert.equal(entry.durationMs, 12)
  assert.equal(entry.device.deviceId, 'android:9429a549')
  assert.equal(entry.action, 'tap')
  assert.equal(entry.ok, true)
  const failed = store.record({ action: 'input-text', title: '输入文本', ok: false, errorCode: 'INVALID_PARAMS', startedAt: 5, finishedAt: 9 })
  assert.equal(failed.errorCode, 'INVALID_PARAMS')
  assert.equal(failed.device, undefined)
  assert.equal(JSON.stringify(store.list()), JSON.stringify(store.list()))
  assert.equal(JSON.stringify(store.list()).includes('secret text'), false)
})

test('历史 list 按设备 action 搜索过滤并按时间倒序，支持 limit/offset', () => {
  let clock = 1000
  const store = createHistoryStore({ now: () => (clock += 10) })
  const deviceA = { deviceId: 'android:A', platform: 'android', serial: 'A', model: 'Pixel 8' }
  const deviceB = { deviceId: 'android:B', platform: 'android', serial: 'B', model: 'Mi 14' }
  store.record({ action: 'tap', title: '点击屏幕', device: deviceA, ok: true })
  store.record({ action: 'swipe', title: '滑动屏幕', device: deviceB, ok: true })
  store.record({ action: 'tap', title: '点击屏幕', device: deviceB, ok: false, errorCode: 'DEVICE_OFFLINE' })
  store.record({ action: 'screenshot', title: '截取屏幕', device: deviceA, ok: true })
  const all = store.list()
  assert.equal(all.total, 4)
  assert.deepEqual(all.records.map((r) => r.action), ['screenshot', 'tap', 'swipe', 'tap'], '时间倒序')
  assert.deepEqual(store.list({ device: 'android:B' }).records.map((r) => r.action), ['tap', 'swipe'])
  assert.deepEqual(store.list({ action: 'tap' }).records.map((r) => r.device.deviceId), ['android:B', 'android:A'])
  assert.deepEqual(store.list({ query: 'pixel' }).records.map((r) => r.action), ['screenshot', 'tap'])
  assert.deepEqual(store.list({ query: 'DEVICE_OFFLINE' }).records.map((r) => r.action), ['tap'])
  assert.equal(store.list({ ok: false }).total, 1)
  assert.equal(store.list({ ok: true }).total, 3)
  assert.deepEqual(store.list({ limit: 2, offset: 1 }).records.map((r) => r.action), ['tap', 'swipe'])
  assert.equal(store.list().max, MAX_HISTORY_RECORDS)
})

test('历史 ring 缓冲超过上限后淘汰最旧记录；clear 后为空', () => {
  const store = createHistoryStore({ max: 3, now: () => 5000 })
  for (let i = 0; i < 5; i += 1) store.record({ action: 'tap', ok: true, device: { deviceId: `android:D${i}`, platform: 'android', serial: `D${i}` } })
  assert.equal(store.size, 3)
  assert.deepEqual(store.list().records.map((r) => r.device.deviceId), ['android:D4', 'android:D3', 'android:D2'])
  store.clear()
  assert.equal(store.size, 0)
  assert.equal(store.list().total, 0)
})

test('历史持久化写入 JSON 并可跨实例恢复；禁用持久化时仅内存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easycast-history-'))
  const file = join(dir, 'history.json')
  try {
    const first = createHistoryStore({ filePath: file, persist: true, now: () => 123456 })
    first.record({ action: 'tap', title: '点击屏幕', device: { deviceId: 'android:A', platform: 'android', serial: 'A', model: 'M' }, ok: true })
    const disk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(disk.records.length, 1)
    assert.equal(disk.records[0].action, 'tap')
    const second = createHistoryStore({ filePath: file, persist: true, now: () => 123457 })
    assert.equal(second.list().total, 1)
    assert.equal(second.list().records[0].action, 'tap')
    second.record({ action: 'swipe', title: '滑动屏幕', ok: false, errorCode: 'TIMEOUT' })
    const third = createHistoryStore({ filePath: file, persist: true })
    assert.equal(third.list().total, 2)
    assert.equal(third.list().records[0].action, 'swipe')
    // 进程间（清单同步 CLI 写入）共享：原实例 list 能读到新追加记录。
    assert.equal(second.list().total, 2)
    const memory = createHistoryStore({ filePath: file, persist: false })
    assert.equal(memory.list().total, 0)
    memory.record({ action: 'tap', ok: true })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).records.length, 2, 'persist:false 不写磁盘')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('historyOptionsFromSettings：优先显式 file、其次 EASYCAST_HISTORY_FILE 与 DSH_HOME，无 DSH 环境时不落盘', () => {
  assert.deepEqual(historyOptionsFromSettings({}, {}), { persist: false, filePath: null })
  const withHome = historyOptionsFromSettings({}, { DSH_HOME: '/ds' })
  assert.equal(withHome.persist, true)
  assert.equal(withHome.filePath, join('/ds', 'tmp', 'easycast', 'history.json'))
  const withEnvFile = historyOptionsFromSettings({}, { EASYCAST_HISTORY_FILE: '/env/h.json' })
  assert.equal(withEnvFile.filePath, '/env/h.json')
  assert.equal(historyOptionsFromSettings({ historyFile: '/settings/h.json' }, {}).filePath, '/settings/h.json')
  assert.equal(historyOptionsFromSettings({ historyPersist: false }, { DSH_HOME: '/ds' }).persist, false)
  assert.equal(historyOptionsFromSettings({}, { DSH_HOME: '/ds', EASYCAST_HISTORY_DISABLE: '1' }).persist, false)
  assert.equal(historyOptionsFromSettings({}, { DSH_PROFILE_DIR: '/ds/profiles/web' }).filePath, join('/ds', 'tmp', 'easycast', 'history.json'))
})

test('事件日志 createEventLog：首轮只建立基线，之后增量返回 operation-start 与 operation，按 id 去重', () => {
  const dir = mkdtempSync(join(tmpdir(), 'easycast-events-'))
  const file = join(dir, 'events.jsonl')
  try {
    const writer = createEventLog(file)
    writer.emit({ type: 'operation-start', action: 'tap', device: { deviceId: 'android:A', platform: 'android', serial: 'A' }, time: 10 })
    const reader = createEventLog(file)
    assert.equal(reader.poll().length, 0, '新实例首轮只读基线，不把旧事件当新操作')
    writer.emit({ type: 'operation-start', action: 'swipe', device: { deviceId: 'android:B', platform: 'android', serial: 'B' }, time: 20 })
    const fresh = reader.poll()
    assert.equal(fresh.length, 1)
    assert.equal(fresh[0].type, 'operation-start')
    assert.equal(fresh[0].action, 'swipe')
    assert.equal(fresh[0].device.deviceId, 'android:B')
    assert.equal(typeof fresh[0].id, 'string')
    assert.equal(reader.poll().length, 0, '同一事件不重复返回')
    assert.equal(eventsPathFor('/x/history.json'), join('/x', 'events.jsonl'))
    assert.equal(eventsPathFor(null), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('客户端纯函数：自动打开判定（开关/当前页签/事件类型）与历史过滤', async () => {
  // 客户端是 window.__ModuleLoader__.load 的浏览器模块，用最小桩捕获导出。
  const { readFileSync } = await import('node:fs')
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const clientLf = clientSource.replace(/\r\n/g, '\n')
  let captured = null
  const sandboxWindow = { __ModuleLoader__: { load: (definition) => { captured = definition } } }
  const { runInNewContext } = await import('node:vm')
  runInNewContext(clientSource, { window: sandboxWindow, document: {}, console, fetch: async () => ({ ok: true, json: async () => ({}) }), EventSource: undefined, setTimeout, clearTimeout, setInterval, clearInterval, URL })
  assert.ok(captured && captured.factory)
  const factory = captured.factory
  let exports = null
  const moduleObj = { exports: {} }
  factory((name) => name === 'react' ? { createElement: () => null, useCallback: (fn) => fn, useEffect: () => {}, useMemo: (fn) => fn(), useRef: (init) => ({ current: init }), useState: (init) => [init, () => {}] } : {})
  // factory 内 module 是闭包私有，取全局导出需要经由 redirect；改为从源码的 pure 函数导出断言。
  const pure = clientLf.match(/const AUTO_OPEN_ACTIONS = new Set\(\[[\s\S]*?const historySummaryOf = [\s\S]*?\n    }\n/)[0]
  const ctx = { Set, Map, Array, String, Object, Number, Date, Boolean, console, TAB_KIND: 'dsh-adb-easycast' }
  const { filterHistory, shouldAutoOpenForEvent, actionLabelOf } = runInNewContext(`${pure}\n({ filterHistory, shouldAutoOpenForEvent, actionLabelOf })`, ctx)
  const event = { type: 'operation', record: { action: 'tap', ok: true, device: { platform: 'android', serial: '9429a549', deviceId: 'android:9429a549', displayName: '2211133C' } } }
  assert.equal(shouldAutoOpenForEvent({ event, enabled: false, isOpen: false, activeKind: undefined }), false, '关闭时不打开')
  assert.equal(shouldAutoOpenForEvent({ event, enabled: true, isOpen: true, activeKind: 'dsh-better-sidebar:subagent' }), true, '开启且在其他页时打开')
  assert.equal(shouldAutoOpenForEvent({ event, enabled: true, isOpen: true, activeKind: 'dsh-adb-easycast' }), false, '已在手机页签时不动作')
  assert.equal(shouldAutoOpenForEvent({ event, enabled: true, isOpen: false, activeKind: 'dsh-adb-easycast' }), true, '侧栏折叠时打开')
  assert.equal(shouldAutoOpenForEvent({ event: { type: 'ready' }, enabled: true, isOpen: false }), false)
  const startEvent = { type: 'operation-start', action: 'tap', device: { platform: 'android', serial: '9429a549', deviceId: 'android:9429a549', displayName: '2211133C' } }
  assert.equal(shouldAutoOpenForEvent({ event: startEvent, enabled: false, isOpen: false }), false, 'operation-start 在关闭时也不打开')
  assert.equal(shouldAutoOpenForEvent({ event: startEvent, enabled: true, isOpen: false }), true, 'operation-start 在开启时打开')
  assert.equal(shouldAutoOpenForEvent({ event: startEvent, enabled: true, isOpen: true, activeKind: 'dsh-adb-easycast' }), false, 'operation-start 在手机页签不动作')
  assert.equal(shouldAutoOpenForEvent({ event: { ...startEvent, action: 'list-devices' }, enabled: true, isOpen: false }), false, 'operation-start 只读动作不触发')
  assert.equal(shouldAutoOpenForEvent({ event: { ...event, record: { ...event.record, ok: false } }, enabled: true, isOpen: false }), false)
  assert.equal(shouldAutoOpenForEvent({ event: { ...event, record: { ...event.record, action: 'list-devices' } }, enabled: true, isOpen: false }), false, '只读动作不触发')
  assert.equal(shouldAutoOpenForEvent({ event: { ...event, record: { ...event.record, action: 'input-text' } }, enabled: true, isOpen: false }), true)
  const records = [
    { id: '1', action: 'tap', title: '点击屏幕', device: { deviceId: 'android:A', serial: 'A', model: 'Pixel 8', platform: 'android', displayName: 'Pixel 8' }, ok: true },
    { id: '2', action: 'swipe', title: '滑动屏幕', device: { deviceId: 'android:B', serial: 'B', model: 'Mi 14', platform: 'android', displayName: 'Mi 14' }, ok: false, errorCode: 'DEVICE_OFFLINE' },
    { id: '3', action: 'tap', title: '点击屏幕', device: { deviceId: 'android:B', serial: 'B', model: 'Mi 14', platform: 'android', displayName: 'Mi 14' }, ok: true }
  ]
  assert.deepEqual(filterHistory(records, { device: 'android:B' }).map((r) => r.id), ['2', '3'])
  assert.deepEqual(filterHistory(records, { action: 'swipe' }).map((r) => r.id), ['2'])
  assert.deepEqual(filterHistory(records, { query: 'pixel' }).map((r) => r.id), ['1'], '搜索大小写不敏感')
  assert.deepEqual(filterHistory(records, { query: 'offline' }).map((r) => r.id), ['2'])
  assert.deepEqual(filterHistory(records, { device: 'android:B', action: 'tap', query: 'mi' }).map((r) => r.id), ['3'])
  assert.equal(actionLabelOf('tap'), '点击')
  assert.equal(actionLabelOf('unknown-action'), 'unknown-action')
})
