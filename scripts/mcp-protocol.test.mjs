// MCP 传输层测试：共用 JSON-RPC 服务、HTTP 规范路由、SessionHub 扩展、stdio 与宿主入口集成。
// 协议/HTTP/SessionHub 部分完全离线；stdio 与宿主集成使用真实工具注册表但不要求真机。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { Readable, PassThrough } from 'node:stream'
import { delimiter, join } from 'node:path'
import { spawn } from 'node:child_process'
import { isIPv4 } from 'node:net'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  createMcpService,
  DEFAULT_PROTOCOL_VERSION,
  DEFAULT_SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  sanitizeToolArguments
} from '../lib/mcp/server.js'
import { createMcpHttpHandler, MCP_HOST_PATH, MCP_MAX_BODY_BYTES } from '../lib/mcp/http.js'
import { SessionHub, HubError } from '../lib/core/session-hub.js'

const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const flush = () => new Promise((resolve) => setImmediate(resolve))

const SAMPLE_TOOLS = [
  {
    name: 'easycast_list_devices',
    title: '列出设备',
    description: '列出当前 Android / iPhone 设备与会话状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'easycast_tap',
    title: '点击屏幕',
    description: '在指定坐标点击一次。',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'integer' }, y: { type: 'integer' }, device: { type: 'string' } },
      required: ['x', 'y'],
      additionalProperties: false
    }
  },
  {
    name: 'easycast_screenshot',
    title: '截屏',
    description: '截取当前屏幕并返回 PNG。',
    inputSchema: { type: 'object', properties: { device: { type: 'string' } }, additionalProperties: false }
  }
]

function okResult(name, data) {
  const envelope = { ok: true, tool: name, data }
  return {
    isError: false,
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    structuredContent: envelope
  }
}

function createFakeRegistry(handler) {
  const calls = []
  const registry = {
    tools: SAMPLE_TOOLS,
    calls,
    async call(name, args) {
      calls.push({ name, args })
      if (handler) return handler(name, args)
      return okResult(name, { echo: args })
    }
  }
  return registry
}

async function rpc(service, message) {
  return service.handleMessage(message)
}

test('initialize 协商 2025-06-18 / 2025-03-26 / 2024-11-05，未知或缺失回默认版本', async () => {
  const registry = createFakeRegistry()
  const service = createMcpService({ registry, serverInfo: { name: 'dsh-adb-easycast', version: packageVersion } })
  assert.deepEqual(DEFAULT_SERVER_INFO, { name: 'dsh-adb-easycast', version: packageVersion })
  assert.deepEqual([...SUPPORTED_PROTOCOL_VERSIONS], ['2025-06-18', '2025-03-26', '2024-11-05'])
  assert.equal(DEFAULT_PROTOCOL_VERSION, '2025-06-18')
  const cases = [
    ['2025-06-18', '2025-06-18'],
    ['2025-03-26', '2025-03-26'],
    ['2024-11-05', '2024-11-05'],
    ['2099-01-01', '2025-06-18'],
    ['draft', '2025-06-18']
  ]
  for (const [requested, expected] of cases) {
    const response = await rpc(service, {
      jsonrpc: '2.0',
      id: `init-${requested}`,
      method: 'initialize',
      params: { protocolVersion: requested, capabilities: {}, clientInfo: { name: 'probe', version: '1.0.0' } }
    })
    assert.deepEqual(response, {
      jsonrpc: '2.0',
      id: `init-${requested}`,
      result: {
        protocolVersion: expected,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dsh-adb-easycast', version: packageVersion }
      }
    })
  }
  const omitted = await rpc(service, { jsonrpc: '2.0', id: 0, method: 'initialize' })
  assert.equal(omitted.id, 0)
  assert.equal(omitted.result.protocolVersion, '2025-06-18')
  const nonString = await rpc(service, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 20250618 } })
  assert.equal(nonString.result.protocolVersion, '2025-06-18')
  assert.equal(registry.calls.length, 0)
})

test('notifications/initialized 与 ping 可用，无 id 的 JSON-RPC notification 一律静默不回包', async () => {
  const registry = createFakeRegistry()
  const service = createMcpService({ registry })
  assert.equal(await service.handleRaw('{"jsonrpc":"2.0","method":"notifications/initialized"}'), undefined)
  assert.equal(await rpc(service, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), undefined)
  assert.equal(await rpc(service, { jsonrpc: '2.0', method: 'ping' }), undefined)
  assert.equal(await rpc(service, { jsonrpc: '2.0', method: 'tools/list' }), undefined)
  assert.equal(await rpc(service, { jsonrpc: '2.0', method: 'vendor/unknown' }), undefined)
  assert.equal(await rpc(service, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 1, y: 2 } } }), undefined)
  // ping 带 id（含 0、空串、null）正常回包。
  for (const id of [1, 'abc', 0, '', null]) {
    const response = await rpc(service, { jsonrpc: '2.0', id, method: 'ping' })
    assert.deepEqual(response, { jsonrpc: '2.0', id, result: {} })
  }
  const initializedWithId = await rpc(service, { jsonrpc: '2.0', id: 5, method: 'notifications/initialized' })
  assert.deepEqual(initializedWithId, { jsonrpc: '2.0', id: 5, result: {} })
})

test('tools/list 无分页，按注册表稳定顺序返回 name/title/description/inputSchema', async () => {
  const registry = createFakeRegistry()
  const service = createMcpService({ registry })
  const first = await rpc(service, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.deepEqual(Object.keys(first.result), ['tools'])
  assert.deepEqual(first.result.tools, SAMPLE_TOOLS)
  assert.equal(first.result.nextCursor, undefined)
  assert.deepEqual(registry.tools.map((tool) => tool.name), ['easycast_list_devices', 'easycast_tap', 'easycast_screenshot'])
  // 返回值被调用方修改不能影响注册表与后续发现结果。
  first.result.tools[0].name = 'easycast_mutated'
  first.result.tools.pop()
  const second = await rpc(service, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: 'ignored' } })
  assert.deepEqual(second.result.tools, SAMPLE_TOOLS)
  assert.deepEqual(registry.tools, SAMPLE_TOOLS)
  assert.equal(registry.calls.length, 0)
})

test('tools/call 成功结果原样透传（含截图 image 块），省略 arguments 视为 {}', async () => {
  const imageResult = {
    isError: false,
    content: [
      { type: 'text', text: JSON.stringify({ ok: true, tool: 'easycast_screenshot', data: { width: 1080, height: 2400, mimeType: 'image/png' } }) },
      { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', mimeType: 'image/png' }
    ],
    structuredContent: { ok: true, tool: 'easycast_screenshot', data: { width: 1080, height: 2400, mimeType: 'image/png' } }
  }
  const registry = createFakeRegistry((name, args) => {
    if (name === 'easycast_screenshot') return imageResult
    return okResult(name, { echo: args })
  })
  const service = createMcpService({ registry })
  const shot = await rpc(service, { jsonrpc: '2.0', id: 'shot', method: 'tools/call', params: { name: 'easycast_screenshot', arguments: {} } })
  assert.equal(shot.result, imageResult)
  assert.equal(shot.result.content.length, 2)
  assert.deepEqual(registry.calls.at(-1), { name: 'easycast_screenshot', args: {} })
  const noArgs = await rpc(service, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'easycast_tap' } })
  assert.equal(noArgs.result.isError, false)
  assert.deepEqual(registry.calls.at(-1), { name: 'easycast_tap', args: {} })
  const withArgs = await rpc(service, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'easycast_tap', arguments: { x: 100, y: 200, device: 'android:serial' } }
  })
  assert.deepEqual(withArgs.result.structuredContent, { ok: true, tool: 'easycast_tap', data: { echo: { x: 100, y: 200, device: 'android:serial' } } })
  assert.deepEqual(registry.calls.at(-1).args, { x: 100, y: 200, device: 'android:serial' })
  assert.equal(withArgs.result.content[0].text, JSON.stringify(withArgs.result.structuredContent))
})

test('已知工具的 schema/业务失败保持 CallToolResult.isError=true，不改为 JSON-RPC error', async () => {
  const failure = {
    ok: false,
    tool: 'easycast_tap',
    error: { code: 'INVALID_ARGS', message: 'x 必须是整数', details: { field: 'x' }, retryable: false }
  }
  const failureResult = {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(failure) }],
    structuredContent: failure
  }
  const registry = createFakeRegistry(() => failureResult)
  const service = createMcpService({ registry })
  const response = await rpc(service, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 'bad', y: 1 } } })
  assert.equal(response.id, 7)
  assert.equal(response.error, undefined)
  assert.equal(response.result, failureResult)
  assert.equal(response.result.isError, true)
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent)
  assert.equal(registry.calls.length, 1)
})

test('registry.call 意外 throw 才兜底 INTERNAL_ERROR，且不泄漏堆栈', async () => {
  const registry = createFakeRegistry(() => { throw new Error('意外崩溃 boom') })
  const service = createMcpService({ registry })
  const response = await rpc(service, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 1, y: 2 } } })
  assert.equal(response.error, undefined)
  const result = response.result
  assert.equal(result.isError, true)
  assert.equal(result.content.length, 1)
  assert.equal(result.content[0].type, 'text')
  const envelope = JSON.parse(result.content[0].text)
  assert.deepEqual(result.structuredContent, envelope)
  assert.equal(envelope.ok, false)
  assert.equal(envelope.tool, 'easycast_tap')
  assert.deepEqual(envelope.error, { code: 'INTERNAL_ERROR', message: '意外崩溃 boom', retryable: false })
  assert.equal(JSON.stringify(envelope).includes('at '), false)
  assert.deepEqual(Object.keys(result).sort(), ['content', 'isError', 'structuredContent'])
})

test('未知方法返回 -32601 Method not found: <method>', async () => {
  const service = createMcpService({ registry: createFakeRegistry() })
  const response = await rpc(service, { jsonrpc: '2.0', id: 'm', method: 'resources/list', params: {} })
  assert.deepEqual(response, { jsonrpc: '2.0', id: 'm', error: { code: -32601, message: 'Method not found: resources/list' } })
  const raw = await service.handleRaw('{"jsonrpc":"2.0","id":12,"method":"tools/unknown"}')
  assert.deepEqual(raw, { jsonrpc: '2.0', id: 12, error: { code: -32601, message: 'Method not found: tools/unknown' } })
})

test('tools/call 参数校验：缺/非 string name、arguments 非 object、未知工具名都返回 -32602', async () => {
  const registry = createFakeRegistry()
  const service = createMcpService({ registry })
  const cases = [
    [{ id: 1, method: 'tools/call' }, 'Invalid params'],
    [{ id: 2, method: 'tools/call', params: [] }, 'Invalid params'],
    [{ id: 3, method: 'tools/call', params: {} }, 'Invalid params'],
    [{ id: 4, method: 'tools/call', params: { name: 123 } }, 'Invalid params'],
    [{ id: 5, method: 'tools/call', params: { name: null, arguments: {} } }, 'Invalid params'],
    [{ id: 6, method: 'tools/call', params: { name: 'easycast_nope', arguments: {} } }, 'Unknown tool: easycast_nope'],
    [{ id: 7, method: 'tools/call', params: { name: 'easycast_tap', arguments: null } }, 'Invalid params'],
    [{ id: 8, method: 'tools/call', params: { name: 'easycast_tap', arguments: [] } }, 'Invalid params'],
    [{ id: 9, method: 'tools/call', params: { name: 'easycast_tap', arguments: 'x' } }, 'Invalid params'],
    [{ id: 10, method: 'tools/call', params: { name: 'easycast_tap', arguments: 1 } }, 'Invalid params'],
    [{ id: 11, method: 'tools/call', params: { name: 'easycast_tap', arguments: true } }, 'Invalid params']
  ]
  for (const [partial, expectedMessage] of cases) {
    const response = await rpc(service, { jsonrpc: '2.0', ...partial })
    assert.equal(response.id, partial.id)
    assert.equal(response.result, undefined)
    assert.equal(response.error.code, -32602)
    if (expectedMessage === 'Invalid params') {
      assert.match(response.error.message, /^Invalid params/)
    } else {
      assert.equal(response.error.message, expectedMessage)
    }
    assert.deepEqual(Object.keys(response.error).sort(), ['code', 'message'])
  }
  assert.equal(registry.calls.length, 0)
})

test('Parse error -32700、Invalid Request -32600（含 batch 数组、坏 id）', async () => {
  const service = createMcpService({ registry: createFakeRegistry() })
  for (const raw of ['{bad json', '', 'undefined', 'Content-Length: 42']) {
    const response = await service.handleRaw(raw)
    assert.deepEqual(response, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, JSON.stringify(raw))
  }
  for (const raw of ['[]', '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', 'null', '42', '"ping"', 'true']) {
    const response = await service.handleRaw(raw)
    assert.deepEqual(response, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, raw)
  }
  const invalidObjects = [
    [{}, null],
    [{ jsonrpc: '1.0', id: 3, method: 'ping' }, 3],
    [{ jsonrpc: '2.0', method: 42 }, null],
    [{ jsonrpc: '2.0', id: 4 }, 4],
    [{ jsonrpc: '2.0', id: { bad: true }, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: [1], method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: true, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: Number.NaN, method: 'ping' }, null],
    [{ jsonrpc: '2.0', id: Number.POSITIVE_INFINITY, method: 'ping' }, null]
  ]
  for (const [message, expectedId] of invalidObjects) {
    const response = await rpc(service, message)
    assert.deepEqual(response, { jsonrpc: '2.0', id: expectedId, error: { code: -32600, message: 'Invalid Request' } }, JSON.stringify(message))
  }
  const keys = Object.keys(await rpc(service, { jsonrpc: '2.0', id: 1, method: 'nope' })).sort()
  assert.deepEqual(keys, ['error', 'id', 'jsonrpc'])
})

test('参数清洗递归剔除 __proto__/constructor/prototype，不污染 Object.prototype', async () => {
  const registry = createFakeRegistry()
  const service = createMcpService({ registry })
  const raw = [
    '{',
    '"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"easycast_tap","arguments":{',
    '"x":1,"y":2,"__proto__":{"polluted":"top"},"constructor":{"prototype":{"polluted":"ctor"}},',
    '"prototype":{"bad":true},"normal":{"keep":"yes","__proto__":{"polluted":"nested"}},',
    '"list":[{"ok":true,"constructor":"drop-me","prototype":7},{"__proto__":{"polluted":"item"}}]',
    '}}}'
  ].join('')
  const response = await service.handleRaw(raw)
  assert.equal(response.result.isError, false)
  assert.equal(Object.prototype.polluted, undefined)
  assert.equal(({}).polluted, undefined)
  const args = registry.calls.at(-1).args
  assert.deepEqual(args, { x: 1, y: 2, normal: { keep: 'yes' }, list: [{ ok: true }, {}] })
  assert.equal(Object.hasOwn(args, '__proto__'), false)
  assert.equal(Object.hasOwn(args, 'constructor'), false)
  assert.equal(Object.hasOwn(args, 'prototype'), false)
  assert.equal(Object.hasOwn(args.normal, '__proto__'), false)
  assert.equal(Object.getPrototypeOf(args), Object.prototype)
  assert.equal(Object.getPrototypeOf(args.normal), Object.prototype)
  assert.deepEqual(sanitizeToolArguments({ a: 1, constructor: 'x', b: null }), { a: 1, b: null })
  assert.deepEqual(sanitizeToolArguments([1, 'two', null, { prototype: 1, ok: true }]), [1, 'two', null, { ok: true }])
})

// ---------- HTTP 规范路由 ----------

function createFakeResponse() {
  return {
    statusCode: null,
    headers: {},
    headersSent: false,
    chunks: [],
    ended: false,
    writeHead(status, headers = {}) {
      this.statusCode = status
      this.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
      this.headersSent = true
      return this
    },
    end(data) {
      if (data !== undefined && data !== null) this.chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)))
      this.ended = true
      return this
    },
    body() {
      return Buffer.concat(this.chunks).toString('utf8')
    },
    json() {
      return JSON.parse(this.body())
    }
  }
}

function createFakeRequest({ method = 'POST', headers = {}, body, chunks, remoteAddress = '127.0.0.1' } = {}) {
  const parts = chunks ?? (body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')])
  const req = Readable.from(parts)
  req.method = method
  req.url = MCP_HOST_PATH
  req.headers = Object.fromEntries(Object.entries({ host: 'localhost', ...headers }).map(([key, value]) => [key.toLowerCase(), value]))
  req.socket = { remoteAddress }
  return req
}

async function invokeHttp(handler, options = {}) {
  const req = options.req ?? createFakeRequest(options)
  const res = createFakeResponse()
  await handler(req, res)
  return res
}

test('HTTP 只接受回环同源 POST application/json：403 优先于 405，非 POST 405，非 JSON 415', async () => {
  const handler = createMcpHttpHandler(createMcpService({ registry: createFakeRegistry() }))
  const pingBody = '{"jsonrpc":"2.0","id":1,"method":"ping"}'
  // 非回环地址：即使方法和 Content-Type 正确也先被同源校验拒绝。
  let res = await invokeHttp(handler, { remoteAddress: '192.168.1.50', headers: { 'content-type': 'application/json' }, body: pingBody })
  assert.equal(res.statusCode, 403)
  assert.deepEqual(res.json(), { error: '只接受本机同源请求' })
  // 回环但带远端代理转发链、跨站 fetch、跨源 Origin 同样 403；且优先于 405。
  for (const options of [
    { headers: { 'x-forwarded-for': '203.0.113.9' }, method: 'POST' },
    { headers: { forwarded: 'for=203.0.113.9' }, method: 'POST' },
    { headers: { 'sec-fetch-site': 'cross-site' }, method: 'POST' },
    { headers: { origin: 'http://evil.example' }, method: 'POST' }
  ]) {
    res = await invokeHttp(handler, { ...options, body: pingBody })
    assert.equal(res.statusCode, 403)
    assert.deepEqual(res.json(), { error: '只接受本机同源请求' })
  }
  // 同源 GET/PUT 等非 POST → 405。
  for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
    res = await invokeHttp(handler, { method, headers: { 'content-type': 'application/json' }, body: pingBody })
    assert.equal(res.statusCode, 405)
    assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
    assert.deepEqual(res.json(), { error: '需要 POST' })
  }
  // Content-Type 必须为 application/json（可带参数）；缺失或其它类型 → 415，不消耗业务。
  for (const headers of [{}, { 'content-type': 'text/plain' }, { 'content-type': 'text/json' }, { 'content-type': 'application/json-patch+json' }]) {
    res = await invokeHttp(handler, { headers, body: pingBody })
    assert.equal(res.statusCode, 415)
    assert.deepEqual(res.json(), { error: '需要 Content-Type: application/json' })
  }
  for (const contentType of ['application/json', 'application/json; charset=utf-8', 'Application/JSON ; Charset=UTF-8']) {
    res = await invokeHttp(handler, { headers: { 'content-type': contentType, origin: 'http://localhost' }, body: pingBody })
    assert.equal(res.statusCode, 200, contentType)
    assert.deepEqual(res.json(), { jsonrpc: '2.0', id: 1, result: {} })
  }
})

test('HTTP 成功与协议错误均为 200 JSON-RPC；通知为 202 空 body；无状态且无会话头', async () => {
  const registry = createFakeRegistry()
  const service = createMcpService({ registry })
  const handler = createMcpHttpHandler(service)
  const send = (body, headers = {}) => invokeHttp(handler, {
    headers: { 'content-type': 'application/json', origin: 'http://localhost', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
  // 每次 POST 独立：不经 initialize 直接 tools/list 也成功，不返回 mcp-session-id 等会话头。
  let res = await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers['mcp-session-id'], undefined)
  assert.deepEqual(res.json(), { jsonrpc: '2.0', id: 1, result: { tools: SAMPLE_TOOLS } })
  // 第二份 POST 仍可独立初始化并协商版本。
  res = await send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2024-11-05' } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().result.protocolVersion, '2024-11-05')
  assert.equal(res.json().result.serverInfo.version, packageVersion)
  // 通知：202 空 body，不写 JSON。
  res = await send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(res.statusCode, 202)
  assert.equal(res.body(), '')
  assert.equal(res.ended, true)
  assert.equal(res.headers['content-type'], undefined)
  // 协议层错误仍为 HTTP 200 + JSON-RPC error。
  res = await send('{not-json')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  res = await send([{ jsonrpc: '2.0', id: 1, method: 'ping' }])
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } })
  res = await send({ jsonrpc: '2.0', id: 2, method: 'no/such' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().error.code, -32601)
  assert.equal(res.json().error.message, 'Method not found: no/such')
  res = await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'easycast_missing', arguments: {} } })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'Unknown tool: easycast_missing' } })
  res = await send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 1, y: 2 } } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().result.isError, false)
  assert.deepEqual(registry.calls.at(-1), { name: 'easycast_tap', args: { x: 1, y: 2 } })
  // 业务失败是 HTTP 200 下的 CallToolResult，不是 JSON-RPC error。
  const failBody = { ok: false, tool: 'easycast_tap', error: { code: 'DEVICE_NOT_FOUND', message: '找不到设备', retryable: false } }
  registry.call = async () => ({ isError: true, content: [{ type: 'text', text: JSON.stringify(failBody) }], structuredContent: failBody })
  res = await send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 1, y: 2 } } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().error, undefined)
  assert.equal(res.json().result.isError, true)
  assert.deepEqual(res.json().result.structuredContent, failBody)
})

test('HTTP 请求体上限严格 1 MiB：恰好 1 MiB 成功，超出 1 字节返回 413', async () => {
  assert.equal(MCP_MAX_BODY_BYTES, 1024 * 1024)
  const handler = createMcpHttpHandler(createMcpService({ registry: createFakeRegistry() }))
  const base = '{"jsonrpc":"2.0","id":11,"method":"ping"}'
  const trailing = MCP_MAX_BODY_BYTES - Buffer.byteLength(base)
  const exact = base + ' '.repeat(trailing)
  assert.equal(Buffer.byteLength(exact), MCP_MAX_BODY_BYTES)
  let res = await invokeHttp(handler, { headers: { 'content-type': 'application/json' }, body: exact })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { jsonrpc: '2.0', id: 11, result: {} })
  res = await invokeHttp(handler, { headers: { 'content-type': 'application/json' }, body: exact + ' ' })
  assert.equal(res.statusCode, 413)
  assert.deepEqual(res.json(), { error: '请求体过大' })
  // 分块到达时按累计字节数判断；伪造 Content-Length 不能绕过限制。
  const half = Math.floor(exact.length / 2)
  res = await invokeHttp(handler, {
    headers: { 'content-type': 'application/json', 'content-length': '10' },
    chunks: [exact.slice(0, half), exact.slice(half), ' ']
  })
  assert.equal(res.statusCode, 413)
  assert.deepEqual(res.json(), { error: '请求体过大' })
  // 多字节 UTF-8 按字节而不是 UTF-16 字符数计算。
  const multibyte = ' '.repeat(MCP_MAX_BODY_BYTES - Buffer.byteLength(base) - 1) + '中'
  assert.equal(Buffer.byteLength(multibyte) + Buffer.byteLength(base), MCP_MAX_BODY_BYTES + 2)
  res = await invokeHttp(handler, { headers: { 'content-type': 'application/json' }, body: base + multibyte })
  assert.equal(res.statusCode, 413)
})

test('HTTP 防原型污染：恶意 argument key 不到达工具，Object.prototype 不受影响', async () => {
  const registry = createFakeRegistry()
  const handler = createMcpHttpHandler(createMcpService({ registry }))
  const raw = [
    '{"jsonrpc":"2.0","id":"safe","method":"tools/call","params":{"name":"easycast_tap","arguments":',
    '{"x":5,"y":6,"__proto__":{"polluted":"http-top"},"constructor":{"prototype":{"polluted":"http-ctor"}},',
    '"prototype":{"polluted":"http-proto"},"extra":{"ok":1,"__proto__":{"polluted":"http-nested"}}}}}'
  ].join('')
  const res = await invokeHttp(handler, { headers: { 'content-type': 'application/json' }, body: raw })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().result.isError, false)
  assert.equal(Object.prototype.polluted, undefined)
  assert.equal(({}).polluted, undefined)
  assert.deepEqual(registry.calls.at(-1), { name: 'easycast_tap', args: { x: 5, y: 6, extra: { ok: 1 } } })
})

test('HTTP handler 支持注入同源策略与上限，响应完成后不重复写入', async () => {
  const handler = createMcpHttpHandler(createMcpService({ registry: createFakeRegistry() }), {
    sameOrigin: () => true,
    maxBodyBytes: 16
  })
  let res = await invokeHttp(handler, { remoteAddress: '10.0.0.8', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' })
  assert.equal(res.statusCode, 413)
  assert.equal(res.ended, true)
  res = await invokeHttp(handler, { headers: { 'content-type': 'application/json' }, body: '{bad' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().error.code, -32700)
  assert.throws(() => createMcpHttpHandler(null), /MCP 服务实例/)
})

test('真实 node:http 回环服务：同一 handler 实际返回 200/202/413/415/405/403', { timeout: 20000 }, async () => {
  const registry = createFakeRegistry()
  const handler = createMcpHttpHandler(createMcpService({ registry }))
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const { port } = server.address()
    const url = `http://127.0.0.1:${port}${MCP_HOST_PATH}`
    const post = async (body, headers = {}) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, ...headers },
        body
      })
      return {
        status: response.status,
        text: await response.text(),
        contentType: response.headers.get('content-type'),
        session: response.headers.get('mcp-session-id')
      }
    }
    let res = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }))
    assert.equal(res.status, 200)
    assert.equal(res.session, null)
    assert.equal(res.contentType, 'application/json; charset=utf-8')
    assert.equal(JSON.parse(res.text).result.protocolVersion, '2025-06-18')
    res = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    assert.equal(res.status, 202)
    assert.equal(res.text, '')
    res = await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 7, y: 8 } } }))
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.text).result.isError, false)
    assert.deepEqual(registry.calls.at(-1), { name: 'easycast_tap', args: { x: 7, y: 8 } })
    res = await post('{bad', { 'content-type': 'application/json; charset=utf-8' })
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.text).error.code, -32700)
    const base = '{"jsonrpc":"2.0","id":11,"method":"ping"}'
    const padded = base + ' '.repeat(MCP_MAX_BODY_BYTES - Buffer.byteLength(base))
    res = await post(padded)
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.text).result.ok, undefined)
    res = await post(`${padded} `)
    assert.equal(res.status, 413)
    assert.deepEqual(JSON.parse(res.text), { error: '请求体过大' })
    res = await post(base, { 'content-type': 'text/plain' })
    assert.equal(res.status, 415)
    res = await post(base, { 'x-forwarded-for': '203.0.113.7' })
    assert.equal(res.status, 403)
    const get = await fetch(url)
    assert.equal(get.status, 405)
    assert.deepEqual(await get.json(), { error: '需要 POST' })
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

// ---------- SessionHub 为 MCP 工具增加的显式路由与后台连接 ----------

class FakeTarget extends EventEmitter {
  constructor(platform, serial, mode = 'scrcpy') {
    super()
    this.platform = platform
    this.serial = serial
    this.mode = mode
    this.messages = []
    this.stopCalls = 0
    this.stopped = false
  }
  async handleControl(message) {
    this.messages.push(message)
    return message.type !== 'ignored'
  }
  keepalive() {}
  requestKeyframe() {}
  async stop() {
    this.stopCalls += 1
    if (this.stopped) return
    this.stopped = true
    this.emit('close')
  }
}

function createFakeProvider(platform, { canRecover = false } = {}) {
  const provider = {
    platform,
    starts: [],
    targets: [],
    canRecover,
    async status() { return { ok: true, devices: [] } },
    async canRecoverWireless() { return provider.canRecover },
    async startSession(params) {
      const target = new FakeTarget(platform, params.serial, params.mode)
      provider.starts.push(params.serial)
      provider.targets.push(target)
      params.wire(target, params.mode ?? 'scrcpy')
      target.emit('ready', { deviceName: `${platform}-${params.serial}`, screen: { width: 1080, height: 2400 } })
      return { session: target, info: { deviceName: target.deviceName, screen: target.screen } }
    }
  }
  return provider
}

function setupHub(options = {}) {
  const android = createFakeProvider('android', options)
  const ios = createFakeProvider('ios', options)
  const hub = new SessionHub({
    providers: { android, ios },
    autoTimers: false,
    warn: () => {},
    log: () => {},
    now: () => 1000
  })
  return { hub, android, ios }
}

test('SessionHub.connect({activate:false}) 绝不占用 activeId；显式 activate/control 旧语义不变', async () => {
  const { hub, android } = setupHub()
  const info = await hub.connect({ platform: 'android', serial: 'BG-1', activate: false })
  assert.equal(info.deviceId, 'android:BG-1')
  assert.equal(hub.activeId, null)
  assert.equal(hub.entries.get('android:BG-1').state, 'running')
  assert.equal(hub.snapshot().session.state, 'idle')
  await assert.rejects(() => hub.control(null, { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 409)
  const bgTarget = android.targets[0]
  assert.equal(await hub.dispatch('android:BG-1', { type: 'key', key: 'HOME' }), true)
  assert.equal(bgTarget.messages.length, 1)
  assert.equal(hub.activeId, null)
  // 显式 activate 后仍可作为默认焦点使用。
  hub.activate('android:BG-1')
  assert.equal(hub.activeId, 'android:BG-1')
  assert.equal(await hub.control(null, { type: 'key', key: 'BACK' }), true)
  await hub.dispose()
})

test('普通 connect 仍自动成为焦点；activate:false 的第二台设备不抢焦点；dispatch 按 deviceId 直达且不改 activeId', async () => {
  const { hub, android } = setupHub()
  const firstInfo = await hub.connect({ platform: 'android', serial: 'A', activate: true })
  assert.equal(firstInfo.deviceId, 'android:A')
  assert.equal(hub.activeId, 'android:A')
  const aTarget = android.targets[0]
  const secondInfo = await hub.connect({ platform: 'android', serial: 'B', activate: false })
  assert.equal(secondInfo.deviceId, 'android:B')
  assert.equal(hub.activeId, 'android:A')
  assert.equal(hub.snapshot().sessions.length, 2)
  const bTarget = android.targets[1]
  // dispatch 到非焦点 B：成功且焦点仍是 A。
  assert.equal(await hub.dispatch('android:B', { type: 'key', key: 'HOME' }), true)
  assert.deepEqual(bTarget.messages, [{ type: 'key', key: 'HOME' }])
  assert.equal(aTarget.messages.length, 0)
  assert.equal(hub.activeId, 'android:A')
  // 旧 control 显式指定非焦点 B 仍被 409 拒绝，不会落到 A。
  await assert.rejects(() => hub.control('android:B', { type: 'key', key: 'BACK' }), (error) => error instanceof HubError && error.status === 409)
  assert.equal(bTarget.messages.length, 1)
  assert.equal(await hub.control(null, { type: 'key', key: 'APP_SWITCH' }), true)
  assert.deepEqual(aTarget.messages, [{ type: 'key', key: 'APP_SWITCH' }])
  // 切焦点到 B 后，dispatch 仍可直接发给非焦点的 A，且焦点保持 B。
  hub.activate('android:B')
  assert.equal(await hub.dispatch('android:A', { type: 'key', key: 'BACK' }), true)
  assert.equal(aTarget.messages.length, 2)
  assert.equal(hub.activeId, 'android:B')
  // target 返回 false 时 dispatch 仍返回 Boolean false；非法/不存在设备给可读 HubError。
  bTarget.handleControl = async () => false
  assert.equal(await hub.dispatch('android:B', { type: 'key', key: 'BACK' }), false)
  await assert.rejects(() => hub.dispatch('android:missing', { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 404)
  await assert.rejects(() => hub.dispatch(null, { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 404)
  await hub.disconnect({ deviceId: 'android:B' })
  await assert.rejects(() => hub.dispatch('android:B', { type: 'key', key: 'HOME' }), (error) => error instanceof HubError && error.status === 404)
  await hub.dispose()
})

test('activate:false 的无线会话自动恢复后仍不占用 activeId', async () => {
  const { hub, android } = setupHub({ canRecover: true })
  const serial = '192.168.50.10:5555'
  await hub.connect({ platform: 'android', serial, activate: false })
  assert.equal(hub.activeId, null)
  const first = android.targets[0]
  first.emit('error', new Error('无线连接中断'))
  assert.equal(hub.entries.get(`android:${serial}`).state, 'recovering')
  assert.equal(hub.activeId, null)
  await hub.recoverTick()
  assert.equal(android.targets.length, 2)
  const entry = hub.entries.get(`android:${serial}`)
  assert.equal(entry.state, 'running')
  assert.equal(hub.activeId, null)
  const second = android.targets[1]
  assert.equal(await hub.dispatch(entry.id, { type: 'key', key: 'HOME' }), true)
  assert.equal(second.messages.length, 1)
  assert.equal(hub.activeId, null)
  await hub.dispose()
})

// ---------- standalone 运行时与真实 stdio 入口 ----------

test('standaloneSettingsFromEnv 映射 ADB_PATH / EASYCAST_MCP_ALLOWED_PATHS / EASYCAST_MCP_OUTPUT_DIR，默认保持旧字段', async () => {
  const { standaloneSettingsFromEnv } = await import('../lib/mcp/runtime.js')
  const defaults = standaloneSettingsFromEnv({})
  assert.deepEqual(defaults, {
    adbPath: '',
    mode: 'auto',
    maxSize: 1280,
    maxFps: 60,
    videoBitRate: 8_000_000,
    audio: true,
    iosWirelessHost: '',
    screencapIntervalMs: 260,
    serverJar: '',
    mcpEnabled: true,
    mcpAllowedPaths: [],
    mcpOutputDir: ''
  })
  const custom = standaloneSettingsFromEnv({
    ADB_PATH: '  /opt/platform-tools/adb  ',
    EASYCAST_MCP_ALLOWED_PATHS: `${delimiter}  /allowed/one  ${delimiter}${delimiter}allowed/two${delimiter}`,
    EASYCAST_MCP_OUTPUT_DIR: '  /out/root  '
  })
  assert.equal(custom.adbPath, '/opt/platform-tools/adb')
  assert.deepEqual(custom.mcpAllowedPaths, ['/allowed/one', 'allowed/two'])
  assert.equal(custom.mcpOutputDir, '/out/root')
  assert.equal(custom.mcpEnabled, true)
  assert.equal(custom.mode, 'auto')
  assert.equal(custom.maxSize, 1280)
  // 非字符串环境值按缺失处理，不抛错。
  const odd = standaloneSettingsFromEnv({ ADB_PATH: 42, EASYCAST_MCP_ALLOWED_PATHS: ['/not-a-string'], EASYCAST_MCP_OUTPUT_DIR: null })
  assert.equal(odd.adbPath, '')
  assert.deepEqual(odd.mcpAllowedPaths, [])
  assert.equal(odd.mcpOutputDir, '')
  // 每次调用返回独立数组，调用方修改结果不污染后续 settings。
  custom.mcpAllowedPaths.push('/mutated')
  assert.deepEqual(standaloneSettingsFromEnv({ EASYCAST_MCP_ALLOWED_PATHS: '/only' }).mcpAllowedPaths, ['/only'])
})

test('runStdio 按 NDJSON 逐行处理：UTF-8、空行忽略、通知不回包、Content-Length 不当作分帧、EOF 恰好 dispose 一次', async () => {
  const { runStdio } = await import('../lib/mcp/stdio.js')
  const registry = createFakeRegistry()
  const service = createMcpService({ registry })
  let disposed = 0
  const runtime = {
    service,
    async dispose() {
      disposed += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const input = new PassThrough()
  const output = new PassThrough()
  const error = new PassThrough()
  const outChunks = []
  const errChunks = []
  output.on('data', (chunk) => outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
  error.on('data', (chunk) => errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
  const running = runStdio({ runtime, input, output, error })
  const write = (value) => input.write(typeof value === 'string' ? value : `${JSON.stringify(value)}\n`)
  write({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2024-11-05' } })
  write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  write('Content-Length: 42\r\n')
  write('')
  write('   ')
  write('{broken json}\n')
  write({
    jsonrpc: '2.0', id: 'call', method: 'tools/call',
    params: { name: 'easycast_tap', arguments: { x: 3, y: 4, note: '中文🙂' } }
  })
  write({ jsonrpc: '2.0', id: 'ping', method: 'ping' })
  write({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })
  write({ jsonrpc: '2.0', id: 'unknown', method: 'no/such' })
  input.end()
  await running
  assert.equal(disposed, 1)
  assert.equal(Buffer.concat(errChunks).toString('utf8'), '')
  const stdout = Buffer.concat(outChunks).toString('utf8')
  const lines = stdout.split('\n')
  assert.equal(lines.at(-1), '')
  const responses = lines.slice(0, -1).map((line) => JSON.parse(line))
  // init + Content-Length 头的 Parse error + 损坏行的 Parse error + call + ping + list + unknown = 7 行；无通知回包、无空行回包。
  assert.equal(responses.length, 7)
  assert.ok(responses.every((response) => response.jsonrpc === '2.0'))
  const byId = new Map(responses.filter((response) => response.id !== null).map((response) => [response.id, response]))
  assert.equal(byId.size, 5)
  assert.equal(byId.get('init').result.protocolVersion, '2024-11-05')
  assert.equal(byId.get('init').result.serverInfo.version, packageVersion)
  assert.deepEqual(byId.get('ping').result, {})
  assert.deepEqual(byId.get('list').result.tools, SAMPLE_TOOLS)
  assert.equal(byId.get('unknown').error.code, -32601)
  assert.equal(byId.get('call').result.isError, false)
  assert.deepEqual(byId.get('call').result.structuredContent.data, { echo: { x: 3, y: 4, note: '中文🙂' } })
  assert.deepEqual(registry.calls, [{ name: 'easycast_tap', args: { x: 3, y: 4, note: '中文🙂' } }])
  const parseErrors = responses.filter((response) => response.id === null)
  assert.equal(parseErrors.length, 2)
  for (const failed of parseErrors) assert.deepEqual(failed.error, { code: -32700, message: 'Parse error' })
  // 再次运行（空输入）也正常结束；dispose 失败只写 stderr，不污染 stdout。
  let secondDisposed = 0
  const secondOutput = new PassThrough()
  const secondError = new PassThrough()
  const secondOut = []
  const secondErr = []
  secondOutput.on('data', (chunk) => secondOut.push(String(chunk)))
  secondError.on('data', (chunk) => secondErr.push(String(chunk)))
  const emptyInput = new PassThrough()
  const second = (await import('../lib/mcp/stdio.js')).runStdio({
    runtime: { service, async dispose() { secondDisposed += 1; throw new Error('清理测试异常') } },
    input: emptyInput,
    output: secondOutput,
    error: secondError
  })
  emptyInput.end()
  await second
  assert.equal(secondDisposed, 1)
  assert.equal(secondOut.join(''), '')
  assert.match(secondErr.join(''), /清理测试异常/)
})

test('node lib/mcp/stdio.js 真实入口：stdout 纯 MCP JSON，tools/list 返回 18 个冻结工具，tools/call 透传真实注册表', { timeout: 40000 }, async () => {
  const script = fileURLToPath(new URL('../lib/mcp/stdio.js', import.meta.url))
  const child = spawn(process.execPath, [script], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // ADB_PATH 用存在的可执行文件占位：避免无 adb 的 CI 触发 platform-tools 下载；本测试不要求真机。
    env: { ...process.env, ADB_PATH: process.execPath, EASYCAST_MCP_ALLOWED_PATHS: '', EASYCAST_MCP_OUTPUT_DIR: '' }
  })
  const outChunks = []
  const errChunks = []
  child.stdout.on('data', (chunk) => outChunks.push(chunk))
  child.stderr.on('data', (chunk) => errChunks.push(chunk))
  child.stdin.on('error', () => {})
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill() }, 30000)
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const requests = [
    { jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-protocol-test', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'list-1', method: 'tools/list' },
    { jsonrpc: '2.0', id: 'list-2', method: 'tools/list' },
    { jsonrpc: '2.0', id: 'ping', method: 'ping' },
    { jsonrpc: '2.0', id: 'bad-tool', method: 'tools/call', params: { name: 'easycast_definitely_missing', arguments: {} } },
    { jsonrpc: '2.0', id: 'bad-args', method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 'not-a-number', y: null } } }
  ]
  child.stdin.end(`${requests.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8')
  const { code, signal } = await closed
  clearTimeout(timer)
  assert.equal(timedOut, false, `stdio 子进程超时；stderr=${Buffer.concat(errChunks).toString('utf8')}`)
  assert.equal(signal, null)
  assert.equal(code, 0, `stderr=${Buffer.concat(errChunks).toString('utf8')}`)
  const stdout = Buffer.concat(outChunks).toString('utf8')
  const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0)
  assert.equal(lines.length, 6, stdout)
  for (const line of lines) assert.ok(line.startsWith('{') && line.endsWith('}'), `非 MCP JSON 行：${line}`)
  const responses = lines.map((line) => JSON.parse(line))
  assert.ok(responses.every((response) => response.jsonrpc === '2.0'))
  const byId = new Map(responses.map((response) => [response.id, response]))
  assert.deepEqual([...byId.keys()].sort(), ['bad-args', 'bad-tool', 'init', 'list-1', 'list-2', 'ping'])
  assert.equal(byId.get('init').result.protocolVersion, '2025-06-18')
  assert.deepEqual(byId.get('init').result.serverInfo, { name: 'dsh-adb-easycast', version: packageVersion })
  assert.deepEqual(byId.get('ping').result, {})
  const listed = byId.get('list-1').result
  assert.deepEqual(Object.keys(listed), ['tools'])
  assert.deepEqual(byId.get('list-2').result, listed)
  const frozenNames = [
    'easycast_list_devices', 'easycast_select_device', 'easycast_get_device_state',
    'easycast_tap', 'easycast_long_press', 'easycast_swipe', 'easycast_input_text', 'easycast_press_key',
    'easycast_screenshot', 'easycast_record_screen', 'easycast_screen_on', 'easycast_screen_off', 'easycast_unlock',
    'easycast_install_app', 'easycast_uninstall_app', 'easycast_notification_panel', 'easycast_push_file', 'easycast_pull_file'
  ]
  assert.equal(listed.tools.length, 18)
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [...frozenNames].sort())
  for (const tool of listed.tools) {
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name', 'title'])
    assert.equal(typeof tool.title, 'string')
    assert.ok(tool.title.length > 0)
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 0)
    assert.equal(tool.inputSchema.type, 'object')
    assert.deepEqual(Object.keys(tool.inputSchema).sort().includes('type'), true)
  }
  assert.equal(byId.get('bad-tool').error.code, -32602)
  assert.equal(byId.get('bad-tool').error.message, 'Unknown tool: easycast_definitely_missing')
  const call = byId.get('bad-args')
  assert.equal(call.error, undefined)
  assert.equal(call.result.isError, true)
  assert.ok(Array.isArray(call.result.content) && call.result.content.length >= 1)
  assert.equal(call.result.content[0].type, 'text')
  const envelope = JSON.parse(call.result.content[0].text)
  assert.deepEqual(call.result.structuredContent, envelope)
  assert.equal(envelope.ok, false)
  assert.equal(envelope.tool, 'easycast_tap')
  assert.equal(typeof envelope.error.code, 'string')
  assert.notEqual(envelope.error.code, 'INTERNAL_ERROR')
  assert.equal(typeof envelope.error.message, 'string')
  assert.equal(typeof envelope.error.retryable, 'boolean')
})

// ---------- 宿主 lib/index.js apply 集成（vm 隔离加载，与旧测试同一方式） ----------

test('宿主 apply 独立注册 POST /dsh-adb-easycast/mcp：默认/显式 mcpEnabled、Config 与 settings 兼容、复用同一实例并可 dispose', async () => {
  const { createHostMcpRoute } = await import('../lib/mcp/host.js')
  const coreHttp = await import('../lib/core/http.js')
  const coreHub = await import('../lib/core/session-hub.js')
  const indexUrl = new URL('../lib/index.js', import.meta.url)
  const source = readFileSync(indexUrl, 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^import .*\n/gm, '')
    .replace(/^export /gm, '')
    .replaceAll('import.meta.url', 'entry')

  const frozenNames = [
    'easycast_list_devices', 'easycast_select_device', 'easycast_get_device_state',
    'easycast_tap', 'easycast_long_press', 'easycast_swipe', 'easycast_input_text', 'easycast_press_key',
    'easycast_screenshot', 'easycast_record_screen', 'easycast_screen_on', 'easycast_screen_off', 'easycast_unlock',
    'easycast_install_app', 'easycast_uninstall_app', 'easycast_notification_panel', 'easycast_push_file', 'easycast_pull_file'
  ]
  const canonicalPaths = [
    '/dsh-adb-easycast/api/status', '/dsh-adb-easycast/api/connect', '/dsh-adb-easycast/api/disconnect',
    '/dsh-adb-easycast/api/activate', '/dsh-adb-easycast/api/select', '/dsh-adb-easycast/api/control',
    '/dsh-adb-easycast/api/adb/connect', '/dsh-adb-easycast/api/adb/tcpip', '/dsh-adb-easycast/api/adb/pair',
    '/dsh-adb-easycast/api/adb/disconnect', '/dsh-adb-easycast/api/stream',
    '/dsh-adb-easycast/audio-worklet.js', '/dsh-adb-easycast/engine-worker.js'
  ]
  const legacyPaths = [
    '/dsh-phone-mirror/api/status', '/dsh-phone-mirror/api/connect', '/dsh-phone-mirror/api/disconnect',
    '/dsh-phone-mirror/api/activate', '/dsh-phone-mirror/api/select', '/dsh-phone-mirror/api/control',
    '/dsh-phone-mirror/api/adb/connect', '/dsh-phone-mirror/api/adb/tcpip', '/dsh-phone-mirror/api/adb/pair',
    '/dsh-phone-mirror/api/adb/disconnect', '/dsh-phone-mirror/api/stream',
    '/dsh-phone-mirror/audio-worklet.js', '/dsh-phone-mirror/engine-worker.js'
  ]

  function runHost(config) {
    let configShape = null
    function schema(kind, extra = {}) {
      const node = { kind, ...extra }
      for (const method of ['step', 'min', 'max']) node[method] = () => node
      node.default = (value) => { node.defaultValue = value; return node }
      return node
    }
    const z = {
      string: () => schema('string'),
      number: () => schema('number'),
      boolean: () => schema('boolean'),
      const: (value) => schema('const', { value }),
      union: (...options) => schema('union', { options }),
      array: (inner) => schema('array', { inner }),
      object: (shape) => { configShape = shape; return schema('object', { shape }) }
    }
    const registered = new Map()
    const disposed = []
    let cleanup = null
    let getSettingsFromAndroid = null
    const warnings = []
    const providerCalls = { android: 0, ios: 0 }
    const fakeProcess = { env: {}, argv: [], platform: process.platform }
    const context = {
      ...coreHttp,
      ...coreHub,
      createHostMcpRoute,
      entry: indexUrl,
      URL,
      readFileSync,
      existsSync,
      join,
      process: fakeProcess,
      isIPv4,
      z,
      createAndroidProvider: ({ getSettings }) => {
        providerCalls.android += 1
        getSettingsFromAndroid = getSettings
        return { binary: 'adb-stub', status: async () => ({ ok: true, version: 'stub', devices: [] }) }
      },
      createIosProvider: () => {
        providerCalls.ios += 1
        return { status: async () => ({ ok: true, devices: [] }) }
      },
      queryUsbmuxDevices: async () => ({ ok: true, devices: [] }),
      clearInterval() {},
      setInterval() { return 1 }
    }
    const loaded = runInNewContext(`${source}\n({ apply, Config })`, context)
    const ctx = {
      logger: { info() {}, warn: (message) => warnings.push(String(message)) },
      effect: (callback) => { cleanup = callback() },
      webServer: {
        register: ({ kind, path, handler }) => {
          if (registered.has(path)) throw new Error(`duplicate exact route: ${path}`)
          registered.set(path, { kind, handler })
          return () => { disposed.push(path); registered.delete(path) }
        }
      }
    }
    loaded.apply(ctx, config)
    return {
      loaded,
      configShape: () => configShape,
      registered,
      disposed,
      warnings,
      providerCalls,
      getSettings: getSettingsFromAndroid,
      cleanup: () => cleanup?.()
    }
  }

  // 场景一：默认配置（mcpEnabled 默认 true），旧字段默认值完全保留。
  const enabled = runHost({})
  assert.deepEqual(enabled.warnings, [])
  const shape = enabled.configShape()
  assert.deepEqual(Object.keys(shape), [
    'adbPath', 'mode', 'maxSize', 'maxFps', 'videoBitRate', 'audio', 'iosWirelessHost',
    'screencapIntervalMs', 'serverJar', 'mcpEnabled', 'mcpAllowedPaths', 'mcpOutputDir'
  ])
  assert.equal(shape.adbPath.kind, 'string'); assert.equal(shape.adbPath.defaultValue, '')
  assert.equal(shape.mode.kind, 'union'); assert.equal(shape.mode.defaultValue, 'auto')
  assert.equal(shape.maxSize.defaultValue, 1280)
  assert.equal(shape.maxFps.defaultValue, 60)
  assert.equal(shape.videoBitRate.defaultValue, 8_000_000)
  assert.equal(shape.audio.kind, 'boolean'); assert.equal(shape.audio.defaultValue, true)
  assert.equal(shape.iosWirelessHost.defaultValue, '')
  assert.equal(shape.screencapIntervalMs.defaultValue, 260)
  assert.equal(shape.serverJar.defaultValue, '')
  assert.equal(shape.mcpEnabled.kind, 'boolean'); assert.equal(shape.mcpEnabled.defaultValue, true)
  assert.equal(shape.mcpAllowedPaths.kind, 'array'); assert.equal(shape.mcpAllowedPaths.inner.kind, 'string')
  assert.deepEqual([...shape.mcpAllowedPaths.defaultValue], [])
  assert.equal(shape.mcpOutputDir.kind, 'string'); assert.equal(shape.mcpOutputDir.defaultValue, '')
  const settings = enabled.getSettings()
  assert.equal(settings.adbPath, '')
  assert.equal(settings.mode, 'auto')
  assert.equal(settings.maxSize, 1280)
  assert.equal(settings.maxFps, 60)
  assert.equal(settings.videoBitRate, 8_000_000)
  assert.equal(settings.audio, true)
  assert.equal(settings.screencapIntervalMs, 260)
  assert.equal(settings.serverJar, '')
  assert.equal(settings.iosWirelessHost, '')
  assert.equal(settings.mcpEnabled, true)
  assert.deepEqual([...settings.mcpAllowedPaths], [])
  assert.equal(settings.mcpOutputDir, '')
  // 只创建 apply 原有的各一个 provider，MCP 不重复建 provider/hub。
  assert.deepEqual(enabled.providerCalls, { android: 1, ios: 1 })
  for (const path of canonicalPaths) assert.ok(enabled.registered.has(path), `缺少旧规范路由 ${path}`)
  for (const path of legacyPaths) assert.ok(enabled.registered.has(path), `缺少旧兼容路由 ${path}`)
  assert.equal(enabled.registered.size, canonicalPaths.length * 2 + 1)
  assert.equal(enabled.registered.has('/dsh-adb-easycast/api/mcp'), false)
  assert.equal(enabled.registered.has('/dsh-phone-mirror/mcp'), false)
  const mcp = enabled.registered.get(MCP_HOST_PATH)
  assert.ok(mcp, '默认设置应注册 MCP 路由')
  assert.equal(mcp.kind, 'exact')
  assert.equal(mcp.path, undefined)
  assert.equal(typeof mcp.handler, 'function')
  // 经真实 HTTP handler → 共用 createMcpService → 真实工具注册表。
  const postMcp = (body) => invokeHttp(mcp.handler, {
    headers: { 'content-type': 'application/json', origin: 'http://localhost' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
  let res = await postMcp({ jsonrpc: '2.0', id: 'host-init', method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().result.protocolVersion, '2025-03-26')
  res = await postMcp({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(res.statusCode, 202)
  assert.equal(res.body(), '')
  res = await postMcp({ jsonrpc: '2.0', id: 'host-list', method: 'tools/list' })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json().result.tools.map((tool) => tool.name).sort(), [...frozenNames].sort())
  res = await postMcp({ jsonrpc: '2.0', id: 'host-ping', method: 'ping' })
  assert.deepEqual(res.json().result, {})
  res = await postMcp({ jsonrpc: '2.0', id: 'host-bad', method: 'tools/call', params: { name: 'easycast_nope', arguments: {} } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().error.code, -32602)
  // 真实工具业务/校验错误仍是 HTTP 200 + CallToolResult.isError=true（非 JSON-RPC error，也非传输兜底）。
  res = await postMcp({ jsonrpc: '2.0', id: 'host-call', method: 'tools/call', params: { name: 'easycast_tap', arguments: { x: 'bad', y: null } } })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().error, undefined)
  assert.equal(res.json().result.isError, true)
  const hostEnvelope = JSON.parse(res.json().result.content[0].text)
  assert.deepEqual(res.json().result.structuredContent, hostEnvelope)
  assert.equal(hostEnvelope.ok, false)
  assert.notEqual(hostEnvelope.error.code, 'INTERNAL_ERROR')
  // 同一真实 handler 的 HTTP 安全策略生效。
  res = await invokeHttp(mcp.handler, {
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  })
  assert.equal(res.statusCode, 403)
  res = await invokeHttp(mcp.handler, {
    method: 'GET', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  })
  assert.equal(res.statusCode, 405)
  // 卸载时 MCP 路由先被单独 dispose，随后旧路由释放。
  enabled.cleanup()
  await flush()
  assert.equal(enabled.disposed[0], MCP_HOST_PATH)
  assert.equal(enabled.disposed.filter((path) => path === MCP_HOST_PATH).length, 1)
  assert.equal(enabled.registered.size, 0)
  assert.deepEqual(enabled.disposed.slice(1).sort(), [...canonicalPaths, ...legacyPaths].sort())

  // 场景二：mcpEnabled:false 不注册 MCP 路由，旧路由与 settings 照常工作；可选配置透传给工具层。
  const disabled = runHost({ mcpEnabled: false, mcpAllowedPaths: ['/allowed/root'], mcpOutputDir: '/output/root', mode: 'screencap' })
  assert.deepEqual(disabled.warnings, [])
  assert.deepEqual(disabled.providerCalls, { android: 1, ios: 1 })
  assert.equal(disabled.registered.has(MCP_HOST_PATH), false)
  for (const path of canonicalPaths) assert.ok(disabled.registered.has(path), `禁用 MCP 后缺少旧规范路由 ${path}`)
  for (const path of legacyPaths) assert.ok(disabled.registered.has(path), `禁用 MCP 后缺少旧兼容路由 ${path}`)
  assert.equal(disabled.registered.size, canonicalPaths.length * 2)
  const disabledSettings = disabled.getSettings()
  assert.equal(disabledSettings.mcpEnabled, false)
  assert.deepEqual(disabledSettings.mcpAllowedPaths, ['/allowed/root'])
  assert.equal(disabledSettings.mcpOutputDir, '/output/root')
  assert.equal(disabledSettings.mode, 'screencap')
  disabled.cleanup()
  await flush()
  assert.equal(disabled.disposed.includes(MCP_HOST_PATH), false)
  assert.equal(disabled.registered.size, 0)

  // 场景三：设置字段来自 schemastery 的 .get()（与宿主真实配置对象一致）。
  const getterConfig = {
    mcpEnabled: { get: () => false },
    mcpAllowedPaths: { get: () => ['/from-schema-a', '/from-schema-b'] },
    mcpOutputDir: { get: () => '/from-schema-out' }
  }
  const fromSchema = runHost(getterConfig)
  assert.equal(fromSchema.registered.has(MCP_HOST_PATH), false)
  const schemaSettings = fromSchema.getSettings()
  assert.equal(schemaSettings.mcpEnabled, false)
  assert.deepEqual(schemaSettings.mcpAllowedPaths, ['/from-schema-a', '/from-schema-b'])
  assert.equal(schemaSettings.mcpOutputDir, '/from-schema-out')
  fromSchema.cleanup()
  await flush()
})
