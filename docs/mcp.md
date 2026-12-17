# MCP 客户端接入与工具参考

`dsh-adb-easycast` 提供一层使用标准 MCP（Model Context Protocol，JSON-RPC 2.0）的工具服务，让 MCP 客户端能够发现并调用工具，操作电脑上已连接的 Android 手机或 iPhone。投屏侧边栏不是使用 MCP 的前提：安卓上的常规操作直接通过 `adb` 完成；安卓文本输入会优先自动复用或准备 scrcpy 会话，通过剪贴板粘贴 ASCII、中文与 Unicode；iOS 操作会自动准备现有 CoreDevice sidecar 会话。

MCP 服务提供 **18 个工具**，统一以 `easycast_` 为前缀。它是既有插件能力之上的新入口：原有 Web 面板、`/dsh-adb-easycast/api/*` 路由、旧兼容别名和旧配置默认值都不变。

实现上，宿主 HTTP 与 standalone stdio **共用 `lib/mcp/server.js` 的 JSON-RPC 2.0 服务层**和 `lib/mcp/tools.js` 的工具注册表；`lib/mcp/http.js` 与 `lib/mcp/host.js` 负责同源回环 HTTP 路由，`lib/mcp/runtime.js` 负责独立运行时装配，`lib/mcp/stdio.js` 提供 NDJSON 的 `easycast-mcp` 命令。设备操作经 `lib/providers/android/device-tools.js`、`lib/providers/ios/device-tools.js` 与共享错误模型适配现有 provider/会话能力，不修改旧 HTTP/客户端语义。

> 本文档中的响应示例用于说明字段与结构；设备列表、模型名、路径、哈希、坐标、时间戳与错误文案的取值可能随机器与调用而变化。稳定判断请使用 `ok`、`error.code` 与 `error.retryable`，不要依赖 `message` 的逐字内容。成功结果以 `ok: true` 和 `structuredContent.data` 为准，失败结果以 `isError: true` 和 `structuredContent.error.code` 为准。

## 目录

- [快速开始](#快速开始)
- [两种传输方式](#两种传输方式)
- [配置项与环境变量](#配置项与环境变量)
- [主机文件白名单与输出目录](#主机文件白名单与输出目录)
- [协议与结果模型](#协议与结果模型)
- [多设备与默认焦点](#多设备与默认焦点)
- [工具速览与平台支持](#工具速览与平台支持)
- [工具参数与返回字段](#工具参数与返回字段)
- [端到端调用示例](#端到端调用示例)
- [错误码与排查](#错误码与排查)
- [本机验证与已知限制](#本机验证与已知限制)

## 快速开始

### 前置条件

1. 按 [README](../README.md) 安装并启用 `dsh-adb-easycast`。
2. 安卓手机打开 USB 调试并授权电脑（无线调试地址由 `adb` 管理）；iPhone 需要 iOS 27+、开发者模式、已解锁并信任此电脑，且现有投屏链路可用（详见 [docs/ios.md](ios.md)）。
3. 确认本机 `adb` 可用。插件沿用已有的 `adbPath` 或自带 `adb`；MCP 宿主路由也使用同一套解析结果。
4. 选择传输方式：宿主内 HTTP 路由（默认开启）或独立的 stdio 进程（按需启动）。

### 先看设备

通过 MCP 客户端调用 `easycast_list_devices` 不会自动连接或投屏。拿到 `defaultDeviceId` 或列表里的 `deviceId` 后，再把它传给需要定向的工具：

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"easycast_list_devices","arguments":{}}}
```

## 两种传输方式

两种入口暴露同一套工具、参数校验、结果与错误模型，差别在于生命周期、默认焦点和配置来源。

### 宿主内 HTTP（无状态）

- 端点为 `POST /dsh-adb-easycast/mcp`，挂在 DSH 已提供给插件的同一 Web 服务上，端口随 DSH 的 Web GUI 地址而定。
- 仅接受本机回环（`127.0.0.1` / `::1`）同源请求。跨源或经非回环转发访问返回 `403`，非 `POST` 返回 `405`，不是 `application/json` 的 `Content-Type` 返回 `415`，请求体超过 1 MiB 返回 `413`。请求体是单个 JSON-RPC 对象，不接受批量数组；响应是 `application/json; charset=utf-8`，不提供 SSE 流。
- 无状态：服务不保存 MCP 会话，不要求先调用 `initialize` 才能调用工具，也不要求先发 `notifications/initialized`。标准 MCP 客户端按规范发送握手即可；JSON-RPC 通知（没有 `id`）返回 `202` 与空响应体。
- 与侧边栏共用插件进程内的会话中心：宿主里已经投屏的设备、当前默认焦点（`hub.activeId`）在这里可见。
- 只在 `mcpEnabled` 为 `true`（默认）时注册；设为 `false` 后该路径不注册，原有 `/api/*` 与投屏不受影响。它不在旧 `/api` 下，也不会注册到 `/dsh-phone-mirror/mcp`。

在 profile 中启用或调整宿主 MCP（默认值已开启，无需为旧用法添加任何配置）：

```yaml
- id: dsh-adb-easycast
  config:
    mcpEnabled: true
    mcpAllowedPaths:
      - 'D:\apks'
      - 'D:\fixtures'
    mcpOutputDir: 'D:\easycast-output'
```

用本机 HTTP 客户端做一次工具发现（PowerShell，`$base` 替换为当前 DSH Web 地址）：

```powershell
$base = 'http://127.0.0.1:<DSH端口>'
$body = @{ jsonrpc = '2.0'; id = 2; method = 'tools/list' } | ConvertTo-Json -Depth 8
Invoke-RestMethod -Method Post -Uri "$base/dsh-adb-easycast/mcp" -ContentType 'application/json' -Body $body |
  ConvertTo-Json -Depth 12
```

> 宿主路由面向同一台电脑上的 MCP 客户端或调试脚本。不要把它暴露到公网或反向代理；插件会拒绝非回环、跨源或带非回环转发链的请求。

### 独立 stdio 进程（NDJSON）

- 包在 `package.json` 的 `bin` 中提供 `easycast-mcp`，入口是 `lib/mcp/stdio.js`；也可以直接用 Node 启动该文件。
- 一行一条 UTF-8 JSON-RPC 消息（NDJSON），不使用 `Content-Length` 分帧；空行被忽略。`stdout` **只输出协议 JSON**；诊断日志与告警一律写 `stderr`（运行时诊断通常以 `[easycast-mcp]` 开头），因此客户端不要把 stderr 混入协议解析，也不要发送 HTTP 分帧头。
- 同一进程内并发读取输入行，需要时间的调用（如录屏）可能晚于后发的小请求完成；响应通过 JSON-RPC `id` 对应请求，**不要假设响应顺序与请求顺序一致**。通知不输出响应行。
- 客户端关闭 stdin（EOF）或进程收到终止信号时，会清理并释放该进程建立的所有设备会话；stdio 不修改宿主侧边栏的会话。
- 进程独立启动，不连接正在运行的 DSH 宿主或侧边栏。它有自己的一套设备发现、默认焦点与会话：首次使用或需要选定设备时调用 `easycast_list_devices` / `easycast_select_device`。没有指定 `device` 且进程内没有默认焦点时，按后文的[多设备与默认焦点](#多设备与默认焦点)规则解析。
- 与宿主 MCP 开关 `mcpEnabled` 无关：即使宿主路由关闭，也可以单独启动 stdio。

通用 MCP 客户端配置示例（JSON）：

```json
{
  "mcpServers": {
    "easycast": {
      "command": "node",
      "args": ["D:/path/to/dsh-adb-easycast/lib/mcp/stdio.js"],
      "env": {
        "ADB_PATH": "D:\\Android\\platform-tools\\adb.exe",
        "EASYCAST_MCP_ALLOWED_PATHS": "D:\\apks;D:\\fixtures",
        "EASYCAST_MCP_OUTPUT_DIR": "D:\\easycast-output"
      }
    }
  }
}
```

- 把 `args[0]` 替换为实际插件包目录下的 `lib/mcp/stdio.js`。在 DSH profile 中安装时，包位于该 profile 的 `node_modules/dsh-adb-easycast`。
- YAML 配置的 MCP 客户端把同样的键写成 `command`、`args` 与 `env` 映射即可。
- `env` 是可选的最小示例：不需要自定义时删掉整个 `env`，或在 `ADB_PATH` 留空时让插件按既有规则解析。

在源码仓库手动试跑 stdio：

```powershell
# 需要 Node.js 20+；发送 initialize 与 tools/list 各一行，诊断日志只出现在 stderr
@(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"demo","version":"1.0.0"}}}'
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
) -join "`n" | node .\lib\mcp\stdio.js
```

## 配置项与环境变量

### 宿主插件配置

新增三个可选字段；省略时沿用旧行为。原有 `adbPath`、`mode`、`maxSize`、`maxFps`、`videoBitRate`、`audio`、`iosWirelessHost`、`screencapIntervalMs`、`serverJar` 的含义与默认值不变。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mcpEnabled` | boolean | `true` | 是否注册宿主 `POST /dsh-adb-easycast/mcp`。只控制宿主 HTTP 路由，不影响侧边栏，也不启停 stdio 进程 |
| `mcpAllowedPaths` | string[] | `[]` | 额外允许的主机文件根目录，应为已存在的目录的绝对路径。供安装 APK、上传本地文件、指定截图/录屏/拉取产物保存位置使用；不存在的条目会被忽略 |
| `mcpOutputDir` | string | `''` | 自定义托管输出目录。留空使用默认 `<DSH_HOME 或 ~/.dsh>/tmp/easycast-mcp`；省略输出路径的产物写到这里，它本身也是始终允许的托管输出根目录（见下节） |

`DSH_HOME` 未设置时，数据目录为当前用户主目录下的 `.dsh`（例如 Windows 的 `C:\Users\<用户>\.dsh`）。图片与视频等默认产物**不会**写入 DSH 侧边栏的客户端目录。

### stdio 环境变量

| 环境变量 | 对应宿主配置 | 说明 |
| --- | --- | --- |
| `ADB_PATH` | `adbPath` | stdio 可选。自定义 `adb` 可执行文件路径；未设置或为空时使用插件自带/既有解析规则。相对路径按插件既有规则处理；建议写绝对路径。宿主插件进程只读取配置字段 `adbPath`，不读取此环境变量 |
| `EASYCAST_MCP_ALLOWED_PATHS` | `mcpAllowedPaths` | 可选。额外主机文件根目录，以平台路径分隔符分隔：Windows 为 `;`，macOS/Linux 为 `:`。在 PowerShell 中可用 `[IO.Path]::PathSeparator` 或 `;`。stdio 与宿主工具层都会读取，并与配置的 `mcpAllowedPaths` 合并 |
| `EASYCAST_MCP_OUTPUT_DIR` | `mcpOutputDir` | 可选。自定义托管输出目录；留空使用默认目录。stdio 与宿主工具层都会读取；在宿主中仅当配置字段 `mcpOutputDir` 为空（或未配置）时作为回退，非空配置字段优先 |

平台字符串示例：

| 系统 | `EASYCAST_MCP_ALLOWED_PATHS` |
| --- | --- |
| Windows | `D:\apks;D:\fixtures;E:\captures` |
| macOS / Linux | `/Users/me/apks:/home/me/fixtures:/tmp/captures` |

## 主机文件白名单与输出目录

只有会读写主机文件系统的工具受主机路径约束：`easycast_install_app`（读 APK）、`easycast_push_file`（读本地文件）、`easycast_screenshot` 与 `easycast_record_screen` 的显式 `outputPath`（写主机），以及 `easycast_pull_file` 的显式 `outputPath`（写主机）。工具先确认主机路径，再执行设备操作或返回产物。

### 哪些根目录被允许

工具允许的主机根目录按以下方式得到：

1. **托管输出目录本身就是始终允许的根**。它按优先级解析：进程配置 `mcpOutputDir`（非空）→ 环境变量 `EASYCAST_MCP_OUTPUT_DIR`（非空）→ `<DSH_HOME 或 ~/.dsh>/tmp/easycast-mcp`。stdio 从环境变量构造配置；宿主工具层还允许空配置时由同名环境变量回退。输出目录会在需要时创建并取真实规范路径。
2. **配置的额外允许根**：`mcpAllowedPaths` 中实际存在且为目录的条目，以及环境变量 `EASYCAST_MCP_ALLOWED_PATHS` 用平台路径分隔符拆出的同类目录；两者合并去重。缺失、不是目录或无法解析的条目会被忽略，但不会使其它有效根失效。配置中请写绝对路径。
3. 环境变量中的每个路径会去掉首尾空白；空项忽略。托管的输出根不需要重复写入 `mcpAllowedPaths`。

### 读写规则

- 所有主机路径都要求是绝对路径、不能含控制字符；路径长度上限为 1,024 个 Unicode 码点（参数 schema 与工具校验共同约束）。
- 允许根先规范化为真实目录。调用方路径先按绝对路径解析并做词法包含检查，随后对已存在的输入/输出文件或最深已存在祖先取规范真实路径（canonical `realpath`），最终目标仍必须位于规范允许根内；不是仅比较字符串前缀，也不接受通过根外别名链接绕过。符号链接指向允许根之外时返回 `PATH_NOT_ALLOWED`；输出路径中已存在但指向根外（含悬空或越界链接）的目标同样拒绝。
- 输入文件（APK、上传文件）必须是允许根内已存在的普通文件。缺少文件时：位于允许根内返回 `FILE_NOT_FOUND`；位于允许根外返回 `PATH_NOT_ALLOWED`，不会读取或上传白名单之外的文件。目标存在但不是普通文件也返回 `FILE_NOT_FOUND`。
- 输入扩展名按实际文件路径不区分大小写检查：APK 必须 `.apk`，大小上限 **1 GiB（1,024 MiB）**；`push_file` 本地文件上限 **2 GiB（2,048 MiB）**，无扩展名限制。超限或扩展名不符是 `INVALID_PARAMS`。
- 显式输出路径（`screenshot.outputPath`、`record_screen.outputPath`、`pull_file.outputPath`）必须位于任一允许根内，不能以目录分隔符 `/` 或 `\` 结尾；文件后缀不区分大小写检查 `.png`、`.mp4`（`pull_file` 不限定扩展名）。允许根内的缺失父目录会自动创建；创建失败、权限不足、磁盘错误等为 `FILE_IO_ERROR`。返回的 `outputPath`/`localPath`/`apkPath` 是规范化后的绝对路径，未必与调用方原始写法逐字相同。
- 截图、录屏与拉取文件省略输出位置时不要求额外配置：自动写入托管输出根并生成唯一文件名；成功 envelope 返回规范绝对路径、实际字节数与 SHA-256。显式输出也允许直接写到托管输出根或 `mcpAllowedPaths` 下的绝对路径。
- `mcpOutputDir` 不是安全隔离沙箱：把它设到现有资料目录只是指定输出位置；允许根之外的显式路径仍会被拒绝。请按最小权限配置 `mcpAllowedPaths`，不要把整个盘符根或用户主目录作为不必要的允许根。

### 托管产物命名

托管输出的文件名由插件生成并避免冲突：

| 工具 | 相对托管输出目录的位置 | 文件名模式 |
| --- | --- | --- |
| `easycast_screenshot` | `screenshots/` | `<timestamp>-<safeSerial>-<8位十六进制随机值>.png` |
| `easycast_record_screen` | `recordings/` | `<timestamp>-<safeSerial>-<8位十六进制随机值>.mp4` |
| `easycast_pull_file` | `pulled/` | `<timestamp>-<safeSerial>-<8位十六进制随机值>-<sanitizedRemoteBasename>` |

- `<timestamp>` 是把 ISO 8601 UTC 时间的 `:` 与 `.` 替换成 `-`，例如 `2026-12-16T18-20-14-163Z`。
- `<safeSerial>` 把序列号中连续的非 `[A-Za-z0-9._-]` 字符替换为 `_`，把开头连续的 `-`/`.` 也替换为 `_`，再截到 48 个字符；完全为空时用 `device`。
- `<sanitizedRemoteBasename>` 取 `remotePath` 最后一段文件名，把 Windows 非法字符替换为 `_`、去掉首尾点和空格；Windows 设备保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`）前加 `_`。主干最长 64 字符，扩展名最长保留 16 字符，清理后为空时用 `file`。
- 这些名称仅为便于识别产物来源；客户端应始终以返回的 `outputPath` 为准。

## 协议与结果模型

### JSON-RPC 方法

| 方法 | 说明 |
| --- | --- |
| `initialize` | 协议握手，协商版本并返回服务端能力与信息 |
| `notifications/initialized` | 客户端握手完成通知；无响应。HTTP 返回 `202`，stdio 不输出 JSON-RPC 响应行 |
| `ping` | 存活检查；带 `id` 的请求返回空结果 `{}` |
| `tools/list` | 列出全部 18 个工具及其 `name`、`title`、`description`、`inputSchema` |
| `tools/call` | 调用工具，`params.name` 是工具名，`params.arguments` 是符合 `inputSchema` 的参数对象 |

`initialize` 支持 `2025-06-18`、`2025-03-26`、`2024-11-05` 三个协议版本：客户端请求其中之一就原样回应，请求其他或不传版本时回落到默认的 `2025-06-18`。能力为 `{ "tools": { "listChanged": false } }`，`serverInfo` 为 `{ "name": "dsh-adb-easycast", "version": <包版本> }`。握手响应示例：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-06-18",
    "capabilities": { "tools": { "listChanged": false } },
"serverInfo": { "name": "dsh-adb-easycast", "version": "0.6.0" }
  }
}
```

每个工具的 `inputSchema` 都是 `type: "object"` 且 `additionalProperties: false`；除 `easycast_list_devices` 外，每个工具都接受可选的 `device`（string，长度 1–256）。所有参数校验都由服务端完成，不依赖客户端是否做预校验。`tools/call` 的 `arguments` 可省略或省略其子字段来取默认值；若显式传入则必须是对象且不能含未声明的键。

**协议层错误与工具错误的边界**：JSON-RPC 解析失败（`-32700`）、非法请求/批量数组（`-32600`）、未知方法（`-32601`）、缺少工具名/未知工具名或参数不是对象（`-32602`）属于协议错误，使用顶层 `error`。只要工具名有效，参数校验、路径、设备或操作失败都返回正常的 JSON-RPC `result`，其中是 `CallToolResult` 且 `isError: true`；**不会**变成 JSON-RPC 的 `error`。仅在未预期的服务端内部异常时才有 JSON-RPC `-32603` 兜底，它不用于工具级失败。

### 成功结果

工具的返回是一个 MCP `CallToolResult`：

- `isError` 为 `false`。
- `structuredContent` 是完整 envelope：`{ ok: true, tool, device?, data, warnings? }`。
- `content[0]` 是 `{ "type": "text", "text": JSON.stringify(envelope) }`，便于只读文本的客户端直接拿到同一份 JSON。
- `easycast_screenshot` 额外在 `content[1]` 提供 `{ "type": "image", "data": "<base64 PNG>", "mimeType": "image/png" }`。图片数据只在 MCP 的 image content 中，`structuredContent` 不重复携带 base64。

`device` 在需要定位设备的工具中给出实际命中的设备摘要 `{ deviceId, platform, serial, model?, connection? }`；`model` 与 `connection` 仅在非空时出现。`easycast_list_devices` 的返回是聚合结果，设备信息在 `data.devices`。`warnings` 仅在非空时出现，每项为 `{ code, message }`；它不会把成功改判为失败：

| warning `code` | 出现场景 |
| --- | --- |
| `ANDROID_UNAVAILABLE` | `easycast_list_devices` 中 Android provider 正在准备、失败或返回错误；仍返回其他 provider 的结果 |
| `IOS_UNAVAILABLE` | `easycast_list_devices` 中 iOS provider 正在准备、失败或返回错误（例如本机无 Apple 驱动服务）；仍返回 Android 结果 |
| `STATE_PARTIAL` | `easycast_get_device_state` 中 Android 某项状态解析失败并置 `null`/省略 `displays`；iOS 始终带此提示，因为 `screenOn`、`locked`、`foregroundApp` 为 `null` |
| `INPUT_FALLBACK` | `easycast_input_text` 在 Android 上无法使用 scrcpy，只能回退 `adb shell input text`；输入法可能改写内容，成功仅表示已发送 |

`easycast_tap` 的成功 envelope（`structuredContent`；`content[0].text` 是它的紧凑 JSON 字符串）：

```json
{
  "ok": true,
  "tool": "easycast_tap",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "x": 540, "y": 1200, "performed": true }
}
```

### 失败结果

- `isError` 为 `true`。
- `content` 只有一个 `{ "type": "text", "text": JSON.stringify(envelope) }`，`structuredContent` 是同一个失败 envelope。
- envelope：`{ ok: false, tool, error: { code, message, details?, retryable } }`。

以下是通过真实 stdio 入口在本机调用 `easycast_get_device_state`、省略 `device` 且存在多台可用设备时采集的完整 `CallToolResult`（外层 JSON-RPC 响应的 `result`）：

```json
{
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "{\"ok\":false,\"tool\":\"easycast_get_device_state\",\"error\":{\"code\":\"DEVICE_AMBIGUOUS\",\"message\":\"发现多台可用设备，无法确定默认目标；请传 device 参数指定 deviceId/serial，或先调用 easycast_select_device 选择默认设备\",\"details\":{\"candidates\":[{\"deviceId\":\"android:9429a549\",\"platform\":\"android\",\"serial\":\"9429a549\",\"model\":\"2211133C\",\"available\":true},{\"deviceId\":\"android:b40b9a64\",\"platform\":\"android\",\"serial\":\"b40b9a64\",\"model\":\"M2105K81AC\",\"available\":true}]},\"retryable\":false}}"
    }
  ],
  "structuredContent": {
    "ok": false,
    "tool": "easycast_get_device_state",
    "error": {
      "code": "DEVICE_AMBIGUOUS",
      "message": "发现多台可用设备，无法确定默认目标；请传 device 参数指定 deviceId/serial，或先调用 easycast_select_device 选择默认设备",
      "details": {
        "candidates": [
          {
            "deviceId": "android:9429a549",
            "platform": "android",
            "serial": "9429a549",
            "model": "2211133C",
            "available": true
          },
          {
            "deviceId": "android:b40b9a64",
            "platform": "android",
            "serial": "b40b9a64",
            "model": "M2105K81AC",
            "available": true
          }
        ]
      },
      "retryable": false
    }
  }
}
```

注意 `details.candidates` 是候选设备摘要对象数组，不是纯字符串数组；每个摘要含 `deviceId`、`platform`、`serial`、`model`、`available`。`details` 视错误而定，还可能包含 `platform`、`operation`、`reason`、`path`、截短的 `stdout`/`stderr`/`output` 或 `exitCode` 等排障信息。`retryable` 表示在条件改变后重试是否可能成功，不代表自动重试安全；对于有副作用的操作，先确认设备状态后再决定是否重发。

完整的[错误码表](#错误码与排查)见后文。

## 多设备与默认焦点

本插件的投屏会话本来就支持多台设备并存。MCP 层只决定“这次调用发到哪一台”，不会改变侧边栏的投屏逻辑。

### 显式指定 `device`

- 需要定位设备的工具都接受可选 `device`（string，1–256 个 Unicode 码点）。可传 `deviceId`（如 `android:9429a549`、`ios:<serial>`），也可传裸序列号 `serial`。
- 显式匹配顺序：先精确匹配已有会话的完整 `deviceId`；带 `android:`/`ios:` 前缀时按该平台与剩余 `serial` 匹配会话或在线发现；否则作为裸 `serial` 同时精确匹配会话与发现列表。Android 无线 mDNS 序列号可能含冒号、空格与括号（例如 `adb-… (2)._adb-tls-connect._tcp`），请从 `easycast_list_devices` 的 `serial`/`deviceId` **原样复制**，不要手工拆词或去掉 `(2)`。
- 显式 `device` **优先且不改变默认焦点**。向第二台设备点按、截图或传文件，不会把侧边栏或后续调用的默认目标切走。需要 scrcpy 或 iOS sidecar 的操作可能为该设备在后台自动建立会话（`activate:false`），但这也不抢默认焦点；只有 `easycast_select_device` 会切换 `activeId`。
- 找不到匹配设备返回 `DEVICE_NOT_FOUND`（Android provider 不可用时会先得到 `ADB_UNAVAILABLE`）；纯发现匹配到离线、未授权或 iPhone 未就绪的目标返回 `DEVICE_OFFLINE`，并带候选详情。同一裸 `serial` 同时命中多个平台或会话时返回 `DEVICE_AMBIGUOUS`，请改传带平台的完整 `deviceId`。
- 设备发现来自由 `adb devices -l`（Android）与 usbmux（iPhone）返回的条目；`easycast_list_devices` 的 `state`/`available` 可判断是否可立即操作：Android `state === "device"` 才可用；iOS 还要求条目 `online !== false`。不可用的已发现条目仍会列出供排障。

### 省略 `device`

按以下顺序解析，命中即停止：

1. 当前默认焦点会话：宿主进程中是侧边栏共享的 `hub.activeId`，stdio 独立进程中是它自己选过的默认设备。只有该 `activeId` 对应会话正在运行且具备控制目标时才直接使用。
2. 否则，如果进程内只有一个正在运行的会话，使用它（即使还有其它在线设备待命）。
3. 否则，重新发现所有设备；如果恰好只有一台在线且可用，使用它（安卓设备无需先连接投屏；iOS 可自动确保 sidecar 会话）。
4. 否则，有两台或更多可用设备但没有可用默认焦点 → `DEVICE_AMBIGUOUS`，`details.candidates` 按设备列出完整的候选摘要；传 `device` 或先调用 `easycast_select_device`。
5. 否则，如果没有可用设备但确实发现了设备（例如离线、未授权或 iPhone `online=false`）→ `DEVICE_OFFLINE`，`retryable: true`。
6. 否则，如果 Android provider 正在准备 `platform-tools`、不可用或报错 → `ADB_UNAVAILABLE`（`retryable: true`）；包括当前只装了 iOS 相关环境而 ADB 未就绪的情况。
7. 否则，确实没有发现任何设备 → `DEVICE_NOT_FOUND`，`details.candidates` 为空数组。

### 改变默认焦点

- **只有 `easycast_select_device` 会改变默认屏幕与输入焦点**；它就是 MCP 版的“选屏”。它先解析目标并自动确保该设备会话（建会话阶段不抢焦点），随后调用 `hub.activate` 切换 `activeId`，返回 `selected: true`、`activeId`、`previousDeviceId` 与会话摘要。
- 只读的 `easycast_list_devices` / `easycast_get_device_state`、普通点按/滑动/按键/截图/录屏/通知栏等定向操作都不抢焦点；普通操作可能为所需能力在后台确保会话但不改写 `activeId`。`easycast_get_device_state` 对 Android 直接通过 `adb` 读取，不新建会话，因此其 `session` 常见为 `null`；对 iOS 会确保 sidecar 会话以取得屏幕信息，但仍不抢焦点。
- 因为宿主 MCP 与侧边栏共用会话中心，在宿主路由里调用 `easycast_select_device` 会让共享的“当前操作”焦点随之变化；已有会话不会被断开或重建，其它会话也不受影响。旧接口 `POST /dsh-adb-easycast/api/control` 仍然只作用于当前焦点设备，这是保持不变的兼容语义。
- 安卓的点击、长按、滑动、按键、屏幕亮/灭、解锁、通知栏、截图、录屏、安装/卸载、文件传输直接通过 `adb`，不要求先投屏；`easycast_input_text` 例外：优先复用/确保运行中的 scrcpy 会话并以剪贴板粘贴（详见该工具）。iOS 手势、按键、通知中心和文本输入会自动确保现有 CoreDevice sidecar 会话。多设备并发会话沿用现有 `SessionHub`，按目标设备隔离，互不覆盖。

### 判定提示

- **不要把旧 HTTP `/status` 当作 MCP 设备清单**：旧 provider 按空白切分 `adb devices`，可能拆错含空格的 mDNS 无线序列号，也可能把这类序列号的 `connection` 标为 `usb`；兼容行为未改。MCP 的 `easycast_list_devices` 使用独立的健壮解析，保留完整序列号并把 `_adb-tls-connect._tcp` 条目归一为 `connection: "wifi"`。请以 MCP 返回的 `deviceId`/`serial` 为准。
- 自动化流程建议先用 `easycast_list_devices` 取设备，或在开始时显式 `easycast_select_device`；这样可避免设备拔插改变“唯一可用设备”后，原本省略 `device` 的调用落到另一台手机上。无人值守的多设备流程应每次显式传 `device`，避免依赖侧边栏当前焦点或设备数量。

## 工具速览与平台支持

| # | 工具 | 用途 | Android | iOS |
| --- | --- | --- | --- | --- |
| 1 | `easycast_list_devices` | 发现设备、会话与默认目标（只读） | ✅ | ✅ |
| 2 | `easycast_select_device` | 选屏：设为默认/输入焦点 | ✅ 自动准备会话 | ✅ 自动准备会话 |
| 3 | `easycast_get_device_state` | 屏幕尺寸/旋转、锁屏、前台应用、会话摘要 | ✅（单项失败置 `null` + `STATE_PARTIAL`） | ⚠️ 仅屏幕/旋转/会话，其余为 `null`（`STATE_PARTIAL`） |
| 4 | `easycast_tap` | 指定坐标点按 | ✅ | ✅ |
| 5 | `easycast_long_press` | 指定坐标长按 | ✅ | ✅ |
| 6 | `easycast_swipe` | 两点之间滑动 | ✅ | ✅ |
| 7 | `easycast_screenshot` | 截屏，返回 PNG 文件与图片内容 | ✅ | ❌ `NOT_SUPPORTED` |
| 8 | `easycast_press_key` | 返回、Home、最近任务、音量键 | ✅ 全部键 | ⚠️ 仅 `home`、`recents`、`volume_up`、`volume_down` |
| 9 | `easycast_screen_on` | 点亮屏幕 | ✅ | ❌ `NOT_SUPPORTED` |
| 10 | `easycast_screen_off` | 熄灭屏幕 | ✅ | ❌ `NOT_SUPPORTED` |
| 11 | `easycast_unlock` | 解锁无安全凭据的锁屏 | ✅（安全锁屏不绕过） | ❌ `NOT_SUPPORTED` |
| 12 | `easycast_record_screen` | 录屏到 MP4，阻塞到结束 | ✅ | ❌ `NOT_SUPPORTED` |
| 13 | `easycast_install_app` | 安装主机上的 APK | ✅ | ❌ `NOT_SUPPORTED` |
| 14 | `easycast_uninstall_app` | 按包名卸载应用 | ✅ | ❌ `NOT_SUPPORTED` |
| 15 | `easycast_notification_panel` | 打开/收起通知栏、快捷设置；iOS 通知中心/控制中心 | ⚠️ 通知栏与快捷设置可 open/close，不支持控制中心 | ⚠️ 仅通知中心/控制中心可 open，不支持快捷设置与 close |
| 16 | `easycast_input_text` | 向当前输入框输入文本 | ⚠️ 优先 scrcpy 剪贴板粘贴（ASCII、中文、Unicode）；仅受限条件回退 ASCII `adb input text` 并警告可能被输入法改写 | ⚠️ 仅可映射到 HID 的 ASCII 与 `\n`、`\r`、`\t`，其余整次拒绝 |
| 17 | `easycast_push_file` | 主机文件上传到设备 | ✅ | ❌ `NOT_SUPPORTED` |
| 18 | `easycast_pull_file` | 设备文件下载到主机 | ✅ | ❌ `NOT_SUPPORTED` |

## 工具参数与返回字段

通用约定：

- 标 `?` 的参数可省略；`device?` 的规则见上一节，下文不再逐项重复。
- `x`、`y`、`fromX`、`fromY`、`toX`、`toY` 在 schema 中是整数 `0..65535`；**实际调用还要求落在当前方向屏幕的像素范围内**：`0 ≤ x < screen.width`、`0 ≤ y < screen.height`。越界返回 `INVALID_PARAMS`。不要用缩放后的投屏窗口坐标；基准由 `easycast_get_device_state` 的 `screen.width/height` 给出。
- 时长、码率、文件尺寸等为整数的地方不接受小数、字符串或 `null`；省略时才取默认值。未知字段会被 schema 拒绝（`INVALID_PARAMS`）。
- 后文标题采用 `tools/list` 实际返回的 `title`；每个工具的完整 `description`、参数顺序与 schema 以运行时 `tools/list` 为准。客户端不应硬编码工具数量或标题来限制发现，但本文列出的 18 个名称是 v1 的稳定契约。

### 1. `easycast_list_devices` — 列出设备

- **参数**：无（空对象；工具 schema 不接受 `device`）。
- **作用**：只读地发现所有 Android（`adb`）与 iPhone（`usbmux`）条目，并汇总已有会话摘要与默认目标；**不会**自动建立投屏或工具会话，不会改变焦点。即使某个 provider 不可用也尽量返回另一平台的列表并附 `warnings`（`ANDROID_UNAVAILABLE` / `IOS_UNAVAILABLE`）。
- **返回 `data`**：

| 字段 | 说明 |
| --- | --- |
| `devices` | 设备数组，元素为 `{ deviceId, platform, serial, model, connection, state, available, session }` |
| `defaultDeviceId` | 当前默认目标（`hub.activeId`）或 `null`；stdio 进程内为它自己选过的焦点 |
| `providers` | `{ android, ios }`；每个为 `{ ok, error, preparing }`。`error` 为空串或 provider 的可读错误；`preparing` 表示正在准备依赖 |

- `devices[].deviceId` 是 `<platform>:<serial>`（如 `android:9429a549`、`ios:<serial>`）。`serial` 原样保留，包括 mDNS 无线序列号中的空格与括号。Android 的 `connection` 对 IP:端口或 `_adb-tls-connect._tcp` 归一为 `"wifi"`；其它按 provider 返回值。不要用 `connection` 区分具体 USB 物理接口与无线可靠程度。
- `devices[].session` 无会话时为 `null`，否则是安全摘要 `{ state, mode?, deviceName?, screen?: {width,height}, audio? }`（按已知字段出现）。
- `devices` 可能同时包含在线与离线/未授权条目；只把 `available: true` 的条目视为可立即操作。该工具本身不连接设备。
- Android 发现对含空格的 mDNS 无线序列号采用健壮解析；旧 HTTP `/status` 未改，不能用它替代这里的设备清单。

```json
{"name":"easycast_list_devices","arguments":{}}
```

在本机验证环境通过 stdio 只读调用得到的 `structuredContent` 示例（设备在线情况随时间变化，示例反映采集时的状态；`content[0].text` 是同一 envelope 的紧凑 JSON 字符串）：

```json
{
  "ok": true,
  "tool": "easycast_list_devices",
  "data": {
    "devices": [
      {
        "deviceId": "android:9429a549",
        "platform": "android",
        "serial": "9429a549",
        "model": "2211133C",
        "connection": "usb",
        "state": "device",
        "available": true,
        "session": null
      },
      {
        "deviceId": "android:b40b9a64",
        "platform": "android",
        "serial": "b40b9a64",
        "model": "M2105K81AC",
        "connection": "usb",
        "state": "device",
        "available": true,
        "session": null
      }
    ],
    "defaultDeviceId": null,
    "providers": {
      "android": { "ok": true, "error": "", "preparing": false },
      "ios": {
        "ok": false,
        "error": "未检测到 Apple Mobile Device Service（请安装 Apple Devices 或 iTunes）",
        "preparing": false
      }
    }
  },
  "warnings": [
    {
      "code": "IOS_UNAVAILABLE",
      "message": "iPhone 设备暂不可用：未检测到 Apple Mobile Device Service（请安装 Apple Devices 或 iTunes）。可稍后重试 easycast_list_devices"
    }
  ]
}
```

该示例中 iOS provider 不可用不会让整个调用失败：`ok` 仍为 `true`（HTTP/JSON-RPC 层也没有错误），但 `warnings` 明确 `IOS_UNAVAILABLE`，iOS `providers.ok` 为 `false`。同一开发环境也在更早的无掉线条目时刻发现过 HONOR 无线设备：`deviceId` 为 `android:adb-AVXB6R5C16003206-ujROfe (2)._adb-tls-connect._tcp`、`connection: "wifi"`、`available: true`；把它原样作为 `device` 传入即可定向，不需要也不应改写空格。

### 2. `easycast_select_device` — 选择默认设备（选屏）

- **参数**：`device: string`（必填，1..256；`deviceId` 或裸 `serial`）。
- **作用**：把目标设为默认屏幕与输入焦点。先解析并确保目标设备会话（新建时不抢焦点），成功后调用 `activate`。会改变默认焦点，是唯一有该副作用的 MCP 工具；其他普通操作不会切换默认焦点。
- **返回 `data`**：`selected: true`、`activeId`、`previousDeviceId`、`session`。`session` 是选中设备的摘要：`{ state: "running", platform, serial, deviceId, mode, deviceName, screen?, rotation?, audio? }`，按已知字段出现。
- `previousDeviceId` 是切换前 `hub.activeId`，没有默认焦点时为 `null`；对当前已选设备重复选择仍成功，`activeId` 与 `previousDeviceId` 都是同一 `deviceId`。设备不存在/离线或会话无法准备时返回相应工具级错误，不会伪报选中。

```json
{"name":"easycast_select_device","arguments":{"device":"android:9429a549"}}
```

成功 envelope 的 `structuredContent` 示意（`mode`、`deviceName`、`screen`、`audio` 等取决于实际会话；Android 默认配置通常是 scrcpy 或降级后的 screencap）：

```json
{
  "ok": true,
  "tool": "easycast_select_device",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "selected": true,
    "activeId": "android:9429a549",
    "previousDeviceId": null,
    "session": {
      "state": "running",
      "platform": "android",
      "serial": "9429a549",
      "deviceId": "android:9429a549",
      "mode": "scrcpy",
      "deviceName": "Xiaomi 2211133C",
      "screen": { "width": 1080, "height": 2400 },
      "rotation": 0,
      "audio": true
    }
  }
}
```

### 3. `easycast_get_device_state` — 读取设备状态

- **参数**：`device?`。
- **作用**：只读查询当前方向屏幕、亮灭、锁屏与前台应用，是计算坐标与判断能否安全操作的基准。不主动点亮、解锁、启动应用或切换焦点；Android 直接读取 `adb`（不创建会话），iOS 为读取屏幕元数据会确保 sidecar 会话（不切默认焦点）。
- **返回 `data`**：`deviceId`、`platform`、`serial`、`model`、`connection?`、`session`、`screen`、`screenOn`、`locked`、`foregroundApp`。

| 字段 | Android | iPhone |
| --- | --- | --- |
| `model`、`session` | `model` 可能为空串；`session` 在无会话时为 `null`，否则为摘要 `{state, active, mode?, deviceName?, screen?, rotation?}` | `model`/`connection` 可能为空串；`session` 为自动确保的 sidecar 会话摘要 |
| `screen` | 成功时 `{width, height, rotation, displays?}`；无法确定尺寸或方向时为 `null`（并附 `STATE_PARTIAL` 警告） | 成功时 `{width, height, rotation}`（无 `displays`）；缺少基准屏幕尺寸时为 `null` 并另附 `STATE_PARTIAL` 警告 |
| `screenOn` | `true` 表示 `mWakefulness=Awake`；`false` 对应 Asleep/Dreaming/Dozing/Doze；无法读取或解析为 `null` | 恒为 `null` |
| `locked` | `true` 有锁屏标志；`false` 无；无法读取或解析为 `null`。这里不判断是否存在安全凭据 | 恒为 `null` |
| `foregroundApp` | `{package, activity}` 或 `null`；从最后一个有效的非空 `mCurrentFocus` 窗口解析，跳过 `null` 行 | 恒为 `null` |

- `screen.rotation` 是角度 `0`、`90`、`180`、`270`；Android 依据主显示 `displayId=0` 当前方向计算，`90`/`270` 时交换 `width` 与 `height`，`Override size` 优先于 `Physical size`（与既有分辨率规则一致）。坐标 `[0,width-1] × [0,height-1]` 始终按本次返回的 `screen.width/height` 校验。
- Android 的 `screen.displays` 是 `dumpsys display` 中解析出的只读显示设备列表，按 `id` 升序，每项 `{id, name, width, height, state}`；可能包含系统额外虚拟显示（例如该机曾见 `id: 296, name: "carlink-phone-display"`）。解析不到时省略 `displays` 并警告；它不代表 v1 提供了多屏触控目标。
- Android 单独读取某项失败时，只把相应字段置 `null`/省略 `displays` 并附 `warnings:[{code:"STATE_PARTIAL",message:...}]`，不伪造合理值；`adb` 传输层失败或关键命令超时仍可返回工具级 `ADB_UNAVAILABLE`/`TIMEOUT`。因此看到 `screenOn`/`locked` 为 `null` 时应按“未知”处理，不要当熄屏或未锁屏。
- iOS **始终**至少带一条 `STATE_PARTIAL` 警告，因为现有 sidecar 不提供屏幕亮灭、锁屏、前台应用状态，这三个字段固定为 `null`；不要把它当作“未锁屏”或“已熄屏”。iOS 也可能 `screen` 为 `null`（会话未提供基准屏幕尺寸）。iOS sidecar 能力仅经离线模拟测试验证，见[验证范围](#验证范围与已知限制)。

```json
{"name":"easycast_get_device_state","arguments":{"device":"b40b9a64"}}
```

以下为本机 Android 真机 `android:9429a549` 在未投屏会话时经 stdio 只读采集的实际 `structuredContent`（当时旋转 0°；前台、虚拟显示等状态会随设备变化）：

```json
{
  "ok": true,
  "tool": "easycast_get_device_state",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb",
    "session": null,
    "screen": {
      "width": 1080,
      "height": 2400,
      "rotation": 0,
      "displays": [
        { "id": 0, "name": "内置屏幕", "width": 1080, "height": 2400, "state": "ON" },
        { "id": 296, "name": "carlink-phone-display", "width": 1600, "height": 992, "state": "ON" }
      ]
    },
    "screenOn": true,
    "locked": false,
    "foregroundApp": {
      "package": "com.miui.home",
      "activity": "com.miui.home.launcher.Launcher"
    }
  }
}
```

当只有 `android:b40b9a64` 被指定时，返回里的 `serial`/`model` 等对应那台设备，`session` 仍可能是 `null`；不要假设查询状态会建立 scrcpy 会话。

### 4. `easycast_tap` — 点击屏幕

- **参数**：`x: integer`、`y: integer`（实际范围见通用约定），`device?`。
- **作用**：在当前方向屏幕的逻辑像素 `(x, y)` 执行一次单击。Android 先按当前方向读取屏幕范围，再用 `adb input tap`；iPhone 先确保 sidecar 会话，并把当前方向像素按旋转换算成 HID 坐标后按下/抬起。
- **返回 `data`**：`x`、`y`、`performed: true`。
- `performed: true` 表示设备命令已执行成功（iOS 为 sidecar 确认），不代表某个 UI 控件一定被点击或页面已加载；需要验证结果时重新查询状态或截图。

```json
{"name":"easycast_tap","arguments":{"device":"android:9429a549","x":540,"y":1200}}
```

成功 envelope（`structuredContent`；`content[0].text` 为同一 envelope 的紧凑 JSON 字符串）：

```json
{
  "ok": true,
  "tool": "easycast_tap",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "x": 540, "y": 1200, "performed": true }
}
```

### 5. `easycast_long_press` — 长按屏幕

- **参数**：`x`、`y`（同上）、`durationMs?: integer`，范围 `500..10000`，默认 `800`，单位毫秒；`device?`。
- **作用**：在同一点按住指定时长后抬起。Android 使用相同起终点的 `adb input swipe` 按压；iPhone 复用 sidecar 触控按压后释放。
- **返回 `data`**：`x`、`y`、`durationMs`、`performed: true`；`durationMs` 是实际请求的毫秒数（省略时为默认 `800`）。

```json
{"name":"easycast_long_press","arguments":{"device":"android:9429a549","x":540,"y":1200,"durationMs":1200}}
```

成功响应 `structuredContent`：

```json
{
  "ok": true,
  "tool": "easycast_long_press",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "x": 540, "y": 1200, "durationMs": 1200, "performed": true }
}
```

### 6. `easycast_swipe` — 滑动屏幕

- **参数**：`fromX`、`fromY`、`toX`、`toY`（整数坐标，全部按当前屏幕范围校验）、`durationMs?: integer`，范围 `50..10000`，默认 `300`，单位毫秒；`device?`。
- **作用**：从起点滑到终点，可做滚动、翻页、拖动；方向与距离由坐标决定。Android 使用 `adb input swipe`；iPhone 按当前旋转换算 HID 坐标并插值下发（约每 16 ms 一步，2–120 步）。
- **返回 `data`**：`fromX`、`fromY`、`toX`、`toY`、`durationMs`、`performed: true`；`durationMs` 是请求时长或默认 `300`。
- 起点和终点都必须位于屏幕范围内；要做超出边缘的抖动/回弹，请自行选择范围内的起终点。

```json
{"name":"easycast_swipe","arguments":{"device":"android:9429a549","fromX":540,"fromY":1800,"toX":540,"toY":600,"durationMs":350}}
```

成功响应 `structuredContent`：

```json
{
  "ok": true,
  "tool": "easycast_swipe",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "fromX": 540,
    "fromY": 1800,
    "toX": 540,
    "toY": 600,
    "durationMs": 350,
    "performed": true
  }
}
```

屏幕范围校验失败时是工具级 `INVALID_PARAMS`，不是 JSON-RPC 错误。例如在 1080×2400 的竖屏传 `y: 2400`（等于高度即越界）时，`error.details` 形如 `{ "x": 540, "y": 2400, "screen": { "width": 1080, "height": 2400, "rotation": 0 } }`，`message` 提示 `x` 应在 `0..1079`、`y` 应在 `0..2399`。旋转或分辨率变化后应重新读取状态。

### 7. `easycast_screenshot` — 截取屏幕

- **平台**：仅 Android；iOS 返回 `NOT_SUPPORTED`，不会生成文件。
- **参数**：`outputPath?: string`（1..1024 个字符；主机上的 `.png` 绝对路径，后缀不区分大小写；显式路径必须在允许根内；省略则写入托管输出根的 `screenshots/`）；`device?`。
- **作用**：Android 用 `adb exec-out screencap -p` 抓取当前屏幕，校验 PNG 魔数与 IHDR 后写入主机文件，并把图片同时交给支持 MCP image content 的客户端。不依赖投屏会话。
- **返回**：`data` 为 `{ outputPath, mimeType: "image/png", width, height, bytes, sha256 }`；`outputPath` 是写入的规范绝对路径（省略时形如 `<输出根>/screenshots/<timestamp>-<safeSerial>-<8位十六进制随机值>.png`）。`content[0]` 是同样的 text envelope；`content[1]` 是 `{ type: "image", data: "<base64 PNG>", mimeType: "image/png" }`。`structuredContent` 不含 base64。`bytes` 是 PNG 文件字节数，`sha256` 是该文件字节的 64 位小写十六进制摘要；`width`/`height` 来自 PNG 头，是实际图像尺寸。
- 截图是主机文件产物，不会写入设备剪贴板，也不会自动缩小到投屏 `maxSize`。设备返回的不是有效 PNG 时返回 `COMMAND_FAILED`；iOS 在工具分支直接返回 `NOT_SUPPORTED`，不会写文件。
- 显式 `outputPath` 的父目录可在允许根内自动创建；已有同名文件会被覆盖。要保留多张截图时请使用不同的显式名称，或省略以获取不冲突的托管名称。

```json
{"name":"easycast_screenshot","arguments":{"device":"android:9429a549"}}
```

省略 `outputPath` 时 `data.outputPath` 是托管目录的 `screenshots/` 下的绝对路径。指定路径示例（需把 `D:\fixtures` 加入允许根，或改用托管输出根内的路径）：

```json
{"name":"easycast_screenshot","arguments":{"device":"android:9429a549","outputPath":"D:\\fixtures\\shot.png"}}
```

成功响应示例见后文[截屏并保存客户端图片](#截屏并保存客户端图片)。

### 8. `easycast_press_key` — 发送按键

- **参数**：`key`，枚举 `back`、`home`、`recents`、`volume_up`、`volume_down`、`volume_mute`；`device?`。
- **平台支持**：

| key | Android | iOS |
| --- | --- | --- |
| `home` | ✅ | ✅（经现有 sidecar） |
| `recents` | ✅（任务切换器） | ✅（应用切换器，经现有 sidecar） |
| `volume_up` | ✅ | ✅ |
| `volume_down` | ✅ | ✅ |
| `back` | ✅ | ❌ `NOT_SUPPORTED` |
| `volume_mute` | ✅ | ❌ `NOT_SUPPORTED` |

- **返回 `data`**：`{ key, delivered: true }`。Android 经 `adb shell input keyevent`（映射 `back→4`、`home→3`、`recents→187`、`volume_up→24`、`volume_down→25`、`volume_mute→164`）；iOS 经 sidecar 对应按钮/任务切换。`delivered` 表示命令已投递/确认，不保证前台应用对按键做出可见响应。iOS 的 `back` 或 `volume_mute` 返回 `NOT_SUPPORTED`，不会静默映射成 Home 或其它键。
- 亮屏/熄屏不在这里用 `power` 键表达，请用 `easycast_screen_on` / `easycast_screen_off`（仅 Android）。

```json
{"name":"easycast_press_key","arguments":{"key":"recents","device":"android:9429a549"}}
```

成功响应 `structuredContent`：

```json
{
  "ok": true,
  "tool": "easycast_press_key",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "key": "recents", "delivered": true }
}
```

### 9–11. 屏幕电源与解锁

以下三个工具均只有可选参数 `device?`，且**仅 Android**，直接经 `adb` 执行；在 iOS 上一律返回 `NOT_SUPPORTED`。原因：iOS 现有 sidecar 的 lock 按钮只是按键切换，不能保证幂等地进入指定的亮/灭状态；解锁需要用户凭据或生物识别，MCP 不尝试绕过或模拟。

| 工具 | 输入 | 作用 | 成功 `data` |
| --- | --- | --- | --- |
| `easycast_screen_on`（title：点亮屏幕） | `{device?}` | 发送 `WAKEUP` 并轮询确认屏幕进入 `Awake`；已是亮屏时也成功 | `{ screenOn: true, locked }`；`locked` 为 `true`/`false`，无法解析时为 `null`。只点亮，不绕过锁屏 |
| `easycast_screen_off`（title：熄灭屏幕） | `{device?}` | 发送 `SLEEP` 并轮询确认进入非点亮状态 | `{ screenOn: false }` |
| `easycast_unlock`（title：唤醒并解除无凭据锁屏） | `{device?}` | 唤醒并解除**无安全凭据**的锁屏；设备已解锁时可直接成功 | `{ unlocked: true, screenOn: true, locked: false }` |

- `easycast_screen_on` / `easycast_screen_off` 只在读取后确认了期望状态才成功；发送键后仍未达到对应状态返回 `COMMAND_FAILED`。它们不修改默认焦点、不要求投屏会话。
- `easycast_unlock` 的行为要如实理解：先发送 `WAKEUP` 并确认点亮；若已是未锁屏直接成功。否则它会尝试系统无凭据解除（`wm dismiss-keyguard`）和一次普通上滑，再检查锁屏状态。**它不尝试 PIN、图案、密码、生物识别或任何凭据绕过**；如果设备仍报告 `locked: true`（存在安全锁屏），返回 `UNLOCK_REQUIRES_USER`，`details` 为 `{ screenOn, locked: true }`，请让用户本人在手机上解锁。若无法确认状态则返回 `COMMAND_FAILED`。所以即便最终返回 `UNLOCK_REQUIRES_USER`，设备可能已经被唤醒并收到过普通解除/上滑动作，并没有绕过安全凭据。
- 判断解锁是否成功以返回 envelope 的 `data` 或再读 `easycast_get_device_state` 的 `locked: false` 为准，不要仅根据亮屏推断已解锁。没有创建或模拟安全锁屏凭据的真机验证记录；安全锁屏分支以实现与离线测试为准。
- **已知安全边界**：`locked: false` 只表示调用当时没有锁屏界面遮挡，**不代表设备没有设置 PIN、图案、密码或生物识别凭据**。熄屏或唤醒期间可能被安全锁屏拦住；`easycast_screen_on` 只发送唤醒，不输入凭据。独立验收中 `screen_off → screen_on` 发生宿主子进程异常退出并已永久冻结真机复测，详见[本机验证与已知限制](#本机验证与已知限制)；不要用本工具在无人看守或不知道解锁凭据的真机上试验熄屏/锁屏流程。

```json
{"jsonrpc":"2.0","id":35,"method":"tools/call","params":{"name":"easycast_unlock","arguments":{"device":"android:9429a549"}}}
```

成功响应 `structuredContent` 示意（设备原本已解锁或无安全凭据锁屏，已确认可用）：

```json
{
  "ok": true,
  "tool": "easycast_unlock",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "unlocked": true, "screenOn": true, "locked": false }
}
```

安全锁屏下的工具级失败示例见[典型失败：安全锁屏不绕过](#典型失败安全锁屏不绕过)。`screen_on` / `screen_off` 的成功只是上述 `data` 字段换为对应的 `{ "screenOn": true, "locked": false }` 或 `{ "screenOn": false }`。

### 12. `easycast_record_screen` — 录制屏幕

- **平台**：仅 Android；iOS 返回 `NOT_SUPPORTED`（不能借该工具导出 iPhone 录屏）。
- **参数**：

| 参数 | 类型与范围 | 默认 | 说明 |
| --- | --- | --- | --- |
| `durationSec?` | integer `1..180` | `5` | 传给 `screenrecord --time-limit` 的录制秒数。单次调用**同步阻塞**到录制、拉取和校验结束才返回；客户端调用超时应大于录制时长加传输余量 |
| `bitRate?` | integer `1000000..20000000` | `4000000` | 视频码率，bps |
| `outputPath?` | string（1..1024 字符） | 托管输出根 `recordings/` | 主机上的 `.mp4` 绝对路径，必须在允许根内 |
| `device?` | string | 见多设备规则 | 目标安卓设备 |

- **作用**：通过 `adb shell screenrecord --time-limit <durationSec> --bit-rate <bitRate>` 在设备临时目录录制；结束时间到后自动停止，不需要再发“停止”调用。随后用 `adb pull` 下载到主机，校验主机文件为非空普通文件并计算摘要，最后清理设备上的临时 MP4。录制期间不强制切换应用或解锁；设备黑屏、DRM 保护内容或厂商限制可能影响录制内容。
- **返回 `data`**：`outputPath`（规范绝对路径；省略时为 `<输出根>/recordings/<timestamp>-<safeSerial>-<8位十六进制随机值>.mp4`）、`mimeType: "video/mp4"`、`durationSec`、`bitRate`、`bytes`、`sha256`、`startedAt`、`endedAt`。`durationSec` 与 `bitRate` 是本次请求的数值回显，不是对文件容器时长或编码器实际平均码率的二次测量。`startedAt` 在发起录制前记录，`endedAt` 在 `screenrecord` 命令返回后、`adb pull` 之前记录，均为 ISO 8601 UTC 字符串；`bytes` 与 64 位小写十六进制 `sha256` 对应主机最终保存的 MP4 文件。
- 只有最终文件非空且为普通文件才返回成功。录制失败、拉取失败、输出为空或找不到文件等返回工具级错误（如 `COMMAND_FAILED`、`TIMEOUT`、`FILE_IO_ERROR`），不会返回 `ok: true`。调用失败时主机输出路径或设备临时文件可能已部分创建；不要把失败调用对应的文件当作完整产物。
- 这是耗时同步工具：调用会一直占用请求到录制和拉取完成，不是异步任务，也没有任务 ID/轮询接口。客户端/代理应给足够长的调用超时，并避免在录屏期间对同一设备发出依赖特定前台状态的操作。

```json
{"name":"easycast_record_screen","arguments":{"device":"android:9429a549","durationSec":10,"bitRate":4000000}}
```

成功响应 `structuredContent` 示意（时间、文件大小与摘要为示例值，实际产物值由返回决定）：

```json
{
  "ok": true,
  "tool": "easycast_record_screen",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "outputPath": "C:\\Users\\me\\.dsh\\tmp\\easycast-mcp\\recordings\\2026-12-17T01-21-00-000Z-9429a549-a1b2c3d4.mp4",
    "mimeType": "video/mp4",
    "durationSec": 10,
    "bitRate": 4000000,
    "bytes": 2621440,
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "startedAt": "2026-12-17T01:21:00.000Z",
    "endedAt": "2026-12-17T01:21:10.000Z"
  }
}
```

### 13. `easycast_install_app` — 安装应用

- **平台**：仅 Android；iOS 返回 `NOT_SUPPORTED`。
- **参数**：`apkPath: string`（1..1024 个字符；主机绝对路径，必须以 `.apk` 结尾、后缀不区分大小写，必须是允许根内的已存在普通文件，大小上限 **1 GiB / 1,073,741,824 字节**）；`device?`。iOS 在读取主机 APK 前就返回 `NOT_SUPPORTED`。
- **作用**：通过 `adb install -r` 把指定 APK 安装到安卓设备。**这是真实修改设备软件的操作**：`-r` 可替换已安装的同名应用并保留其数据；不是沙箱试运行。只有 `adb` 退出码为 0，且输出含 `Success` 或 `Streaming install Success`、不含 `Failure` 时返回成功。工具不额外启动该应用，也不另行枚举包名验证。
- **输入错误**：不在允许根内（包括根外不存在路径）返回 `PATH_NOT_ALLOWED`；允许根内文件不存在或不是普通文件返回 `FILE_NOT_FOUND`；不是 `.apk` 或超过 1 GiB 返回 `INVALID_PARAMS`；底层安装被系统拒绝、签名错误或版本降级等返回 `COMMAND_FAILED` 并保留截短的 `details`。
- **返回 `data`**：`{ installed: true, apkPath, output }`。`apkPath` 是校验后的规范绝对路径；`output` 是 `adb install` 标准输出与错误输出的可读摘要（裁剪首尾空白），用于诊断，文本可能随 adb 版本变化。

```json
{"name":"easycast_install_app","arguments":{"device":"android:9429a549","apkPath":"D:\\apks\\demo.apk"}}
```

成功响应 `structuredContent` 示意（`output` 为示例文本）：

```json
{
  "ok": true,
  "tool": "easycast_install_app",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "installed": true,
    "apkPath": "D:\\apks\\demo.apk",
    "output": "Performing Streamed Install\nSuccess"
  }
}
```

### 14. `easycast_uninstall_app` — 卸载应用

- **平台**：仅 Android；iOS 返回 `NOT_SUPPORTED`。
- **参数**：`packageName: string`（1..255 个字符），必须匹配 `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$`（例如 `com.example.demo`，至少包含包名段与一个后续段）；`device?`。
- **作用**：经 `adb uninstall <packageName>` 卸载指定应用并删除其数据，**是不可撤销的设备状态修改**。无效包名在本地返回 `INVALID_PARAMS`；只有 `adb` 退出码为 0、输出含 `Success` 行且不含 `Failure` 才成功。设备不存在该包或系统应用不可卸载等由底层结果映射为 `COMMAND_FAILED` 并保留截短输出详情，不会伪报成功。iOS 对合法包名返回 `NOT_SUPPORTED`（不提供卸载 API），非法包名仍先被参数校验拒绝。
- **返回 `data`**：`{ uninstalled: true, packageName }`。

```json
{"name":"easycast_uninstall_app","arguments":{"device":"android:9429a549","packageName":"com.example.demo"}}
```

成功响应 `structuredContent`：

```json
{
  "ok": true,
  "tool": "easycast_uninstall_app",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "uninstalled": true, "packageName": "com.example.demo" }
}
```

### 15. `easycast_notification_panel` — 操作通知面板

- **参数**：`panel?: "notifications" | "quick_settings" | "control_center"`（默认 `notifications`），`action?: "open" | "close"`（默认 `open`）；`device?`。
- **平台矩阵**（不支持组合返回 `NOT_SUPPORTED`，不会静默改成别的面板或动作）：

| `panel` | Android `open` | Android `close` | iOS `open` | iOS `close` |
| --- | --- | --- | --- | --- |
| `notifications`（默认） | ✅ 通知栏 | ✅ 收起 | ✅ 通知中心 | ❌ `NOT_SUPPORTED` |
| `quick_settings` | ✅ 快捷设置 | ✅ 收起 | ❌ `NOT_SUPPORTED` | ❌ `NOT_SUPPORTED` |
| `control_center` | ❌ `NOT_SUPPORTED` | ❌ `NOT_SUPPORTED` | ✅ 控制中心 | ❌ `NOT_SUPPORTED` |

- Android 经 `cmd statusbar`：`notifications + open` 用 `expand-notifications`，`quick_settings + open` 用 `expand-settings`，`close` 无论 panel 为 `notifications` 还是 `quick_settings` 都用 `collapse`；`control_center` 无论 open/close 都不支持。iOS 经现有 sidecar 下拉手势：`notifications + open` 从左上角下拉，`control_center + open` 从右上角下拉；任意 `close` 或 `quick_settings` 均返回 `NOT_SUPPORTED`，不会退化成别的面板。iPhone 的关闭面板由用户操作或后续受支持的点按/按键完成。
- **返回 `data`**：`{ panel, action, applied: true }`，`panel`/`action` 是实际采用的默认值或传入值。`applied` 表示对应系统命令已执行或 sidecar 已确认；目标系统窗口是否可见仍可能被锁屏、应用或厂商策略影响，以设备当前状态为准，不保证截屏里一定显示面板内容。

```json
{"name":"easycast_notification_panel","arguments":{"device":"android:9429a549","panel":"quick_settings","action":"open"}}
```

成功响应 `structuredContent`：

```json
{
  "ok": true,
  "tool": "easycast_notification_panel",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "panel": "quick_settings", "action": "open", "applied": true }
}
```

iOS 示例响应把 `device` 换成目标 iPhone 摘要、`data` 为 `{ "panel": "control_center", "action": "open", "applied": true }`。不支持组合的失败格式见[典型失败：Android 不支持控制中心](#典型失败android-不支持控制中心)。

### 16. `easycast_input_text` — 输入文本

- **参数**：`text: string`，长度 `1..4096` 个 Unicode 码点（按 `Array.from` 码点计数，不是 UTF-8 字节数或 UTF-16 代理项数）；`device?`。空串或超长返回 `INVALID_PARAMS`。`text` 会发给目标设备用于键盘/剪贴板注入，Android 剪贴板路径还会把它写入设备剪贴板；请勿在其中传递不需要手机获得的秘密，宿主与 MCP 客户端是否记录请求由各自日志策略决定。
- **作用**：把文本输入到设备当前已聚焦的输入框。调用前请用状态、点按或按键确保输入框已获得焦点；本工具不会打开软键盘、选择应用、选择输入法或提交表单。返回的 `characters` 是输入前统计的 `text` 码点数。
- **Android**：
  - **主路径（优先）**：先复用运行中的 scrcpy 会话；若该设备尚无 scrcpy 会话则自动确保一个（`activate:false`，不抢默认焦点）。ASCII 与中文/Unicode/换行等所有文本都强制走 scrcpy 的 `SET_CLIPBOARD` + 粘贴，而不是键盘逐键注入。原因是真机验证表明中文输入法处于组词状态时，`INJECT_TEXT` 连纯 ASCII 都会被拦截并改写为候选词；剪贴板粘贴可按字面插入，避开输入法组词。文本按 UTF-8 每片不超过 300 字节分片，分片间约 40 ms；多片会在返回前等待最后一片完成调度。
  - 剪贴板路径会**把 `text`（分片后的内容）写入设备剪贴板**并触发粘贴，从而覆盖设备原有剪贴板内容（多分片时最终通常留下最后一片）；成功后返回 `{ characters, delivered: true }`，不附带 `INPUT_FALLBACK` 警告。`delivered: true` 只表示 scrcpy 已接受发送，最终仍受目标输入框、应用策略与前台状态影响。
  - **兼容回退**：仅当 scrcpy 会话不可用、scrcpy 会话准备失败，或会话实际降级为 `screencap`，且 `text` 是**纯可打印 ASCII（0x20–0x7E）且不含 `%`** 时，才回退到 `adb shell input text`。此时成功仍返回同样的 `data: { characters, delivered: true }`，但 envelope 附带：

    ```json
    {
      "code": "INPUT_FALLBACK",
      "message": "scrcpy 会话不可用，已回退到 adb shell input text；若设备当前输入法处于中文/组词状态，ASCII 字母与标点可能被候选词替换或截断，实际输入内容不保证与 text 一致。请在可连接 scrcpy 会话时重试"
    }
    ```

    此警告位于成功 envelope 的 `warnings` 数组。回退成功只表示文本已通过 `adb input text` 发出，输入法可能改写、截断或过滤内容，**不保证实际输入与 `text` 一致**。不要在这条路径上依赖返回成功做严格的文本断言。
  - **整次拒绝**：当没有可用的 scrcpy 会话/会话失败/降级为 screencap，且文本不是上述安全 ASCII（包括任何非 ASCII 字符如中文、表情，或含换行、回车、制表符、`%` 等）时，返回 `NOT_SUPPORTED`，`details` 为 `{ platform: "android", operation: "input_text", reason }`，不会只输入一半或悄悄丢字符。若 scrcpy 会话准备抛出错误而文本又不符合回退条件，则保留该原始可读工具错误（如 `SESSION_ERROR`、`ADB_UNAVAILABLE`、`TIMEOUT`），不会伪报 `delivered`。可通过侧边栏确认投屏会话正常（非 screencap 降级）后重试。
  - 若设备已经是运行中的 scrcpy 会话，但向该会话下发时返回失败，工具报告 `SESSION_ERROR`/`COMMAND_FAILED`，不会悄悄再发一遍 `adb input text`（避免重复输入）。
- **iOS**：
  - 仅接受能映射到现有 USB HID 键盘表的 ASCII：可打印字母、数字、ASCII 标点与空格（0x20–0x7E），以及 `\n`、`\r`、`\t`。其它 ASCII 控制字符、DEL、任何非 ASCII 字符（中文、全角标点、表情等）都不可映射。
  - 校验发生在任何注入之前。只要包含任一不可映射字符，**整次拒绝**并返回 `NOT_SUPPORTED`，不会部分输入。`details` 为 `{ platform: "ios", operation: "input_text", reason }`，`reason` 会指出首个不可映射字符。若需要中文，请让用户手动输入或在电脑端切换合适输入方式；iOS 中文组字/候选不由本工具承诺。
  - 通过现有 sidecar 的键盘 HID 通道发送，不使用剪贴板、不弹出或用 application 软键盘；需要设备已解锁、sidecar 会话可用，并受 iPhone 当前键盘布局/系统状态影响。成功后 `data: { characters, delivered: true }`，没有 `INPUT_FALLBACK` 警告。
- **四种典型结果速查**：

| 场景 | 结果 |
| --- | --- |
| Android scrcpy 会话可用（任意合法文本） | 成功，`INPUT_FALLBACK` 不出现 |
| Android 无 scrcpy/准备失败/screencap，纯可打印 ASCII 且不含 `%` | 成功，`warnings` 含 `INPUT_FALLBACK`，内容可能被输入法改写 |
| Android 无 scrcpy/screencap，中文/Unicode 或含 `\n`、`\r`、`\t`、`%` 等 | `NOT_SUPPORTED`，整次拒绝 |
| iOS，仅 HID 可映射 ASCII | 成功；含任一不可映射字符则整次 `NOT_SUPPORTED` |

```json
{"name":"easycast_input_text","arguments":{"device":"android:9429a549","text":"你好，EasyCast 123"}}
```

在可用的 scrcpy 会话下，上述中文文本成功响应的 `structuredContent`（无 `warnings`；`characters` 示例文本按 Unicode 码点计为 15）：

```json
{
  "ok": true,
  "tool": "easycast_input_text",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "characters": 15, "delivered": true }
}
```

若只能回退到 `adb shell input text`，同一成功 `data` 但 envelope 多出 `warnings`（此处请求 `"text":"Hello world! 123"`，16 个码点）：

```json
{
  "ok": true,
  "tool": "easycast_input_text",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": { "characters": 16, "delivered": true },
  "warnings": [
    {
      "code": "INPUT_FALLBACK",
      "message": "scrcpy 会话不可用，已回退到 adb shell input text；若设备当前输入法处于中文/组词状态，ASCII 字母与标点可能被候选词替换或截断，实际输入内容不保证与 text 一致。请在可连接 scrcpy 会话时重试"
    }
  ]
}
```

### 17. `easycast_push_file` — 推送文件到设备（主机 → 设备）

- **平台**：仅 Android；iOS 返回 `NOT_SUPPORTED`。
- **参数**：`localPath: string`（1..1024 个字符；主机绝对路径，必须是允许根内的已存在普通文件，大小上限 **2 GiB / 2,147,483,648 字节**，无扩展名限制）；`remotePath: string`（1..1024 个字符；设备上的绝对 POSIX 路径，以 `/` 开头，不能以 `/` 结尾，不包含 `..` 路径段，不接受 NUL、回车、换行或其它控制字符 `U+0000–001F`、`U+007F–009F`）；`device?`。
- **作用**：经 `adb push`（`execFile` 参数数组，不拼主机 shell）把单个本地文件传到指定安卓设备路径。不会创建/压缩目录上传，目标应是文件路径；`localPath` 不在允许根外时不会读取文件。真实写入设备存储，失败返回工具级错误。iOS 不提供文件推送能力。
- **输入错误**：本地路径不在允许根内返回 `PATH_NOT_ALLOWED`；根内不存在或非普通文件 `FILE_NOT_FOUND`；非绝对路径/非法远程路径由参数校验或工具返回 `INVALID_PARAMS`；本地文件超过 2 GiB 返回 `INVALID_PARAMS`；`adb push` 失败返回 `COMMAND_FAILED`。
- **返回 `data`**：`{ direction: "push", localPath, remotePath, bytes, sha256 }`。`localPath` 是规范绝对路径，`remotePath` 是校验后的设备路径；`bytes` 与 64 位小写十六进制 `sha256` 对应主机源文件（在推送前计算），可用于传输后核对。工具成功表示 `adb push` 成功返回，不额外对设备侧文件重新哈希。

```json
{"name":"easycast_push_file","arguments":{"device":"android:9429a549","localPath":"D:\\fixtures\\sample.txt","remotePath":"/sdcard/Download/sample.txt"}}
```

成功响应 `structuredContent` 示意（假定示例文件内容为 `hello easycast` 后跟换行，共 15 字节；实际字节与摘要以你的文件为准）：

```json
{
  "ok": true,
  "tool": "easycast_push_file",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "direction": "push",
    "localPath": "D:\\fixtures\\sample.txt",
    "remotePath": "/sdcard/Download/sample.txt",
    "bytes": 15,
    "sha256": "8c161c7dcaddf9c3ed8500414488294f8d46cdbaddae76bd5495a59d55397d4a"
  }
}
```

### 18. `easycast_pull_file` — 从设备拉取文件（设备 → 主机）

- **平台**：仅 Android；iOS 返回 `NOT_SUPPORTED`。
- **参数**：`remotePath: string`（与 `push_file` 相同的绝对 POSIX 文件路径规则：`/` 开头、不结尾 `/`、无 `..` 段、无控制字符，1..1024 个字符）；`outputPath?: string`（1..1024 个字符，主机保存的绝对路径，位于任一允许根内；不能以目录分隔符结尾，无扩展名限制；省略时保存到 `<输出根>/pulled/` 下并套用托管命名）；`device?`。
- **作用**：经 `adb pull`（`execFile` 参数数组）把指定设备文件下载到主机。真实读取设备文件并写入/覆盖主机目标；显式路径的父目录可在允许根内自动创建。若输出已存在，`adb pull` 可能覆盖它。iOS 不提供文件拉取能力。
- **返回 `data`**：`{ direction: "pull", remotePath, outputPath, bytes, sha256 }`；`outputPath` 是主机上最终保存的规范绝对路径（省略时为 `pulled/<timestamp>-<safeSerial>-<8位十六进制随机值>-<sanitizedRemoteBasename>`），`bytes` 与 64 位小写十六进制 `sha256` 由实际拉取后的主机文件计算。设备路径不存在、不可读或目录等导致 `adb pull` 失败时返回 `COMMAND_FAILED`；若 `adb pull` 声称成功但主机找不到普通文件，同样返回 `COMMAND_FAILED`，不会产生成功 envelope。主机写权限或摘要读取失败可能返回 `FILE_IO_ERROR`。

```json
{"name":"easycast_pull_file","arguments":{"device":"android:9429a549","remotePath":"/sdcard/Download/sample.txt","outputPath":"D:\\fixtures\\sample.txt"}}
```

成功响应 `structuredContent` 的 `data` 示意（主机文件与上节推送示例内容相同则摘要相同；实际取值以目标设备文件为准）：

```json
{
  "ok": true,
  "tool": "easycast_pull_file",
  "device": {
    "deviceId": "android:9429a549",
    "platform": "android",
    "serial": "9429a549",
    "model": "2211133C",
    "connection": "usb"
  },
  "data": {
    "direction": "pull",
    "remotePath": "/sdcard/Download/sample.txt",
    "outputPath": "D:\\fixtures\\sample.txt",
    "bytes": 15,
    "sha256": "8c161c7dcaddf9c3ed8500414488294f8d46cdbaddae76bd5495a59d55397d4a"
  }
}
```

## 端到端调用示例

以下示例假定使用宿主 HTTP 入口，且设备 `android:9429a549` 已在线。对 stdio 客户端，只需把同一 JSON-RPC 请求作为一行发送；工具参数和响应 envelope 完全相同。所有示例中的路径、坐标、文本与结果值都是示意，请按你的机器与设备状态替换。

### 推荐调用节奏

1. `easycast_list_devices` 查看设备是否在线、可用。
2. 多设备时 `easycast_select_device` 一次，或每次调用显式传 `device`。
3. `easycast_get_device_state` 读取 `screen` 与 `locked`；需要时先 `easycast_screen_on`、`easycast_unlock`。
4. 再执行点按、输入等操作；关键操作后用状态或截图核对。

### 读取状态，再点按与滑动

先查询：

```json
{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"easycast_get_device_state","arguments":{"device":"android:9429a549"}}}
```

成功响应的 `structuredContent` 已在上文 `easycast_get_device_state` 一节给出本机真机实际采集示例：`device` 是设备摘要，`data.session` 在未投屏时为 `null`，`data.screen` 含当前方向宽高、角度与可选 `displays`，`foregroundApp` 为 `{package, activity}` 或 `null`。拿到 `screen.width=1080`、`screen.height=2400`、`rotation=0` 后，才可确定下列 `(540,1200)` 等坐标合法。

随后在合法范围内点按与滑动（省略 `device` 时也可显式重复传，以避免焦点变化）：

```jsonl
{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"easycast_tap","arguments":{"device":"android:9429a549","x":540,"y":1200}}}
{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"easycast_swipe","arguments":{"device":"android:9429a549","fromX":540,"fromY":1800,"toX":540,"toY":600,"durationMs":350}}}
```

两个请求各自的成功 `structuredContent` 已在 `easycast_tap` 与 `easycast_swipe` 的参数参考中给出，`data.performed` 都为 `true`。若设备已旋转为 90°，应使用该方向下的 `screen.width`（原高度 2400）与 `screen.height`（原宽度 1080）重新校验坐标。

### 截屏并保存客户端图片

调用：

```json
{"jsonrpc":"2.0","id":20,"method":"tools/call","params":{"name":"easycast_screenshot","arguments":{"device":"android:9429a549"}}}
```

完整响应示例（为了便于在文档中完整展示，这里使用一张合法的 1×1 透明 PNG；设备元数据、路径与 `1×1`/68 字节/摘要均是为了让示例自洽的示意值，不是对本机真实截图的断言。实际输出是设备原生方向分辨率的截图，例如该机为 1080×2400，base64 会相应更长）：

```json
{
  "jsonrpc": "2.0",
  "id": 20,
  "result": {
    "isError": false,
    "content": [
      {
        "type": "text",
        "text": "{\"ok\":true,\"tool\":\"easycast_screenshot\",\"device\":{\"deviceId\":\"android:9429a549\",\"platform\":\"android\",\"serial\":\"9429a549\",\"model\":\"2211133C\",\"connection\":\"usb\"},\"data\":{\"outputPath\":\"C:\\\\Users\\\\me\\\\.dsh\\\\tmp\\\\easycast-mcp\\\\screenshots\\\\2026-12-16T18-20-14-163Z-9429a549-a1b2c3d4.png\",\"mimeType\":\"image/png\",\"width\":1,\"height\":1,\"bytes\":68,\"sha256\":\"431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460\"}}"
      },
      {
        "type": "image",
        "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "mimeType": "image/png"
      }
    ],
    "structuredContent": {
      "ok": true,
      "tool": "easycast_screenshot",
      "device": {
        "deviceId": "android:9429a549",
        "platform": "android",
        "serial": "9429a549",
        "model": "2211133C",
        "connection": "usb"
      },
      "data": {
        "outputPath": "C:\\Users\\me\\.dsh\\tmp\\easycast-mcp\\screenshots\\2026-12-16T18-20-14-163Z-9429a549-a1b2c3d4.png",
        "mimeType": "image/png",
        "width": 1,
        "height": 1,
        "bytes": 68,
        "sha256": "431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460"
      }
    }
  }
}
```

支持 MCP image content 的客户端可直接显示 `content[1]`；不支持的客户端可以用 `structuredContent.data.outputPath` 打开主机文件。

### 打开通知栏或控制中心

```json
{"jsonrpc":"2.0","id":30,"method":"tools/call","params":{"name":"easycast_notification_panel","arguments":{"device":"android:9429a549","panel":"notifications","action":"open"}}}
```

iOS 仅打开通知中心/控制中心：

```json
{"method":"tools/call","params":{"name":"easycast_notification_panel","arguments":{"device":"ios:<serial>","panel":"control_center"}}}
```

### 长按、按键、自动录屏

```jsonl
{"jsonrpc":"2.0","id":40,"method":"tools/call","params":{"name":"easycast_long_press","arguments":{"device":"android:9429a549","x":540,"y":1200,"durationMs":800}}}
{"jsonrpc":"2.0","id":41,"method":"tools/call","params":{"name":"easycast_press_key","arguments":{"device":"android:9429a549","key":"back"}}}
{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"easycast_record_screen","arguments":{"device":"android:9429a549","durationSec":5,"bitRate":4000000}}}
```

这三个请求的成功 `structuredContent` 分别见 `easycast_long_press`、`easycast_press_key` 与 `easycast_record_screen` 的参数参考。录屏调用会等到约 5 秒录制、拉取和校验全部完成后才返回，默认产物位于 `<输出根>/recordings/<timestamp>-<safeSerial>-<随机值>.mp4`；其余两条请求的 `data` 分别为长按坐标/时长与 `{key:"back", delivered:true}`。

### 文本、应用管理与文件往返

```jsonl
{"jsonrpc":"2.0","id":50,"method":"tools/call","params":{"name":"easycast_input_text","arguments":{"device":"android:9429a549","text":"hello"}}}
{"jsonrpc":"2.0","id":51,"method":"tools/call","params":{"name":"easycast_install_app","arguments":{"device":"android:9429a549","apkPath":"D:\\apks\\demo.apk"}}}
{"jsonrpc":"2.0","id":52,"method":"tools/call","params":{"name":"easycast_uninstall_app","arguments":{"device":"android:9429a549","packageName":"com.example.demo"}}}
{"jsonrpc":"2.0","id":53,"method":"tools/call","params":{"name":"easycast_push_file","arguments":{"device":"android:9429a549","localPath":"D:\\fixtures\\sample.txt","remotePath":"/sdcard/Download/sample.txt"}}}
{"jsonrpc":"2.0","id":54,"method":"tools/call","params":{"name":"easycast_pull_file","arguments":{"device":"android:9429a549","remotePath":"/sdcard/Download/sample.txt"}}}
```

各请求的成功 `structuredContent` 见相应工具的参数参考：`input_text` 成功为 `{characters:5,delivered:true}`（`hello` 5 个码点；若走 Android adb 回退还会多出 `INPUT_FALLBACK` 警告）、安装/卸载为 `installed:true`/`uninstalled:true`，文件往返为 `direction`、路径、`bytes`、`sha256`。安装与卸载是真实改动设备状态的操作，尤其卸载不可撤销；示例只展示请求格式和预期返回形状，是否执行成功以实际返回为准，不要在未确认目标与备份前照搬。`pull_file` 省略 `outputPath` 时自动写到 `<输出根>/pulled/` 下的托管文件名。若显式使用 `D:\apks`、`D:\fixtures` 等外部根，先在配置中加入已有目录；托管目录内的显式路径无需额外配置。

### 典型失败：iOS 不支持能力

向已连接、可用的 iOS 设备调用仅支持 Android 的录屏工具（示例请求；本机无 iOS 真机，下列错误 envelope 是按最终实现与离线 fake 测试推得的预期结构，不是 iPhone 真机采集）：

```json
{"jsonrpc":"2.0","id":60,"method":"tools/call","params":{"name":"easycast_record_screen","arguments":{"device":"ios:<串号>","durationSec":5}}}
```

响应是 JSON-RPC `result`（不是 `error`），`result.isError: true`，`content` 为单个 text 元素且 `text` 与 `structuredContent` 同值。`structuredContent`：

```json
{
  "ok": false,
  "tool": "easycast_record_screen",
  "error": {
    "code": "NOT_SUPPORTED",
    "message": "iPhone 不支持 record_screen：iPhone sidecar 只提供 HEVC 实时流，不提供 MP4 录屏或文件导出能力",
    "details": {
      "platform": "ios",
      "operation": "record_screen",
      "reason": "iPhone sidecar 只提供 HEVC 实时流，不提供 MP4 录屏或文件导出能力"
    },
    "retryable": false
  }
}
```

`<串号>` 处应替换为 `easycast_list_devices` 返回的真实 `deviceId`（含 `ios:` 前缀）；错误 envelope 的 `details` 形式为 `{platform, operation, reason}`。同类 iOS 不支持操作都使用 `NOT_SUPPORTED`。若 iOS 设备本身不可用或不匹配，可能先得到 `DEVICE_NOT_FOUND`、`DEVICE_OFFLINE`、`SESSION_ERROR`；`NOT_SUPPORTED` 的前提是目标 iOS 设备可用并进入对应工具分支。

### 典型失败：Android 不支持控制中心

以下为真实 stdio 入口对在线 Android 设备调用 `easycast_notification_panel`、`panel: "control_center"` 采集的完整 `result.structuredContent`（外层为 `isError: true`、`content[0].text` 同值）：

```json
{
  "ok": false,
  "tool": "easycast_notification_panel",
  "error": {
    "code": "NOT_SUPPORTED",
    "message": "Android 不支持 notification_panel：Android 状态栏命令仅支持 notifications 与 quick_settings 的打开及 close，不支持 control_center",
    "details": {
      "platform": "android",
      "operation": "notification_panel",
      "reason": "Android 状态栏命令仅支持 notifications 与 quick_settings 的打开及 close，不支持 control_center"
    },
    "retryable": false
  }
}
```

### 典型失败：安全锁屏不绕过

若安卓设备仍被 PIN、图案、密码或生物识别保护，调用 `easycast_unlock`：

```json
{"jsonrpc":"2.0","id":61,"method":"tools/call","params":{"name":"easycast_unlock","arguments":{"device":"android:9429a549"}}}
```

按实现返回的 `structuredContent`（并非在真机设置安全锁屏后采集；该分支由离线测试覆盖）：

```json
{
  "ok": false,
  "tool": "easycast_unlock",
  "error": {
    "code": "UNLOCK_REQUIRES_USER",
    "message": "设备仍处于安全锁屏（PIN / 图案 / 密码 / 生物识别），工具不会绕过凭据；请在手机上手动解锁后重试",
    "details": { "screenOn": true, "locked": true },
    "retryable": false
  }
}
```

注意工具可能已执行过唤醒、普通系统解除与上滑手势，但不会尝试猜测或绕过凭据；`details.screenOn` 也可能是 `false`。这是预期保护，不是命令注入失败。请用户本人解锁后可继续调用其他工具；若状态无法确认则得到 `COMMAND_FAILED`。

### 典型失败：路径不在白名单

如果 `D:\secret\app.apk` 既不在托管输出目录、也不在 `mcpAllowedPaths` / `EASYCAST_MCP_ALLOWED_PATHS` 的任何已有允许根下（不论该根外文件是否存在，均先拒绝）：

```json
{"jsonrpc":"2.0","id":62,"method":"tools/call","params":{"name":"easycast_install_app","arguments":{"device":"android:9429a549","apkPath":"D:\\secret\\app.apk"}}}
```

以下为真实 stdio 入口采集的 `result.structuredContent`（外层 `isError: true`、`content[0].text` 同值）：

```json
{
  "ok": false,
  "tool": "easycast_install_app",
  "error": {
    "code": "PATH_NOT_ALLOWED",
    "message": "本地APK 文件不在允许的目录内：D:\\secret\\app.apk。请把文件放到托管输出目录，或在配置 mcpAllowedPaths / EASYCAST_MCP_ALLOWED_PATHS 中加入该目录后重试",
    "details": { "path": "D:\\secret\\app.apk" },
    "retryable": false
  }
}
```

插件不会安装该 APK。把确有必要的已存在根目录加入配置并重载插件后重新调用，或把允许的素材放到托管输出目录/允许根内；不要把白名单设成整个盘符根目录。注意失败 envelope 固定为 `{ok:false, tool, error}`，不含 `device`、`data` 或 `warnings`；成功 envelope 才带 `data`（及适用时的 `device`）。

## 错误码与排查

所有工具级失败都返回 `isError: true` 的 `CallToolResult`，`structuredContent.error.code` 是下表 14 个工具错误码之一；`TIMEOUT` 表示设备/命令超时，`INTERNAL_ERROR` 表示工具执行中的未预期内部异常。**工具级错误不出现在 JSON-RPC 顶层 `error` 中**；顶层的 `-32700`、`-32600`、`-32601`、`-32602` 只对应解析/非法请求/方法/工具名问题。JSON-RPC 外层在极少数未预期异常时可能使用标准 `-32603`（Internal error）；工具层捕获到的异常按表中 `INTERNAL_ERROR` 的 `isError: true` 结果返回。

| 错误码 | `retryable` | 常见含义 | 建议处理 |
| --- | --- | --- | --- |
| `INVALID_PARAMS` | `false` | 缺少必填参数、类型/枚举/长度不符、多余字段、时长/码率越界、坐标越出当前屏幕、包名或远程路径不合法、文件后缀不符或超限 | 按 `tools/list` 的 schema 与本文范围修正请求；坐标先读 `easycast_get_device_state` |
| `PATH_NOT_ALLOWED` | `false` | 主机输入/输出路径不在规范允许根内，或经符号链接解析到根外 | 放进托管输出根，或把确有必要的现有目录加入 `mcpAllowedPaths` / `EASYCAST_MCP_ALLOWED_PATHS`；省略输出路径使用托管目录 |
| `FILE_NOT_FOUND` | `false` | 允许根内的本地输入文件不存在，或路径不是普通文件 | 检查输入文件路径、类型与是否被移动；设备端文件缺失通常表现为 `COMMAND_FAILED` |
| `FILE_IO_ERROR` | `false` | 主机文件系统操作失败：无法创建托管目录/显式输出父目录、无写权限、文件被占用、读取文件计算摘要失败等 | 检查写权限、空间、目录占用、符号链接与 `message`/`details` |
| `DEVICE_NOT_FOUND` | `false` | 没有发现设备，或显式 `device` 无法匹配；`details.candidates` 给出当前发现结果 | 检查数据线、调试授权、Apple 驱动服务；用 `easycast_list_devices` 取准确 `deviceId`/`serial` |
| `DEVICE_AMBIGUOUS` | `false` | 多台可用设备且无默认焦点却省略 `device`，或裸 `serial` 命中多台 | 从 `details.candidates` 选一台传入完整 `device`，或先 `easycast_select_device` |
| `DEVICE_OFFLINE` | `true` | 显式/唯一目标离线、未授权、处于非可用状态，或 iPhone `online=false`、会话未就绪 | 重新插线、解锁、确认 USB 调试授权或 Apple 服务后重试；查看 `available` 与 `details` |
| `ADB_UNAVAILABLE` | `true` | 找不到/不能执行 `adb`、`adb version` 检查失败或超时、platform-tools 正在准备、Android 工具原语未就绪 | 检查 `adbPath`（宿主）或 `ADB_PATH`（stdio）、插件自带 platform-tools；可运行 `npm run fetch:tools` 或稍后重试 |
| `SESSION_ERROR` | `true` | 自动确保/等待/激活 scrcpy 或 iOS sidecar 会话失败，或向已确认的会话下发控制时失败 | 查看 `message`/`details.reason`；确认设备解锁、投屏会话能建立；必要时先由用户连接/重连 |
| `NOT_SUPPORTED` | `false` | 当前平台、会话模式或字符集不支持该工具/组合（如 iOS 录屏、Android 控制中心、无 scrcpy 时输入中文或特殊 ASCII、iOS 非映射字符） | 参考平台矩阵与 `details.operation`/`reason`；改用受支持能力或让用户手动完成 |
| `UNLOCK_REQUIRES_USER` | `false` | 设备仍处于有安全凭据保护的锁屏，工具不会绕过凭据 | 请用户本人在手机上解锁；之后重新调用其他工具 |
| `COMMAND_FAILED` | `false` | 底层 `adb`/设备/sidecar 命令失败或结果未达预期（安装/卸载输出失败、设备路径不存在、非有效 PNG、空录屏、解锁状态无法确认等） | 查看 `message/details` 中截短的底层输出；确认设备状态、包名、路径或厂商限制 |
| `TIMEOUT` | `true` | 设备或底层命令在时限内未完成（例如 `adb version`、状态读取、截屏、录屏超时） | 检查设备响应与连接；有副作用操作先确认设备状态再决定重试 |
| `INTERNAL_ERROR` | `false` | 工具执行中出现未预期的内部异常 | 查看 `message` 与插件日志；保留请求与输出反馈。不要在未确认副作用前自动重发 |

`retryable: true` 仅出现在 `DEVICE_OFFLINE`、`ADB_UNAVAILABLE`、`SESSION_ERROR`、`TIMEOUT` 这四类；其余 10 个工具级错误为 `false`。它表示在条件改变后重试**可能**成功，不是对操作幂等性或自动重试的许可。`message` 最长截到 2,000 个字符，`details` 里的长输出、数组、深层嵌套也有限制与截断；详见各错误示例。

建议排查顺序：

1. `easycast_list_devices` 能否看到设备、`available` 是否为 `true`，确定问题是发现、路由还是单项能力。
2. 读 `structuredContent.error.code`、`message`、`details`、`retryable`，不要解析本地化错误文案。
3. 若为 `NOT_SUPPORTED`，对照平台矩阵；若为路径类，检查白名单与输出目录；若为锁屏类，先由用户解锁。
4. 宿主 HTTP 请求返回 `403` 或非 JSON-RPC 响应时，检查是否通过本机回环与正确路径访问；stdio 返回解析错误时，检查客户端是否把日志写入了 `stdin` 或把 `stderr` 混入协议流。

## 验证范围与已知限制

### 平台能力边界

- **未提供多物理显示屏选择**：v1 的 `easycast_get_device_state` 只读列出 Android `screen.displays`，触控、截图、录屏等仍针对当前方向的主显示；不要期待传入 display id。虽然设备侧 `input -d` 等底层能力存在，v1 没有将其暴露为 MCP 参数，避免在多屏（含车机/虚拟显示）时把输入静默发往错误屏幕。
- **未暴露旋转操作**：插件已有旋转能力，但 v1 MCP 工具表不含 rotate；需要旋转时仍用侧边栏工具栏或既有接口。MCP 只读取当前 `rotation` 与对应宽高并据此校验坐标，iOS 按当前旋转换算 HID，Android 按当前屏幕注入。
- **iOS 限制与原因**（现有 CoreDevice sidecar 的实际能力边界，不是临时超时）：
  - 截屏：sidecar 只提供 HEVC 实时视频流与 HID 控制，不提供静态 PNG 截取，返回 `NOT_SUPPORTED`；录屏：只提供实时流，不提供 MP4 封装或文件导出，返回 `NOT_SUPPORTED`。
  - 安装/卸载应用：sidecar 不提供 IPA 安装或应用卸载，返回 `NOT_SUPPORTED`。
  - 文件上传/下载：sidecar 不提供文件推送/拉取通道，返回 `NOT_SUPPORTED`。
  - 亮屏/熄屏：现有锁屏按钮只是按键切换，无法确认或保证幂等进入点亮/熄灭状态，所以二者均 `NOT_SUPPORTED`；解锁需要用户凭据/生物识别，工具不绕过、不模拟，返回 `NOT_SUPPORTED`。
  - 按键：仅映射已有 Home、最近任务/应用切换器、音量增/减；`back` 与 `volume_mute` 没有对应受支持控制，返回 `NOT_SUPPORTED`。
  - 文本：只支持现有 HID 键表可映射的 ASCII（含空格、换行、制表符与标点），其它控制字符及所有非 ASCII 在注入前整次 `NOT_SUPPORTED`，不会部分发送。iOS 键盘中文组字不在 MCP 承诺内。
  - 通知：sidecar 只实现左上/右上拉下打开通知中心/控制中心；`quick_settings` 与任何 `close` 都 `NOT_SUPPORTED`，不会退化成开关其它面板。
  - 点按、长按、滑动、受支持按键、通知中心/控制中心 open、可映射 ASCII 输入可用，但依赖设备解锁、开发者模式、信任与可用 sidecar。真实 iPhone 尚未在本机验收，详见下节。
- **Android 限制与原因**：`control_center` 在 Android 系统状态栏命令中没有对应能力，`notification_panel` 返回 `NOT_SUPPORTED`；只支持通知栏与快捷设置的打开及 `close` 折叠。`easycast_screen_on` / `easycast_screen_off` / `easycast_unlock`、录屏、安装/卸载与文件传输只面向 Android，对可用 iOS 设备请求时返回 `NOT_SUPPORTED`。
- 平台矩阵中的不支持项通过工具级 `NOT_SUPPORTED` 明确报告；iOS `get_device_state` 的未知项用 `null` 加 `STATE_PARTIAL` 警告，不会猜测或显示成成功值。`list_devices` 中 provider 不可用则是成功返回数据加 `ANDROID_UNAVAILABLE`/`IOS_UNAVAILABLE` 警告，而不是 `NOT_SUPPORTED`。

### 本机验证与已知限制

> 本节区分“独立验收通过”“开发阶段抽验”与“未通过/未验证”；未通过或未验证项不得在其它文档、发布说明或交付汇报中写成通过。事故与完整证据由独立验证角色保存在仓库外的验收目录（`FINAL-REPORT.md`、`INCIDENT-timeline.md` 及同次日志、截图、录屏），不属于 npm 发行包内容。

#### 自动化、协议与打包（独立验收通过）

- `npm run check` 退出 `0`：全部新增/既有源码语法检查与 `npm run build:check`（客户端 bundle 与源码一致）通过。
- `npm test` 退出 `0`：原有 7 个投屏/平台回归脚本共 **37/37** 通过，`scripts/mcp-protocol.test.mjs` **23/23** 通过，`scripts/mcp-tools.test.mjs` **30 passed / 0 failed**。
- `node --test test/session-manager.test.mjs`：**12/12** 通过。
- 独立于实现方的协议/schema/负向套件：**119/119** 通过，覆盖真实 stdio、18 个工具 schema 逐字段比对、`-32700`/`-32600`/`-32601`/`-32602` 分层、业务错误 envelope、路径白名单/越界/扩展名限制、ADB 不可用子进程等。
- 独立宿主 HTTP 套件：**22/22** 通过（真实回环 listener + `createHostMcpRoute` handler + 真实 runtime：初始化、发现/调用、`202` 通知、同源、`405`/`415`/`413`、畸形 JSON、1 MiB 上限等）。
- `npm pack --dry-run` 退出 `0`：`lib/mcp/*`、新增 provider 文件与 `docs/mcp.md` 均在分发包清单内；封闭测试不替代真实设备与真实 iPhone 验证。

#### Android 真机独立验收（低风险子集通过）

以下均由独立验证角色执行，并在每步前只读确认设备处于 `Awake` 且未停在锁屏界面，关键界面截图经人工目检：

- **设备与路由**：多设备发现、选屏/默认焦点不变性 **11/11**；三台在线设备（含带空格与括号的 mDNS 无线 serial 归一/恢复）只读发现与显式 `device` 定向 **5/5**。
- **按键、手势与文本**：`back`/`home`/`recents` 按键 **6/6**；`easycast_tap`、`easycast_long_press` 与唯一经窄授权的 ASCII `easycast_input_text` **10/10**，清理/回桌面 **5/5**。输入 `easycast verify 123` 逐字上屏，长按弹出文字选择菜单，随后文本已清除并回到桌面。
- **`easycast_swipe`**：**6/6**，截图确认列表真实滚动。
- **`easycast_screenshot`**：**10/10**，托管输出与显式输出均为真实 PNG（`1080×2400`），校验文件、SHA-256、base64 图片内容与 `structuredContent` 不含 base64。
- **`easycast_notification_panel`**：**6/6**，Android 通知栏与快捷设置真实展开/收起，未点击任何开关；控制中心 `NOT_SUPPORTED` 已独立验证。
- **`easycast_push_file` / `easycast_pull_file`**：最终 **16/16**，覆盖两个允许根、显式嵌套路径与托管输出、设备端 `sha256sum`/`wc` 核对、拉回文件逐字节一致、哈希一致；自建远端文件与目录均已清理。
- **`easycast_record_screen`**：最终 **11/11**，导出真实可解析 MP4（含 `ftyp`/`mdat`/`moov`，`mvhd` 时长约 `2.6216s` / `1.46s`），设备临时录制文件无残留。
- **最终现场只读复核**：`9429a549` 已由用户手动解锁，状态为 `Awake`、`isKeyguardShowing=false`、焦点回到 `com.miui.home` 桌面；无 scrcpy/测试 `app_process`、无 `/data/local/tmp/easycast-*` 残留、自建探针 `pm path` 为空、已安装包数恢复为 `511`，三台 Android 在线。

#### 未通过或未验证（不得写成通过）

- **`easycast_screen_off → easycast_screen_on → easycast_unlock`**：独立验收中 `easycast_screen_off` 返回成功并确认设备 `mWakefulness=Dozing`；随后只读 `get_device_state` 返回 `screenOn:false, locked:true`。调用 `easycast_screen_on` 后约 **205ms**，MCP stdio 子进程无 JSON-RPC 响应、stderr 为空直接退出，退出码 **`3221226505`（`0xC0000409`）**。独立 `adb keyevent 224` 仅使设备 `Awake`，设备实际配置有 PIN/指纹并停在“请用数字密码或指纹解锁”的安全锁屏，之后由用户本人手动解锁。**这三项的真机复测已永久冻结**：不再制造 Dozing/安全锁屏，不设置锁屏凭据、不猜测 PIN、不绕过锁屏。
  - **根因仅为高置信度假设（待证）**：离线源码检查未发现 `screen_on` 会抛出可捕获的 JS 异常或触发该原生退出码的路径；当前 Windows 11 Build 26300 + Node `v24.15.0` 与 Node 上游 Windows native fast-fail 问题（`STATUS_STACK_BUFFER_OVERRUN`）环境吻合。但没有 native dump/故障模块，不能 100% 证明具体原生帧，也不能完全排除其它环境因素；**不认定为已证根因，不认定为 `screen_on` 业务逻辑错误**。
  - **离线证据边界**：用只读捕获的 `dumpsys` 输出与 fake-adb 回放，继承或清除 `NODE_OPTIONS` 时真实 `stdio.js` 的 `list_devices → get_device_state → screen_on` 均可正常返回；`unlock` 在离线 fake 的安全锁屏下返回 `UNLOCK_REQUIRES_USER`、`retryable:false`，未输入凭据。离线通过不替代真机证据，`screen_on`/`screen_off`/`unlock` 的真机成功路径不能声明已验收。开发阶段自测“亮屏/已解锁设备解锁成功”仅作参考，不计入独立真机通过。
  - **安全提示**：`locked:false` 只表示当前没有锁屏遮挡，不代表设备没有设置 PIN/图案/密码/指纹。`screen_on` 只发送唤醒；遇到安全锁屏应停止并由用户本人在手机上解锁。
- **音量键真实效果**：`easycast_press_key` 的 `volume_up`/`volume_down`/`volume_mute` 映射键码 `24`/`25`/`164`，返回 `delivered:true` 只表示按键事件已成功下发。独立验收在该机观察到 `STREAM_MUSIC` 始终为 `index=0`、`Muted=true`、`Muted Internally=false`，没有可观察音量变化；真实效果**未证实**，不能据此认定键码映射错误，也未再重测。是否受当前无媒体播放/音频焦点、OEM 策略或路由影响尚无定论。
- **`easycast_install_app` / `easycast_uninstall_app` 成功链**：自建无害探针 `dev.easycast.mcpverify`（8532 字节）安装前不存在；`easycast_install_app` 被 OEM 拒绝：`INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`，工具将其映射为可读 `COMMAND_FAILED`（含输出/exitCode）。未绕过厂商权限、未重复强装；探针始终未安装，`pm path` 为空、已安装包数不变。卸载不存在包返回 `COMMAND_FAILED`（`Failure [DELETE_FAILED_INTERNAL_ERROR]`），错误路径通过；**安装→核对→卸载成功链未通过**，且无残留。
- **iOS 真机未在本机实测**：开发/验证环境没有可用的 Apple Mobile Device Service（`list_devices` 返回“未检测到 Apple Mobile Device Service”）、`usbmuxd`（`127.0.0.1:27015` 不通）、没有 iPhone，也没有可运行的 iOS 运行时。因此标为 iOS 的成功路径与错误 envelope 是按现有 sidecar 能力适配并由离线 fake/单元测试验证的预期结果，不是 iPhone 真机采集。iOS 真机验收需在具备 iPhone（iOS 27+、已开启开发者模式、已点击信任此电脑、保持解锁且 iOS 运行时可用）的环境中进行；在具备这些条件前，不应把本页 iOS 工具描述当作真机通过声明。
- **Unicode/emoji 文本与剪贴板副作用**：`easycast_input_text` 的 Unicode/emoji 分支**未做独立真机注入**，仅由离线/实现方测试覆盖；独立真机只按窄授权执行了唯一 ASCII 字符串 `easycast verify 123`。Android 主路径会强制 `SET_CLIPBOARD` 从而覆盖设备剪贴板，该次测试后剪贴板被覆盖为 `easycast verify 123`，**原内容不可恢复**；开发阶段自测还曾输入中文并同样覆盖剪贴板，但这不计作独立真机 Unicode 证据。调用方不得通过此工具传递不需要设备获得的秘密。
- **非阻断建议**：`tools/list` 的 `inputSchema` 中有 21 个非 `device` 属性缺少 `description`（独立协议套件 advisory），不影响工具发现、参数校验或调用，未修改冻结契约。
- **stdio 信号清理**：关闭输入（EOF）会等待在途请求结束、释放运行时并退出，已测试；对 `SIGINT`/`SIGTERM` 也注册了清理处理，但 Windows 下未做操作系统级信号注入验证。宿主 HTTP 是持久 DSH 进程内路由，stdio 则是独立子进程，两者的会话和默认焦点不相通。

#### 设备能力快照（非兼容保证）

- 本机验收环境 `adb` 为 `D:\Android\platform-tools\adb.exe`（37.0.0），曾观察到三台在线 Android：USB Xiaomi `2211133C`（serial `9429a549`，Android 17/SDK 37，1080×2400，含虚拟显示信息）、USB Xiaomi `M2105K81AC`（serial `b40b9a64`，Android 14/SDK 34，1600×2560）、无线 HONOR `AAP-AN00`（Android 17/SDK 37，1272×2800；`adb` mDNS 曾出现重复服务名，其中一条含 ` (2)` 与空格）。验收期间设备曾掉线，故文档/报告中的设备数与列表是当次快照，不是固定值。
- 设备是否在线、序列号是否出现重复 mDNS 名、厂商是否允许某命令、OEM 是否允许安装，都可能随插拔、无线网络、系统版本与设备策略变化。请以 `easycast_list_devices` 和每次工具返回为准；不要外推到所有 Android 机型。

### 与旧用法的兼容边界

- 旧 HTTP 路由 `/dsh-adb-easycast/api/status`、`/connect`、`/disconnect`、`/activate`、`/select`、`/control`、`/adb/*`、`/stream`，以及 worklet/engine 资源路径的语义、方法和响应均未改变；MCP 是新增的 `/dsh-adb-easycast/mcp`，不在旧 `/api` 下，也不会得到 `/dsh-phone-mirror/mcp` 别名。
- 旧客户端 UI bundle 不需要更新；旧配置不填新字段时，`mcpEnabled` 为 `true`、`mcpAllowedPaths` 为空、`mcpOutputDir` 为空，侧边栏行为保持原样。
- 旧 `/control` 仍只作用于当前焦点设备。MCP 的显式 `device` 定向不会绕过这条旧语义，也不会把 `/control` 变成任意设备入口。
- 宿主 MCP 改变默认焦点后，`/api/control` 等依赖焦点的旧接口会跟随共享 `hub.activeId`；这是既有焦点模型的延续，不是破坏兼容。对兼容性敏感时，可把 `mcpEnabled` 设为 `false`，改用进程隔离的 stdio。
