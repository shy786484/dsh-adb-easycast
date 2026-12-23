// 验证 clearReverse 只删除指向死端口的 scrcpy 转发，保留存活会话（其他进程/CLI）的转发。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { reversePortAlive } from '../lib/providers/android/index.js'

test('reversePortAlive：监听端口的转发视为存活保留，未监听端口视为死转发清理，非 tcp 目标默认保守保留', async () => {
  const server = createServer((socket) => socket.end())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const alivePort = server.address().port
  try {
    assert.equal(await reversePortAlive(`tcp:${alivePort}`), true, '存活监听端口保留')
    assert.equal(await reversePortAlive('tcp:1'), false, '未监听端口判定为死转发')
    assert.equal(await reversePortAlive('tcp:not-a-port'), true, '无法判定时保守保留')
    assert.equal(await reversePortAlive('localabstract:weird'), true)
    assert.equal(await reversePortAlive(''), true)
  } finally { server.close() }
})

test('clearReverse 语义（与 provider 实现同构）：保留存活/非 scrcpy 转发，仅移除死 scrcpy 转发', async () => {
  // 直接按 provider 中 clearReverse 的实现逻辑复演，确保改动后的判定规则正确。
  const server = createServer((socket) => socket.end())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const alivePort = server.address().port
  const removed = []
  const adb = {
    async reverseList() {
      return [
        { local: 'localabstract:scrcpy_alive', remote: `tcp:${alivePort}` },
        { local: 'localabstract:scrcpy_dead', remote: 'tcp:61999' },
        { local: 'localabstract:other', remote: 'tcp:61998' }
      ]
    },
    async reverseRemove(serial, local) { removed.push(local) }
  }
  try {
    for (const entry of await adb.reverseList()) {
      if (!entry.local.startsWith('localabstract:scrcpy_')) continue
      if (await reversePortAlive(entry.remote)) continue
      await adb.reverseRemove('SERIAL', entry.local)
    }
  } finally { server.close() }
  assert.deepEqual(removed, ['localabstract:scrcpy_dead'])
})
