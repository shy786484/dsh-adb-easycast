// Android 设备工具原语：在既有 Adb 封装上补齐同步触控、按键、亮灭屏、状态解析、录屏、安装与传文件。
// 所有命令都通过 execFile 参数数组传递，不经过主机 shell；设备 shell 字符串只由已验证的整数、
// 固定枚举与内部生成的临时路径组成。
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { adbOutputDetails, clipText, combinedOutput, hashFile, sleep, ToolError } from '../device-errors.js'

export const ANDROID_KEYCODES = Object.freeze({
  back: 4,
  home: 3,
  recents: 187,
  volume_up: 24,
  volume_down: 25,
  volume_mute: 164
})

const HIDDEN_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function outputExcerpt(result, limit = 240) {
  const text = combinedOutput(result?.stdout, result?.stderr).replace(/\s+/g, ' ').trim()
  return text.length > 0 ? `：${clipText(text, limit)}` : ''
}

function isSpawnFailure(result) {
  if (!result) return false
  if (result.spawnError) return true
  return result.ok === false && typeof result.stderr === 'string' && result.stderr.trim() === '未找到 adb 可执行文件'
}

function unavailableError(reason, details) {
  return new ToolError('ADB_UNAVAILABLE', `adb 暂不可用：${reason}。请检查 adbPath 配置或稍后重试`, {
    ...(details ? { details } : {}),
    retryable: true
  })
}

function throwIfTransportFailure(result, operation, timeout) {
  if (result?.timedOut) {
    throw new ToolError('TIMEOUT', `${operation}超时（${timeout} ms）；请确认设备仍在线后重试`, {
      details: adbOutputDetails(result, timeout ? { timeoutMs: timeout } : {}),
      retryable: true
    })
  }
  if (isSpawnFailure(result)) {
    throw unavailableError(`无法执行 adb（${clipText(result?.spawnError ?? '未找到 adb 可执行文件', 80)}）`, adbOutputDetails(result))
  }
}

function mapAdbResult(result, operation, { timeout, extra } = {}) {
  throwIfTransportFailure(result, operation, timeout)
  if (!result?.ok) {
    throw new ToolError('COMMAND_FAILED', `${operation}失败（adb 退出码 ${result?.code ?? 1}）${outputExcerpt(result)}`, {
      details: adbOutputDetails(result, extra ?? {}),
      retryable: false
    })
  }
  return result
}

/** 按 UTF-8 字节数切成 ≤limit 字节的片段；与 lib/providers/android/control.js 的 sendText 分片一致。 */
export function countScrcpyTextChunks(text, limit = 300) {
  let chunks = 0
  let current = 0
  for (const char of String(text ?? '')) {
    const size = Buffer.byteLength(char, 'utf8')
    if (current + size > limit && current > 0) {
      chunks += 1
      current = 0
    }
    current += size
  }
  if (current > 0) chunks += 1
  return chunks
}

/** 可直接且安全地通过 `adb shell input text` 注入的纯可打印 ASCII（排除会被 input 当作空格的 %s 特例）。 */
export function isAdbSafeAsciiText(text) {
  return typeof text === 'string' && text.length > 0 && /^[\x20-\x7e]+$/.test(text) && !text.includes('%')
}

/** 为 `adb shell input text` 生成设备 sh 安全参数：单引号包裹，空格用 input 约定的 %s 表达。 */
export function encodeAdbInputText(text) {
  const encodedSpaces = String(text).replace(/ /g, '%s')
  const quoted = encodedSpaces.replace(/'/g, "'\\''")
  return `'${quoted}'`
}

/** 解析 wm size；Override size 优先于 Physical size（与 Adb.screenSize 一致）。 */
export function parseWmSize(output) {
  const text = String(output ?? '')
  const override = /\bOverride size:\s*(\d+)x(\d+)/.exec(text)
  const physical = /\bPhysical size:\s*(\d+)x(\d+)/.exec(text)
  const match = override ?? physical
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null
  return { width, height }
}

function rotationDegrees(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number)) return null
  if (number === 0 || number === 90 || number === 180 || number === 270) return number
  if (number >= 0 && number <= 3) return number * 90
  return null
}

function windowDisplayBlocks(output) {
  const text = String(output ?? '')
  const marker = /Display: mDisplayId=(\d+)/g
  const matches = [...text.matchAll(marker)]
  const blocks = []
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]
    const start = (match.index ?? 0) + match[0].length
    const end = index + 1 < matches.length ? (matches[index + 1].index ?? text.length) : text.length
    blocks.push({ displayId: Number(match[1]), text: text.slice(start, end) })
  }
  return blocks
}

/** 从 dumpsys window displays 解析主显示（displayId=0）的当前旋转角度。 */
export function parseWindowRotation(output) {
  const blocks = windowDisplayBlocks(output)
  if (blocks.length === 0) return null
  const block = blocks.find((item) => item.displayId === 0) ?? blocks[0]
  const frames = /DisplayFrames w=\d+ h=\d+ r=(\d+)/.exec(block.text)
  if (frames) return rotationDegrees(frames[1])
  const rotation = /\bmRotation=(?:ROTATION_)?(\d+)/.exec(block.text)
  if (rotation) return rotationDegrees(rotation[1])
  const displayRotation = /\bmDisplayRotation=ROTATION_(\d+)/.exec(block.text)
  if (displayRotation) return rotationDegrees(displayRotation[1])
  return null
}

/** 从 dumpsys input 的 INTERNAL Viewport orientation 解析旋转角度。 */
export function parseInputRotation(output) {
  const text = String(output ?? '')
  const viewport = /Viewport[^\r\n]*\bdisplayId=0\b[^\r\n]*\borientation=(\d+)/.exec(text)
  if (viewport) return rotationDegrees(viewport[1])
  const surface = /\bSurfaceOrientation:\s*(\d+)/.exec(text)
  if (surface) return rotationDegrees(surface[1])
  return null
}

/** 从 dumpsys display 的 mCurrentOrientation 解析主屏旋转角度。 */
export function parseDisplayRotation(output) {
  const text = String(output ?? '')
  const match = /^mCurrentOrientation=(\d+)\s*$/m.exec(text)
  if (match) return rotationDegrees(match[1])
  return null
}

/** 解析 dumpsys power 的 mWakefulness；Awake=true，Asleep/Dreaming/Dozing=false，其余未知=null。 */
export function parseWakefulness(output) {
  const match = /^\s*mWakefulness=([A-Za-z]+)\s*$/m.exec(String(output ?? ''))
  if (!match) return null
  const value = match[1].toLowerCase()
  if (value === 'awake') return true
  if (value === 'asleep' || value === 'dreaming' || value === 'dozing' || value === 'doze') return false
  return null
}

/** 汇总所有 display 的 isKeyguardShowing / mDreamingLockscreen / mShowingLockscreen，任一为 true 即锁屏。 */
export function parseLocked(output) {
  const text = String(output ?? '')
  const pattern = /\b(?:isKeyguardShowing|mDreamingLockscreen|mShowingLockscreen)=(true|false)\b/gi
  let found = false
  let locked = null
  for (const match of text.matchAll(pattern)) {
    found = true
    if (match[1].toLowerCase() === 'true') locked = true
    else if (locked === null) locked = false
  }
  return found ? locked : null
}

/** 解析 mCurrentFocus 中的非空焦点窗口；多行/多显示时跳过 null，取最后一个有效焦点。 */
export function parseForegroundApp(output) {
  const text = String(output ?? '')
  let app = null
  const pattern = /\bmCurrentFocus=(Window\{[^}\r\n]*\}|[^\r\n]*)/g
  for (const match of text.matchAll(pattern)) {
    const raw = String(match[1] ?? '').trim()
    if (raw === '' || raw === 'null') continue
    if (!raw.startsWith('Window{')) continue
    const inner = raw.slice('Window{'.length, raw.endsWith('}') ? -1 : undefined)
    for (const token of inner.split(/\s+/)) {
      if (!token.includes('/')) continue
      const slash = token.indexOf('/')
      const pkg = token.slice(0, slash)
      const activity = token.slice(slash + 1)
      if (!pkg || !activity || pkg === 'null' || activity === 'null') continue
      if (!/^[A-Za-z0-9_.]+$/.test(pkg)) continue
      app = { package: pkg, activity }
    }
  }
  return app
}

export function hasFocusLine(output) {
  return /\bmCurrentFocus=/.test(String(output ?? ''))
}

function extractBracedBlocks(text, prefix) {
  const blocks = []
  let from = 0
  for (;;) {
    const index = text.indexOf(prefix, from)
    if (index < 0) break
    const open = index + prefix.length - 1
    let depth = 0
    let end = -1
    for (let cursor = open; cursor < text.length; cursor += 1) {
      const char = text[cursor]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) { end = cursor; break }
      }
    }
    if (end < 0) break
    blocks.push(text.slice(open + 1, end))
    from = end + 1
  }
  return blocks
}

/** 从 dumpsys display 的 DisplayDeviceInfo 解析显示设备列表（为主屏补上真实 displayId）。 */
export function parseDisplays(output) {
  const text = String(output ?? '')
  const idByUniqueId = new Map()
  for (const block of extractBracedBlocks(text, 'DisplayInfo{')) {
    const id = /\bdisplayId (\d+)/.exec(block)
    const uid = /\buniqueId "([^"]+)"/.exec(block)
    if (id && uid && !idByUniqueId.has(uid[1])) idByUniqueId.set(uid[1], Number(id[1]))
  }
  const devices = extractBracedBlocks(text, 'DisplayDeviceInfo{')
  const displays = []
  const usedIds = new Set()
  for (let index = 0; index < devices.length; index += 1) {
    const block = devices[index]
    const name = /^\s*"([^"]*)"/.exec(block)?.[1] ?? ''
    const uniqueId = /\buniqueId="([^"]*)"/.exec(block)?.[1] ?? ''
    const size = /\buniqueId="[^"]*"\s*,\s*(\d+)\s+x\s+(\d+)/.exec(block)
      ?? /^\s*"[^"]*"\s*:[^,]*,\s*(\d+)\s+x\s+(\d+)/.exec(block)
    if (!size) continue
    const width = Number(size[1])
    const height = Number(size[2])
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) continue
    const type = /\btype\s+([A-Za-z0-9_]+)/.exec(block)?.[1] ?? null
    const state = /\bstate\s+([A-Za-z0-9_]+)/.exec(block)?.[1] ?? null
    let id = idByUniqueId.get(uniqueId)
    if (id === undefined) id = type === 'INTERNAL' ? 0 : index
    if (usedIds.has(id)) {
      let next = index
      while (usedIds.has(next)) next += 1
      id = next
    }
    usedIds.add(id)
    displays.push({ id, name, width, height, state: state ?? 'UNKNOWN' })
  }
  displays.sort((a, b) => a.id - b.id)
  return displays
}

/** 校验 PNG 魔数与 IHDR，返回宽高；不合法返回 null。 */
export function validatePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) return null
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let index = 0; index < signature.length; index += 1) {
    if (buffer[index] !== signature[index]) return null
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return null
  return { width, height }
}

// adb devices -l 的合法状态；出现列表外的状态通常意味着旧解析把含空格的 mDNS 无线 serial 截断了。
export const KNOWN_ADB_DEVICE_STATES = Object.freeze(new Set([
  'device', 'offline', 'unauthorized', 'authorizing', 'recovery', 'sideload', 'bootloader', 'host', 'connecting', 'no permissions'
]))

/**
 * 健壮解析 `adb devices -l`：mDNS wireless 的 serial 可能包含空格（如 "adb-xxx (2)._adb-tls-connect._tcp"），
 * 以状态词及其后的属性/EOL 作为边界，保留完整 serial。仅 MCP 发现使用，不改写旧 provider.status 解析。
 */
export function parseAdbDevicesList(output) {
  const devices = []
  const pattern = /^(.+?)\s+(device|offline|unauthorized|authorizing|recovery|sideload|bootloader|host|connecting|no permissions(?:\s*\([^)]*\))?)(?=\s|$)/
  for (const rawLine of String(output ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue
    const match = pattern.exec(trimmed)
    if (!match) continue
    const serial = match[1].trim()
    if (!serial) continue
    const state = match[2].startsWith('no permissions') ? 'no permissions' : match[2]
    const model = /\bmodel:([^\s]+)/.exec(trimmed)?.[1] ?? ''
    const connection = serial.includes(':') || /_adb-tls-connect\._tcp/i.test(serial) ? 'wifi' : 'usb'
    devices.push({ serial, state, model, platform: 'android', connection })
  }
  return devices
}

export function createAndroidDeviceTools({ getAdb, getPreparing = () => false } = {}) {
  let verifiedAdb = null

  async function acquire() {
    let preparing = false
    try { preparing = Boolean(getPreparing()) } catch {}
    if (preparing) {
      throw unavailableError('ADB 正在准备 platform-tools，请稍后重试')
    }
    let adb = null
    try { adb = getAdb?.() ?? null } catch {}
    if (!adb || typeof adb.run !== 'function') {
      throw unavailableError('尚未取得可用的 adb 客户端')
    }
    if (verifiedAdb === adb) return adb
    let check
    try {
      check = await adb.run(['version'], { timeout: 6000 })
    } catch (error) {
      throw unavailableError(`adb version 执行异常（${clipText(error?.message ?? error, 120)}）`)
    }
    if (check?.timedOut) {
      throw unavailableError('adb version 检查超时')
    }
    if (isSpawnFailure(check)) {
      throw unavailableError(`无法执行 adb（${clipText(check?.spawnError ?? '未找到 adb 可执行文件', 80)}）`, adbOutputDetails(check))
    }
    if (!check?.ok) {
      throw unavailableError(`adb version 检查失败${outputExcerpt(check)}`, adbOutputDetails(check))
    }
    verifiedAdb = adb
    return adb
  }

  async function shell(serial, command, timeout, operation, extra) {
    const adb = await acquire()
    const result = await adb.run(['-s', serial, 'shell', command], { timeout })
    return mapAdbResult(result, operation, { timeout, extra })
  }

  async function safeRun(adb, args, { timeout, operation, extra, timeoutIsFailure = true } = {}) {
    const result = await adb.run(args, { timeout })
    if (!timeoutIsFailure && result?.timedOut) return result
    throwIfTransportFailure(result, operation ?? 'adb 命令', timeout)
    return result
  }

  async function readRotation(serial) {
    const adb = await acquire()
    const attempts = [
      ['dumpsys window displays', parseWindowRotation, 15000],
      ['dumpsys input', parseInputRotation, 12000],
      ['dumpsys display', parseDisplayRotation, 15000]
    ]
    const details = []
    for (const [command, parse, timeout] of attempts) {
      const result = await safeRun(adb, ['-s', serial, 'shell', command], {
        timeout,
        operation: '读取屏幕方向'
      })
      if (result.ok) {
        const rotation = parse(result.stdout)
        if (rotation !== null) return rotation
        details.push({ command, exitCode: result.code ?? 0, output: clipText(combinedOutput(result.stdout, result.stderr).trim()) })
      } else {
        details.push({ command, ...adbOutputDetails(result) })
      }
    }
    throw new ToolError('COMMAND_FAILED', '无法读取当前屏幕旋转方向；请确认设备在线并解锁后重试', {
      details: { attempts: details },
      retryable: false
    })
  }

  async function getScreen(serial) {
    const adb = await acquire()
    let result
    try {
      result = await adb.run(['-s', serial, 'shell', 'wm size'], { timeout: 8000 })
    } catch (error) {
      throw unavailableError(`读取屏幕尺寸异常（${clipText(error?.message ?? error, 120)}）`)
    }
    mapAdbResult(result, '读取屏幕尺寸', { timeout: 8000 })
    const natural = parseWmSize(result.stdout)
    if (!natural) {
      throw new ToolError('COMMAND_FAILED', '无法解析设备返回的 wm size 输出', {
        details: { stdout: clipText(result.stdout), stderr: clipText(result.stderr), output: clipText(combinedOutput(result.stdout, result.stderr).trim()) }
      })
    }
    const rotation = await readRotation(serial)
    return rotation === 90 || rotation === 270
      ? { width: natural.height, height: natural.width, rotation }
      : { width: natural.width, height: natural.height, rotation }
  }

  async function readWakefulness(serial) {
    const adb = await acquire()
    const result = await adb.run(['-s', serial, 'shell', 'dumpsys power'], { timeout: 12000 })
    throwIfTransportFailure(result, '读取屏幕亮灭状态', 12000)
    if (!result.ok) return null
    return parseWakefulness(result.stdout)
  }

  async function waitWakefulness(serial, expected, { attempts = 10, delay = 160 } = {}) {
    let value = null
    for (let index = 0; index < attempts; index += 1) {
      value = await readWakefulness(serial)
      if (value === expected) return value
      if (index < attempts - 1) await sleep(delay)
    }
    return value
  }

  async function queryLocked(serial) {
    const adb = await acquire()
    const first = await adb.run(['-s', serial, 'shell', 'dumpsys window displays'], { timeout: 15000 })
    throwIfTransportFailure(first, '读取锁屏状态', 15000)
    if (first.ok) {
      const locked = parseLocked(first.stdout)
      if (locked !== null) return locked
    }
    const policy = await adb.run(['-s', serial, 'shell', 'dumpsys window policy'], { timeout: 10000 })
    throwIfTransportFailure(policy, '读取锁屏状态', 10000)
    if (!policy.ok) return null
    return parseLocked(policy.stdout)
  }

  async function tryDismissKeyguard(serial) {
    const adb = await acquire()
    const result = await adb.run(['-s', serial, 'shell', 'wm dismiss-keyguard'], { timeout: 8000 })
    throwIfTransportFailure(result, '请求解除锁屏', 8000)
    return result
  }

  async function getState(serial) {
    const adb = await acquire()
    const warnings = []
    const stateRead = async (command, timeout) => {
      try {
        return await adb.run(['-s', serial, 'shell', command], { timeout })
      } catch (error) {
        return { ok: false, code: 1, stdout: '', stderr: error?.message ?? String(error), timedOut: false }
      }
    }
    const failureText = (result) => {
      if (result?.timedOut) return 'adb 命令超时'
      return `adb 退出码 ${result?.code ?? 1}${outputExcerpt(result, 160)}`
    }
    const guard = (result, label) => {
      if (result?.timedOut) {
        throw new ToolError('TIMEOUT', `读取${label}超时；请确认设备仍在线后重试`, {
          details: adbOutputDetails(result, { timeoutMs: 15000 }),
          retryable: true
        })
      }
      if (isSpawnFailure(result)) {
        throw unavailableError(`无法执行 adb（${clipText(result?.spawnError ?? '未找到 adb 可执行文件', 80)}）`, adbOutputDetails(result))
      }
      return result
    }

    const sizeResult = guard(await stateRead('wm size', 8000), '屏幕尺寸')
    const windowResult = guard(await stateRead('dumpsys window displays', 15000), '窗口状态')
    const powerResult = guard(await stateRead('dumpsys power', 12000), '电源状态')
    const displayResult = guard(await stateRead('dumpsys display', 15000), '显示信息')

    let natural = null
    if (!sizeResult.ok) {
      warnings.push({ code: 'STATE_PARTIAL', message: `无法读取屏幕尺寸：${failureText(sizeResult)}` })
    } else {
      natural = parseWmSize(sizeResult.stdout)
      if (!natural) warnings.push({ code: 'STATE_PARTIAL', message: '设备返回的 wm size 无法解析，屏幕尺寸未知' })
    }

    let rotation = null
    if (windowResult.ok) rotation = parseWindowRotation(windowResult.stdout)
    if (rotation === null) {
      const inputResult = guard(await stateRead('dumpsys input', 12000), '输入方向')
      if (inputResult.ok) rotation = parseInputRotation(inputResult.stdout)
    }
    if (rotation === null && displayResult.ok) rotation = parseDisplayRotation(displayResult.stdout)

    const screenOn = (powerResult.ok ? parseWakefulness(powerResult.stdout) : null)
    if (!powerResult.ok) warnings.push({ code: 'STATE_PARTIAL', message: `无法读取屏幕亮灭状态：${failureText(powerResult)}` })
    else if (screenOn === null) warnings.push({ code: 'STATE_PARTIAL', message: '设备返回的 mWakefulness 无法解析，屏幕亮灭状态未知' })

    let locked = windowResult.ok ? parseLocked(windowResult.stdout) : null
    if (locked === null) {
      const policy = guard(await stateRead('dumpsys window policy', 10000), '锁屏状态')
      if (policy.ok) {
        const policyLocked = parseLocked(policy.stdout)
        if (policyLocked !== null) locked = policyLocked
      }
    }
    if (locked === null) warnings.push({ code: 'STATE_PARTIAL', message: '无法解析设备锁屏状态' })

    let foregroundApp = null
    if (!windowResult.ok) {
      warnings.push({ code: 'STATE_PARTIAL', message: `无法读取窗口与前台应用状态：${failureText(windowResult)}` })
    } else {
      foregroundApp = parseForegroundApp(windowResult.stdout)
      if (foregroundApp === null && hasFocusLine(windowResult.stdout)) {
        // 明确为 mCurrentFocus=null 时属于正常无焦点；非 null 却解析失败才标记部分状态。
        const nonNullFocus = [...windowResult.stdout.matchAll(/\bmCurrentFocus=([^\r\n]*)/g)]
          .some((match) => { const t = match[1].trim(); return t !== '' && t !== 'null' && t.startsWith('Window{') && !/^Window\{\s*\}$/.test(t) })
        if (nonNullFocus) warnings.push({ code: 'STATE_PARTIAL', message: 'mCurrentFocus 存在但无法解析包名/Activity' })
      }
      if (!hasFocusLine(windowResult.stdout)) {
        warnings.push({ code: 'STATE_PARTIAL', message: '窗口信息中缺少 mCurrentFocus，前台应用未知' })
      }
    }

    let screen = null
    if (natural && rotation !== null) {
      const width = rotation === 90 || rotation === 270 ? natural.height : natural.width
      const height = rotation === 90 || rotation === 270 ? natural.width : natural.height
      screen = { width, height, rotation }
    } else if (!natural || rotation === null) {
      if (natural && rotation === null) warnings.push({ code: 'STATE_PARTIAL', message: '无法确定当前屏幕旋转方向，屏幕尺寸未知' })
    }

    if (screen) {
      if (!displayResult.ok) {
        warnings.push({ code: 'STATE_PARTIAL', message: `无法读取显示设备列表：${failureText(displayResult)}` })
      } else {
        const displays = parseDisplays(displayResult.stdout)
        if (displays.length > 0) screen.displays = displays
        else warnings.push({ code: 'STATE_PARTIAL', message: '未能在 dumpsys display 输出中解析出 DisplayDeviceInfo' })
      }
    } else if (!displayResult.ok) {
      // 屏幕尺寸未知时也保留列表不可用的提示。
      warnings.push({ code: 'STATE_PARTIAL', message: `无法读取显示设备列表：${failureText(displayResult)}` })
    }

    return { screen, screenOn, locked, foregroundApp, warnings }
  }

  return {
    ANDROID_KEYCODES,
    acquire,
    async listDevices() {
      const adb = await acquire()
      const result = await adb.run(['devices', '-l'], { timeout: 10000 })
      throwIfTransportFailure(result, '发现 Android 设备', 10000)
      if (!result.ok) return []
      return parseAdbDevicesList(result.stdout)
    },
    getScreen,
    getState,
    async tap(serial, x, y) {
      await shell(serial, `input tap ${x} ${y}`, 10000, '点击屏幕', { x, y })
      return { x, y, performed: true }
    },
    async longPress(serial, x, y, durationMs) {
      await shell(serial, `input swipe ${x} ${y} ${x} ${y} ${durationMs}`, durationMs + 6000, '长按屏幕', { x, y, durationMs })
      return { x, y, durationMs, performed: true }
    },
    async swipe(serial, fromX, fromY, toX, toY, durationMs) {
      await shell(serial, `input swipe ${fromX} ${fromY} ${toX} ${toY} ${durationMs}`, durationMs + 6000, '滑动屏幕', { fromX, fromY, toX, toY, durationMs })
      return { fromX, fromY, toX, toY, durationMs, performed: true }
    },
    async pressKey(serial, key) {
      const keycode = ANDROID_KEYCODES[key]
      if (!keycode) throw new ToolError('INVALID_PARAMS', `不支持的按键：${key}`)
      await shell(serial, `input keyevent ${keycode}`, 8000, `按键 ${key}`, { key, keycode })
      return { key, delivered: true }
    },
    async screenOn(serial) {
      await shell(serial, 'input keyevent 224', 8000, '点亮屏幕')
      const awake = await waitWakefulness(serial, true)
      if (awake !== true) {
        throw new ToolError('COMMAND_FAILED', '已发送 WAKEUP 键，但屏幕未进入点亮状态；请确认设备在线并重试', { retryable: false })
      }
      const locked = await queryLocked(serial)
      return { screenOn: true, locked }
    },
    async screenOff(serial) {
      await shell(serial, 'input keyevent 223', 8000, '熄灭屏幕')
      const awake = await waitWakefulness(serial, false)
      if (awake !== false) {
        throw new ToolError('COMMAND_FAILED', '已发送 SLEEP 键，但屏幕未进入熄灭状态；请确认设备在线并重试', { retryable: false })
      }
      return { screenOn: false }
    },
    async unlock(serial) {
      await shell(serial, 'input keyevent 224', 8000, '唤醒屏幕')
      let awake = await waitWakefulness(serial, true, { attempts: 8, delay: 160 })
      if (awake !== true) {
        throw new ToolError('COMMAND_FAILED', '已发送 WAKEUP 键，但屏幕未点亮，无法解锁', { retryable: false })
      }
      let locked = await queryLocked(serial)
      if (locked === false) return { unlocked: true, screenOn: true, locked: false }

      // 先请系统解除无安全凭据的 keyguard；命令不支持时再尝试普通上滑。
      await tryDismissKeyguard(serial)
      await sleep(280)
      locked = await queryLocked(serial)
      if (locked === false) return { unlocked: true, screenOn: true, locked: false }

      if (locked !== false) {
        let metrics = null
        try {
          metrics = await getScreen(serial)
        } catch (error) {
          if (!(error instanceof ToolError) || (error.code !== 'COMMAND_FAILED')) throw error
        }
        if (metrics) {
          const x = Math.floor(metrics.width / 2)
          const fromY = Math.floor(metrics.height * 0.85)
          const toY = Math.floor(metrics.height * 0.25)
          const adb = await acquire()
          const swipeResult = await adb.run(['-s', serial, 'shell', `input swipe ${x} ${fromY} ${x} ${toY} 300`], { timeout: 6000 })
          throwIfTransportFailure(swipeResult, '上滑解锁', 6000)
          await sleep(380)
        }
        locked = await queryLocked(serial)
      }

      awake = await waitWakefulness(serial, true, { attempts: 3, delay: 100 })
      if (locked === false) {
        if (awake !== true) {
          throw new ToolError('COMMAND_FAILED', '锁屏已解除，但无法确认屏幕保持点亮，请检查设备状态后重试', { retryable: false })
        }
        return { unlocked: true, screenOn: true, locked: false }
      }
      if (locked === true) {
        throw new ToolError('UNLOCK_REQUIRES_USER', '设备仍处于安全锁屏（PIN / 图案 / 密码 / 生物识别），工具不会绕过凭据；请在手机上手动解锁后重试', {
          details: { screenOn: awake === true, locked: true },
          retryable: false
        })
      }
      throw new ToolError('COMMAND_FAILED', '已尝试唤醒并解除锁屏，但无法确认当前锁屏状态；请在手机上查看后重试', { retryable: false })
    },
    async notificationPanel(serial, panel, action) {
      let subcommand
      if (action === 'close') subcommand = 'collapse'
      else if (panel === 'notifications') subcommand = 'expand-notifications'
      else if (panel === 'quick_settings') subcommand = 'expand-settings'
      else {
        throw new ToolError('NOT_SUPPORTED', `Android 通知栏命令不支持 ${panel}（仅支持通知栏与快捷设置）`, {
          details: { platform: 'android', operation: 'notification_panel', reason: `不支持面板 ${panel}` }
        })
      }
      await shell(serial, `cmd statusbar ${subcommand}`, 10000, '操作通知栏', { panel, action })
      return { panel, action, applied: true }
    },
    async inputText(serial, text) {
      if (!isAdbSafeAsciiText(text)) {
        throw new ToolError('NOT_SUPPORTED', '该文本无法通过 adb input text 安全注入，需要 scrcpy 会话', {
          details: { platform: 'android', operation: 'input_text', reason: 'adb input text 仅用于纯可打印 ASCII 且不含 %' }
        })
      }
      const timeout = Math.max(30000, Array.from(text).length * 30 + 10000)
      await shell(serial, `input text ${encodeAdbInputText(text)}`, timeout, '输入文本')
      return { characters: Array.from(text).length, delivered: true }
    },
    async screenshot(serial) {
      const adb = await acquire()
      let result
      try {
        result = await adb.execOut(serial, ['screencap', '-p'], 20000)
      } catch (error) {
        throw unavailableError(`截屏执行异常（${clipText(error?.message ?? error, 120)}）`)
      }
      if (result?.timedOut) {
        throw new ToolError('TIMEOUT', '截屏超时；请确认设备在线并解锁后重试', { retryable: true })
      }
      if (isSpawnFailure(result)) {
        throw unavailableError(`无法执行 adb（${clipText(result?.spawnError ?? '未找到 adb 可执行文件', 80)}）`, {
          exitCode: 1,
          output: clipText(result?.error?.message ?? result?.stderr ?? '')
        })
      }
      if (!result?.ok) {
        const stderr = clipText(result?.stderr ?? result?.error?.message ?? '')
        throw new ToolError('COMMAND_FAILED', `截屏失败${stderr ? `：${clipText(stderr, 240)}` : ''}`, {
          details: { exitCode: typeof result?.error?.code === 'number' ? result.error.code : 1, stderr, output: stderr },
          retryable: false
        })
      }
      const buffer = Buffer.isBuffer(result.data) ? result.data : Buffer.from(result.data ?? [])
      const info = validatePng(buffer)
      if (!info) {
        throw new ToolError('COMMAND_FAILED', '设备返回的截屏不是有效的 PNG 数据（可能被设备锁屏或截图限制阻止）', {
          details: { bytes: buffer.length, output: clipText(buffer.subarray(0, 80).toString('latin1')) },
          retryable: false
        })
      }
      return { buffer, width: info.width, height: info.height }
    },
    async recordScreen(serial, { durationSec, bitRate, outputPath }) {
      const adb = await acquire()
      const remotePath = `/data/local/tmp/easycast-${randomUUID()}.mp4`
      const timeout = durationSec * 1000 + 15000
      const startedAt = new Date().toISOString()
      try {
        const recorded = await adb.run(['-s', serial, 'shell', `screenrecord --time-limit ${durationSec} --bit-rate ${bitRate} ${remotePath}`], { timeout })
        const endedAt = new Date().toISOString()
        mapAdbResult(recorded, '录制屏幕', { timeout, extra: { remotePath } })
        const pulled = await adb.run(['-s', serial, 'pull', remotePath, outputPath], { timeout: 180000 })
        mapAdbResult(pulled, '下载录屏文件', { timeout: 180000, extra: { remotePath, outputPath } })
        let info
        try {
          info = await stat(outputPath)
        } catch (error) {
          throw new ToolError('COMMAND_FAILED', 'screenrecord 已结束且 adb pull 返回成功，但主机未找到录屏文件', {
            details: { outputPath, remotePath, stdout: clipText(pulled.stdout), stderr: clipText(pulled.stderr) },
            retryable: false
          })
        }
        if (!info.isFile() || info.size <= 0) {
          throw new ToolError('COMMAND_FAILED', '录屏输出为空或不是普通文件；设备可能不支持录屏或分辨率/码率超出限制', {
            details: { outputPath, bytes: info.isFile() ? info.size : 0 },
            retryable: false
          })
        }
        let digest
        try {
          digest = await hashFile(outputPath)
        } catch (error) {
          throw new ToolError('FILE_IO_ERROR', '无法读取已下载的录屏文件以计算校验值', {
            details: { outputPath, reason: clipText(error?.message ?? error, 200) },
            retryable: false
          })
        }
        return {
          outputPath,
          mimeType: 'video/mp4',
          durationSec,
          bitRate,
          bytes: digest.bytes,
          sha256: digest.sha256,
          startedAt,
          endedAt
        }
      } finally {
        try {
          await adb.run(['-s', serial, 'shell', `rm -f ${remotePath}`], { timeout: 10000 })
        } catch {}
      }
    },
    async installApp(serial, apkPath) {
      const adb = await acquire()
      const timeout = 600000
      let result
      try {
        result = await adb.run(['-s', serial, 'install', '-r', apkPath], { timeout })
      } catch (error) {
        throw unavailableError(`安装调用异常（${clipText(error?.message ?? error, 120)}）`)
      }
      mapAdbResult(result, '安装应用', { timeout, extra: { apkPath } })
      const output = combinedOutput(result.stdout, result.stderr).trim()
      const success = output.split(/\r?\n/).some((line) => /^\s*Success\s*$/i.test(line) || /Streaming install Success/i.test(line))
      if (!success || /\bFailure\b/i.test(output)) {
        throw new ToolError('COMMAND_FAILED', `安装应用失败：${clipText(output.replace(/\s+/g, ' '), 400) || 'adb install 未返回 Success'}`, {
          details: { ...adbOutputDetails(result, { apkPath }), output: clipText(output) },
          retryable: false
        })
      }
      return { output }
    },
    async uninstallApp(serial, packageName) {
      const adb = await acquire()
      const timeout = 60000
      let result
      try {
        result = await adb.run(['-s', serial, 'uninstall', packageName], { timeout })
      } catch (error) {
        throw unavailableError(`卸载调用异常（${clipText(error?.message ?? error, 120)}）`)
      }
      mapAdbResult(result, '卸载应用', { timeout, extra: { packageName } })
      const output = combinedOutput(result.stdout, result.stderr).trim()
      const success = output.split(/\r?\n/).some((line) => /^\s*Success\s*$/i.test(line))
      if (!success || /\bFailure\b/i.test(output)) {
        throw new ToolError('COMMAND_FAILED', `卸载应用失败：${clipText(output.replace(/\s+/g, ' '), 400) || 'adb uninstall 未返回 Success'}`, {
          details: { ...adbOutputDetails(result, { packageName }), output: clipText(output) },
          retryable: false
        })
      }
      return { uninstalled: true, packageName }
    },
    async pushFile(serial, localPath, remotePath) {
      const adb = await acquire()
      const timeout = 900000
      try {
        const result = await adb.run(['-s', serial, 'push', localPath, remotePath], { timeout })
        mapAdbResult(result, '推送文件', { timeout, extra: { localPath, remotePath } })
        return { stdout: clipText(result.stdout), stderr: clipText(result.stderr) }
      } catch (error) {
        if (error instanceof ToolError) throw error
        throw unavailableError(`推送文件异常（${clipText(error?.message ?? error, 120)}）`)
      }
    },
    async pullFile(serial, remotePath, outputPath) {
      const adb = await acquire()
      const timeout = 900000
      try {
        const result = await adb.run(['-s', serial, 'pull', remotePath, outputPath], { timeout })
        mapAdbResult(result, '拉取文件', { timeout, extra: { remotePath, outputPath } })
        return { stdout: clipText(result.stdout), stderr: clipText(result.stderr) }
      } catch (error) {
        if (error instanceof ToolError) throw error
        throw unavailableError(`拉取文件异常（${clipText(error?.message ?? error, 120)}）`)
      }
    }
  }
}

export { HIDDEN_CONTROL_CHARS }
