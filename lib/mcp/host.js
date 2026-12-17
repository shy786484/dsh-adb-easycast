// 宿主内集成：复用 apply 中已有的 hub/android/ios/getSettings 实例构造工具注册表与共用 MCP 服务。
import { createToolRegistry } from './tools.js'
import { createMcpService } from './server.js'
import { createMcpHttpHandler, MCP_HOST_PATH } from './http.js'

export { MCP_HOST_PATH }

export function createHostMcpRoute({ hub, android, ios, getSettings, env = process.env } = {}) {
  const registry = createToolRegistry({ hub, android, ios, getSettings, env })
  const service = createMcpService({ registry })
  return {
    path: MCP_HOST_PATH,
    handler: createMcpHttpHandler(service),
    registry,
    service
  }
}
