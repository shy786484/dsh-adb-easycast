// 把 skills/ 目录下的 SKILL.md 注册为 DSH skill provider，让模型在匹配“操作手机”时自动加载。
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const PROVIDER_NAME = 'dsh-adb-easycast'
const SOURCE = 'custom'
const PACKAGED_SKILL_RANK = 550
const SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills')

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  if (end === -1) return null
  const block = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\n+/, '')
  const metadata = {}
  for (const line of block.split('\n')) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim())
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    metadata[match[1]] = value
  }
  return { metadata, body }
}

async function parseSkillFile(skillFile, signal) {
  let text
  try { text = await readFile(skillFile, 'utf8') } catch { return undefined }
  if (signal?.aborted) return undefined
  const parsed = parseFrontmatter(text)
  if (parsed === null) return undefined
  return {
    name: parsed.metadata.name ?? '',
    description: parsed.metadata.description ?? '',
    whenToUse: parsed.metadata.whenToUse,
    metadata: parsed.metadata,
    content: parsed.body
  }
}

async function discoverCandidates(skillsRoot, signal) {
  let entries
  try { entries = await readdir(skillsRoot, { withFileTypes: true }) } catch { return [] }
  const candidates = []
  for (const entry of entries) {
    if (signal?.aborted) break
    if (!entry.isDirectory()) continue
    const skillDir = join(skillsRoot, entry.name)
    const skillFile = join(skillDir, 'SKILL.md')
    const parsed = await parseSkillFile(skillFile, signal)
    if (parsed === undefined) continue
    candidates.push({
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      invocation: { modelInvocable: true, userInvocable: true },
      source: SOURCE,
      provider: PROVIDER_NAME,
      rank: PACKAGED_SKILL_RANK,
      locator: skillDir,
      path: skillFile,
      ...(Object.keys(parsed.metadata).length > 0 ? { metadata: parsed.metadata } : {})
    })
  }
  return candidates
}

/** 注册 skill provider；返回 disposer。 */
export function registerSkillProvider(skills, { warn = () => {} } = {}) {
  if (!skills || typeof skills.registerProvider !== 'function') {
    warn('当前宿主没有可用的 skills 服务；未注册手机操作 skill')
    return () => {}
  }
  return skills.registerProvider(() => ({
    name: PROVIDER_NAME,
    async list(options) { return discoverCandidates(SKILLS_ROOT, options?.signal) },
    async get(candidate, options) {
      const parsed = await parseSkillFile(candidate.path, options?.signal)
      if (parsed === undefined) return undefined
      return {
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
        invocation: { modelInvocable: true, userInvocable: true },
        source: SOURCE,
        provider: PROVIDER_NAME,
        resourceBase: { kind: 'directory', path: candidate.locator },
        path: candidate.path,
        ...(Object.keys(parsed.metadata).length > 0 ? { metadata: parsed.metadata } : {}),
        content: parsed.content
      }
    }
  }))
}

/** 在宿主上下文中安装 skill provider；优先使用 Cordis 可选注入等待 skills 服务就绪。 */
export function installSkillProvider(ctx, { warn = () => {} } = {}) {
  const attach = (target) => {
    if (typeof target?.effect === 'function') {
      target.effect(() => registerSkillProvider(target.skills, { warn }), 'dsh-adb-easycast: skill provider')
    } else {
      registerSkillProvider(target?.skills, { warn })
    }
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['skills'], (inner) => attach(inner))
    return
  }
  if (ctx?.skills) {
    attach(ctx)
    return
  }
  warn('当前宿主不支持 skills 注入；未注册手机操作 skill')
}
