// skill 包与 CLI 回归：验证 DSH skill provider 注册、SKILL.md 上下文、CLI 参数解析与独立运行时设置。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { registerSkillProvider, installSkillProvider } from '../lib/skill-provider.js'
import { parseCliArgs, runCli } from '../lib/phone/cli.js'
import { standaloneSettingsFromEnv } from '../lib/phone/runtime.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const skillScript = join(root, 'skills', 'easycast-phone', 'scripts', 'easycast.mjs')

test('skill provider 注册 easycast-phone，并返回完整上下文与资源目录', async () => {
  let provider = null
  const skills = { registerProvider: (factory) => { provider = factory({}); return () => { provider = null } } }
  const dispose = registerSkillProvider(skills)
  assert.ok(provider)
  const candidates = await provider.list({})
  assert.equal(candidates.length, 1)
  const candidate = candidates[0]
  assert.equal(candidate.name, 'easycast-phone')
  assert.match(candidate.description, /操作已连接的 Android 手机或 iPhone/)
  assert.match(candidate.description, /操作手机|控制手机|点手机屏幕/)
  assert.equal(candidate.invocation.modelInvocable, true)
  assert.equal(candidate.invocation.userInvocable, true)
  assert.equal(candidate.provider, 'dsh-adb-easycast')
  assert.ok(candidate.locator.endsWith(join('skills', 'easycast-phone')))
  const loaded = await provider.get(candidate, {})
  assert.equal(loaded.name, 'easycast-phone')
  assert.equal(loaded.resourceBase.kind, 'directory')
  assert.equal(loaded.resourceBase.path, candidate.locator)
  for (const phrase of ['何时使用', '何时不要使用', '调用方式', '可用动作与参数', '调用示例', '环境与安全边界']) {
    assert.ok(loaded.content.includes(phrase), `SKILL.md 缺少章节：${phrase}`)
  }
  for (const action of ['list-devices', 'select-device', 'get-device-state', 'tap', 'long-press', 'swipe', 'screenshot', 'press-key', 'screen-on', 'screen-off', 'unlock', 'record-screen', 'install-app', 'uninstall-app', 'notification-panel', 'input-text', 'push-file', 'pull-file']) {
    assert.ok(loaded.content.includes(action), `SKILL.md 缺少动作：${action}`)
  }
  assert.match(loaded.content, /不要绕过锁屏凭据/)
  assert.match(loaded.content, /node <资源目录>\/scripts\/easycast\.mjs/)
  dispose()
  assert.equal(provider, null)
})

test('installSkillProvider 通过 ctx.inject([skills]) 注册并在 effect 清理时释放', () => {
  let provider = null
  let cleanup = null
  const skills = { registerProvider: (factory) => { provider = factory({}); return () => { provider = null } } }
  const ctx = {
    inject: (deps, callback) => {
      assert.deepEqual(deps, ['skills'])
      callback({ skills, effect: (fn) => { cleanup = fn() } })
    }
  }
  installSkillProvider(ctx)
  assert.ok(provider)
  assert.equal(typeof cleanup, 'function')
  cleanup()
  assert.equal(provider, null)
})

test('CLI 参数解析：kebab-case 转 camelCase、整数转换、--json 合并与错误提示', () => {
  const actions = [
    { name: 'tap', title: '点击', description: '', inputSchema: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, device: { type: 'string' } }, required: ['x', 'y'] } },
    { name: 'long-press', title: '长按', description: '', inputSchema: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, durationMs: { type: 'integer', default: 800 } } } }
  ]
  assert.deepEqual(parseCliArgs(['tap', '--x', '540', '--y', '1200', '--device', 'android:A1'], actions), { action: 'tap', args: { x: 540, y: 1200, device: 'android:A1' }, def: actions[0] })
  assert.deepEqual(parseCliArgs(['long-press', '--x=10', '--y=20', '--duration-ms', '900'], actions).args, { x: 10, y: 20, durationMs: 900 })
  assert.deepEqual(parseCliArgs(['tap', '--json', '{"x":1,"y":2}'], actions).args, { x: 1, y: 2 })
  assert.equal(parseCliArgs(['--help'], actions).help, true)
  assert.equal(parseCliArgs(['--list-actions'], actions).listActions, true)
  assert.match(parseCliArgs(['nope'], actions).error, /未知动作/)
  assert.match(parseCliArgs(['tap', '--x'], actions).error, /缺少值/)
})

test('runCli 输出单行 JSON 并正确返回退出码', async () => {
  const makeRuntime = (result) => ({
    actions: { actions: [{ name: 'list-devices', title: '列出设备', description: '', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }], call: async () => result },
    dispose: async () => {}
  })
  const out = { text: '', write(value) { this.text += value } }
  const err = { text: '', write(value) { this.text += value } }
  const ok = await runCli(['list-devices'], { runtimeFactory: () => makeRuntime({ ok: true, action: 'list-devices', data: { devices: [] } }), stdout: out, stderr: err })
  assert.equal(ok, 0)
  assert.deepEqual(JSON.parse(out.text.trim()), { ok: true, action: 'list-devices', data: { devices: [] } })
  out.text = ''
  const failed = await runCli(['list-devices'], { runtimeFactory: () => makeRuntime({ ok: false, action: 'list-devices', error: { code: 'ADB_UNAVAILABLE', message: 'adb 不可用', retryable: true } }), stdout: out, stderr: err })
  assert.equal(failed, 1)
  assert.equal(JSON.parse(out.text.trim()).error.code, 'ADB_UNAVAILABLE')
})

test('skill 自带 CLI 脚本可独立运行 --help', () => {
  const result = spawnSync(process.execPath, [skillScript, '--help'], { encoding: 'utf8', timeout: 20000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /list-devices/)
  assert.match(result.stdout, /get-device-state/)
})

test('standaloneSettingsFromEnv 映射 ADB_PATH / EASYCAST_ALLOWED_PATHS / EASYCAST_OUTPUT_DIR', () => {
  const defaults = standaloneSettingsFromEnv({})
  assert.equal(defaults.adbPath, '')
  assert.deepEqual(defaults.allowedPaths, [])
  assert.equal(defaults.outputDir, '')
  assert.equal(defaults.mode, 'auto')
  const custom = standaloneSettingsFromEnv({ ADB_PATH: ' C:/adb.exe ', EASYCAST_ALLOWED_PATHS: '/allowed/one;/allowed/two', EASYCAST_OUTPUT_DIR: ' /out/root ' })
  assert.equal(custom.adbPath, 'C:/adb.exe')
  assert.deepEqual(custom.allowedPaths, ['/allowed/one', '/allowed/two'])
  assert.equal(custom.outputDir, '/out/root')
})
