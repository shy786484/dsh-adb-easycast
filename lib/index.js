// dsh-adb-easycast 宿主侧：按平台（android / ios）管理设备提供方与投屏会话，
// 并把视频/音频/元数据按统一帧格式推给侧边栏里的客户端。
import z from '@deepseek-ai/schemastery'
import { existsSync, readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { isLocalSameOrigin, json, readControlMessage, readJson } from './core/http.js'
import { createAndroidProvider } from './providers/android/index.js'
import { createIosProvider, queryUsbmuxDevices } from './providers/ios/index.js'
import { AUDIO_FLAGS, frame, KIND, metaPayload, VIDEO_FLAGS, videoPayload } from './core/frames.js'

// 会话中心内联在宿主入口中，保持上游基于单个 index.js 的隔离测试夹具可直接加载。
// 每台设备独立维护 target、订阅、生命周期与异常清理；activeId 只表示输入焦点。
// 多设备会话中心：每台设备拥有独立的 target、订阅流、生命周期与异常清理。
// 旧的单设备接口（不带 deviceId）由 activeId 隐式指向当前获得输入焦点的设备，
// 新接口则全部显式携带 deviceId；两种方式共用同一组会话对象。

export const RECOVER_WINDOW_MS = 90 * 1000
const BACKLOG_LIMIT = 1_500_000
const USB_UNPLUGGED = /USB 已断开|USB 已拔除/

export class HubError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'HubError'
    this.status = status
  }
}

export const emptySessionInfo = () => ({
  platform: null,
  mode: null,
  serial: null,
  deviceName: '',
  screen: null,
  audio: false,
  state: 'idle'
})

export function deviceKey(platform, serial) {
  return `${platform}:${serial}`
}

export class SessionHub {
  constructor({
    providers,
    warn = (message) => console.warn(message),
    log = () => {},
    now = () => Date.now(),
    autoTimers = true,
    queryUsbmuxDevices = null,
    recoverWindowMs = RECOVER_WINDOW_MS
  }) {
    this.providers = providers
    this.warn = warn
    this.log = log
    this.now = now
    this.recoverWindowMs = recoverWindowMs
    this.queryUsbmuxDevices = queryUsbmuxDevices
    /** @type {Map<string, any>} deviceId -> entry；唯一会话真相 */
    this.entries = new Map()
    /** @type {Map<string, Set<any>>} 等待指定会话或旧版默认会话出现的订阅 */
    this.pendingSubs = new Map()
    /** 仅表示当前获得输入焦点的设备，不拥有任何会话生命周期。 */
    this.activeId = null
    this.disposed = false
    this.timers = []
    if (autoTimers) {
      this.timers.push(setInterval(() => this.heartbeat(), 2000))
      this.timers.push(setInterval(() => this.keepalive(), 10_000))
      this.timers.push(setInterval(() => { void this.recoverTick() }, 4000))
      for (const timer of this.timers) timer.unref?.()
    }
  }

  _key(platform, serial) {
    return deviceKey(platform, serial)
  }

  async resolvePlatform(explicitPlatform, serial) {
    if (explicitPlatform === 'android' || explicitPlatform === 'ios') return explicitPlatform
    const ios = this.providers.ios
    const iosStatus = ios ? await ios.status().catch(() => ({ devices: [] })) : { devices: [] }
    if (iosStatus.devices.some((device) => device.serial === serial)) return 'ios'
    return 'android'
  }

  _safe(entry, fn) {
    return (...args) => {
      try {
        const result = fn(...args)
        if (result && typeof result.catch === 'function') {
          result.catch((error) => this.warn(`会话回调异常：${error instanceof Error ? error.message : String(error)}`))
        }
      } catch (error) {
        this.warn(`会话回调异常：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** 建立一个设备会话。同设备重复调用只替换该设备，不影响其他条目。 */
  connect(params, isCancelled = () => false) {
    if (this.disposed) return Promise.reject(new HubError(503, '插件正在卸载'))
    return this._connect(params, isCancelled)
  }

  async _connect(params, isCancelled) {
    const rawSerial = params.serial
    if (typeof rawSerial !== 'string' || rawSerial.length === 0) throw new HubError(400, '缺少设备序列号')
    const platform = await this.resolvePlatform(params.platform, rawSerial)
    if (isCancelled() || this.disposed) return null
    const id = this._key(platform, rawSerial)
    const existing = this.entries.get(id)
    let carriedSubscribers = null
    let preserveActive = false
    if (existing) {
      if (existing.state === 'connecting' && existing.task) {
        throw new HubError(409, '该设备的连接正在建立')
      }
      carriedSubscribers = new Set(existing.subscribers)
      preserveActive = this.activeId === id
      // 旧版本对当前设备再次连接会重建会话；多设备下仅重建这一台。
      await this._stopEntry(existing, { silent: preserveActive, keepStreams: Boolean(carriedSubscribers?.size), preserveActive })
      if (isCancelled() || this.disposed) return null
    }
    const provider = this.providers[platform]
    if (!provider?.startSession) throw new HubError(400, `不支持的设备平台：${platform}`)
    const tabId = typeof params.tabId === 'string' ? params.tabId : null
    const entry = {
      id,
      requestedId: id,
      platform,
      serial: rawSerial,
      tabId,
      state: 'connecting',
      target: null,
      info: { ...emptySessionInfo(), state: 'connecting', platform, serial: rawSerial, tabId, deviceId: id },
      audioConfig: null,
      subscribers: carriedSubscribers ?? new Set(),
      recovery: null,
      closing: false,
      closed: false,
      cancelled: false,
      stopping: Promise.resolve(),
      usbWatch: null,
      usbWatchBusy: false,
      task: null,
      keyRequestAt: 0
    }
    this.entries.set(id, entry)
    entry.task = this._startEntry(entry, provider, {
      serial: rawSerial,
      mode: params.mode,
      maxSize: params.maxSize,
      iosWirelessHost: params.iosWirelessHost
    }, { isRecovery: false })
    return entry.task
  }

  async _startEntry(entry, provider, request, { isRecovery }) {
    entry.state = 'connecting'
    entry.cancelled = false
    entry.makeActive = !isRecovery
    const wire = (candidate, candidateMode) => {
      if (entry.closed || entry.cancelled || this.entries.get(entry.id) !== entry) return
      entry.target = candidate
      entry.recovery = isRecovery ? entry.recovery : null
      this._wire(entry, candidate, candidateMode)
    }
    try {
      const { session: target, info } = await provider.startSession({
        ...request,
        ...(request.iosWirelessHost ? { iosWirelessHost: request.iosWirelessHost } : {}),
        wire
      })
      entry.target = target
      if (entry.closed || entry.cancelled || this.entries.get(entry.id) !== entry || this.disposed) {
        await this._discardStarted(entry, target)
        return null
      }
      return await this._finalizeStarted(entry, target, info ?? {}, {
        isRecovery,
        makeActive: !isRecovery,
        request
      })
    } catch (error) {
      if (isRecovery && entry.recovery && !entry.closed && !entry.cancelled && this.entries.get(entry.id) === entry) {
        const rec = entry.recovery
        rec.retryAt = this.now() + 5000
        entry.state = 'recovering'
        entry.target = null
        entry.info = {
          ...emptySessionInfo(),
          platform: entry.platform,
          serial: entry.serial,
          tabId: entry.tabId,
          deviceId: entry.id,
          state: 'recovering',
          error: error instanceof Error ? error.message : String(error)
        }
        this._broadcastMeta(entry)
        this.warn(`自动重开会话失败：${error instanceof Error ? error.message : String(error)}`)
        return null
      }
      if (this.entries.get(entry.id) === entry && !entry.closed) {
        const target = entry.target
        entry.target = null
        entry.closed = true
        this._clearUsbWatch(entry)
        this.entries.delete(entry.id)
        if (this.activeId === entry.id) this.activeId = this._chooseActive()
        const finalInfo = { ...entry.info, state: 'error', error: error instanceof Error ? error.message : String(error) }
        for (const sub of [...entry.subscribers]) {
          this._writeMeta(sub, finalInfo)
          this._endSubscriber(entry, sub)
        }
        entry.subscribers.clear()
        if (target) {
          entry.stopping = Promise.resolve().then(() => target.stop()).catch(() => {})
          await entry.stopping
        }
      }
      throw error
    }
  }

  async _discardStarted(entry, target) {
    entry.closed = true
    entry.closing = true
    entry.target = null
    this._clearUsbWatch(entry)
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    if (this.activeId === entry.id) this.activeId = this._chooseActive()
    for (const sub of [...entry.subscribers]) {
      this._writeMeta(sub, { ...emptySessionInfo(), state: 'idle' })
      this._endSubscriber(entry, sub)
    }
    entry.subscribers.clear()
    await Promise.resolve().then(() => target.stop()).catch(() => {})
    return null
  }

  async _finalizeStarted(entry, target, info, { isRecovery, makeActive, request }) {
    const platform = target.platform ?? entry.platform
    const actualSerial = info.serial ?? target.serial ?? entry.serial
    const actualId = this._key(platform, actualSerial)
    if (actualId !== entry.id) {
      const conflict = this.entries.get(actualId)
      if (conflict && conflict !== entry) {
        await target.stop().catch(() => {})
        throw new HubError(409, '该设备已存在活动会话')
      }
      const oldId = entry.id
      if (this.entries.get(oldId) === entry) this.entries.delete(oldId)
      entry.id = actualId
      entry.platform = platform
      entry.serial = actualSerial
      this.entries.set(actualId, entry)
      if (this.activeId === oldId) this.activeId = actualId
      const moved = this.pendingSubs.get(`id:${oldId}`)
      if (moved) {
        this.pendingSubs.delete(`id:${oldId}`)
        const dst = this.pendingSubs.get(`id:${actualId}`) ?? new Set()
        for (const item of moved) dst.add(item)
        this.pendingSubs.set(`id:${actualId}`, dst)
      }
    } else {
      entry.platform = platform
      entry.serial = actualSerial
    }
    entry.target = target
    entry.state = 'running'
    entry.closed = false
    entry.closing = false
    entry.info = {
      ...entry.info,
      ...info,
      platform,
      serial: actualSerial,
      tabId: entry.tabId,
      deviceId: entry.id,
      state: 'running'
    }
    if (!isRecovery) {
      entry.recovery = actualSerial.includes(':') ? {
        platform,
        serial: actualSerial,
        mode: request.mode,
        maxSize: request.maxSize,
        tabId: entry.tabId,
        iosWirelessHost: request.iosWirelessHost,
        since: 0,
        retryAt: 0,
        task: null
      } : null
    } else if (entry.recovery) {
      entry.recovery.since = 0
      entry.recovery.retryAt = 0
      entry.recovery.task = null
    }
    if (makeActive || this.activeId == null || this.activeId === entry.id) this.activeId = entry.id
    if (platform === 'ios') this._watchUsb(entry, target)
    this._attachPending(entry)
    // 同设备重连时，旧流订阅被带到新会话：重新绑定订阅归属并请求关键帧。
    for (const sub of [...entry.subscribers]) this._addSubscriber(entry, sub)
    this._broadcastMeta(entry)
    this.log(`${isRecovery ? '无线链路已恢复，会话自动重开' : '设备会话已启动'}：${entry.id}`)
    return { ...entry.info }
  }

  _wire(entry, target, mode) {
    const current = () => !entry.closed && this.entries.get(entry.id) === entry && entry.target === target
    const started = () => current() && entry.state === 'running'
    target.on('ready', this._safe(entry, (info) => {
      if (!current()) return
      const platform = target.platform ?? entry.platform
      const serial = target.serial ?? entry.serial
      entry.info = {
        ...entry.info,
        state: 'running',
        tabId: entry.tabId,
        platform,
        mode,
        serial,
        deviceId: entry.id,
        deviceName: info?.deviceName ?? entry.info.deviceName,
        screen: info?.screen ?? entry.info.screen,
        ...(info?.rotation != null ? { rotation: info.rotation } : {}),
        audio: info?.audio ?? entry.info.audio,
        ...(info?.videoCodec ? { videoCodec: info.videoCodec } : {}),
        ...(info?.videoDescription ? { videoDescription: info.videoDescription } : {}),
        ...(info?.videoPort ? { videoPort: info.videoPort } : {})
      }
      if (entry.makeActive || this.activeId == null || this.activeId === entry.id) this.activeId = entry.id
      this._broadcastMeta(entry)
    }))
    target.on('meta', this._safe(entry, (info) => {
      if (!started()) return
      const next = { ...entry.info }
      if (info.screen !== undefined) next.screen = info.screen
      if (info.rotation != null) next.rotation = info.rotation
      if (info.deviceName !== undefined) next.deviceName = info.deviceName
      if (info.videoCodec) next.videoCodec = info.videoCodec
      if (info.videoDescription) next.videoDescription = info.videoDescription
      if (next.videoPort == null && info.videoPort != null) next.videoPort = info.videoPort
      entry.info = next
      this._broadcastMeta(entry)
    }))
    target.on('video', this._safe(entry, (packet) => {
      if (!started() || entry.target !== target) return
      this._broadcastVideo(entry, target, packet)
    }))
    target.on('audio', this._safe(entry, (packet) => {
      if (!started() || entry.target !== target) return
      if (packet.config) entry.audioConfig = packet
      const flags = (packet.config ? AUDIO_FLAGS.CONFIG : 0) | (packet.pcm ? AUDIO_FLAGS.PCM : 0)
      const bytes = frame(KIND.AUDIO, videoPayload(flags, packet.pts, packet.data))
      for (const sub of this._liveSubscribers(entry)) this._write(sub.res, bytes)
    }))
    target.on('image', this._safe(entry, (packet) => {
      if (!started() || entry.target !== target) return
      const bytes = frame(KIND.IMAGE, packet.data)
      for (const sub of this._liveSubscribers(entry)) this._write(sub.res, bytes)
    }))
    target.on('audio-codec', this._safe(entry, (info) => {
      if (!started()) return
      entry.info = { ...entry.info, audioCodec: info.codec, audio: Boolean(info.codec) }
      this._broadcastMeta(entry)
    }))
    target.on('error', this._safe(entry, (error) => {
      if (entry.target !== target || entry.state !== 'running' || entry.closed) return
      this._handleTargetEnded(entry, target, error instanceof Error ? error : new Error(String(error?.message ?? error)))
    }))
    target.on('close', this._safe(entry, () => {
      if (entry.target !== target || entry.state !== 'running' || entry.closed) return
      this._handleTargetEnded(entry, target, new Error('设备会话已结束'))
    }))
  }

  _handleTargetEnded(entry, target, error) {
    if (entry.closed || entry.target !== target || this.entries.get(entry.id) !== entry) return
    const message = error instanceof Error ? error.message : String(error)
    this.warn(`${entry.id}：${message}`)
    entry.target = null
    this._clearUsbWatch(entry)
    // 先把错误推给本设备的订阅者，不触碰其他设备的流或 target。
    entry.info = { ...entry.info, state: 'error', error: message }
    this._broadcastMeta(entry)
    entry.stopping = Promise.resolve().then(() => target.stop()).catch(() => {})
    const rec = entry.recovery
    const recoverable = Boolean(rec && !USB_UNPLUGGED.test(message))
    if (this.activeId === entry.id) this.activeId = this._chooseActive(entry.id)
    if (recoverable) {
      entry.state = 'recovering'
      rec.since = this.now()
      rec.retryAt = 0
      rec.task = null
      entry.info = {
        ...emptySessionInfo(),
        platform: entry.platform,
        serial: entry.serial,
        tabId: entry.tabId,
        deviceId: entry.id,
        state: 'recovering',
        error: message
      }
      this._broadcastMeta(entry)
      this.log(`无线会话已断开，等待自动恢复：${entry.id}`)
      return
    }
    entry.closed = true
    entry.recovery = null
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    entry.info = { ...emptySessionInfo(), deviceId: entry.id, state: 'idle' }
    for (const sub of [...entry.subscribers]) {
      this._writeMeta(sub, entry.info)
      this._endSubscriber(entry, sub)
    }
    entry.subscribers.clear()
    this._dropPendingFor(entry.id)
  }

  _chooseActive(exclude = null) {
    for (const entry of this.entries.values()) {
      if (entry.id !== exclude && entry.state === 'running' && !entry.closed) return entry.id
    }
    return null
  }

  _write(res, bytes) {
    if (!res || res.destroyed || res.writableEnded) return false
    try { res.write(bytes); return true } catch { return false }
  }

  _writeMeta(sub, info) {
    return this._write(sub.res, frame(KIND.META, metaPayload({ type: 'meta', ...info })))
  }

  _broadcastMeta(entry) {
    const payload = { ...entry.info, deviceId: entry.id, state: entry.info.state }
    for (const sub of this._liveSubscribers(entry)) this._writeMeta(sub, payload)
  }

  _broadcastVideo(entry, target, packet) {
    if (!packet?.data) return
    for (const sub of this._liveSubscribers(entry)) {
      if (!packet.config) {
        if (sub.resyncing) {
          if (!packet.key) continue
          sub.resyncing = false
        } else if (sub.res.writableLength > BACKLOG_LIMIT) {
          sub.resyncing = true
          const now = this.now()
          if (now - entry.keyRequestAt >= 1000) {
            entry.keyRequestAt = now
            try { target.requestKeyframe?.() } catch {}
          }
          continue
        }
      }
      const flags = (packet.config ? VIDEO_FLAGS.CONFIG : 0) | (packet.key ? VIDEO_FLAGS.KEY : 0) | (packet.reset ? VIDEO_FLAGS.RESET : 0)
      this._write(sub.res, frame(KIND.VIDEO, videoPayload(flags, packet.pts, packet.data)))
    }
  }

  _liveSubscribers(entry) {
    for (const sub of [...entry.subscribers]) {
      if (sub.res.destroyed || sub.res.writableEnded) entry.subscribers.delete(sub)
    }
    return entry.subscribers
  }

  _endSubscriber(entry, sub) {
    entry.subscribers.delete(sub)
    const res = sub.res
    if (!res || res.destroyed || res.writableEnded) return
    try { res.end() } catch {}
  }

  _dropPendingFor(id) {
    const key = `id:${id}`
    const set = this.pendingSubs.get(key)
    if (!set) return
    this.pendingSubs.delete(key)
    for (const sub of set) {
      this._writeMeta(sub.res, { ...emptySessionInfo(), deviceId: id })
      try { sub.res.end() } catch {}
    }
  }

  _attachPending(entry) {
    const keys = [`id:${entry.id}`]
    if (entry.requestedId && entry.requestedId !== entry.id) keys.push(`id:${entry.requestedId}`)
    for (const key of keys) {
      const set = this.pendingSubs.get(key)
      if (!set) continue
      this.pendingSubs.delete(key)
      for (const sub of set) this._addSubscriber(entry, sub)
    }
    const legacy = this.pendingSubs.get('legacy')
    if (legacy && (this.activeId === entry.id || entry.makeActive)) {
      this.pendingSubs.delete('legacy')
      for (const sub of legacy) this._addSubscriber(entry, sub)
    }
  }

  _addSubscriber(entry, sub) {
    sub.entry = entry
    entry.subscribers.add(sub)
    this._writeMeta(sub, { ...entry.info, deviceId: entry.id })
    if (entry.audioConfig && entry.target) {
      this._write(sub.res, frame(KIND.AUDIO, videoPayload(AUDIO_FLAGS.CONFIG, entry.audioConfig.pts, entry.audioConfig.data)))
    }
    if (entry.state === 'running') {
      try { entry.target?.requestKeyframe?.() } catch {}
    }
  }

  /**
   * 给某个设备的流注册订阅。deviceId 为空时沿用旧协议：跟随当前焦点设备。
   * 不替换、不关闭其他设备或同一设备的其他订阅。
   */
  attachStream({ deviceId = null, res }) {
    const sub = { res, resyncing: false }
    let entry = null
    if (deviceId) entry = this.entries.get(deviceId) ?? null
    else if (this.activeId) entry = this.entries.get(this.activeId) ?? null
    if (!entry && !deviceId) {
      for (const candidate of this.entries.values()) {
        if (candidate.state === 'running' || candidate.state === 'connecting') { entry = candidate; break }
      }
    }
    if (entry) {
      this._addSubscriber(entry, sub)
    } else {
      const key = deviceId ? `id:${deviceId}` : 'legacy'
      const set = this.pendingSubs.get(key) ?? new Set()
      set.add(sub)
      this.pendingSubs.set(key, set)
      if (deviceId) this._writeMeta(sub, { ...emptySessionInfo(), deviceId })
      else this._writeMeta(sub, emptySessionInfo())
    }
    const cleanup = () => {
      sub.entry?.subscribers.delete(sub)
      for (const set of this.pendingSubs.values()) set.delete(sub)
    }
    res.once?.('close', cleanup)
    res.once?.('error', cleanup)
    return { sub, entry, cleanup }
  }

  /** 返回给旧客户端的状态：session 为当前焦点设备，sessions 为全部会话。 */
  snapshot() {
    const sessions = []
    let recoveryTarget = null
    for (const entry of this.entries.values()) {
      const state = entry.state === 'recovering' ? 'recovering' : (entry.state === 'connecting' ? 'connecting' : entry.info.state)
      sessions.push({ ...entry.info, deviceId: entry.id, state })
      if (!recoveryTarget && entry.state === 'recovering' && entry.recovery) {
        recoveryTarget = { platform: entry.recovery.platform, serial: entry.recovery.serial, tabId: entry.recovery.tabId }
      }
    }
    const active = this.activeId ? this.entries.get(this.activeId) : null
    return {
      session: active ? { ...active.info, deviceId: active.id } : emptySessionInfo(),
      sessions,
      activeId: this.activeId,
      autoConnecting: Boolean(recoveryTarget),
      recoveryTarget
    }
  }

  /** 切换输入焦点，只修改 activeId，绝不重建或结束任何会话。 */
  activate(deviceId) {
    const entry = this.entries.get(deviceId)
    if (!entry) throw new HubError(404, '设备没有进行中的会话')
    if (entry.state !== 'running' && entry.state !== 'connecting') {
      throw new HubError(409, '设备当前不可操作')
    }
    this.activeId = deviceId
    return { ...entry.info, deviceId }
  }

  /** 输入仅允许发往当前焦点设备，且只能路由到一个 target。 */
  async control(deviceId, message) {
    let entry = null
    if (deviceId) {
      entry = this.entries.get(deviceId) ?? null
      if (!entry) throw new HubError(409, '设备没有进行中的会话')
      if (this.activeId !== deviceId) throw new HubError(409, '设备未获得输入焦点')
    } else {
      entry = this.activeId ? this.entries.get(this.activeId) ?? null : null
    }
    if (!entry || entry.state !== 'running' || !entry.target) throw new HubError(409, '没有进行中的会话')
    const handled = await entry.target.handleControl(message)
    return Boolean(handled)
  }

  async keepalive() {
    const tasks = []
    for (const entry of this.entries.values()) {
      if (entry.state !== 'running' || !entry.target) continue
      tasks.push(Promise.resolve().then(() => entry.target.keepalive?.()).catch(() => {}))
    }
    await Promise.all(tasks)
  }

  heartbeat() {
    for (const entry of this.entries.values()) {
      if (entry.state === 'running' && entry.subscribers.size > 0) this._broadcastMeta(entry)
    }
  }

  _clearUsbWatch(entry) {
    if (entry.usbWatch) clearInterval(entry.usbWatch)
    entry.usbWatch = null
    entry.usbWatchBusy = false
  }

  _watchUsb(entry, target) {
    this._clearUsbWatch(entry)
    if (!this.queryUsbmuxDevices) return
    const serial = entry.serial
    const udid = serial.startsWith('wifi:') ? serial.slice('wifi:'.length) : serial
    let present = null
    entry.usbWatch = setInterval(async () => {
      if (entry.usbWatchBusy) return
      if (entry.closed || entry.target !== target || entry.state !== 'running') {
        this._clearUsbWatch(entry)
        return
      }
      entry.usbWatchBusy = true
      try {
        const result = await this.queryUsbmuxDevices().catch(() => null)
        if (!result?.ok) return
        const nowPresent = result.devices.some((device) => device.serial === udid && device.connection === 'usb')
        if (present === null || nowPresent || !present) {
          present = nowPresent
          return
        }
        this._clearUsbWatch(entry)
        // 拔线属于用户动作：该设备立即结束并取消自动恢复，其他设备不受影响。
        if (entry.target === target && !entry.closed) {
          entry.recovery = null
          this._handleTargetEnded(entry, target, new Error('USB 已拔除，连接已断开'))
        }
      } finally {
        entry.usbWatchBusy = false
      }
    }, 2000)
    entry.usbWatch.unref?.()
  }

  async recoverTick() {
    if (this.disposed) return
    for (const entry of [...this.entries.values()]) {
      if (entry.state !== 'recovering' || entry.closed || !entry.recovery) continue
      const rec = entry.recovery
      if (rec.task) continue
      if (!entry.serial.includes(':')) continue
      const now = this.now()
      if (!rec.since) rec.since = now
      if (now - rec.since > this.recoverWindowMs) {
        this.log(`自动重开超过窗口，交回手动连接：${entry.id}`)
        await this._stopEntry(entry, { finalState: 'idle', closeStreams: true, manual: false })
        continue
      }
      if (now < rec.retryAt) continue
      const provider = this.providers[rec.platform]
      if (!provider?.canRecoverWireless) continue
      const recoverEntry = async () => {
        const canRecover = await provider.canRecoverWireless(rec.serial).catch(() => false)
        if (!canRecover || entry.recovery !== rec || entry.closed || entry.state !== 'recovering') return
        await entry.stopping.catch(() => {})
        if (entry.recovery !== rec || entry.closed || entry.state !== 'recovering') return
        this.log(`尝试自动恢复无线会话：${entry.id}`)
        await this._startEntry(entry, provider, {
          serial: rec.serial,
          mode: rec.mode,
          maxSize: rec.maxSize,
          iosWirelessHost: rec.iosWirelessHost
        }, { isRecovery: true })
      }
      rec.task = recoverEntry().catch((error) => {
        this.warn(`自动重开异常：${error instanceof Error ? error.message : String(error)}`)
      }).finally(() => { rec.task = null })
      await rec.task
    }
  }

  async _stopEntry(entry, { silent = false, keepStreams = false, preserveActive = false, finalState = 'idle', manual = true } = {}) {
    if (entry.closed) {
      await entry.stopping.catch(() => {})
      return
    }
    entry.closed = true
    entry.closing = true
    entry.cancelled = true
    if (manual) entry.recovery = null
    this._clearUsbWatch(entry)
    entry.recovery = null
    const target = entry.target
    entry.target = null
    if (this.entries.get(entry.id) === entry) this.entries.delete(entry.id)
    this._dropPendingFor(entry.id)
    if (this.activeId === entry.id && !preserveActive) this.activeId = this._chooseActive(entry.id)
    if (!silent && !keepStreams) {
      const finalInfo = { ...emptySessionInfo(), deviceId: entry.id, state: finalState }
      for (const sub of [...entry.subscribers]) {
        this._writeMeta(sub, finalInfo)
        this._endSubscriber(entry, sub)
      }
      entry.subscribers.clear()
    } else if (!keepStreams) {
      entry.subscribers.clear()
    }
    if (target) {
      entry.stopping = Promise.resolve().then(() => target.stop()).catch(() => {})
    }
    await entry.stopping.catch(() => {})
    this.log(`会话已停止：${entry.id}`)
  }

  /**
   * 断开一个或多个设备。带 deviceId 时只断开该设备；不带 deviceId 时沿用旧协议：
   * 按 tabId 匹配（缺省匹配全部），因此旧客户端关闭标签页会清理它自己的全部会话。
   */
  async disconnect(selector = {}) {
    const { deviceId, tabId, platform, serial } = selector
    const targets = []
    for (const entry of [...this.entries.values()]) {
      if (deviceId != null) {
        if (entry.id !== deviceId && entry.requestedId !== deviceId) continue
      } else if (serial != null) {
        if (entry.serial !== serial && entry.requestedSerial !== serial) continue
        if (platform != null && entry.platform !== platform) continue
      } else {
        if (tabId != null && entry.tabId !== tabId) continue
      }
      targets.push(entry)
    }
    const disconnected = []
    await Promise.all(targets.map(async (entry) => {
      disconnected.push(entry.id)
      entry.cancelled = true
      const recTask = entry.recovery?.task ?? null
      if (recTask) {
        entry.recovery = null
        await recTask.catch(() => {})
      }
      if (entry.task && entry.state === 'connecting') {
        entry.cancelled = true
        entry.recovery = null
        await entry.task.catch(() => {})
      }
      if (this.entries.get(entry.id) === entry || !entry.closed) {
        await this._stopEntry(entry, { manual: true })
      }
    }))
    return { ok: true, disconnected }
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
    const all = [...this.entries.values()]
    await Promise.allSettled(all.map(async (entry) => {
      entry.cancelled = true
      const recTask = entry.recovery?.task ?? null
      entry.recovery = null
      if (recTask) await recTask
      await this._stopEntry(entry, { silent: false, finalState: 'idle', manual: true })
      for (const sub of [...entry.subscribers]) {
        this._writeMeta(sub, { ...emptySessionInfo(), state: 'idle' })
        this._endSubscriber(entry, sub)
      }
      if (entry.task) await entry.task.catch(() => {})
    }))
    for (const set of this.pendingSubs.values()) {
      for (const sub of set) {
        this._writeMeta(sub.res, { ...emptySessionInfo(), state: 'idle' })
        try { sub.res.end() } catch {}
      }
    }
    this.pendingSubs.clear()
    this.entries.clear()
    this.activeId = null
  }
}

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
  serverJar: z.string().default('')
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
    iosWirelessHost: ''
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
    autoTimers: true
  })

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
    let disposeLegacy = () => {}
    if (!legacyPluginInstalled()) {
      try {
        disposeLegacy = registerRouteSet(legacyRoutes())
      } catch (error) {
        warn(`旧路由别名未注册（不影响新接口）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return () => {
      disposeLegacy()
      disposeCanonical()
      // 插件卸载或宿主退出时统一清理每个设备的 target、定时器与订阅流。
      hub.dispose().catch((error) => warn(`清理会话失败：${error instanceof Error ? error.message : String(error)}`))
    }
  }, 'dsh-adb-easycast: routes')

  log(`已加载（adb: ${android.binary}）`)
}
