// iOS 设备工具适配：纯函数负责会话屏幕/旋转、当前方向像素到 HID 0..65535 的换算与文本可映射性校验。
import { charToHidUsages } from './keymap.js'

export const IOS_HID_MAX = 65535

export function normalizeRotation(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number % 90 !== 0) return 0
  return ((number % 360) + 360) % 360
}

/** 会话的原始（竖屏基准）屏幕尺寸；优先 IosSession.baseScreen，其次会话摘要里的 screen。 */
export function iosBaseScreen(entry, target) {
  const candidates = [target?.baseScreen, entry?.info?.screen, target?.screen]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const width = Number(candidate.width)
    const height = Number(candidate.height)
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width: Math.trunc(width), height: Math.trunc(height) }
    }
  }
  return null
}

/**
 * 当前方向的屏幕尺寸与旋转角度。rotation 取会话最新值（hub 在 meta 事件中更新 entry.info.rotation，
 * 同时 IosSession.rotation 已同步），90/270 时交换宽高。
 */
export function iosScreen(entry, target) {
  const base = iosBaseScreen(entry, target)
  if (!base) return null
  const rotation = normalizeRotation(entry?.info?.rotation ?? target?.rotation ?? 0)
  const swap = rotation === 90 || rotation === 270
  return {
    width: swap ? base.height : base.width,
    height: swap ? base.width : base.height,
    rotation,
    base
  }
}

const clamp01 = (value) => Math.min(1, Math.max(0, value))
const toHid = (norm) => Math.round(clamp01(norm) * IOS_HID_MAX)

/**
 * 把当前方向逻辑像素 (x,y) 转为 iOS 24xHID 基准坐标（0..65535）。
 * u=x/width, v=y/height；逆旋转到 HID 基准：0→(u,v)、90→(v,1-u)、180→(1-u,1-v)、270→(1-v,u)。
 */
export function iosPointToHid(screen, x, y) {
  const { width, height, rotation } = screen
  const u = x / width
  const v = y / height
  let baseU
  let baseV
  switch (rotation) {
    case 90:
      baseU = v
      baseV = 1 - u
      break
    case 180:
      baseU = 1 - u
      baseV = 1 - v
      break
    case 270:
      baseU = 1 - v
      baseV = u
      break
    default:
      baseU = u
      baseV = v
  }
  return { x: toHid(baseU), y: toHid(baseV) }
}

/** 返回第一个无法映射到 USB HID 键盘的字符；全部可映射返回 null。 */
export function firstUnmappableIosChar(text) {
  for (const char of String(text ?? '')) {
    if (!charToHidUsages(char)) return char
  }
  return null
}

/** 滑动插值步数：约 16ms 一步，最少 2 步、最多 120 步。 */
export function iosSwipeSteps(durationMs) {
  return Math.max(2, Math.min(120, Math.round(durationMs / 16)))
}
