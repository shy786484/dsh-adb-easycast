// 手机操作历史（供侧栏手机页签底部历史页展示）：内存保留最近 MAX_RECORDS 条，
// 可选持久化为 JSON；始终只记录元数据（时间/设备/动作/状态/耗时/错误码），不保存输入文本或文件路径/内容。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const MAX_HISTORY_RECORDS = 500

function normalizeLimit(limit) {
  const value = Number(limit)
  if (!Number.isFinite(value) || value <= 0) return MAX_HISTORY_RECORDS
  return Math.min(MAX_HISTORY_RECORDS, Math.floor(value))
}

function deviceInfo(device) {
  if (!device || typeof device !== 'object') return null
  const out = { deviceId: String(device.deviceId || ''), platform: String(device.platform || ''), serial: String(device.serial || '') }
  if (typeof device.model === 'string' && device.model.length > 0) out.model = device.model
  if (typeof device.connection === 'string' && device.connection.length > 0) out.connection = device.connection
  out.displayName = device.model || device.serial || out.deviceId || '未知设备'
  return out
}

/**
 * 记录一次 AI 模型手机操作的元数据。返回记录本身（含 id/seq/time）。
 * @param {{action:string,title?:string,device?:object|null,ok:boolean,errorCode?:string,startedAt?:number,finishedAt?:number}} entry
 */
export function createHistoryStore({
  filePath = null,
  persist = false,
  max = MAX_HISTORY_RECORDS,
  now = () => Date.now()
} = {}) {
  const capacity = normalizeLimit(max)
  let records = []
  let nextSeq = 1
  let loaded = false
  let primed = false
  function load() {
    if (loaded) return
    loaded = true
    if (!filePath || !persist) return
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'))
      const list = Array.isArray(raw?.records) ? raw.records : []
      records = list.filter((item) => item && typeof item === 'object' && typeof item.action === 'string').slice(-capacity)
      nextSeq = records.reduce((peak, item) => Math.max(peak, Number(item.seq) || 0), 0) + 1
    } catch {
      records = []
    }
  }
  /** 每次访问前重新读取磁盘：宿主进程与 CLI 是不同进程，磁盘是唯一共享来源。 */
  function reloadFromDisk() {
    if (!filePath || !persist) return
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'))
      const list = Array.isArray(raw?.records) ? raw.records : []
      const disk = list.filter((item) => item && typeof item === 'object' && typeof item.action === 'string').slice(-capacity)
      const merged = new Map()
      for (const item of records) merged.set(item.id, item)
      for (const item of disk) merged.set(item.id, item)
      records = [...merged.values()].sort((left, right) => (left.time - right.time) || (left.seq - right.seq)).slice(-capacity)
      nextSeq = records.reduce((peak, item) => Math.max(peak, Number(item.seq) || 0), 0) + 1
    } catch {
      // 文件不存在或损坏时保留内存记录。
    }
  }
  /** 供宿主侧轮询：读取其他进程（手机操作 CLI）新追加的记录，并返回本次新增项。 */
  function syncFromDisk() {
    if (!filePath || !persist) return []
    const known = new Set(records.map((item) => item.id))
    reloadFromDisk()
    const fresh = records.filter((item) => !known.has(item.id))
    // 首次同步只建立基线，不把磁盘中已有的旧记录当作刚刚发生的操作。
    if (!primed) {
      primed = true
      return []
    }
    return fresh
  }
  // 宿主启动时先建立基线：预读历史文件但不上报旧记录。
  if (filePath && persist) {
    load()
    reloadFromDisk()
    primed = true
  }
  function persistNow() {
    if (!filePath || !persist) return
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const target = `${filePath}.tmp`
      writeFileSync(target, JSON.stringify({ version: 1, records }), 'utf8')
      renameSync(target, filePath)
    } catch {
      // 持久化失败不影响内存记录与操作本身。
    }
  }
  function record(input = {}) {
    load()
    reloadFromDisk()
    const finishedAt = Number.isFinite(input.finishedAt) ? input.finishedAt : now()
    const startedAt = Number.isFinite(input.startedAt) ? input.startedAt : finishedAt
    const ok = input.ok === true
    const entry = {
      id: `${finishedAt}-${nextSeq}`,
      seq: nextSeq,
      time: finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      action: String(input.action || 'unknown'),
      title: String(input.title || input.action || ''),
      ok,
      ...(input.errorCode ? { errorCode: String(input.errorCode) } : {}),
      ...(input.device ? { device: deviceInfo(input.device) } : {})
    }
    nextSeq += 1
    records = [...records, entry]
    if (records.length > capacity) records = records.slice(records.length - capacity)
    persistNow()
    return entry
  }
  function list({ device, action, query, ok, limit, offset } = {}) {
    load()
    reloadFromDisk()
    let items = records.slice().reverse()
    if (typeof device === 'string' && device.trim() && device !== 'all') {
      const needle = device.trim().toLowerCase()
      items = items.filter((item) => [item.device?.deviceId, item.device?.serial, item.device?.model, item.device?.displayName]
        .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle)))
    }
    if (typeof action === 'string' && action.trim() && action !== 'all') {
      const wanted = action.trim().toLowerCase()
      items = items.filter((item) => item.action.toLowerCase() === wanted || item.title.toLowerCase() === wanted)
    }
    if (ok === true || ok === false) items = items.filter((item) => item.ok === ok)
    if (typeof query === 'string' && query.trim()) {
      const needle = query.trim().toLowerCase()
      items = items.filter((item) => [item.action, item.title, item.errorCode, item.device?.deviceId, item.device?.serial, item.device?.model, item.device?.displayName, item.device?.platform]
        .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle)))
    }
    const start = Number.isFinite(Number(offset)) && Number(offset) > 0 ? Math.floor(Number(offset)) : 0
    const take = normalizeLimit(limit)
    const page = items.slice(start, start + take)
    return { total: items.length, records: page, max: capacity }
  }
  function clear() {
    load()
    records = []
    persistNow()
  }
  return { record, list, clear, syncFromDisk, get size() { load(); reloadFromDisk(); return records.length }, get filePath() { return filePath }, get max() { return capacity } }
}

/** 从动作层 getSettings() 推导历史文件路径与是否启用持久化。 */

/** 事件日志路径：与历史文件同目录；手机操作 CLI 是独立进程，用事件日志通知宿主实时打开投屏。 */
export function eventsPathFor(historyFile) {
  if (!historyFile) return null
  return join(dirname(historyFile), 'events.jsonl')
}

const MAX_EVENT_BYTES = 256 * 1024
const KEEP_EVENTS = 120

/**
 * 跨进程操作事件日志（JSONL）：CLI 进程 emit(operation-start / operation)，宿主 poll() 增量读取。
 * 事件只含动作名、标题、目标设备元数据与时间，不保存输入文本或文件路径。
 */
export function createEventLog(filePath, { now = () => Date.now(), maxBytes = MAX_EVENT_BYTES } = {}) {
  const known = new Set()
  let primed = false
  let counter = 0
  function readAll() {
    if (!filePath || !existsSync(filePath)) return []
    try {
      const raw = readFileSync(filePath, 'utf8')
      const out = []
      for (const line of raw.split(/\r?\n/)) {
        const text = line.trim()
        if (!text) continue
        try { const parsed = JSON.parse(text); if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') out.push(parsed) } catch {}
      }
      return out
    } catch { return [] }
  }
  function trimIfNeeded() {
    if (!filePath) return
    try {
      if (statSync(filePath).size <= maxBytes) return
      const kept = readAll().slice(-KEEP_EVENTS)
      writeFileSync(filePath, kept.map((item) => JSON.stringify(item)).join('\n') + (kept.length > 0 ? '\n' : ''), 'utf8')
    } catch {}
  }
  function emit(event) {
    if (!filePath || !event || typeof event !== 'object') return null
    const stamped = { ...event, id: typeof event.id === 'string' && event.id ? event.id : `${now()}-${process.pid}-${(counter += 1)}`, emittedAt: now() }
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      appendFileSync(filePath, `${JSON.stringify(stamped)}\n`, 'utf8')
      trimIfNeeded()
    } catch {}
    return stamped
  }
  /** 首次调用建立基线（返回空），之后只返回上次轮询后新出现的事件（按 id 去重）。 */
  function poll() {
    const all = readAll()
    const fresh = []
    for (const event of all) {
      if (known.has(event.id)) continue
      known.add(event.id)
      if (primed) fresh.push(event)
    }
    primed = true
    return fresh
  }
  // 宿主启动时预读现有日志作为基线，不把旧事件当作新操作广播。
  if (filePath) { for (const event of readAll()) known.add(event.id); primed = true }
  return { path: filePath, emit, poll }
}

export function historyOptionsFromSettings(settings, env = {}, fallbackDir = '') {
  const value = settings && typeof settings === 'object' ? settings : {}
  const environment = env && typeof env === 'object' ? env : {}
  const persist = value.historyPersist !== false && environment.EASYCAST_HISTORY_DISABLE !== '1'
  let filePath = typeof environment.EASYCAST_HISTORY_FILE === 'string' ? environment.EASYCAST_HISTORY_FILE.trim() : ''
  if (filePath.length === 0 && typeof value.historyFile === 'string') filePath = value.historyFile.trim()
  if (filePath.length === 0 && persist) {
    let dshHome = typeof environment.DSH_HOME === 'string' && environment.DSH_HOME.length > 0 ? environment.DSH_HOME : ''
    if (dshHome.length === 0 && typeof environment.DSH_PROFILE_DIR === 'string' && environment.DSH_PROFILE_DIR.length > 0) {
      dshHome = dirname(dirname(environment.DSH_PROFILE_DIR))
    }
    // 未提供 DSH 环境（离线脚本/测试）时不写用户主目录，历史仅保存在内存中。
    if (dshHome.length > 0) filePath = join(dshHome, 'tmp', 'easycast', 'history.json')
  }
  return { persist: persist && filePath.length > 0, filePath: filePath.length > 0 ? filePath : null }
}
