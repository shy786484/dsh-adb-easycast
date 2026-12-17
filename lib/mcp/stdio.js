#!/usr/bin/env node
// easycast-mcp：MCP stdio 入口。stdin/stdout 使用 NDJSON（每行一条 JSON-RPC，UTF-8）。
// stdout 只写 MCP 响应；日志与告警一律写 stderr。EOF 或终止信号时释放全部设备会话。
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { createInterface } from 'node:readline'
import { createStandaloneRuntime } from './runtime.js'

function safeWrite(stream, text) {
  try {
    stream.write(text)
    return true
  } catch {
    return false
  }
}

function writeDiagnostic(error, message) {
  safeWrite(error, `[easycast-mcp] ${message}\n`)
}

/**
 * 运行 stdio 协议循环。可注入 runtime/流用于测试；正常 EOF、输入流错误与信号最终都会 dispose 运行时。
 */
export async function runStdio({
  runtime,
  input = process.stdin,
  output = process.stdout,
  error = process.stderr
} = {}) {
  if (!runtime || typeof runtime.service?.handleRaw !== 'function') {
    throw new TypeError('runStdio 需要带 service.handleRaw 的运行时')
  }
  const service = runtime.service
  let outputBroken = false
  const onOutputError = () => { outputBroken = true }
  if (typeof output.on === 'function') output.on('error', onOutputError)

  let cleaning = null
  const cleanup = () => {
    if (!cleaning) {
      cleaning = (async () => {
        try {
          await runtime.dispose?.()
        } catch (failure) {
          writeDiagnostic(error, `清理会话失败：${failure instanceof Error ? failure.message : String(failure)}`)
        }
      })()
    }
    return cleaning
  }

  const pending = new Set()
  const handleLine = (rawLine) => {
    const line = typeof rawLine === 'string' ? rawLine : String(rawLine)
    if (line.trim().length === 0) return null
    const task = (async () => {
      let response
      try {
        response = await service.handleRaw(line)
      } catch (failure) {
        writeDiagnostic(error, `协议处理异常：${failure instanceof Error ? failure.message : String(failure)}`)
        response = { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }
      }
      if (response === undefined || response === null || outputBroken) return
      let serialized
      try {
        serialized = JSON.stringify(response)
      } catch (failure) {
        writeDiagnostic(error, `序列化响应失败：${failure instanceof Error ? failure.message : String(failure)}`)
        const id = response && (response.id === null || typeof response.id === 'string' || typeof response.id === 'number') ? response.id : null
        serialized = JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } })
      }
      if (typeof serialized !== 'string') return
      if (!safeWrite(output, `${serialized}\n`)) outputBroken = true
    })()
    pending.add(task)
    task.then(() => pending.delete(task), () => pending.delete(task))
    return task
  }

  const reader = createInterface({ input, crlfDelay: Infinity })
  try {
    // createInterface 逐行切分 UTF-8；Content-Length 之类分帧头会被当作普通行而得到 Parse error。
    for await (const line of reader) handleLine(line)
  } finally {
    try { reader.close() } catch {}
    await Promise.allSettled([...pending])
    await cleanup()
  }
}

function redirectConsoleTo(error) {
  const write = (...args) => { safeWrite(error, `${format(...args)}\n`) }
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) console[method] = write
}

async function main() {
  const error = process.stderr
  // 在任何 provider/工具代码运行前接管控制台输出，保证 stdout 不被日志污染。
  redirectConsoleTo(error)
  const runtime = createStandaloneRuntime()
  const stop = () => {
    try { process.stdin.destroy() } catch {}
    runtime.dispose().catch((failure) => {
      writeDiagnostic(error, `清理会话失败：${failure instanceof Error ? failure.message : String(failure)}`)
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await runStdio({ runtime, input: process.stdin, output: process.stdout, error })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

function isEntryPoint() {
  const argv1 = process.argv[1]
  if (typeof argv1 !== 'string' || argv1.length === 0) return false
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  main().catch((failure) => {
    try { process.stderr.write(`[easycast-mcp] 启动失败：${failure instanceof Error ? failure.stack || failure.message : String(failure)}\n`) } catch {}
    process.exitCode = 1
  })
}
