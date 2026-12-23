// 手机操作动作注册表：参数校验、多设备路由、路径白名单、平台能力分支与结构化结果/错误信封。
// 纯 Node ESM、零外部依赖。provider 适配原语在 lib/providers/android/device-tools.js 与 ios/device-tools.js。
import { randomBytes } from 'node:crypto'
import { access, lstat, mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep
} from 'node:path'
import { clipText, hashFile, sha256Buffer, sleep, ToolError } from '../providers/device-errors.js'
import { countScrcpyTextChunks, isAdbSafeAsciiText, KNOWN_ADB_DEVICE_STATES } from '../providers/android/device-tools.js'
import { firstUnmappableIosChar, iosPointToHid, iosScreen, iosSwipeSteps } from '../providers/ios/device-tools.js'
import { createHistoryStore, historyOptionsFromSettings } from './history.js'

// 这些动作代表“对指定手机的主动操作”，成功后触发自动打开投屏；list/select/state 只读不触发。
const AUTO_OPEN_ACTIONS = new Set([
  'tap', 'long-press', 'swipe', 'screenshot', 'press-key', 'screen-on', 'screen-off',
  'unlock', 'record-screen', 'install-app', 'uninstall-app', 'notification-panel',
  'input-text', 'push-file', 'pull-file'
])

const MIB = 1024 * 1024
const APK_LIMIT = 1024 * MIB
const PUSH_LIMIT = 2048 * MIB
const PACKAGE_NAME_PATTERN = '^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$'
const REMOTE_PATH_PATTERN = '^/[^\\u0000\\r\\n]*$'
const PACKAGE_NAME_RE = new RegExp(PACKAGE_NAME_PATTERN)
const REMOTE_PATH_RE = new RegExp(REMOTE_PATH_PATTERN)
const REMOTE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/
const DEVICE_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: 256,
  description: '目标设备 deviceId 或 serial；省略用默认目标；显式指定不改变默认焦点'
})

const OUTPUT_PNG_DESCRIPTION = '可选主机输出 .png 绝对路径，须在允许根内；省略写入托管目录'
const OUTPUT_MP4_DESCRIPTION = '可选 .mp4 绝对路径，须在允许根内'
const OUTPUT_PULL_DESCRIPTION = '可选主机保存绝对路径，须在允许根内；省略写托管 pulled/ 目录'

const ACTION_DEFS = [
  {
    short: 'list_devices',
    title: '列出设备',
    description: '只读发现已连接的 Android 设备与 iPhone，并返回默认设备与各 provider 状态；不会建立任何投屏或工具会话。返回 devices（deviceId、platform、serial、model、connection、state、available、session）、defaultDeviceId 与 providers；单个 provider 失败时仍成功返回并附带 warnings。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    short: 'select_device',
    title: '选择默认设备',
    description: '把指定设备设为默认目标与输入焦点（选屏）：必要时自动确保该设备的会话（不抢占默认焦点），成功后切换 activeId。device 必填，可传 deviceId（android:<serial> / ios:<serial>）或 serial；这是唯一会改变默认焦点的工具。返回 selected、activeId、previousDeviceId 与 session 摘要。',
    inputSchema: {
      type: 'object',
      properties: { device: DEVICE_SCHEMA },
      required: ['device'],
      additionalProperties: false
    }
  },
  {
    short: 'get_device_state',
    title: '读取设备状态',
    description: '读取目标设备的当前状态。Android 通过 adb 读取当前方向的屏幕尺寸与旋转、显示设备、屏幕亮灭、锁屏与前台应用；iPhone 自动确保 sidecar 会话后返回屏幕与旋转，但屏幕亮灭/锁屏/前台应用为 null 并带 STATE_PARTIAL 警告。单项解析失败会置 null 或带警告，不伪造成功值。',
    inputSchema: {
      type: 'object',
      properties: { device: DEVICE_SCHEMA },
      additionalProperties: false
    }
  },
  {
    short: 'tap',
    title: '点击屏幕',
    description: '在设备当前方向屏幕的逻辑像素坐标 (x,y) 处单击一次。Android 使用 adb input tap；iPhone 将坐标按当前旋转换算为 HID 0..65535 后下发按下/抬起。坐标必须是整数且位于当前方向屏幕范围内（不包含屏幕宽/高本身）。返回坐标与 performed:true。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        x: { type: 'integer', minimum: 0, maximum: 65535 },
        y: { type: 'integer', minimum: 0, maximum: 65535 }
      },
      required: ['x', 'y'],
      additionalProperties: false
    }
  },
  {
    short: 'long_press',
    title: '长按屏幕',
    description: '在设备当前方向屏幕的逻辑像素坐标 (x,y) 处按住 durationMs（500..10000，默认 800）后抬起。Android 使用 adb input swipe 同起终点；iPhone 复用 HID 按住后释放。返回坐标、时长与 performed:true。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        x: { type: 'integer', minimum: 0, maximum: 65535 },
        y: { type: 'integer', minimum: 0, maximum: 65535 },
        durationMs: { type: 'integer', minimum: 500, maximum: 10000, default: 800 }
      },
      required: ['x', 'y'],
      additionalProperties: false
    }
  },
  {
    short: 'swipe',
    title: '滑动屏幕',
    description: '在设备当前方向屏幕上从 (fromX,fromY) 滑动到 (toX,toY)，持续时间 durationMs（50..10000，默认 300 毫秒）。Android 使用 adb input swipe；iPhone 按最新旋转换算 HID 并插值发送。四个坐标均为逻辑像素整数并按当前方向屏幕范围校验。返回起点、终点、时长与 performed:true。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        fromX: { type: 'integer', minimum: 0, maximum: 65535 },
        fromY: { type: 'integer', minimum: 0, maximum: 65535 },
        toX: { type: 'integer', minimum: 0, maximum: 65535 },
        toY: { type: 'integer', minimum: 0, maximum: 65535 },
        durationMs: { type: 'integer', minimum: 50, maximum: 10000, default: 300 }
      },
      required: ['fromX', 'fromY', 'toX', 'toY'],
      additionalProperties: false
    }
  },
  {
    short: 'screenshot',
    title: '截取屏幕',
    description: 'Android：通过 adb exec-out screencap -p 截屏并保存为 PNG，outputPath 可省略，默认写入托管输出目录的 screenshots/ 下。返回 outputPath、mimeType、width、height（读取 PNG IHDR）、bytes 与 sha256。iPhone 不支持截屏，返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        outputPath: { type: 'string', minLength: 1, maxLength: 1024, description: OUTPUT_PNG_DESCRIPTION }
      },
      additionalProperties: false
    }
  },
  {
    short: 'press_key',
    title: '发送按键',
    description: '发送受支持的系统按键：back、home、recents、volume_up、volume_down、volume_mute。Android 映射为 adb shell input keyevent；iPhone 仅支持 home、recents（应用切换器）、volume_up、volume_down，back 与 volume_mute 返回 NOT_SUPPORTED。返回 key 与 delivered:true。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        key: { type: 'string', enum: ['back', 'home', 'recents', 'volume_up', 'volume_down', 'volume_mute'] }
      },
      required: ['key'],
      additionalProperties: false
    }
  },
  {
    short: 'screen_on',
    title: '点亮屏幕',
    description: 'Android：发送 WAKEUP 键并用 dumpsys power 验证屏幕进入点亮状态；返回 screenOn:true 与 locked（布屏状态无法解析时为 null）。iPhone 不支持该操作，返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: { device: DEVICE_SCHEMA },
      additionalProperties: false
    }
  },
  {
    short: 'screen_off',
    title: '熄灭屏幕',
    description: 'Android：发送 SLEEP 键并用 dumpsys power 验证屏幕进入非点亮状态；返回 screenOn:false。iPhone 不支持该操作（sidecar 的 lock 按钮只是切换，无法保证幂等熄屏），返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: { device: DEVICE_SCHEMA },
      additionalProperties: false
    }
  },
  {
    short: 'unlock',
    title: '唤醒并解除无凭据锁屏',
    description: 'Android：发送 WAKEUP 键，依次尝试 wm dismiss-keyguard 与普通上滑；仅能解除无安全凭据的锁屏。若仍受 PIN/图案/密码/生物识别保护，返回 UNLOCK_REQUIRES_USER，工具不会尝试绕过凭据。成功返回 unlocked:true、screenOn:true、locked:false；iPhone 不支持该操作。',
    inputSchema: {
      type: 'object',
      properties: { device: DEVICE_SCHEMA },
      additionalProperties: false
    }
  },
  {
    short: 'record_screen',
    title: '录制屏幕',
    description: 'Android：使用 adb shell screenrecord 同步录制视频，adb shell 超时按 durationSec*1000+15000 毫秒；录完后 adb pull 到主机 .mp4（outputPath 可省略，默认写入托管 recordings/）并清理设备临时文件。durationSec 1..180 默认 5；bitRate 1000000..20000000 默认 4000000。仅在输出文件非空时成功，返回 outputPath、mimeType、durationSec、bitRate、bytes、sha256 与 ISO startedAt/endedAt。iPhone 不支持录屏。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        durationSec: { type: 'integer', minimum: 1, maximum: 180, default: 5 },
        bitRate: { type: 'integer', minimum: 1000000, maximum: 20000000, default: 4000000 },
        outputPath: { type: 'string', minLength: 1, maxLength: 1024, description: OUTPUT_MP4_DESCRIPTION }
      },
      additionalProperties: false
    }
  },
  {
    short: 'install_app',
    title: '安装应用',
    description: 'Android：通过 adb install -r 将主机上的 APK 安装到目标设备；apkPath 必须是允许根内的绝对路径、存在的普通文件、后缀 .apk 且 ≤1 GiB；仅当 adb 退出码为 0 且输出含 Success（排除 Failure）时成功。返回 installed:true、apkPath 与 adb output。iPhone 不支持安装应用，返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        apkPath: { type: 'string', minLength: 1, maxLength: 1024 }
      },
      required: ['apkPath'],
      additionalProperties: false
    }
  },
  {
    short: 'uninstall_app',
    title: '卸载应用',
    description: 'Android：通过 adb uninstall 卸载指定包名（必须符合 Android 包名格式，最长 255）；仅当 adb 退出码为 0 且输出含 Success 时成功，Failure 输出会映射为 COMMAND_FAILED。返回 uninstalled:true 与 packageName。iPhone 不支持卸载应用，返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        packageName: { type: 'string', minLength: 1, maxLength: 255, pattern: PACKAGE_NAME_PATTERN }
      },
      required: ['packageName'],
      additionalProperties: false
    }
  },
  {
    short: 'notification_panel',
    title: '操作通知面板',
    description: '打开或收起目标设备的通知/快捷设置面板（默认 panel=notifications、action=open）。Android：notifications 使用 cmd statusbar expand-notifications，quick_settings 使用 expand-settings，close 使用 collapse（对任意 panel 生效）；control_center 返回 NOT_SUPPORTED。iPhone：仅 notifications 与 control_center 的 open 可用（复用 sidecar 下拉手势）；quick_settings 或 close 返回 NOT_SUPPORTED。返回归一化后的 panel、action 与 applied:true。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        panel: { type: 'string', enum: ['notifications', 'quick_settings', 'control_center'], default: 'notifications' },
        action: { type: 'string', enum: ['open', 'close'], default: 'open' }
      },
      additionalProperties: false
    }
  },
  {
    short: 'input_text',
    title: '输入文本',
    description: '向目标设备输入文本（1..4096 个 Unicode 码点）。Android：优先复用或自动确保 scrcpy 会话，强制通过 SET_CLIPBOARD 剪贴板分片粘贴（ASCII 与中文/Unicode 均按字面插入，避开当前输入法的组词/候选改写；中文等输入法下 INJECT_TEXT 与 adb input text 都可能被改写）；若 scrcpy 不可用或会话降级为 screencap，则仅对纯可打印且可安全转义的 ASCII 回退 adb input text 并在 warnings 提示输入法可能改写、内容不保证一致，含中文/Unicode 或换行、制表符、百分号等特殊字符时返回 NOT_SUPPORTED 并提示连接 scrcpy 会话重试。iPhone：仅支持可映射 HID 的 ASCII（含空格、换行、制表符与标点），任一不可映射字符整次拒绝为 NOT_SUPPORTED，不进行部分输入。返回 characters 与 delivered:true。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        text: { type: 'string', minLength: 1, maxLength: 4096 }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    short: 'push_file',
    title: '推送文件到设备',
    description: 'Android：通过 adb push（execFile 参数数组，不拼 shell）把主机绝对路径 localPath 推送到设备的绝对 POSIX 路径 remotePath。localPath 必须位于允许根内、是存在的普通文件且 ≤2 GiB；remotePath 不得为尾部斜杠、含 .. 段或控制字符。返回 direction:"push"、localPath、remotePath、bytes 与本地文件 sha256。iPhone 不支持文件传输，返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        localPath: { type: 'string', minLength: 1, maxLength: 1024 },
        remotePath: { type: 'string', minLength: 1, maxLength: 1024, pattern: REMOTE_PATH_PATTERN }
      },
      required: ['localPath', 'remotePath'],
      additionalProperties: false
    }
  },
  {
    short: 'pull_file',
    title: '从设备拉取文件',
    description: 'Android：通过 adb pull（execFile 参数数组）把设备上的绝对 POSIX 路径 remotePath 拉到主机；remotePath 不得为尾部斜杠、含 .. 段或控制字符。outputPath 可省略，默认写入托管 pulled/ 目录；指定时须为允许根内的绝对路径，父目录可自动创建。返回 direction:"pull"、remotePath、outputPath、bytes 与 sha256。iPhone 不支持文件传输，返回 NOT_SUPPORTED。',
    inputSchema: {
      type: 'object',
      properties: {
        device: DEVICE_SCHEMA,
        remotePath: { type: 'string', minLength: 1, maxLength: 1024, pattern: REMOTE_PATH_PATTERN },
        outputPath: { type: 'string', minLength: 1, maxLength: 1024, description: OUTPUT_PULL_DESCRIPTION }
      },
      required: ['remotePath'],
      additionalProperties: false
    }
  }
]

// ---------------------------------------------------------------------------
// 参数校验与错误信封
// ---------------------------------------------------------------------------

const invalidParams = (message, details) => new ToolError('INVALID_PARAMS', message, {
  ...(details !== undefined ? { details } : {}),
  retryable: false
})

const platformLabel = (platform) => platform === 'ios' ? 'iPhone' : platform === 'android' ? 'Android' : String(platform)

function notSupported(platform, operation, reason) {
  return new ToolError('NOT_SUPPORTED', `${platformLabel(platform)} 不支持 ${operation}：${reason}`, {
    details: { platform, operation, reason },
    retryable: false
  })
}

const errorMessage = (error) => error instanceof Error ? error.message : String(error ?? '未知错误')

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function unicodeLength(value) {
  return Array.from(value).length
}

function validateValue(key, value, spec) {
  if (spec.type === 'string') {
    if (typeof value !== 'string') throw invalidParams(`参数 ${key} 必须是字符串`)
    const length = unicodeLength(value)
    if (spec.minLength !== undefined && length < spec.minLength) throw invalidParams(`参数 ${key} 不能为空`)
    if (spec.maxLength !== undefined && length > spec.maxLength) throw invalidParams(`参数 ${key} 长度不能超过 ${spec.maxLength} 个字符`)
    if (spec.pattern) {
      let valid = false
      try { valid = new RegExp(spec.pattern).test(value) } catch { valid = false }
      if (!valid) {
        if (key === 'packageName') throw invalidParams('packageName 必须是合法的 Android 应用包名（例如 com.example.app）')
        if (key === 'remotePath') throw invalidParams('remotePath 必须是以 / 开头的绝对 POSIX 路径，且不能包含 NUL、回车或换行')
        throw invalidParams(`参数 ${key} 格式不符合要求`)
      }
    }
    if (spec.enum && !spec.enum.includes(value)) throw invalidParams(`参数 ${key} 必须是以下值之一：${spec.enum.join(' / ')}`)
    return
  }
  if (spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) throw invalidParams(`参数 ${key} 必须是整数`)
    if (spec.minimum !== undefined && value < spec.minimum) throw invalidParams(`参数 ${key} 不能小于 ${spec.minimum}`)
    if (spec.maximum !== undefined && value > spec.maximum) throw invalidParams(`参数 ${key} 不能大于 ${spec.maximum}`)
    return
  }
  throw invalidParams(`参数 ${key} 的类型校验失败`)
}

function validateArgs(schema, rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs
  if (!isPlainObject(args)) throw invalidParams('工具参数必须是 JSON 对象')
  const properties = schema.properties ?? {}
  const required = schema.required ?? []
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) throw invalidParams(`不支持的参数：${key}`)
  }
  const clean = {}
  for (const [key, spec] of Object.entries(properties)) {
    const present = Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined
    if (!present) {
      if (required.includes(key)) throw invalidParams(`缺少必填参数：${key}`)
      continue
    }
    validateValue(key, args[key], spec)
    clean[key] = args[key]
  }
  return clean
}

function trimDetailValue(value, depth = 0) {
  if (typeof value === 'string') return clipText(value, 2000)
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'boolean' || value === null || value === undefined) return value
  if (depth >= 4) return clipText(JSON.stringify(value), 2000)
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => trimDetailValue(item, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = trimDetailValue(item, depth + 1)
    }
    return out
  }
  return clipText(String(value), 2000)
}

function failureResult(actionName, error) {
  let payload
  if (error instanceof ToolError) {
    const entry = { code: error.code, message: clipText(error.message || '工具执行失败', 2000) }
    if (error.details !== undefined) entry.details = trimDetailValue(error.details)
    entry.retryable = Boolean(error.retryable)
    payload = entry
  } else {
    payload = { code: 'INTERNAL_ERROR', message: '工具执行发生内部错误，请稍后重试或查看服务日志', retryable: false }
  }
  return { ok: false, action: actionName, error: payload }
}

function successResult(actionName, outcome) {
  const envelope = { ok: true, action: actionName }
  if (outcome.device !== undefined) envelope.device = outcome.device
  envelope.data = outcome.data
  if (Array.isArray(outcome.warnings) && outcome.warnings.length > 0) envelope.warnings = outcome.warnings
  return envelope
}

function validateRemotePath(value) {
  if (typeof value !== 'string' || value.length === 0) throw invalidParams('remotePath 必须是非空字符串')
  if (unicodeLength(value) > 1024) throw invalidParams('remotePath 长度不能超过 1024 个字符')
  if (!REMOTE_PATH_RE.test(value)) throw invalidParams('remotePath 必须是以 / 开头的绝对 POSIX 路径，且不能包含 NUL、回车或换行')
  if (!value.startsWith('/')) throw invalidParams('remotePath 必须是以 / 开头的绝对 POSIX 路径')
  if (value.endsWith('/')) throw invalidParams('remotePath 不能以 / 结尾（必须是文件路径）')
  if (REMOTE_CONTROL_RE.test(value)) throw invalidParams('remotePath 不能包含控制字符')
  if (value.split('/').includes('..')) throw invalidParams('remotePath 不能包含 .. 路径段')
  return value
}

function validatePackageName(value) {
  if (typeof value !== 'string' || value.length > 255 || !PACKAGE_NAME_RE.test(value)) {
    throw invalidParams('packageName 必须是合法的 Android 应用包名（例如 com.example.app），最长 255 个字符')
  }
  return value
}

// ---------------------------------------------------------------------------
// 注册表实现
// ---------------------------------------------------------------------------

/**
 * @param {{hub:any, android:any, ios:any, getSettings?:()=>any, env?:Record<string,string|undefined>}} deps
 * @returns {{actions:Array<{name:string,title:string,description:string,inputSchema:object}>, call:(name:string,rawArgs:any)=>Promise<any>}}
 */
export function createPhoneActions({ hub, android, ios, getSettings = () => ({}), env, onEvent = null, history = null, now = () => Date.now() } = {}) {
  const environment = env && typeof env === 'object' ? env : process.env
  const actionName = (def) => def.short.replace(/_/g, '-')
  const actions = ACTION_DEFS.map((def) => ({
    name: actionName(def),
    title: def.title,
    description: def.description,
    inputSchema: def.inputSchema
  }))
  const defByName = new Map(ACTION_DEFS.map((def) => [actionName(def), def]))

  function readSettings() {
    let value
    try { value = typeof getSettings === 'function' ? getSettings() : {} } catch { value = {} }
    return value && typeof value === 'object' ? value : {}
  }

  // 历史记录只保存元数据（动作/设备/状态/耗时/错误码），不保存输入文本或文件路径。
  const historyStore = history ?? createHistoryStore(historyOptionsFromSettings(readSettings(), environment))

  function emitOperation(event) {
    if (typeof onEvent !== 'function' || !event) return
    try { onEvent(event) } catch {}
  }

  // ----------------------------- 本地文件路径白名单 -----------------------------

  const outputDirRaw = () => {
    const settings = readSettings()
    let configured = typeof settings.outputDir === 'string' ? settings.outputDir.trim() : ''
    if (configured.length === 0 && typeof environment.EASYCAST_OUTPUT_DIR === 'string') {
      configured = environment.EASYCAST_OUTPUT_DIR.trim()
    }
    if (configured.length === 0) {
      const dshHome = typeof environment.DSH_HOME === 'string' && environment.DSH_HOME.length > 0
        ? environment.DSH_HOME
        : join(homedir(), '.dsh')
      configured = join(dshHome, 'tmp', 'easycast')
    }
    return resolve(configured)
  }

  const fileIoError = (message, details) => new ToolError('FILE_IO_ERROR', message, {
    ...(details !== undefined ? { details } : {}),
    retryable: false
  })

  const pathNotAllowed = (raw, what = '本地路径') => new ToolError('PATH_NOT_ALLOWED', `${what}不在允许的目录内：${raw}。请把文件放到托管输出目录，或在配置 allowedPaths / EASYCAST_ALLOWED_PATHS 中加入该目录后重试`, {
    details: { path: clipText(raw, 1024) },
    retryable: false
  })

  async function rootsFor({ createOutput = false } = {}) {
    const rawOut = outputDirRaw()
    let outputDir
    if (createOutput) {
      try {
        await mkdir(rawOut, { recursive: true })
        const canonical = await realpath(rawOut)
        const info = await stat(canonical)
        if (!info.isDirectory()) throw new Error('托管输出路径不是目录')
        outputDir = canonical
      } catch (error) {
        throw fileIoError(`无法准备托管输出目录：${rawOut}`, { reason: clipText(errorMessage(error), 300) })
      }
    } else {
      try {
        const canonical = await realpath(rawOut)
        const info = await stat(canonical)
        outputDir = info.isDirectory() ? canonical : resolve(rawOut)
      } catch {
        outputDir = resolve(rawOut)
      }
    }
    const roots = [outputDir]
    const settings = readSettings()
    const candidates = []
    if (Array.isArray(settings.allowedPaths)) {
      for (const item of settings.allowedPaths) if (typeof item === 'string' && item.trim()) candidates.push(item)
    }
    if (typeof environment.EASYCAST_ALLOWED_PATHS === 'string' && environment.EASYCAST_ALLOWED_PATHS.length > 0) {
      for (const item of environment.EASYCAST_ALLOWED_PATHS.split(delimiter)) {
        const trimmed = item.trim()
        if (trimmed) candidates.push(trimmed)
      }
    }
    for (const candidate of candidates) {
      try {
        const canonical = await realpath(resolve(candidate))
        const info = await stat(canonical)
        if (info.isDirectory()) roots.push(canonical)
      } catch {
        // 只接受实际存在的目录；不因无关配置项缺失而阻断整个工具。
      }
    }
    const seen = new Set()
    const unique = []
    for (const root of roots) {
      const key = process.platform === 'win32' ? root.toLowerCase() : root
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(root)
    }
    return { roots: unique, outputDir }
  }

  function within(root, target) {
    const rel = relative(root, target)
    if (rel === '') return true
    if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) return false
    return !isAbsolute(rel)
  }

  async function resolveInputFile(raw, { extension = null, maxBytes = null, label = '本地文件' } = {}) {
    if (typeof raw !== 'string' || raw.length === 0) throw invalidParams(`${label}路径不能为空`)
    if (!isAbsolute(raw)) throw invalidParams(`${label}必须提供绝对路径：${clipText(raw, 260)}`)
    if (/[\u0000-\u001f]/.test(raw)) throw invalidParams(`${label}路径不能包含控制字符`)
    const { roots } = await rootsFor({ createOutput: false })
    const resolved = resolve(raw)
    let canonical
    try {
      canonical = await realpath(raw)
    } catch (error) {
      const code = error?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (roots.some((root) => within(root, resolved))) {
          throw new ToolError('FILE_NOT_FOUND', `找不到本地${label}：${clipText(raw, 1024)}；请确认文件存在后重试`, {
            details: { path: clipText(raw, 1024) },
            retryable: false
          })
        }
        throw pathNotAllowed(raw, `本地${label}`)
      }
      if (!roots.some((root) => within(root, resolved))) throw pathNotAllowed(raw, `本地${label}`)
      throw fileIoError(`无法访问本地${label}：${clipText(raw, 260)}`, { reason: clipText(errorMessage(error), 300) })
    }
    if (!roots.some((root) => within(root, canonical))) throw pathNotAllowed(raw, `本地${label}`)
    let info
    try {
      info = await stat(canonical)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw new ToolError('FILE_NOT_FOUND', `找不到本地${label}：${clipText(raw, 1024)}`, {
          details: { path: clipText(raw, 1024) },
          retryable: false
        })
      }
      throw fileIoError(`无法读取本地${label}信息：${clipText(raw, 260)}`, { reason: clipText(errorMessage(error), 300) })
    }
    if (!info.isFile()) {
      throw new ToolError('FILE_NOT_FOUND', `本地${label}不是普通文件：${clipText(raw, 1024)}`, {
        details: { path: clipText(raw, 1024) },
        retryable: false
      })
    }
    if (extension && extname(canonical).toLowerCase() !== extension) {
      throw invalidParams(`${label}必须使用 ${extension} 后缀：${clipText(raw, 260)}`)
    }
    if (maxBytes !== null && info.size > maxBytes) {
      throw invalidParams(`${label}大小 ${info.size} 字节超过上限 ${maxBytes} 字节（${Math.floor(maxBytes / MIB)} MiB）`, { size: info.size, maxBytes })
    }
    return { path: canonical, size: info.size }
  }

  /**
   * 校验并准备主机输出路径：绝对路径、扩展名、允许根、解析现有祖先的 realpath，拒绝经由符号链接逃逸；
   * 父目录可以在允许根内自动创建；最终返回 canonical 绝对路径。
   */
  async function prepareOutputPath(raw, { extension = null, rootsInfo = null } = {}) {
    if (typeof raw !== 'string' || raw.length === 0) throw invalidParams('输出路径不能为空')
    if (!isAbsolute(raw)) throw invalidParams(`输出路径必须是绝对路径：${clipText(raw, 260)}`)
    if (/[\u0000-\u001f]/.test(raw)) throw invalidParams('输出路径不能包含控制字符')
    if (/[\\/]$/.test(raw)) throw invalidParams('输出路径必须是文件路径，不能以目录分隔符结尾')
    const resolved = resolve(raw)
    if (extension && extname(resolved).toLowerCase() !== extension) {
      throw invalidParams(`输出路径必须使用 ${extension} 后缀：${clipText(raw, 260)}`)
    }
    const { roots, outputDir } = rootsInfo ?? await rootsFor({ createOutput: true })
    const insideAny = (pathValue) => roots.some((root) => within(root, pathValue))
    if (!insideAny(resolved)) throw pathNotAllowed(raw, '输出路径')

    // 向上找最深的已存在祖先，沿路解析真实路径；不存在的尾部片段视为普通新文件/目录名。
    let ancestor = dirname(resolved)
    let tail = basename(resolved)
    for (;;) {
      try {
        await access(ancestor)
        break
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw fileIoError(`无法访问输出目录：${clipText(ancestor, 260)}`, { reason: clipText(errorMessage(error), 300) })
        }
        const parent = dirname(ancestor)
        if (parent === ancestor) break
        tail = join(basename(ancestor), tail)
        ancestor = parent
      }
    }
    let canonicalAncestor
    try {
      canonicalAncestor = await realpath(ancestor)
    } catch (error) {
      throw fileIoError(`无法解析输出目录：${clipText(raw, 260)}`, { reason: clipText(errorMessage(error), 300) })
    }
    if (!insideAny(canonicalAncestor)) throw pathNotAllowed(raw, '输出路径')
    let targetPath = join(canonicalAncestor, tail)

    // 已存在的目标（含符号链接）：解析真实路径，悬空链接或指向根外一律拒绝。
    try {
      const existing = await lstat(targetPath)
      if (existing.isSymbolicLink()) {
        try {
          targetPath = await realpath(targetPath)
        } catch {
          throw pathNotAllowed(raw, '输出路径（指向不存在目标的符号链接）')
        }
      } else if (existing) {
        targetPath = await realpath(targetPath)
      }
      if (!insideAny(targetPath)) throw pathNotAllowed(raw, '输出路径')
    } catch (error) {
      if (error instanceof ToolError) throw error
      if (error?.code !== 'ENOENT') {
        throw fileIoError(`无法检查输出路径：${clipText(raw, 260)}`, { reason: clipText(errorMessage(error), 300) })
      }
    }

    if (extension && extname(targetPath).toLowerCase() !== extension) {
      throw invalidParams(`输出路径必须使用 ${extension} 后缀：${clipText(raw, 260)}`)
    }
    const parent = dirname(targetPath)
    try {
      await mkdir(parent, { recursive: true })
    } catch (error) {
      throw fileIoError(`无法创建输出目录：${clipText(parent, 260)}`, { reason: clipText(errorMessage(error), 300) })
    }
    let canonicalParent
    try {
      canonicalParent = await realpath(parent)
    } catch (error) {
      throw fileIoError(`无法解析输出目录：${clipText(parent, 260)}`, { reason: clipText(errorMessage(error), 300) })
    }
    if (!insideAny(canonicalParent)) throw pathNotAllowed(raw, '输出路径')
    // 目标已存在时再次取真实路径，避免创建父目录期间的符号链接变化。
    try {
      const finalExisting = await lstat(targetPath)
      if (finalExisting.isSymbolicLink()) targetPath = await realpath(targetPath)
      else targetPath = join(canonicalParent, basename(targetPath))
      if (!insideAny(targetPath)) throw pathNotAllowed(raw, '输出路径')
      if (extension && extname(targetPath).toLowerCase() !== extension) {
        throw invalidParams(`输出路径必须使用 ${extension} 后缀：${clipText(raw, 260)}`)
      }
    } catch (error) {
      if (error instanceof ToolError) throw error
      if (error?.code === 'ENOENT') {
        targetPath = join(canonicalParent, basename(targetPath))
      } else {
        throw fileIoError(`无法确认输出路径：${clipText(raw, 260)}`, { reason: clipText(errorMessage(error), 300) })
      }
    }
    // 防御：最终目标仍须落在真正的 canonical outputDir / allowed root 内。
    if (!insideAny(targetPath) && outputDir) throw pathNotAllowed(raw, '输出路径')
    return { path: targetPath }
  }

  const managedTimestamp = () => new Date().toISOString().replace(/[:.]/g, '-')
  const randomToken = () => randomBytes(4).toString('hex')
  const safeSerialToken = (serial) => {
    let token = String(serial ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[-.]+/, '_').slice(0, 48)
    if (!token) token = 'device'
    return token
  }

  function safeManagedRemoteBase(remotePath) {
    let name = posix.basename(remotePath)
    name = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^[. ]+/, '').replace(/[. ]+$/, '')
    if (!name) name = 'file'
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) name = `_${name}`
    const extension = posix.extname(name).slice(0, 16)
    const stem = name.slice(0, Math.max(0, name.length - extension.length)).slice(0, 64) || 'file'
    return `${stem}${extension}`
  }

  async function managedOutputPath(serial, { subdir, extension, remoteBase = null }) {
    const rootsInfo = await rootsFor({ createOutput: true })
    const ts = managedTimestamp()
    const safe = safeSerialToken(serial)
    const random = randomToken()
    const filename = remoteBase
      ? `${ts}-${safe}-${random}-${remoteBase}`
      : `${ts}-${safe}-${random}${extension}`
    const raw = join(rootsInfo.outputDir, subdir, filename)
    const prepared = await prepareOutputPath(raw, { extension, rootsInfo })
    return { ...prepared, rootsInfo }
  }

  async function digestLocalFile(path, label = '本地文件') {
    try {
      return await hashFile(path)
    } catch (error) {
      throw fileIoError(`无法读取${label}以计算大小与校验值：${clipText(path, 260)}`, { reason: clipText(errorMessage(error), 300) })
    }
  }

  // ----------------------------- provider 状态与设备路由 -----------------------------

  async function readProviderStatus(provider, platform) {
    if (!provider || typeof provider.status !== 'function') {
      return { ok: false, error: `${platform} provider 不可用`, preparing: false, devices: [] }
    }
    try {
      const raw = await provider.status()
      return {
        ok: Boolean(raw?.ok),
        error: typeof raw?.error === 'string' ? raw.error : (raw?.error ? String(raw.error) : ''),
        preparing: Boolean(raw?.preparing),
        devices: Array.isArray(raw?.devices) ? raw.devices : []
      }
    } catch (error) {
      return { ok: false, error: `状态读取异常：${clipText(errorMessage(error), 300)}`, preparing: false, devices: [] }
    }
  }

  function normalizeDevice(platform, raw) {
    const serial = typeof raw?.serial === 'string' ? raw.serial : ''
    if (!serial) return null
    const state = typeof raw?.state === 'string' ? raw.state : 'unknown'
    const model = typeof raw?.model === 'string' ? raw.model : ''
    const online = typeof raw?.online === 'boolean' ? raw.online : undefined
    let connection
    if (platform === 'android') {
      if (/_adb-tls-connect\._tcp/i.test(serial)) connection = 'wifi'
      else if (raw?.connection === 'wifi') connection = 'wifi'
      else connection = typeof raw?.connection === 'string' && raw.connection.length > 0
        ? raw.connection
        : (serial.includes(':') ? 'wifi' : 'usb')
    } else {
      connection = typeof raw?.connection === 'string' && raw.connection.length > 0
        ? raw.connection
        : (serial.startsWith('wifi:') ? 'wifi' : 'usb')
    }
    const available = state === 'device' && !(platform === 'ios' && online === false)
    return { deviceId: `${platform}:${serial}`, platform, serial, model, connection, state, available, ...(online !== undefined ? { online } : {}) }
  }

  async function discover() {
    const [initialAndroid, rawIos] = await Promise.all([
      readProviderStatus(android, 'android'),
      readProviderStatus(ios, 'ios')
    ])
    let rawAndroid = initialAndroid
    // 旧 provider.status() 按空白切分 adb devices；含空格的 mDNS 无线 serial 会被切成异常状态。
    // 仅动作层发现检测到异常状态时，向 Android provider 的 deviceTools 索取完整原始列表，不改旧 /status。
    if (initialAndroid.ok && initialAndroid.devices.some((item) => !KNOWN_ADB_DEVICE_STATES.has(String(item?.state ?? '')))
      && typeof android?.deviceTools?.listDevices === 'function') {
      try {
        const corrected = await android.deviceTools.listDevices()
        if (Array.isArray(corrected) && corrected.length > 0) rawAndroid = { ...initialAndroid, devices: corrected }
      } catch {
        // 读取失败时保留 provider.status 的原始结果；后续按不可用/离线处理，不猜测设备。
      }
    }
    const byKey = new Map()
    for (const [platform, raw] of [['android', rawAndroid], ['ios', rawIos]]) {
      for (const item of raw.devices) {
        const normalized = normalizeDevice(platform, item)
        if (!normalized) continue
        if (!byKey.has(normalized.deviceId)) byKey.set(normalized.deviceId, normalized)
      }
    }
    const devices = [...byKey.values()].sort((a, b) => {
      if (a.platform !== b.platform) return a.platform < b.platform ? -1 : 1
      if (a.serial === b.serial) return 0
      return a.serial < b.serial ? -1 : 1
    })
    return {
      devices,
      raw: { android: rawAndroid, ios: rawIos },
      providers: {
        android: { ok: rawAndroid.ok, error: rawAndroid.error, preparing: rawAndroid.preparing },
        ios: { ok: rawIos.ok, error: rawIos.error, preparing: rawIos.preparing }
      }
    }
  }

  const androidUnavailable = (info) => Boolean(info && (info.preparing || !info.ok || info.error))

  function adbUnavailableError(info) {
    const reason = info?.preparing ? 'ADB 正在准备 platform-tools' : (info?.error || 'adb 暂不可用')
    return new ToolError('ADB_UNAVAILABLE', `无法访问 Android 设备：${clipText(reason, 400)}。请检查 adbPath 配置或稍后重试`, {
      details: { preparing: Boolean(info?.preparing), ...(info?.error ? { error: clipText(info.error, 200) } : {}) },
      retryable: true
    })
  }

  const entryMap = () => (hub && hub.entries && typeof hub.entries.get === 'function' ? hub.entries : new Map())
  const allEntries = () => [...entryMap().values()]

  function findEntry({ deviceId, platform, serial } = {}) {
    const map = entryMap()
    if (deviceId) {
      const exact = map.get(deviceId)
      if (exact) return exact
    }
    for (const entry of map.values()) {
      if (deviceId && entry.id === deviceId) return entry
      if (platform && serial && entry.platform === platform && entry.serial === serial) return entry
    }
    return null
  }

  function entryId(entry) {
    if (!entry) return null
    if (typeof entry.id === 'string') return entry.id
    if (typeof entry.info?.deviceId === 'string') return entry.info.deviceId
    if (entry.platform && entry.serial) return `${entry.platform}:${entry.serial}`
    return null
  }

  function targetFromEntry(entry, discovered = null) {
    const platform = entry.platform ?? discovered?.platform ?? 'android'
    const serial = entry.serial ?? entry.info?.serial ?? discovered?.serial ?? ''
    const id = entryId(entry) ?? `${platform}:${serial}`
    // connection 仅作可选提示：无线会话（IP:端口或 mDNS 服务名）可从 serial 判断；其余不猜。
    const wirelessHint = platform === 'android' && (serial.includes(':') || /_adb-tls-connect\._tcp/i.test(serial))
      ? 'wifi'
      : undefined
    return {
      deviceId: id,
      platform,
      serial,
      model: discovered?.model,
      connection: discovered?.connection ?? wirelessHint,
      state: entry.state ?? entry.info?.state ?? discovered?.state ?? 'unknown',
      available: entry.state === 'running' || entry.state === 'connecting' || Boolean(discovered?.available),
      ...(discovered ? { discoveredState: discovered.state } : {}),
      entry
    }
  }

  function targetFromDevice(dev, entry = null) {
    if (entry) return { ...targetFromEntry(entry, dev), entry }
    return { ...dev, entry: null }
  }

  const candidateSummary = (device) => ({
    deviceId: device.deviceId,
    platform: device.platform,
    serial: device.serial,
    model: device.model,
    available: device.available
  })

  const deviceEnvelope = (target) => {
    const out = { deviceId: target.deviceId, platform: target.platform, serial: target.serial }
    if (typeof target.model === 'string' && target.model.length > 0) out.model = target.model
    if (typeof target.connection === 'string' && target.connection.length > 0) out.connection = target.connection
    return out
  }

  function ambiguousError(candidates, message) {
    return new ToolError('DEVICE_AMBIGUOUS', message, {
      details: { candidates: candidates.map(candidateSummary) },
      retryable: false
    })
  }

  function offlineError(devices) {
    const candidates = devices.map(candidateSummary)
    if (devices.length === 1) {
      const device = devices[0]
      const extra = device.platform === 'ios' && device.online === false ? '，iPhone 会话未就绪（online=false）' : ''
      return new ToolError('DEVICE_OFFLINE', `设备 ${device.deviceId} 当前不可用（状态：${device.state}${extra}）；请确认连接与调试授权后重试`, {
        details: {
          state: device.state,
          device: { ...candidateSummary(device), connection: device.connection },
          candidates
        },
        retryable: true
      })
    }
    return new ToolError('DEVICE_OFFLINE', `发现 ${devices.length} 台设备但当前均不可用（离线、未授权或 iPhone 未就绪）；请确认连接、解锁并授权调试后重试，必要时用 device 指定目标`, {
      details: { candidates },
      retryable: true
    })
  }

  async function resolveTarget(device) {
    const entries = allEntries()
    if (typeof device === 'string') {
      // a) 精确 deviceId 命中 hub.entries。
      let entry = findEntry({ deviceId: device })
      let platformHint = null
      let serialHint = null
      if (!entry) {
        if (device.startsWith('android:')) {
          platformHint = 'android'
          serialHint = device.slice('android:'.length)
        } else if (device.startsWith('ios:')) {
          platformHint = 'ios'
          serialHint = device.slice('ios:'.length)
        }
        if (platformHint) {
          // b) 带平台前缀：按该平台 + 剩余 serial（保留 Android 无线 serial 中的冒号/端口）。
          entry = findEntry({ deviceId: `${platformHint}:${serialHint}`, platform: platformHint, serial: serialHint })
        }
      }
      if (entry) return targetFromEntry(entry)

      const disc = await discover()
      if (platformHint) {
        const matches = disc.devices.filter((item) => item.platform === platformHint && item.serial === serialHint)
        if (matches.length === 0) {
          if (platformHint === 'android' && androidUnavailable(disc.providers.android)) throw adbUnavailableError(disc.providers.android)
          throw new ToolError('DEVICE_NOT_FOUND', `找不到设备 ${device}；请调用 easycast list-devices 查看当前已发现的设备`, {
            details: { candidates: disc.devices.map(candidateSummary) }
          })
        }
        const matchedEntry = findEntry({ deviceId: matches[0].deviceId, platform: matches[0].platform, serial: matches[0].serial })
        if (!matchedEntry && !matches[0].available) throw offlineError([matches[0]])
        return targetFromDevice(matches[0], matchedEntry)
      }

      // c) 裸 serial：同时在 hub sessions 与 providers.status() 的 devices 中精确匹配。
      const merged = new Map()
      for (const item of entries) {
        if (item.serial === device || item.id === device || item.info?.serial === device) {
          const matchedDev = disc.devices.find((d) => d.deviceId === entryId(item) || (d.platform === item.platform && d.serial === item.serial)) ?? null
          const target = targetFromEntry(item, matchedDev)
          merged.set(target.deviceId, target)
        }
      }
      for (const dev of disc.devices) {
        if (dev.serial !== device) continue
        if (merged.has(dev.deviceId)) continue
        const matchedEntry = findEntry({ deviceId: dev.deviceId, platform: dev.platform, serial: dev.serial })
        merged.set(dev.deviceId, targetFromDevice(dev, matchedEntry))
      }
      const matches = [...merged.values()]
      if (matches.length === 0) {
        if (androidUnavailable(disc.providers.android)) throw adbUnavailableError(disc.providers.android)
        throw new ToolError('DEVICE_NOT_FOUND', `找不到设备 ${clipText(device, 256)}；请用 deviceId（android:<serial> 或 ios:<serial>）或 easycast list-devices 中的 serial 重试`, {
          details: { candidates: disc.devices.map(candidateSummary) }
        })
      }
      if (matches.length > 1) {
        throw ambiguousError(matches, `设备标识 "${clipText(device, 256)}" 同时匹配多个设备，无法确定目标；请改传完整 deviceId（android:<serial> 或 ios:<serial>）`)
      }
      const target = matches[0]
      if (!target.entry && !target.available) throw offlineError([disc.devices.find((d) => d.deviceId === target.deviceId) ?? target])
      // 纯发现命中且离线时，target.available 为 false 已处理；entry 命中则由后续 ensure/命令反馈状态。
      return target
    }

    // 省略 device：activeId 对应 running → 唯一 running → 在线可用设备。
    let active = null
    if (hub?.activeId) active = findEntry({ deviceId: hub.activeId })
    if (active && active.state === 'running' && active.target) return targetFromEntry(active)

    const running = entries.filter((entry) => entry.state === 'running' && entry.target)
    if (running.length === 1) return targetFromEntry(running[0])

    const disc = await discover()
    const available = disc.devices.filter((item) => item.available)
    if (available.length === 1) {
      const dev = available[0]
      const matchedEntry = findEntry({ deviceId: dev.deviceId, platform: dev.platform, serial: dev.serial })
      return targetFromDevice(dev, matchedEntry)
    }
    if (available.length > 1) {
      throw ambiguousError(available, '发现多台可用设备，无法确定默认目标；请传 device 参数指定 deviceId/serial，或先调用 easycast select-device 选择默认设备')
    }
    if (disc.devices.length > 0) throw offlineError(disc.devices)
    if (androidUnavailable(disc.providers.android)) throw adbUnavailableError(disc.providers.android)
    throw new ToolError('DEVICE_NOT_FOUND', '没有发现任何 Android 或 iPhone 设备；请连接设备、开启 USB 调试或安装 Apple Mobile Device Service 后重试', {
      details: { candidates: [] }
    })
  }

  async function findDiscoveredFor(target) {
    try {
      const disc = await discover()
      return disc.devices.find((item) => item.deviceId === target.deviceId)
        ?? disc.devices.find((item) => item.platform === target.platform && item.serial === target.serial)
        ?? null
    } catch {
      return null
    }
  }

  // ----------------------------- 会话自动确保 -----------------------------

  function sessionError(error, prefix = '建立目标设备会话失败') {
    if (error instanceof ToolError) return error
    const reason = clipText(errorMessage(error), 1000)
    return new ToolError('SESSION_ERROR', `${prefix}：${reason}。请确认设备在线并已授权后重试`, {
      details: { reason },
      retryable: true
    })
  }

  async function ensureSession(target) {
    let entry = findEntry({ deviceId: target.deviceId, platform: target.platform, serial: target.serial })
    if (entry) {
      if (entry.state === 'running' && entry.target) return entry
      if (entry.state === 'connecting' && entry.task && typeof entry.task.then === 'function') {
        try { await entry.task } catch (error) { throw sessionError(error, '等待目标设备会话建立失败') }
        const again = findEntry({ deviceId: entryId(entry), platform: target.platform, serial: entry.serial ?? target.serial })
          ?? findEntry({ platform: target.platform, serial: entry.serial ?? target.serial })
        if (again && again.state === 'running' && again.target) return again
        const state = again?.state ?? entry.state ?? 'unknown'
        const reason = clipText(again?.info?.error ?? entry.info?.error ?? `连接任务结束但会话状态为 ${state}`, 500)
        throw new ToolError('SESSION_ERROR', `目标设备会话未就绪（状态：${state}）：${reason}。请稍后重试`, {
          details: { reason },
          retryable: true
        })
      }
    }

    const settings = readSettings()
    let info
    try {
      info = await hub.connect({
        platform: target.platform,
        serial: target.serial,
        mode: settings.mode ?? 'auto',
        activate: false
      })
    } catch (error) {
      throw sessionError(error)
    }
    if (!info || typeof info !== 'object') {
      throw new ToolError('SESSION_ERROR', '建立目标设备会话被取消或未返回会话信息；请稍后重试', {
        details: { reason: 'hub.connect 返回空结果' },
        retryable: true
      })
    }
    const infoPlatform = info.platform ?? target.platform
    const infoSerial = info.serial ?? target.serial
    const infoId = typeof info.deviceId === 'string' ? info.deviceId : `${infoPlatform}:${infoSerial}`
    let created = findEntry({ deviceId: infoId, platform: target.platform, serial: infoSerial })
      ?? findEntry({ deviceId: infoId })
    if (created) {
      if (created.state === 'running' && created.target) return created
      if (created.state === 'connecting' && created.task && typeof created.task.then === 'function') {
        try { await created.task } catch (error) { throw sessionError(error, '等待目标设备会话建立失败') }
        const again = findEntry({ deviceId: entryId(created), platform: target.platform, serial: created.serial ?? infoSerial })
          ?? findEntry({ platform: target.platform, serial: created.serial ?? infoSerial })
        if (again && again.state === 'running' && again.target) return again
      }
    }
    const reason = clipText(info.error ?? info.lastError ?? `会话状态 ${info.state ?? created?.state ?? '未知'}`, 500)
    throw new ToolError('SESSION_ERROR', `建立目标设备会话失败：${reason}。请稍后重试`, {
      details: { reason },
      retryable: true
    })
  }

  function withEntryTarget(original, entry) {
    return { ...targetFromEntry(entry), model: original.model ?? targetFromEntry(entry).model, connection: original.connection ?? targetFromEntry(entry).connection, entry }
  }

  async function dispatchSession(entry, message, operation) {
    let handled
    try {
      if (hub && typeof hub.dispatch === 'function') {
        handled = await hub.dispatch(entryId(entry), message)
      } else if (entry?.target && typeof entry.target.handleControl === 'function') {
        handled = await entry.target.handleControl(message)
      } else {
        throw new ToolError('SESSION_ERROR', '设备会话不可用：缺少可路由的控制端点', { details: { reason: 'session not dispatchable' }, retryable: true })
      }
    } catch (error) {
      if (error instanceof ToolError) throw error
      const reason = clipText(errorMessage(error), 500)
      throw new ToolError('SESSION_ERROR', `向设备会话下发${operation}失败：${reason}。请重新选择设备或稍后重试`, {
        details: { reason },
        retryable: true
      })
    }
    if (!handled) {
      throw new ToolError('COMMAND_FAILED', `设备未确认${operation}指令（会话可能已断开、sidecar HTTP 非 2xx 或当前模式不支持）；请检查会话后重试`, {
        details: { reason: `${operation} 返回 false` },
        retryable: false
      })
    }
  }

  const entryMode = (entry) => entry?.info?.mode ?? entry?.target?.mode ?? null
  const isScrcpyEntry = (entry) => Boolean(
    entry && entry.state === 'running' && entry.target
    && typeof entry.target.handleControl === 'function'
    && entryMode(entry) === 'scrcpy'
  )

  const androidOps = () => {
    const ops = android?.deviceTools
    if (!ops) throw new ToolError('ADB_UNAVAILABLE', 'Android 设备工具原语尚未就绪；请稍后重试', { retryable: true })
    return ops
  }

  // ----------------------------- 状态与会话摘要 -----------------------------

  function plainScreen(screen) {
    if (!screen || typeof screen !== 'object') return null
    const width = Number(screen.width)
    const height = Number(screen.height)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null
    return { width: Math.trunc(width), height: Math.trunc(height) }
  }

  function safeSessionSummary(entry) {
    if (!entry) return null
    const info = entry.info ?? {}
    const summary = { state: entry.state ?? info.state ?? 'unknown' }
    if (info.mode != null) summary.mode = info.mode
    if (typeof info.deviceName === 'string' && info.deviceName.length > 0) summary.deviceName = info.deviceName
    const screen = plainScreen(info.screen)
    if (screen) summary.screen = screen
    if (typeof info.audio === 'boolean') summary.audio = info.audio
    return summary
  }

  function stateSessionSummary(entry) {
    if (!entry) return null
    const info = entry.info ?? {}
    const target = entry.target
    const id = entryId(entry)
    const mode = info.mode ?? target?.mode
    const deviceName = typeof info.deviceName === 'string'
      ? info.deviceName
      : (typeof target?.deviceName === 'string' ? target.deviceName : undefined)
    const out = { state: entry.state ?? info.state ?? 'unknown', active: Boolean(id && hub?.activeId === id) }
    if (mode != null) out.mode = mode
    if (deviceName !== undefined) out.deviceName = deviceName
    const screen = plainScreen(info.screen) ?? plainScreen(target?.baseScreen) ?? plainScreen(target?.screen)
    if (screen) out.screen = screen
    const rotation = info.rotation ?? target?.rotation
    if (rotation !== undefined && rotation !== null) out.rotation = rotation
    return out
  }

  function selectionSessionSummary(entry) {
    const info = entry.info ?? {}
    const target = entry.target
    const platform = entry.platform ?? info.platform ?? 'android'
    const serial = entry.serial ?? info.serial ?? ''
    const id = entryId(entry) ?? `${platform}:${serial}`
    const mode = info.mode ?? target?.mode ?? (platform === 'ios' ? 'coredevice' : 'unknown')
    const deviceName = typeof info.deviceName === 'string'
      ? info.deviceName
      : (typeof target?.deviceName === 'string' ? target.deviceName : serial)
    const out = { state: 'running', platform, serial, deviceId: id, mode, deviceName }
    const screen = plainScreen(info.screen) ?? plainScreen(target?.baseScreen) ?? plainScreen(target?.screen)
    if (screen) out.screen = screen
    const rotation = info.rotation ?? target?.rotation
    if (rotation !== undefined && rotation !== null) out.rotation = rotation
    if (typeof info.audio === 'boolean') out.audio = info.audio
    return out
  }

  // ----------------------------- 坐标与 iOS 辅助 -----------------------------

  const coordinateScreen = (screen) => ({ width: screen.width, height: screen.height, rotation: screen.rotation })

  function validatePoint(screen, x, y, extra = {}) {
    if (x < 0 || y < 0 || x >= screen.width || y >= screen.height) {
      throw invalidParams(`坐标 (${x}, ${y}) 超出当前方向屏幕范围：x 应在 0..${screen.width - 1}，y 应在 0..${screen.height - 1}（屏幕 ${screen.width}x${screen.height}，旋转 ${screen.rotation}°）；请先重新读取屏幕尺寸/方向`, {
        x,
        y,
        screen: coordinateScreen(screen),
        ...extra
      })
    }
  }

  async function iosGestureContext(target) {
    const entry = await ensureSession(target)
    const updated = withEntryTarget(target, entry)
    const screen = iosScreen(entry, entry.target)
    if (!screen) {
      throw new ToolError('SESSION_ERROR', 'iPhone 会话尚未提供屏幕尺寸（baseScreen），无法换算触控坐标；请稍后重试', {
        details: { reason: '会话缺少 baseScreen' },
        retryable: true
      })
    }
    return { entry, updated, screen }
  }

  async function iosSwipeHid(entry, from, to, opts, operation) {
    const target = entry?.target
    if (!target || typeof target.$swipeHid !== 'function') {
      throw new ToolError('SESSION_ERROR', 'iPhone 会话缺少可用的 $swipeHid 控制通道；请稍后重试', {
        details: { reason: 'target.$swipeHid 不可用' },
        retryable: true
      })
    }
    let ok
    try {
      ok = await target.$swipeHid(from.x, from.y, to.x, to.y, opts)
    } catch (error) {
      const reason = clipText(errorMessage(error), 500)
      throw new ToolError('COMMAND_FAILED', `${operation}失败：iPhone 会话返回异常（${reason}）；请检查设备连接后重试`, {
        details: { reason },
        retryable: false
      })
    }
    if (!ok) {
      throw new ToolError('COMMAND_FAILED', `${operation}未被 iPhone 会话确认（sidecar HTTP 非 2xx、超时或连接中断）；可重试 easycast select-device 重连设备`, {
        details: { reason: 'iOS /touch 未返回成功' },
        retryable: false
      })
    }
  }

  function iosTargetForState(entry, original) {
    const updated = withEntryTarget(original, entry)
    return updated
  }

  // ----------------------------- 工具处理器 -----------------------------

  const handlers = {}

  handlers.list_devices = async () => {
    const disc = await discover()
    const devices = disc.devices.map((dev) => {
      const entry = findEntry({ deviceId: dev.deviceId, platform: dev.platform, serial: dev.serial })
      return {
        deviceId: dev.deviceId,
        platform: dev.platform,
        serial: dev.serial,
        model: dev.model,
        connection: dev.connection,
        state: dev.state,
        available: dev.available,
        session: safeSessionSummary(entry)
      }
    })
    const warnings = []
    const a = disc.providers.android
    if (a.preparing || !a.ok || a.error) {
      const reason = a.preparing ? 'ADB 正在准备 platform-tools' : (a.error || 'adb 状态读取失败')
      warnings.push({ code: 'ANDROID_UNAVAILABLE', message: `Android 设备暂不可用：${clipText(reason, 400)}。可稍后重试 easycast list-devices` })
    }
    const i = disc.providers.ios
    if (i.preparing || !i.ok || i.error) {
      const reason = i.preparing ? 'iOS 运行时正在准备' : (i.error || 'iOS 状态读取失败')
      warnings.push({ code: 'IOS_UNAVAILABLE', message: `iPhone 设备暂不可用：${clipText(reason, 400)}。可稍后重试 easycast list-devices` })
    }
    return {
      data: {
        devices,
        defaultDeviceId: hub?.activeId ?? null,
        providers: disc.providers
      },
      ...(warnings.length > 0 ? { warnings } : {})
    }
  }

  handlers.select_device = async (args) => {
    const target = await resolveTarget(args.device)
    const previousDeviceId = hub?.activeId ?? null
    const entry = await ensureSession(target)
    const id = entryId(entry)
    if (!id) {
      throw new ToolError('SESSION_ERROR', '会话已建立但缺少设备标识，无法切换默认设备；请稍后重试', {
        details: { reason: 'entry.id 缺失' },
        retryable: true
      })
    }
    let activated
    try {
      activated = hub.activate(id)
    } catch (error) {
      const reason = clipText(errorMessage(error), 500)
      throw new ToolError('SESSION_ERROR', `会话已建立但无法切换默认设备：${reason}。请稍后重试 easycast select-device`, {
        details: { reason },
        retryable: true
      })
    }
    const activeId = typeof activated?.deviceId === 'string' ? activated.deviceId : (typeof hub.activeId === 'string' ? hub.activeId : id)
    const selectedTarget = withEntryTarget(target, entry)
    const session = selectionSessionSummary(entry)
    return {
      device: deviceEnvelope(selectedTarget),
      data: {
        selected: true,
        activeId,
        previousDeviceId,
        session
      }
    }
  }

  handlers.get_device_state = async (args) => {
    const target = await resolveTarget(args.device)
    const discoveredInfo = (target.model === undefined || target.connection === undefined || target.platform === 'ios')
      ? await findDiscoveredFor(target)
      : null
    const model = typeof (target.model ?? discoveredInfo?.model) === 'string' ? (target.model ?? discoveredInfo?.model) : ''
    const connection = target.connection ?? discoveredInfo?.connection
    const diskDevice = deviceEnvelope({ ...target, model: model || target.model, connection })

    if (target.platform === 'android') {
      if (!target.entry && !target.available) {
        // 理论上前面的 resolveTarget 已拦截；保留防线，避免对离线设备误报成功。
        const dev = discoveredInfo ?? target
        throw offlineError([dev])
      }
      const ops = androidOps()
      const state = await ops.getState(target.serial)
      const data = {
        deviceId: target.deviceId,
        platform: 'android',
        serial: target.serial,
        model,
        ...(typeof connection === 'string' && connection.length > 0 ? { connection } : {}),
        session: stateSessionSummary(target.entry),
        screen: state.screen ?? null,
        screenOn: state.screenOn ?? null,
        locked: state.locked ?? null,
        foregroundApp: state.foregroundApp ?? null
      }
      return {
        device: diskDevice,
        data,
        ...(state.warnings?.length > 0 ? { warnings: state.warnings } : {})
      }
    }

    // iOS：自动确保 sidecar 会话后从会话读取元数据，不提供且不猜测屏幕亮灭/锁屏/前台应用。
    const entry = await ensureSession(target)
    const updated = iosTargetForState(entry, target)
    const infoScreen = iosScreen(entry, entry.target)
    const screen = infoScreen
      ? { width: infoScreen.width, height: infoScreen.height, rotation: infoScreen.rotation }
      : null
    const warnings = [{ code: 'STATE_PARTIAL', message: 'iPhone 会话不提供屏幕亮灭、锁屏与前台应用状态；screenOn、locked、foregroundApp 返回 null' }]
    if (!screen) warnings.push({ code: 'STATE_PARTIAL', message: '会话缺少基准屏幕尺寸（baseScreen），screen 返回 null' })
    const actualModel = typeof target.model === 'string' ? target.model : (discoveredInfo?.model ?? '')
    const actualConnection = target.connection ?? discoveredInfo?.connection
    const data = {
      deviceId: entryId(entry) ?? target.deviceId,
      platform: 'ios',
      serial: entry.serial ?? target.serial,
      model: actualModel,
      ...(typeof actualConnection === 'string' && actualConnection.length > 0 ? { connection: actualConnection } : {}),
      session: stateSessionSummary(entry),
      screen,
      screenOn: null,
      locked: null,
      foregroundApp: null
    }
    return {
      device: deviceEnvelope(updated),
      data,
      warnings
    }
  }

  handlers.tap = async (args) => {
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      const { entry, updated, screen } = await iosGestureContext(target)
      validatePoint(screen, args.x, args.y)
      const point = iosPointToHid(screen, args.x, args.y)
      await iosSwipeHid(entry, point, point, { steps: 1, durationMs: 0, holdStartMs: 60 }, '点击屏幕')
      return { device: deviceEnvelope(updated), data: { x: args.x, y: args.y, performed: true } }
    }
    const ops = androidOps()
    const screen = await ops.getScreen(target.serial)
    validatePoint(screen, args.x, args.y)
    await ops.tap(target.serial, args.x, args.y)
    return { device: deviceEnvelope(target), data: { x: args.x, y: args.y, performed: true } }
  }

  handlers.long_press = async (args) => {
    const durationMs = args.durationMs ?? 800
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      const { entry, updated, screen } = await iosGestureContext(target)
      validatePoint(screen, args.x, args.y)
      const point = iosPointToHid(screen, args.x, args.y)
      await iosSwipeHid(entry, point, point, { steps: 1, durationMs: 0, holdStartMs: durationMs }, '长按屏幕')
      return { device: deviceEnvelope(updated), data: { x: args.x, y: args.y, durationMs, performed: true } }
    }
    const ops = androidOps()
    const screen = await ops.getScreen(target.serial)
    validatePoint(screen, args.x, args.y)
    await ops.longPress(target.serial, args.x, args.y, durationMs)
    return { device: deviceEnvelope(target), data: { x: args.x, y: args.y, durationMs, performed: true } }
  }

  handlers.swipe = async (args) => {
    const durationMs = args.durationMs ?? 300
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      const { entry, updated, screen } = await iosGestureContext(target)
      const extra = { fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY }
      validatePoint(screen, args.fromX, args.fromY, extra)
      validatePoint(screen, args.toX, args.toY, extra)
      const from = iosPointToHid(screen, args.fromX, args.fromY)
      const to = iosPointToHid(screen, args.toX, args.toY)
      await iosSwipeHid(entry, from, to, { steps: iosSwipeSteps(durationMs), durationMs, holdStartMs: 20, holdEndMs: 0 }, '滑动屏幕')
      return {
        device: deviceEnvelope(updated),
        data: { fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY, durationMs, performed: true }
      }
    }
    const ops = androidOps()
    const screen = await ops.getScreen(target.serial)
    const extra = { fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY }
    validatePoint(screen, args.fromX, args.fromY, extra)
    validatePoint(screen, args.toX, args.toY, extra)
    await ops.swipe(target.serial, args.fromX, args.fromY, args.toX, args.toY, durationMs)
    return {
      device: deviceEnvelope(target),
      data: { fromX: args.fromX, fromY: args.fromY, toX: args.toX, toY: args.toY, durationMs, performed: true }
    }
  }

  handlers.screenshot = async (args) => {
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'screenshot', 'iPhone sidecar 只提供 HEVC 视频流与 HID 控制，不提供静态截屏能力')
    }
    const ops = androidOps()
    let outputPath
    if (args.outputPath !== undefined) {
      outputPath = (await prepareOutputPath(args.outputPath, { extension: '.png' })).path
    } else {
      outputPath = (await managedOutputPath(target.serial, { subdir: 'screenshots', extension: '.png' })).path
    }
    const shot = await ops.screenshot(target.serial)
    try {
      await writeFile(outputPath, shot.buffer)
    } catch (error) {
      throw fileIoError(`无法将截屏写入主机文件：${clipText(outputPath, 260)}`, {
        outputPath,
        reason: clipText(errorMessage(error), 300)
      })
    }
    const data = {
      outputPath,
      mimeType: 'image/png',
      width: shot.width,
      height: shot.height,
      bytes: shot.buffer.length,
      sha256: sha256Buffer(shot.buffer)
    }
    return { device: deviceEnvelope(target), data }
  }

  handlers.press_key = async (args) => {
    const key = args.key
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      if (key === 'back' || key === 'volume_mute') {
        throw notSupported('ios', 'press_key', `iPhone sidecar 不支持 ${key} 键（仅支持 home、recents 应用切换器、volume_up、volume_down）`)
      }
      const map = { home: 'home', recents: 'app-switcher', volume_up: 'volume-up', volume_down: 'volume-down' }
      const kind = map[key]
      if (!kind) throw notSupported('ios', 'press_key', `不支持按键 ${key}`)
      const entry = await ensureSession(target)
      const updated = withEntryTarget(target, entry)
      await dispatchSession(entry, { kind }, `按键 ${key}`)
      return { device: deviceEnvelope(updated), data: { key, delivered: true } }
    }
    const ops = androidOps()
    await ops.pressKey(target.serial, key)
    return { device: deviceEnvelope(target), data: { key, delivered: true } }
  }

  handlers.screen_on = async (args) => {
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'screen_on', 'iPhone sidecar 的 lock 按钮只是按键切换，不能保证幂等点亮屏幕')
    }
    const result = await androidOps().screenOn(target.serial)
    return { device: deviceEnvelope(target), data: { screenOn: true, locked: result?.locked ?? null } }
  }

  handlers.screen_off = async (args) => {
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'screen_off', 'iPhone sidecar 的 lock 按钮只是按键切换，不能保证幂等熄灭屏幕')
    }
    await androidOps().screenOff(target.serial)
    return { device: deviceEnvelope(target), data: { screenOn: false } }
  }

  handlers.unlock = async (args) => {
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'unlock', 'iPhone 解锁需要用户凭据或生物识别，本工具不尝试绕过或模拟解锁')
    }
    await androidOps().unlock(target.serial)
    return { device: deviceEnvelope(target), data: { unlocked: true, screenOn: true, locked: false } }
  }

  handlers.record_screen = async (args) => {
    const durationSec = args.durationSec ?? 5
    const bitRate = args.bitRate ?? 4000000
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'record_screen', 'iPhone sidecar 只提供 HEVC 实时流，不提供 MP4 录屏或文件导出能力')
    }
    const ops = androidOps()
    let outputPath
    if (args.outputPath !== undefined) {
      outputPath = (await prepareOutputPath(args.outputPath, { extension: '.mp4' })).path
    } else {
      outputPath = (await managedOutputPath(target.serial, { subdir: 'recordings', extension: '.mp4' })).path
    }
    const data = await ops.recordScreen(target.serial, { durationSec, bitRate, outputPath })
    return { device: deviceEnvelope(target), data }
  }

  handlers.install_app = async (args) => {
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'install_app', 'iPhone sidecar 不提供 IPA 安装能力')
    }
    const apk = await resolveInputFile(args.apkPath, { extension: '.apk', maxBytes: APK_LIMIT, label: 'APK 文件' })
    const result = await androidOps().installApp(target.serial, apk.path)
    return { device: deviceEnvelope(target), data: { installed: true, apkPath: apk.path, output: String(result?.output ?? '').trim() } }
  }

  handlers.uninstall_app = async (args) => {
    const packageName = validatePackageName(args.packageName)
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'uninstall_app', 'iPhone sidecar 不提供卸载应用能力')
    }
    await androidOps().uninstallApp(target.serial, packageName)
    return { device: deviceEnvelope(target), data: { uninstalled: true, packageName } }
  }

  handlers.notification_panel = async (args) => {
    const panel = args.panel ?? 'notifications'
    const action = args.action ?? 'open'
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      if (action === 'close') {
        throw notSupported('ios', 'notification_panel', 'iPhone sidecar 仅支持下拉开通知中心/控制中心，不支持通过本工具 close 收起面板')
      }
      if (panel === 'quick_settings') {
        throw notSupported('ios', 'notification_panel', 'iPhone 不支持直接打开快捷设置面板；仅支持 notifications 与 control_center 的 open')
      }
      const kind = panel === 'notifications' ? 'notifications' : 'control-center'
      const entry = await ensureSession(target)
      const updated = withEntryTarget(target, entry)
      await dispatchSession(entry, { kind }, `打开${panel === 'notifications' ? '通知中心' : '控制中心'}`)
      return { device: deviceEnvelope(updated), data: { panel, action, applied: true } }
    }
    if (panel === 'control_center') {
      throw notSupported('android', 'notification_panel', 'Android 状态栏命令仅支持 notifications 与 quick_settings 的打开及 close，不支持 control_center')
    }
    await androidOps().notificationPanel(target.serial, panel, action)
    return { device: deviceEnvelope(target), data: { panel, action, applied: true } }
  }

  handlers.input_text = async (args) => {
    const text = args.text
    const characters = unicodeLength(text)
    if (characters < 1 || characters > 4096) throw invalidParams('参数 text 长度必须在 1..4096 个 Unicode 码点之间')
    const target = await resolveTarget(args.device)

    if (target.platform === 'ios') {
      const bad = firstUnmappableIosChar(text)
      if (bad !== null) {
        throw notSupported('ios', 'input_text', `iPhone 仅支持可映射到 USB HID 键盘的 ASCII 文本（含空格、换行、制表符与标点）；字符 ${JSON.stringify(bad)} 无法映射，整次输入已拒绝，不会部分输入`)
      }
      const entry = await ensureSession(target)
      const updated = withEntryTarget(target, entry)
      await dispatchSession(entry, { kind: 'text', text }, '文本输入')
      return { device: deviceEnvelope(updated), data: { characters, delivered: true } }
    }

    // Android：优先 scrcpy 会话并强制 SET_CLIPBOARD 粘贴。真机验证表明中文输入法会拦截 INJECT_TEXT
    // 与 adb input text 的字母键事件并组词/候选词替换（连纯 ASCII 都被改写），而剪贴板粘贴按字面插入。
    // adb 仅作为 scrcpy 不可用时的兜底，且只接受能安全转义、不需要控制字符的纯可打印 ASCII；
    // 兜底成功时在 warnings 中明确提示内容可能被输入法改写。
    const safeAscii = isAdbSafeAsciiText(text)
    let entry = findEntry({ deviceId: target.deviceId, platform: target.platform, serial: target.serial })
    if (!isScrcpyEntry(entry)) {
      try {
        entry = await ensureSession(target)
      } catch (error) {
        if (!safeAscii) throw error
        entry = null
      }
    }
    const updated = entry ? withEntryTarget(target, entry) : target
    if (isScrcpyEntry(entry)) {
      const chunks = countScrcpyTextChunks(text)
      await dispatchSession(entry, { kind: 'text', text, forceClipboard: true }, '文本输入')
      // createScrcpyController.sendText 对多分片按 40ms 间隔异步发送；等最后一片已调度后再返回。
      if (chunks > 1) await sleep((chunks - 1) * 40 + 70)
      return { device: deviceEnvelope(updated), data: { characters, delivered: true } }
    }
    if (safeAscii) {
      await androidOps().inputText(target.serial, text)
      return {
        device: deviceEnvelope(target),
        data: { characters, delivered: true },
        warnings: [{
          code: 'INPUT_FALLBACK',
          message: 'scrcpy 会话不可用，已回退到 adb shell input text；若设备当前输入法处于中文/组词状态，ASCII 字母与标点可能被候选词替换或截断，实际输入内容不保证与 text 一致。请在可连接 scrcpy 会话时重试'
        }]
      }
    }
    const pureAscii = /^[\x00-\x7f]*$/.test(text)
    const reason = pureAscii
      ? '当前会话为截图模式（screencap），该 ASCII 文本含换行/制表符/百分号等不能安全通过 adb input text 注入的字符；请连接 scrcpy 会话后重试'
      : '当前会话为截图模式（screencap），没有可用的 scrcpy 文本通道，无法输入中文/Unicode 文本；请连接 scrcpy 会话后重试'
    throw notSupported('android', 'input_text', reason)
  }

  handlers.push_file = async (args) => {
    const remotePath = validateRemotePath(args.remotePath)
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'push_file', 'iPhone sidecar 不提供文件推送能力')
    }
    const local = await resolveInputFile(args.localPath, { maxBytes: PUSH_LIMIT, label: '本地文件' })
    const digest = await digestLocalFile(local.path, '本地文件')
    await androidOps().pushFile(target.serial, local.path, remotePath)
    return {
      device: deviceEnvelope(target),
      data: { direction: 'push', localPath: local.path, remotePath, bytes: digest.bytes, sha256: digest.sha256 }
    }
  }

  handlers.pull_file = async (args) => {
    const remotePath = validateRemotePath(args.remotePath)
    const target = await resolveTarget(args.device)
    if (target.platform === 'ios') {
      throw notSupported('ios', 'pull_file', 'iPhone sidecar 不提供文件拉取能力')
    }
    let outputPath
    if (args.outputPath !== undefined) {
      outputPath = (await prepareOutputPath(args.outputPath)).path
    } else {
      const remoteBase = safeManagedRemoteBase(remotePath)
      outputPath = (await managedOutputPath(target.serial, { subdir: 'pulled', remoteBase })).path
    }
    await androidOps().pullFile(target.serial, remotePath, outputPath)
    let info
    try {
      info = await stat(outputPath)
    } catch {
      throw new ToolError('COMMAND_FAILED', `adb pull 返回成功但主机未找到拉取文件：${clipText(outputPath, 260)}；请确认 remotePath 对应普通文件`, {
        details: { outputPath, remotePath },
        retryable: false
      })
    }
    if (!info.isFile()) {
      throw new ToolError('COMMAND_FAILED', `adb pull 的输出不是普通文件：${clipText(outputPath, 260)}`, {
        details: { outputPath, remotePath },
        retryable: false
      })
    }
    const digest = await digestLocalFile(outputPath, '拉取的文件')
    return {
      device: deviceEnvelope(target),
      data: { direction: 'pull', remotePath, outputPath, bytes: digest.bytes, sha256: digest.sha256 }
    }
  }

  async function call(name, rawArgs) {
    const def = defByName.get(name)
    if (!def) return failureResult(name, invalidParams(`未知动作：${String(name)}`))
    const startedAt = now()
    let resolvedTarget = null
    try {
      const args = validateArgs(def.inputSchema, rawArgs)
      // 主动操作在开始前先解析目标设备并广播 operation-start，让客户端能在操作发生的同时自动打开投屏；
      // 只读动作（list/select/state）不广播。解析失败不提前广播，仍按原逻辑进入 catch 记录失败历史。
      if (AUTO_OPEN_ACTIONS.has(name)) {
        try {
          const target = await resolveTarget(args.device)
          resolvedTarget = target
          emitOperation({ type: 'operation-start', action: name, title: def.title, device: deviceEnvelope(target), time: startedAt })
        } catch {
          // 目标解析失败由动作自身重试并返回准确错误。
        }
      }
      const outcome = await handlers[def.short](args)
      const envelope = successResult(name, outcome)
      const entry = historyStore.record({
        action: name,
        title: def.title,
        device: outcome?.device ?? null,
        ok: true,
        startedAt,
        finishedAt: now()
      })
      if (AUTO_OPEN_ACTIONS.has(name)) emitOperation({ type: 'operation', record: entry })
      return envelope
    } catch (error) {
      const failure = failureResult(name, error)
      try {
        historyStore.record({
          action: name,
          title: def.title,
          device: resolvedTarget ? deviceEnvelope(resolvedTarget) : null,
          ok: false,
          errorCode: failure.error?.code,
          startedAt,
          finishedAt: now()
        })
      } catch {}
      return failure
    }
  }

  return { actions, call, history: historyStore }
}
