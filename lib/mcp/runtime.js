// MCP standalone（stdio）运行时：纯 Node 自建 ADB/iOS provider 与 SessionHub，不依赖宿主入口。
import { delimiter } from 'node:path'
import { createAndroidProvider } from '../providers/android/index.js'
import { createIosProvider, queryUsbmuxDevices } from '../providers/ios/index.js'
import { SessionHub } from '../core/session-hub.js'
import { createToolRegistry } from './tools.js'
import { createMcpService, DEFAULT_SERVER_INFO } from './server.js'

const PROVIDER_DEFAULTS = Object.freeze({
  mode: 'auto',
  maxSize: 1280,
  maxFps: 60,
  videoBitRate: 8_000_000,
  audio: true,
  iosWirelessHost: '',
  screencapIntervalMs: 260,
  serverJar: ''
})

function envText(env, key) {
  const value = env?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** 把 standalone 环境变量映射为与宿主同形状的 getSettings() 结果。 */
export function standaloneSettingsFromEnv(env = process.env) {
  const rawAllowed = envText(env, 'EASYCAST_MCP_ALLOWED_PATHS')
  const mcpAllowedPaths = rawAllowed.length === 0
    ? []
    : rawAllowed.split(delimiter).map((item) => item.trim()).filter((item) => item.length > 0)
  return {
    ...PROVIDER_DEFAULTS,
    // ADB_PATH 可选；未设置时沿用 provider 的 PATH / 自带 adb 解析逻辑。
    adbPath: envText(env, 'ADB_PATH'),
    mcpEnabled: true,
    mcpAllowedPaths,
    mcpOutputDir: envText(env, 'EASYCAST_MCP_OUTPUT_DIR')
  }
}

const stderrWriter = (prefix) => (message) => {
  try {
    process.stderr.write(`[easycast-mcp] ${prefix}${message instanceof Error ? message.message : String(message)}\n`)
  } catch {}
}

/**
 * 构建 standalone 运行时。工具调用共用同一个 hub/android/ios 实例；
 * dispose() 幂等，重复调用等待同一次清理完成。
 */
export function createStandaloneRuntime({
  env = process.env,
  warn = stderrWriter('警告：'),
  log = stderrWriter(''),
  serverInfo = DEFAULT_SERVER_INFO
} = {}) {
  const environment = env ?? {}
  const getSettings = () => standaloneSettingsFromEnv(environment)
  const android = createAndroidProvider({ getSettings, warn })
  const ios = createIosProvider({ getSettings, warn, log })
  const providers = { android, ios }
  const hub = new SessionHub({
    providers,
    warn,
    log,
    queryUsbmuxDevices,
    autoTimers: true
  })
  const registry = createToolRegistry({ hub, android, ios, getSettings, env: environment })
  const service = createMcpService({ registry, serverInfo })
  let disposal = null
  const dispose = () => {
    if (!disposal) disposal = Promise.resolve().then(() => hub.dispose())
    return disposal
  }
  return { env: environment, getSettings, android, ios, hub, registry, service, dispose }
}
