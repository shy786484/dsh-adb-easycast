// 宿主内 MCP 规范路由的 HTTP 适配：仅回环同源、仅 POST、JSON 单请求，无状态、无 SSE。
import { isLocalSameOrigin, json } from '../core/http.js'

export const MCP_HOST_PATH = '/dsh-adb-easycast/mcp'
export const MCP_MAX_BODY_BYTES = 1024 * 1024

class PayloadTooLargeError extends Error {}

function isJsonContentType(value) {
  if (typeof value !== 'string') return false
  const mediaType = value.split(';', 1)[0].trim().toLowerCase()
  return mediaType === 'application/json'
}

async function readBodyLimited(req, limit) {
  const chunks = []
  let total = 0
  for await (const part of req) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    total += chunk.length
    if (total > limit) throw new PayloadTooLargeError('请求体过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total)
}

function writeJsonRpc(res, status, payload) {
  if (res.headersSent) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  })
  res.end(JSON.stringify(payload))
}

/**
 * 把共用的 MCP 服务包装成 Node HTTP handler。
 * options 仅供测试注入同源判定或更小的体积上限，默认使用宿主真实策略。
 */
export function createMcpHttpHandler(service, {
  sameOrigin = isLocalSameOrigin,
  maxBodyBytes = MCP_MAX_BODY_BYTES
} = {}) {
  if (!service || typeof service.handleRaw !== 'function') {
    throw new TypeError('createMcpHttpHandler 需要 MCP 服务实例')
  }
  return async function handleMcpRequest(req, res) {
    // 安全校验先于方法、Content-Type 与请求体处理。
    if (!sameOrigin(req)) return json(res, 403, { error: '只接受本机同源请求' })
    if (req.method !== 'POST') return json(res, 405, { error: '需要 POST' })
    if (!isJsonContentType(req.headers?.['content-type'])) {
      return json(res, 415, { error: '需要 Content-Type: application/json' })
    }
    let raw
    try {
      raw = await readBodyLimited(req, maxBodyBytes)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) return json(res, 413, { error: '请求体过大' })
      return json(res, 400, { error: '读取请求体失败' })
    }
    let response
    try {
      response = await service.handleRaw(raw.toString('utf8'))
    } catch {
      // handleRaw 自身应始终给出 JSON-RPC 结果；这里只防御实现异常，不回传堆栈。
      response = { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }
    }
    if (response === undefined || response === null) {
      // JSON-RPC notification：202 空 body。
      if (!res.headersSent) {
        res.writeHead(202, {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff'
        })
      }
      res.end()
      return
    }
    return writeJsonRpc(res, 200, response)
  }
}
