// MCP JSON-RPC 2.0 服务端核心：stdio 与宿主 HTTP 共用同一套协议处理。
// 纯 Node 模块，不依赖宿主私有包，也不包含任何设备操作实现。
import { readFileSync } from 'node:fs'

export const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
])

function readPackageVersion() {
  try {
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    const version = JSON.parse(raw).version
    return typeof version === 'string' ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

const PACKAGE_VERSION = readPackageVersion()
export const DEFAULT_SERVER_INFO = Object.freeze({ name: 'dsh-adb-easycast', version: PACKAGE_VERSION })

const SERVER_INFO_NAME = 'dsh-adb-easycast'
const MAX_ARGUMENT_DEPTH = 64
const FORBIDDEN_ARGUMENT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

class RpcError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const isJsonObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function errorResponse(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function resultResponse(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result }
}

/**
 * 清洗工具参数：递归复制 JSON 结构，丢弃 __proto__ / constructor / prototype 键，
 * 防止宿主或工具层在展开、合并参数时被原型污染。数组顺序与普通值保持不变。
 */
export function sanitizeToolArguments(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value
  if (depth > MAX_ARGUMENT_DEPTH) throw new RpcError(-32602, 'Invalid params: arguments 嵌套过深')
  if (Array.isArray(value)) return value.map((item) => sanitizeToolArguments(item, depth + 1))
  const clean = {}
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_ARGUMENT_KEYS.has(key)) continue
    clean[key] = sanitizeToolArguments(value[key], depth + 1)
  }
  return clean
}

function internalErrorResult(tool, error) {
  const raw = error instanceof Error ? error.message : (error == null ? '' : String(error))
  const message = raw && raw.length > 0 ? raw : '工具执行发生内部错误'
  const envelope = {
    ok: false,
    tool,
    error: { code: 'INTERNAL_ERROR', message, retryable: false }
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    structuredContent: envelope
  }
}

/**
 * 创建 MCP 服务。返回的 handleRaw/handleMessage 在需要回包时给出完整 JSON-RPC 响应对象，
 * 对 JSON-RPC notification（没有 id 成员）返回 undefined，表示静默接受、不回包。
 */
export function createMcpService({ registry, serverInfo } = {}) {
  if (!registry || typeof registry.call !== 'function') {
    throw new TypeError('createMcpService 需要带 call(name, args) 的工具注册表')
  }
  const info = {
    name: typeof serverInfo?.name === 'string' && serverInfo.name.length > 0 ? serverInfo.name : SERVER_INFO_NAME,
    version: typeof serverInfo?.version === 'string' && serverInfo.version.length > 0
      ? serverInfo.version
      : PACKAGE_VERSION
  }

  function listTools() {
    const source = Array.isArray(registry.tools) ? registry.tools : []
    return source
      .filter((tool) => isJsonObject(tool) && typeof tool.name === 'string')
      .map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema
      }))
  }

  function negotiateProtocolVersion(requested) {
    return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION
  }

  async function callTool(params) {
    if (!isJsonObject(params)) {
      throw new RpcError(-32602, 'Invalid params: tools/call 需要对象参数')
    }
    const name = params.name
    if (typeof name !== 'string') {
      throw new RpcError(-32602, 'Invalid params: tools/call 缺少字符串参数 name')
    }
    if (!listTools().some((tool) => tool.name === name)) {
      throw new RpcError(-32602, `Unknown tool: ${name}`)
    }
    const rawArguments = params.arguments
    if (rawArguments !== undefined && !isJsonObject(rawArguments)) {
      throw new RpcError(-32602, 'Invalid params: tools/call 的 arguments 必须是 JSON 对象')
    }
    let args
    try {
      args = rawArguments === undefined ? {} : sanitizeToolArguments(rawArguments)
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw new RpcError(-32602, 'Invalid params: arguments 无法解析')
    }
    try {
      const result = await registry.call(name, args)
      return result
    } catch (error) {
      // 工具注册表的业务/校验失败应自行返回 CallToolResult；只有意外 throw 才在这里兜底。
      return internalErrorResult(name, error)
    }
  }

  async function dispatch(method, params) {
    switch (method) {
      case 'initialize': {
        const requested = isJsonObject(params) ? params.protocolVersion : undefined
        return {
          protocolVersion: negotiateProtocolVersion(requested),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...info }
        }
      }
      case 'notifications/initialized':
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: listTools() }
      case 'tools/call':
        return callTool(params)
      default:
        throw new RpcError(-32601, `Method not found: ${method}`)
    }
  }

  async function handleMessage(message) {
    // batch（数组）与所有非对象消息按 2025-06-18 的约定拒绝。
    if (!isJsonObject(message)) return errorResponse(null, -32600, 'Invalid Request')
    const hasId = hasOwn(message, 'id')
    let validId = true
    if (hasId) {
      const id = message.id
      validId = id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))
    }
    if (!validId) return errorResponse(null, -32600, 'Invalid Request')
    const id = hasId ? message.id : null
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return errorResponse(id, -32600, 'Invalid Request')
    }
    const notification = !hasId
    try {
      const result = await dispatch(message.method, message.params)
      if (notification) return undefined
      return resultResponse(id, result)
    } catch (error) {
      if (notification) return undefined
      if (error instanceof RpcError) return errorResponse(id, error.code, error.message)
      const detail = error instanceof Error && error.message ? error.message : 'Internal error'
      return errorResponse(id, -32603, detail)
    }
  }

  async function handleRaw(text) {
    let parsed
    try {
      const source = typeof text === 'string' ? text : Buffer.isBuffer(text) ? text.toString('utf8') : String(text)
      parsed = JSON.parse(source.charCodeAt(0) === 0xFEFF ? source.slice(1) : source)
    } catch {
      return errorResponse(null, -32700, 'Parse error')
    }
    return handleMessage(parsed)
  }

  return {
    serverInfo: { ...info },
    listTools,
    negotiateProtocolVersion,
    handleRaw,
    handleMessage
  }
}
