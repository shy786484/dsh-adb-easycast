// 安卓投屏裁切回归：关键帧内容偏黑时不得按内容裁剪；画布 backing 取整不得小于绘制尺寸。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { frame, KIND, metaPayload, VIDEO_FLAGS, videoPayload } from '../lib/core/frames.js'

const source = readFileSync(new URL('../lib/engine.js', import.meta.url), 'utf8')

function createHarness({ viewport = { width: 0, height: 0, dpr: 1 }, frameWidth = 1080, frameHeight = 2400, probeData } = {}) {
  const draws = []
  const transforms = []
  const messages = []
  const intervals = []
  let streamController = null
  let probeFrame = null
  const canvas = {
    width: 300,
    height: 150,
    getContext: () => ({
      fillRect() {},
      clearRect() {},
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      setTransform(...args) { transforms.push(args) },
      drawImage(...args) { draws.push(args) }
    })
  }
  const probeCtx = {
    clearRect() {},
    drawImage(frame) { probeFrame = frame },
    getImageData() { return { data: probeData ?? new Uint8ClampedArray(32 * 72 * 4) } }
  }
  const createEngine = runInNewContext(`${source}\ncreateMirrorEngine`, {
    self: { atob },
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    setInterval(fn, ms) {
      const id = intervals.length + 1
      intervals.push({ id, fn, ms })
      return id
    },
    clearInterval(id) {
      const index = intervals.findIndex((item) => item.id === id)
      if (index >= 0) intervals.splice(index, 1)
    },
    requestAnimationFrame() { return 1 },
    cancelAnimationFrame() {},
    fetch: async (url, options) => {
      const target = String(url)
      if (options?.method === 'POST') return new Response(new Uint8Array())
      if (target.endsWith('/video')) {
        return new Response(new ReadableStream({ start(controller) { streamController = controller } }))
      }
      return new Response(new Uint8Array())
    },
    OffscreenCanvas: class {
      constructor(width, height) { Object.assign(this, { width, height }) }
      getContext() { return probeCtx }
    },
    EncodedVideoChunk: class { constructor(data) { Object.assign(this, data) } },
    VideoDecoder: class {
      constructor({ output }) { this.output = output; this.state = 'unconfigured'; this.decodeQueueSize = 0 }
      configure() { this.state = 'configured' }
      decode() {
        this.output({ displayWidth: frameWidth, displayHeight: frameHeight, closed: 0, close() { this.closed += 1 } })
      }
      close() { this.state = 'closed' }
    }
  })
  const engine = createEngine({ canvas, post: (message) => messages.push(message) })
  engine.handle({ type: 'viewport', ...viewport })
  engine.handle({ type: 'open', streamUrl: '/video', controlUrl: '/control' })
  return {
    engine,
    canvas,
    draws,
    transforms,
    messages,
    intervals,
    get probeFrame() { return probeFrame },
    async ready() {
      for (let i = 0; i < 40 && !streamController; i += 1) await new Promise((resolve) => setImmediate(resolve))
      assert.ok(streamController, 'host stream should be opened')
    },
    enqueue(chunk) { streamController.enqueue(chunk) },
    present() {
      const timer = intervals.find((item) => item.ms === 16)
      assert.ok(timer, 'presenter timer should be registered')
      timer.fn()
    }
  }
}

function darkProbeData() {
  // 32x72 采样中只有左上 16x36 区域非黑：模拟深色/黑底画面，而非编码黑边。
  const data = new Uint8ClampedArray(32 * 72 * 4)
  for (let y = 0; y < 36; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const i = (y * 32 + x) * 4
      data[i] = 255; data[i + 1] = 255; data[i + 2] = 255; data[i + 3] = 255
    }
  }
  return data
}

async function feedKeyframe(harness) {
  await harness.ready()
  harness.enqueue(frame(KIND.META, metaPayload({
    type: 'meta', platform: 'android', screen: { width: 1080, height: 2400 },
    videoCodec: 'avc1.42e01e', videoDescription: 'AA=='
  })))
  harness.enqueue(frame(KIND.VIDEO, videoPayload(VIDEO_FLAGS.KEY | VIDEO_FLAGS.RESET, 1, Buffer.of(1))))
  for (let i = 0; i < 20 && harness.intervals.every((item) => item.ms !== 16); i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  harness.present()
}

test('安卓关键帧内容偏黑时仍绘制完整帧，不按内容误裁', async () => {
  const harness = createHarness({ probeData: darkProbeData() })
  try {
    await feedKeyframe(harness)
    assert.equal(harness.draws.length, 1)
    const args = harness.draws[0]
    assert.equal(args.length, 5, '应使用完整帧绘制，而不是 9 参数裁剪绘制')
    assert.equal(args[1], 0)
    assert.equal(args[2], 0)
    assert.equal(args[3], 1080)
    assert.equal(args[4], 2400)
    assert.ok(harness.canvas.width >= 1080, `画布宽度 ${harness.canvas.width} 不应小于完整帧宽度`)
    assert.ok(harness.canvas.height >= 2400, `画布高度 ${harness.canvas.height} 不应小于完整帧高度`)
  } finally {
    harness.engine.handle({ type: 'close' })
  }
})

test('画布 backing 量化后按实际比例绘制，缩放后不裁掉边缘像素', async () => {
  const viewport = { width: 390, height: 900, dpr: 1 }
  const harness = createHarness({ viewport })
  try {
    await feedKeyframe(harness)
    const scale = Math.min(viewport.width / 1080, viewport.height / 2400)
    const renderScale = harness.transforms.at(-1)[0]
    assert.ok(1080 * renderScale <= harness.canvas.width + 1e-6, `绘制宽 ${1080 * renderScale} 超出 backing 宽 ${harness.canvas.width}`)
    assert.ok(2400 * renderScale <= harness.canvas.height + 1e-6, `绘制高 ${2400 * renderScale} 超出 backing 高 ${harness.canvas.height}`)
    assert.ok(harness.canvas.width <= viewport.width * viewport.dpr && harness.canvas.height <= viewport.height * viewport.dpr, `backing ${harness.canvas.width}x${harness.canvas.height} 不应超过面板显示上限`)
    const args = harness.draws[0]
    assert.equal(args.length, 5)
    assert.equal(args[3], 1080)
    assert.equal(args[4], 2400)
  } finally {
    harness.engine.handle({ type: 'close' })
  }
})
