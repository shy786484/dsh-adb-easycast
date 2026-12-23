// 手机操作 CLI：把动作注册表暴露为 `easycast <action> [--flag value]`，输出 JSON 供模型读取。
import { createPhoneRuntime } from './runtime.js'

const toCamel = (name) => name.replace(/-([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase())

function coerce(value, spec) {
  if (!spec || typeof spec !== 'object') return value
  if (spec.type === 'integer' || spec.type === 'number') {
    const number = Number(value)
    return Number.isFinite(number) ? number : value
  }
  if (spec.type === 'boolean') {
    if (value === 'true' || value === '1') return true
    if (value === 'false' || value === '0') return false
  }
  return value
}

/** 解析 CLI 参数：动作名 + --key value / --key=value / --json '{...}'。 */
export function parseCliArgs(argv, actions = []) {
  const args = [...argv]
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') return { help: true }
  if (args[0] === '--list-actions') return { listActions: true }
  const action = args.shift()
  const def = actions.find((item) => item.name === action)
  if (!def) return { error: `未知动作：${action}` }
  if (args.includes('--help') || args.includes('-h')) return { action, help: true, def }
  const schema = def.inputSchema ?? {}
  const properties = schema.properties ?? {}
  const parsed = {}
  while (args.length > 0) {
    const token = args.shift()
    if (token === '--json') {
      const raw = args.shift()
      if (raw === undefined) return { error: '--json 需要一个 JSON 对象参数' }
      let value
      try { value = JSON.parse(raw) } catch { return { error: '--json 参数不是合法 JSON' } }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: '--json 参数必须是 JSON 对象' }
      Object.assign(parsed, value)
      continue
    }
    if (!token.startsWith('--')) return { error: `无法识别的参数：${token}` }
    const eq = token.indexOf('=')
    const rawKey = eq >= 0 ? token.slice(2, eq) : token.slice(2)
    const key = toCamel(rawKey)
    let value
    if (eq >= 0) value = token.slice(eq + 1)
    else {
      value = args.shift()
      if (value === undefined) return { error: `参数 --${rawKey} 缺少值` }
    }
    parsed[key] = coerce(value, properties[key])
  }
  return { action, args: parsed, def }
}

export function formatHelp(actions = []) {
  const lines = [
    '用法：easycast <action> [--key value ...] 或 easycast <action> --json \'{"key":"value"}\'',
    '所有动作输出单行 JSON：成功 {ok:true,action,device?,data,warnings?}；失败 {ok:false,action,error:{code,message,details?,retryable}}。',
    '',
    '可用动作：'
  ]
  for (const action of actions) lines.push(`  ${action.name.padEnd(20)} ${action.title ?? ''}`)
  lines.push('', '示例：easycast list-devices', '      easycast get-device-state --device android:2211133C', '      easycast tap --x 540 --y 1200')
  return lines.join('\n')
}

function formatActionHelp(def) {
  const lines = [`动作：${def.name} — ${def.title ?? ''}`, def.description ?? '', '', '参数：']
  const properties = def.inputSchema?.properties ?? {}
  const required = new Set(def.inputSchema?.required ?? [])
  if (Object.keys(properties).length === 0) lines.push('  （无）')
  for (const [key, spec] of Object.entries(properties)) {
    const flag = key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`)
    const type = spec.type ?? 'any'
    const range = spec.minimum !== undefined || spec.maximum !== undefined ? ` ${spec.minimum ?? ''}..${spec.maximum ?? ''}` : ''
    const defValue = spec.default !== undefined ? ` 默认 ${spec.default}` : ''
    lines.push(`  --${flag} <${type}${range}>${required.has(key) ? ' 必填' : ''}${defValue}  ${spec.description ?? ''}`)
  }
  return lines.join('\n')
}

export async function runCli(argv, {
  runtimeFactory = createPhoneRuntime,
  stdout = process.stdout,
  stderr = process.stderr
} = {}) {
  const write = (stream, text) => { try { stream.write(text) } catch {} }
  // 先构造一个轻量动作目录用于解析；真实运行时在动作确定后创建。
  const probe = runtimeFactory({ env: process.env, warn: () => {}, log: () => {} })
  let runtime = probe
  try {
    const parsed = parseCliArgs(argv, probe.actions.actions)
    if (parsed.help && !parsed.def) { write(stdout, `${formatHelp(probe.actions.actions)}\n`); return 0 }
    if (parsed.help && parsed.def) { write(stdout, `${formatActionHelp(parsed.def)}\n`); return 0 }
    if (parsed.listActions) { write(stdout, `${JSON.stringify(probe.actions.actions)}\n`); return 0 }
    if (parsed.error) {
      write(stderr, `${parsed.error}\n`);
      write(stdout, `${JSON.stringify({ ok: false, action: null, error: { code: 'INVALID_PARAMS', message: parsed.error, retryable: false } })}\n`)
      return 1
    }
    const result = await runtime.actions.call(parsed.action, parsed.args)
    write(stdout, `${JSON.stringify(result)}\n`)
    return result.ok ? 0 : 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    write(stderr, `easycast 执行失败：${message}\n`)
    write(stdout, `${JSON.stringify({ ok: false, action: null, error: { code: 'INTERNAL_ERROR', message, retryable: false } })}\n`)
    return 1
  } finally {
    await runtime.dispose().catch(() => {})
  }
}
