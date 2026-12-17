// MCP 设备工具的结构化错误与通用小工具：零外部依赖，provider 适配与工具注册表共用。
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

const RETRYABLE = new Set(['DEVICE_OFFLINE', 'ADB_UNAVAILABLE', 'SESSION_ERROR', 'TIMEOUT'])

/** 工具层错误：code 只能是冻结的错误码之一；details 中原始输出必须已经截断。 */
export class ToolError extends Error {
  constructor(code, message, { details, retryable } = {}) {
    super(message)
    this.name = 'ToolError'
    this.code = code
    if (details !== undefined) this.details = details
    this.retryable = typeof retryable === 'boolean' ? retryable : RETRYABLE.has(code)
  }
}

/** 把原始输出截断到最多 limit 个字符（默认 2000，包含截断标记）。 */
export function clipText(value, limit = 2000) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  if (limit <= 1) return chars.slice(0, Math.max(0, limit)).join('')
  return `${chars.slice(0, limit - 1).join('')}…`
}

export function combinedOutput(stdout, stderr) {
  return `${stdout ?? ''}${stderr ?? ''}`
}

/** adb 结果里的原始输出详情，所有字符串都 ≤2000 字符。 */
export function adbOutputDetails(result, extra = {}) {
  const stdout = clipText(result?.stdout ?? '')
  const stderr = clipText(result?.stderr ?? '')
  const output = clipText(combinedOutput(result?.stdout, result?.stderr).trim())
  return {
    exitCode: typeof result?.code === 'number' ? result.code : 1,
    stdout,
    stderr,
    output,
    ...extra
  }
}

/** 计算本地普通文件的 SHA-256 与大小（流式读取，避免把大文件整块载入内存）。 */
export async function hashFile(path) {
  const hash = createHash('sha256')
  let bytes = 0
  const stream = createReadStream(path)
  try {
    for await (const chunk of stream) {
      bytes += chunk.length
      hash.update(chunk)
    }
  } finally {
    stream.destroy()
  }
  return { bytes, sha256: hash.digest('hex') }
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
