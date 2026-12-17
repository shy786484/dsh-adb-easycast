// dsh-adb-easycast 宿主侧：按平台（android / ios）管理设备提供方与投屏会话，
// 并把视频/音频/元数据按统一帧格式推给侧边栏里的客户端。
import z from '@deepseek-ai/schemastery'
import { existsSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { isLocalSameOrigin, json, readControlMessage, readJson } from './core/http.js'
import { createAndroidProvider } from './providers/android/index.js'
import { createIosProvider, queryUsbmuxDevices } from './providers/ios/index.js'
import { createHostMcpRoute } from './mcp/host.js'
// 会话中心已提取为零外部依赖的核心模块，宿主继续原样导出这些符号。
import { HubError, RECOVER_WINDOW_MS, SessionHub, deviceKey, emptySessionInfo } from './core/session-hub.js'
export { HubError, RECOVER_WINDOW_MS, SessionHub, deviceKey, emptySessionInfo }

export const name = 'dsh-adb-easycast'
export const inject = ['webServer']

export const Config = z.object({
  adbPath: z.string().default(''),
  mode: z.union([z.const('auto'), z.const('scrcpy'), z.const('screencap')]).default('auto'),
  maxSize: z.number().step(1).min(0).max(4096).default(1280),
  maxFps: z.number().step(1).min(0).max(120).default(60),
  videoBitRate: z.number().step(1).min(0).max(100_000_000).default(8_000_000),
  audio: z.boolean().default(true),
  iosWirelessHost: z.string().default(''),
  screencapIntervalMs: z.number().step(1).min(80).max(5000).default(260),
  serverJar: z.string().default(''),
  mcpEnabled: z.boolean().default(true),
  mcpAllowedPaths: z.array(z.string()).default([]),
  mcpOutputDir: z.string().default('')
})

const BASE = '/dsh-adb-easycast/api'
// AudioWorklet 由宿主同源下发。
const WORKLET_PATH = '/dsh-adb-easycast/audio-worklet.js'
const WORKLET_SOURCE = readFileSync(new URL('./audio-worklet.js', import.meta.url), 'utf8')
// 引擎 Worker 同样由宿主同源下发，内容为引擎核心与启动代码的拼接。
const ENGINE_PATH = '/dsh-adb-easycast/engine-worker.js'
const ENGINE_SOURCE = [
  readFileSync(new URL('./engine.js', import.meta.url), 'utf8'),
  readFileSync(new URL('./engine-worker.js', import.meta.url), 'utf8')
].join('\n')

function settings(config) {
  const defaults = {
    adbPath: '', mode: 'auto', maxSize: 1280, maxFps: 60,
    videoBitRate: 8_000_000, audio: true, screencapIntervalMs: 260, serverJar: '',
    iosWirelessHost: '',
    mcpEnabled: true, mcpAllowedPaths: [], mcpOutputDir: ''
  }
  const result = {}
  for (const [key, fallback] of Object.entries(defaults)) {
    const field = config?.[key]
    const value = typeof field?.get === 'function' ? field.get() : field
    result[key] = value ?? fallback
  }
  return result
}

function errorStatus(error) {
  return error instanceof HubError ? error.status : 500
}

export function apply(ctx, config) {
const log = (message) => ctx.logger?.info?.(`dsh-adb-easycast: ${message}`)
const warn = (message) => ctx.logger?.warn?.(`dsh-adb-easycast: ${message}`)
  const getSettings = () => settings(config)

  const android = createAndroidProvider({ getSettings, warn })
  const ios = createIosProvider({ getSettings, warn, log })
  const providers = { android, ios }
  const hub = new SessionHub({
    providers,
    warn,
    log,
    queryUsbmuxDevices,
    autoTimers: true,
    // 通过 globalThis 取定时器：真实宿主使用 Node 实现，vm 隔离测试可注入可控定时器。
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args)
  })
  // MCP 宿主路由独立注册：不进入旧 routes/legacyRoutes，且只在 mcpEnabled 时构建与注册。
  let mcpRoute = null
  if (getSettings().mcpEnabled) {
    try {
      mcpRoute = createHostMcpRoute({ hub, android, ios, getSettings, env: process.env })
    } catch (error) {
      warn(`MCP 路由初始化失败（不影响原有投屏接口）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function status() {
    const cfg = getSettings()
    const [androidStatus, iosStatus] = await Promise.all([
      android.status(),
      ios.status()
    ])
    const devices = [...androidStatus.devices, ...iosStatus.devices]
    return {
      adb: {
        ok: androidStatus.ok,
        version: androidStatus.version,
        error: androidStatus.error,
        binary: androidStatus.binary,
        preparing: androidStatus.preparing
      },
      ios: {
        ok: iosStatus.ok,
        error: iosStatus.error,
        preparing: iosStatus.preparing
      },
      providers: {
        android: androidStatus,
        ios: iosStatus
      },
      devices,
      config: { mode: cfg.mode, maxSize: cfg.maxSize, audio: cfg.audio, adbPath: cfg.adbPath },
      ...hub.snapshot()
    }
  }

  const routes = [
    {
      path: `${BASE}/status`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: '需要 GET' })
        try {
          json(res, 200, await status())
        } catch (error) {
          json(res, 500, { error: error.message })
        }
      }
    },
    {
      path: `${BASE}/connect`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          if (typeof body.serial !== 'string' || body.serial.length === 0) {
            return json(res, 400, { error: '缺少设备序列号' })
          }
          const iosWirelessHost = typeof body.iosWirelessHost === 'string' ? body.iosWirelessHost.trim() : ''
          if (body.iosWirelessHost !== undefined &&
              (body.platform !== 'ios' || !body.serial.startsWith('wifi:') || !isIPv4(iosWirelessHost))) {
            return json(res, 400, { ok: false, error: '请选择已配对的 iPhone，并输入有效的 IPv4 地址' })
          }
          const maxSize = Number.isFinite(body.maxSize)
            ? Math.min(2048, Math.max(240, Math.floor(body.maxSize)))
            : undefined
          const tabId = typeof body.tabId === 'string' ? body.tabId : null
          const info = await hub.connect({
            platform: body.platform,
            serial: body.serial,
            mode: body.mode,
            maxSize,
            tabId,
            iosWirelessHost
          })
          json(res, 200, { ok: true, session: info, activeId: hub.activeId })
        } catch (error) {
          json(res, errorStatus(error), { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/disconnect`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          const tabId = typeof body.tabId === 'string' ? body.tabId : null
          const deviceId = typeof body.deviceId === 'string' && body.deviceId.length > 0 ? body.deviceId : null
          let selector
          if (deviceId) selector = { deviceId }
          else if (typeof body.serial === 'string' && body.serial.length > 0) selector = { platform: body.platform, serial: body.serial }
          else selector = tabId == null ? {} : { tabId }
          const outcome = await hub.disconnect(selector)
          json(res, 200, { ok: true, disconnected: outcome.disconnected, activeId: hub.activeId })
        } catch (error) {
          json(res, errorStatus(error), { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/activate`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          if (typeof body.deviceId !== 'string' || body.deviceId.length === 0) {
            return json(res, 400, { ok: false, error: '缺少设备标识' })
          }
          const info = hub.activate(body.deviceId)
          json(res, 200, { ok: true, activeId: info.deviceId, session: info })
        } catch (error) {
          json(res, errorStatus(error), { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/select`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          if (typeof body.deviceId !== 'string' || body.deviceId.length === 0) {
            return json(res, 400, { ok: false, error: '缺少设备标识' })
          }
          const info = hub.activate(body.deviceId)
          json(res, 200, { ok: true, activeId: info.deviceId, session: info })
        } catch (error) {
          json(res, errorStatus(error), { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/control`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const url = new URL(req.url, 'http://localhost')
          const deviceId = url.searchParams.get('deviceId') || null
          const message = await readControlMessage(req)
          delete message.deviceId
          const handled = await hub.control(deviceId, message)
          return json(res, 200, { ok: Boolean(handled) })
        } catch (error) {
          return json(res, error instanceof HubError ? error.status : 400, { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/adb/connect`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          const outcome = await android.connectAddress(body.address)
          json(res, outcome.status, outcome.body)
        } catch (error) {
          json(res, 500, { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/adb/tcpip`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          const platform = await hub.resolvePlatform(body.platform, body.serial)
          const provider = providers[platform] ?? android
          const outcome = await provider.toWireless(body.serial)
          json(res, outcome.status, outcome.body)
        } catch (error) {
          json(res, 500, { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/adb/pair`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          const outcome = await android.pair(body.address, body.code)
          json(res, outcome.status, outcome.body)
        } catch (error) {
          json(res, 500, { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/adb/disconnect`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
        try {
          const body = await readJson(req)
          const platform = await hub.resolvePlatform(body.platform, body.address)
          const provider = providers[platform] ?? android
          const outcome = await provider.disconnectWireless(body.address)
          const address = outcome.address
          if (address) await hub.disconnect({ platform, serial: address })
          json(res, outcome.status, outcome.body)
        } catch (error) {
          json(res, 500, { ok: false, error: error.message })
        }
      }
    },
    {
      path: `${BASE}/stream`,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'GET') return json(res, 405, { error: '需要 GET' })
        const url = new URL(req.url, 'http://localhost')
        const deviceId = url.searchParams.get('deviceId') || null
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-transform, no-store',
          'content-encoding': 'identity',
          'x-content-type-options': 'nosniff',
          connection: 'keep-alive'
        })
        try { req.socket?.setNoDelay?.(true) } catch {}
        hub.attachStream({ deviceId, res })
      }
    },
    {
      path: WORKLET_PATH,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'GET') return json(res, 405, { error: '需要 GET' })
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff'
        })
        res.end(WORKLET_SOURCE)
      }
    },
    {
      path: ENGINE_PATH,
      handler: async (req, res) => {
        if (!isLocalSameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
        if (req.method !== 'GET') return json(res, 405, { error: '需要 GET' })
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff'
        })
        res.end(ENGINE_SOURCE)
      }
    }
  ]

  // 仅当旧插件未安装时，才把历史路径作为兼容别名提供给旧客户端或外部调用方。
  // 两个插件同时安装时，历史路径由旧插件自己注册，新插件只占用自己的命名空间。
  function legacyPluginInstalled() {
    const env = globalThis.process?.env
    if (!env || typeof existsSync !== 'function') return false
    const dirs = new Set()
    if (env.DSH_PROFILE_DIR) dirs.add(env.DSH_PROFILE_DIR)
    if (env.DSH_HOME && env.DSH_PROFILE) dirs.add(join(env.DSH_HOME, 'profiles', env.DSH_PROFILE))
    // DSH 在进程内可能继承外层 shell 的旧 DSH_PROFILE_DIR，因此以实际启动参数
    // --profile 配合当前 DSH_HOME 推导出的 profile 目录为准。
    const argv = Array.isArray(globalThis.process?.argv) ? globalThis.process.argv : []
    if (env.DSH_HOME) {
      for (let i = 0; i < argv.length; i += 1) {
        const arg = String(argv[i] ?? '')
        let profile = ''
        if (arg === '--profile' && i + 1 < argv.length) profile = String(argv[i + 1] ?? '')
        else if (arg.startsWith('--profile=')) profile = arg.slice('--profile='.length)
        if (profile) dirs.add(join(env.DSH_HOME, 'profiles', profile))
      }
    }
    for (const dir of dirs) {
      try {
        if (existsSync(join(dir, 'node_modules', 'dsh-phone-mirror', 'package.json'))) return true
      } catch {}
    }
    return false
  }

  function legacyRoutes() {
    const legacyBase = '/dsh-phone-mirror/api'
    return routes.map((route) => {
      let path = route.path
      if (path.startsWith(`${BASE}/`)) path = `${legacyBase}${path.slice(BASE.length)}`
      else if (path === WORKLET_PATH) path = '/dsh-phone-mirror/audio-worklet.js'
      else if (path === ENGINE_PATH) path = '/dsh-phone-mirror/engine-worker.js'
      return { ...route, path }
    })
  }

  function registerRouteSet(routeList) {
    const disposers = []
    try {
      for (const route of routeList) {
        disposers.push(ctx.webServer.register({ kind: 'exact', path: route.path, handler: route.handler }))
      }
    } catch (error) {
      for (const dispose of disposers) {
        try { dispose?.() } catch {}
      }
      throw error
    }
    return () => {
      for (const dispose of disposers) {
        try { dispose?.() } catch {}
      }
    }
  }

  ctx.effect(() => {
    const disposeCanonical = registerRouteSet(routes)
    let disposeMcp = () => {}
    if (mcpRoute) {
      try {
        disposeMcp = ctx.webServer.register({ kind: 'exact', path: mcpRoute.path, handler: mcpRoute.handler })
      } catch (error) {
        warn(`MCP 路由未注册（不影响原有投屏接口）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    let disposeLegacy = () => {}
    if (!legacyPluginInstalled()) {
      try {
        disposeLegacy = registerRouteSet(legacyRoutes())
      } catch (error) {
        warn(`旧路由别名未注册（不影响新接口）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return () => {
      disposeMcp?.()
      disposeLegacy()
      disposeCanonical()
      // 插件卸载或宿主退出时统一清理每个设备的 target、定时器与订阅流。
      hub.dispose().catch((error) => warn(`清理会话失败：${error instanceof Error ? error.message : String(error)}`))
    }
  }, 'dsh-adb-easycast: routes')

  log(`已加载（adb: ${android.binary}）`)
}
