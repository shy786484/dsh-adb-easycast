// 原画挡位回归：原生分辨率哨兵、原画码率下限、其他挡位保持原码率、客户端选项存在。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { ORIGINAL_VIDEO_BIT_RATE, resolveAndroidVideoProfile } from '../lib/providers/android/index.js'

test('原画挡位使用 maxSize=0（不缩放）与至少 20 Mbps 码率', () => {
  assert.equal(ORIGINAL_VIDEO_BIT_RATE, 20_000_000)
  assert.deepEqual(
    resolveAndroidVideoProfile({ maxSize: 1280, videoBitRate: 8_000_000 }, 0),
    { maxSize: 0, videoBitRate: 20_000_000 }
  )
  // 用户配置了更高码率时保留更高值，不把原画降级。
  assert.deepEqual(
    resolveAndroidVideoProfile({ maxSize: 1280, videoBitRate: 30_000_000 }, 0),
    { maxSize: 0, videoBitRate: 30_000_000 }
  )
})

test('流畅/标准/高清挡位保持原有 maxSize 与配置码率不变', () => {
  const cfg = { maxSize: 1280, videoBitRate: 8_000_000 }
  for (const size of [720, 1080, 1600]) {
    assert.deepEqual(resolveAndroidVideoProfile(cfg, size), { maxSize: size, videoBitRate: 8_000_000 })
  }
  assert.deepEqual(resolveAndroidVideoProfile(cfg, undefined), { maxSize: 1280, videoBitRate: 8_000_000 })
})

test('客户端画质下拉包含原画选项且值为 0', () => {
  const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(client, /h\('option', \{ key: '0', value: '0' \}, '原画'\)/)
  assert.match(client, /h\('option', \{ key: '720', value: '720' \}, '流畅'\)/)
  assert.match(client, /h\('option', \{ key: '1080', value: '1080' \}, '标准'\)/)
  assert.match(client, /h\('option', \{ key: '1600', value: '1600' \}, '高清'\)/)
})
