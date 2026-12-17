# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
`dsh-adb-easycast` 是基于上游 [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror) 的 `v0.2.4` / `main` 衍生的独立增强版本，发布在 [`shy786484/dsh-adb-easycast`](https://github.com/shy786484/dsh-adb-easycast)。`0.3.0` 曾沿用上游包名 `dsh-phone-mirror`；从 `0.4.0` 起公开仓库名、发行包名与文档品牌统一为 `dsh-adb-easycast`；`0.5.0` 起安装与运行身份也完全独立，可与旧插件共存；`0.6.0` 新增可选 MCP 工具服务（宿主 HTTP 与独立 stdio）。

## [0.6.0] - 2026-12-17

### Added

- **共用 JSON-RPC 2.0 服务与 18 个 `easycast_*` 工具**：`lib/mcp/server.js` 提供 `initialize`、`ping`、`tools/list`、`tools/call`、协议版本协商、标准错误与防原型污染；`lib/mcp/tools.js` 注册 `easycast_list_devices`、`easycast_select_device`、`easycast_get_device_state`、`easycast_tap`、`easycast_long_press`、`easycast_swipe`、`easycast_screenshot`、`easycast_press_key`、`easycast_screen_on`、`easycast_screen_off`、`easycast_unlock`、`easycast_record_screen`、`easycast_install_app`、`easycast_uninstall_app`、`easycast_notification_panel`、`easycast_input_text`、`easycast_push_file`、`easycast_pull_file`。成功 envelope 为 `{ok:true,tool,device?,data,warnings?}`（`content[0].text` 与 `structuredContent` 同步，截图另附 MCP image 且 `structuredContent` 不含 base64）；失败为 `isError:true` 的 `{ok:false,tool,error:{code,message,details?,retryable}}`。共 14 个工具错误码：`INVALID_PARAMS`、`PATH_NOT_ALLOWED`、`FILE_NOT_FOUND`、`FILE_IO_ERROR`、`DEVICE_NOT_FOUND`、`DEVICE_AMBIGUOUS`、`DEVICE_OFFLINE`、`ADB_UNAVAILABLE`、`SESSION_ERROR`、`NOT_SUPPORTED`、`UNLOCK_REQUIRES_USER`、`COMMAND_FAILED`、`TIMEOUT`、`INTERNAL_ERROR`；仅 `DEVICE_OFFLINE`/`ADB_UNAVAILABLE`/`SESSION_ERROR`/`TIMEOUT` 为 `retryable:true`。
- **宿主内 HTTP 入口（无状态）**：新增只读同源 `POST /dsh-adb-easycast/mcp`，挂载于 DSH Web 服务；非回环/跨源 `403`、非 POST `405`、非 JSON `415`、正文超过 **1 MiB** `413`，单对象 JSON-RPC 不接受批量，无 SSE、不保存 MCP 会话，通知返回 **`202`** 空正文。与侧边栏共用既有会话中心和默认焦点；由新配置 `mcpEnabled`（默认 `true`）控制是否注册。原有 `/dsh-adb-easycast/api/*`、旧兼容别名、客户端 bundle 与旧配置默认值保持不变。
- **独立 stdio 入口（NDJSON）**：新增 `easycast-mcp` bin（`lib/mcp/stdio.js`），一行一条 UTF-8 JSON-RPC，**`stdout` 仅写合法 JSON-RPC**，诊断/警告只写 `stderr`，通知无响应行，按 `id` 关联不保证顺序；EOF/终止信号释放本进程会话；Windows 下未做 OS 级信号注入实测。通过 `ADB_PATH`、`EASYCAST_MCP_ALLOWED_PATHS`、`EASYCAST_MCP_OUTPUT_DIR` 配置，拥有独立进程内设备会话，不受宿主 `mcpEnabled` 影响。
- **主机文件边界与托管产物**：新增 `mcpAllowedPaths`（默认 `[]`，只接受实际存在的绝对目录并取规范真实路径；`EASYCAST_MCP_ALLOWED_PATHS` 追加）供 APK 安装、本地上传与显式输出路径使用；`mcpOutputDir`（默认空，依次回退 `EASYCAST_MCP_OUTPUT_DIR` 与 `<DSH_HOME 或 ~/.dsh>/tmp/easycast-mcp`）本身也是始终允许的托管输出根，接收省略输出路径的截图、录屏与拉取文件，返回规范绝对路径、实际字节数和 SHA-256。所有主机输入/输出规范真实路径必须位于允许根内，拒绝越界符号链接（`PATH_NOT_ALLOWED`）；扩展名校验 `.apk`/`.png`/`.mp4` 不区分大小写（`pull_file` 输出不限定），APK 上限 **1 GiB**、上传文件上限 **2 GiB**；托管输出命名到 `screenshots/`、`recordings/`、`pulled/`（`<timestamp>-<safeSerial>-<随机值>`，拉取保留清理后的远端 basename）。`mcpOutputDir` 不是安全隔离沙箱。
- **多设备路由与平台适配**：工具可选 `device` 接受 `deviceId` 或 `serial`，显式传入不改变默认焦点；省略时按默认焦点 → 唯一可用/在线设备解析，多台且无默认返回 `DEVICE_AMBIGUOUS`（`details.candidates` 为设备摘要对象数组）；仅 `easycast_select_device` 修改默认焦点。Android 工具层实现全部 18 项，常规操作直接经 `adb`，`input_text` 优先自动确保 scrcpy 会话并强制 `SET_CLIPBOARD` 粘贴全部文本（ASCII/中文/Unicode，**覆盖设备剪贴板**）；仅 scrcpy 不可用/降级且为不含 `%` 的纯可打印 ASCII 时回退 `adb input text` 并附 `INPUT_FALLBACK` 警告（IME 可能改写），其余整次 `NOT_SUPPORTED`。`notification_panel` 在 Android 支持通知栏/快捷设置 open/close、`control_center` 为 `NOT_SUPPORTED`。iOS 仅复用现有 sidecar 可做项（点按/长按/滑动/映射按键/通知或控制中心 open/映射 ASCII 文本/会话），其余（截图、录屏、安装卸载、推拉文件、亮熄屏、解锁、不支持的按键/面板/字符）明确 `NOT_SUPPORTED`。
- **MCP 文档**：新增 [docs/mcp.md](docs/mcp.md)，覆盖两种传输、配置与环境变量、白名单/托管产物、协议与结果模型、多设备选择、18 工具逐项 title/参数/返回/示例/平台矩阵、14 个工具错误码及 `retryable`；中英文 README 补充共用服务、两种接入、18 个工具名、错误与多设备规则、路径边界、平台适配和如实验收范围。

### Compatibility

- MCP 是叠加能力：不改变旧 `/dsh-adb-easycast/api/*`（含 `/status`、`/connect`、`/disconnect`、`/activate`、`/select`、`/control`、`/adb/*`、`/stream` 及 worklet/engine 资源）的路径、方法或语义，旧 `/control` 仍只发往当前焦点设备。
- 不新增第三方运行时依赖；会话中心提取到 `lib/core/session-hub.js` 供宿主与 stdio 共用，宿主继续导出原有符号；新增后台连接 `activate:false` 与按设备 `dispatch`，旧客户端未传新选项时保持原有焦点/控制语义。
- iOS 能力沿用现有 CoreDevice sidecar，仅通过模拟测试验证；iOS 真机验收不在本机范围内，详见 [docs/mcp.md](docs/mcp.md) 的“验证范围与已知限制”。

### Verification（独立验收结果）

- **自动化与协议通过**：`npm run check` 退出 0（全部源码语法检查 + `build:check`）；`npm test` 退出 0（原有 7 脚本 **37/37** + `mcp-protocol` **23/23** + `mcp-tools` **30 passed / 0 failed**）；`node test/session-manager.test.mjs` **12/12**；独立协议/schema/负向套件 **119/119**；独立宿主 HTTP 套件 **22/22**；`npm pack --dry-run` 退出 0 且包含 `lib/mcp/*` 与 `docs/mcp.md`。
- **Android 真机独立验收：低风险子集通过**（每步先只读确认 Awake 且无锁屏遮挡，关键截图人工目检）：多设备发现/选屏/焦点不变性 11/11；三设备含空格括号 mDNS serial 只读发现与定向 5/5；`back/home/recents` 按键 6/6；`tap`/`long_press`/唯一窄授权 ASCII `input_text` 10/10（清理回桌面 5/5，精确输入 `easycast verify 123`）；`swipe` 6/6；`screenshot` 10/10（真实 PNG 1080×2400，托管与显式路径、文件/哈希/base64/结构化无 base64）；`notification_panel` 6/6（通知栏/快捷设置真实开合）；`push_file`/`pull_file` 最终 16/16（两允许根、哈希与逐字节一致、设备临时件清理）；`record_screen` 最终 11/11（真实可解析 MP4 `ftyp/mdat/moov`，设备临时件无残留）。最终只读现场：`9429a549` 为用户解锁后的 `Awake`、非锁屏、`com.miui.home` 桌面；探针未安装、无 scrcpy/测试进程、无 `/data/local/tmp/easycast-*`、包数 511、三台 Android 在线。
- **未通过/未验证（不得写成通过）**：
  - **`screen_off → screen_on → unlock`**：独立验收中 `easycast_screen_off` 成功并进入 Dozing；随后 `easycast_screen_on` 调用约 **205ms** 后 MCP stdio 子进程异常退出，退出码 **`3221226505`（`0xC0000409`）**，无 JSON-RPC 回包、stderr 为空，设备停在需要 PIN/指纹的安全锁屏，由用户手动解锁。真机复测**永久冻结**。离线 fake-adb 回放 `screen_on` 正常（继承/清除 `NODE_OPTIONS` 均通过），离线 `unlock` 在安全锁屏返回 `UNLOCK_REQUIRES_USER` 且不输入凭据；均不替代真机。根因仅记为**高置信度假设（当前 Windows 11 Build 26300 + Node v24.15.0 原生 fast-fail，缺 native dump，未证；不认定为 `screen_on` 业务逻辑错误）**。`locked:false` 不代表无锁屏凭据，`screen_on` 只唤醒不解除安全锁。
  - **音量键真实效果未证实**：`volume_up/down/mute` 返回 `delivered:true`（仅按键事件成功下发），该机 `STREAM_MUSIC` 始终 `index=0 / Muted=true`，无可观察变化；不认定键码映射 bug，未重测。
  - **安装/卸载成功链未通过**：自建探针 `dev.easycast.mcpverify` 安装被 OEM 拒绝 `INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`，工具正确返回可读 `COMMAND_FAILED`；探针始终未安装、无残留，卸载不存在包返回 `COMMAND_FAILED`（错误路径通过）。
  - **iOS 无真机**：仅离线 fake/单元测试，未做真实 iPhone 验证。
  - **Unicode/emoji `input_text` 未独立真机注入**：仅离线/实现方测试；唯一授权 ASCII 注入覆盖设备剪贴板为 `easycast verify 123`，**原内容不可恢复**（Android 主路径覆盖剪贴板为已知行为）。
  - **21 个非 `device` schema 属性缺 `description`**：独立协议套件 advisory，非阻断建议。
- 文档采集与限制详见 [docs/mcp.md 的本机验证与已知限制](docs/mcp.md#本机验证与已知限制)；独立验收证据保存在仓库外，不随包分发。

## [0.5.0] - 2026-12-16

### Fixed

- **卸载旧插件后无法独立加载**：`0.4.0` 的 npm 包名已是 `dsh-adb-easycast`，但 `cordis.patch.yml` 仍插入 `id/name: dsh-phone-mirror`，宿主导出 `name` 与客户端 bundle id 也仍旧；DSH 会尝试导入不存在的 `dsh-phone-mirror` 包。现将这些安装、加载与界面注册标识全部改为 `dsh-adb-easycast`。
- **与旧插件共存发生冲突**：旧插件和新插件曾争用同一 Cordis 条目、客户端模块、页签、CSS id、API 路由与 Worklet/Worker 路径，后加载者会报 `duplicate exact route` 或被覆盖。新插件现使用独立命名空间，两包可同时安装、分别连接设备并各自列出自己的会话。

### Changed

- `package.json` 升至 `0.5.0`；`cordis.patch.yml` 的 `id`/`name`、`lib/index.js` 导出的 `name`、`lib/client.js` 的 `__ModuleLoader__` id 与页签 id/kind/CSS id 全部使用 `dsh-adb-easycast`。
- 宿主规范路径迁移到 `/dsh-adb-easycast/api`、`/dsh-adb-easycast/audio-worklet.js` 与 `/dsh-adb-easycast/engine-worker.js`，客户端同步使用新路径。
- 仅当旧插件未安装时才注册历史 `/dsh-phone-mirror/...` 兼容别名；共存时旧路径由旧插件自己注册，新插件不会抢占。检测同时参考实际 `--profile`、当前 `DSH_HOME` 与 `DSH_PROFILE_DIR`，避免继承旧环境变量导致误判。

### Compatibility

- `localStorage` 窗口尺寸键仍为 `dsh-phone-mirror:window-sizes:v1`，已保存尺寸无需迁移；`DSH_PHONE_MIRROR_IOS_PYTHON` / `PHONE_MIRROR_*` 环境变量、Android scrcpy 远端 jar 名、iOS 运行时可选依赖包名与缓存路径保持不变。
- `dsh-adb-easycast` 不声明或自动安装 `dsh-phone-mirror`；旧插件配置、单设备流程、`tabId` 清理与多设备接口语义不变。
- 旧的 `/dsh-phone-mirror/api` 路由不再是新插件与旧插件共存时的新插件入口，新客户端与外部调用方应使用 `/dsh-adb-easycast/api`；卸载旧插件后旧路径别名可用。

### Verification

- 隔离 `DSH_HOME` 复现 `0.4.0` 单装失败，并验证修复后的 `0.5.0` 单装可启动、规范接口与旧路由别名均返回 `200`。
- 在同一隔离 profile 同时安装旧 `dsh-phone-mirror@0.3.0` 与新版：双插件均加载无告警；经新、旧插件分别连接一台真机，两个 `/status` 各自只看到对应会话；卸载旧包重启后新版仍正常连接与断开。
- `node --test test/session-manager.test.mjs`：12 项通过；`npm run check`（含 `build:check`）通过；`npm test`：37 项通过。

## [0.4.0] - 2026-12-16

### Changed

- **品牌与仓库更名**：GitHub 仓库由 `shy786484/dsh-phone-mirror` 更名为 [`shy786484/dsh-adb-easycast`](https://github.com/shy786484/dsh-adb-easycast)，保留 fork 关系、提交历史、`v0.3.0` tag 与 Release；旧 GitHub URL 由平台重定向。
- **发行包更名**：`package.json` 的包名由 `dsh-phone-mirror` 更新为 `dsh-adb-easycast`，版本升至 `0.4.0`，发布资产更名为 `dsh-adb-easycast-0.4.0.tgz`；仓库、主页、issue 与安装说明全部指向新名称。
- **产品描述更新**：GitHub About/主题、包描述、中英文 README、页头与架构 SVG、iOS bridge 与运行时说明统一使用 `dsh-adb-easycast`，并明确说明多设备并行投屏、焦点切换不中断、可手动调整并持久化的窗口。

### Compatibility

- 为避免破坏既有 profile、已保存的窗口尺寸与上游回归夹具，以下**内部技术标识**有意保留历史值而不随品牌重命名：宿主导出名与 `cordis.patch.yml` 中插件 `id`/`name`、`/dsh-phone-mirror/api` 路由、客户端模块 id/CSS id、页签类型、`localStorage` 尺寸键、`DSH_PHONE_MIRROR_IOS_*` / `PHONE_MIRROR_*` 环境变量、手机端 scrcpy jar 路径，以及上游 iOS 运行时 npm 包名。
- 多设备会话独立性、单设备「先连接、再断开」流程与旧客户端仅带 `tabId` 的语义均与 `0.3.0` 相同，无新增依赖。

### Verification

- `node --test test/session-manager.test.mjs`：12 项通过。
- `npm run check`（含 `build:check`）：通过，`client.bundle.js` 与更新后的源码一致。
- `npm test`：上游既有 37 项回归测试全部通过。

## [0.3.0] - 2026-12-16

### Added

- **多设备并行投屏会话**：以 `platform:serial` 为设备标识，每台 Android / iPhone 独立维护 target、视频/音频/元数据订阅、连接任务、无线恢复与 USB 监听。可同时连接两台及以上设备，每台设备在独立卡片中持续刷新，可单独连接、单独断开。
- **焦点切换不中断会话**：通过「当前操作」切换条、点击卡片或显式 `POST /activate`（别名 `/select`）只切换当前显示与输入焦点，不重建 Worker、不重新连接或停止其他设备的投屏会话。
- **输入严格作用于焦点设备**：键盘、工具栏、音频重建与触控抬起只路由到当前设备；非焦点设备自动静音但保持出帧，跨设备切换前的残留抬起不会误发给新设备。
- **每台设备卡片可手动调整窗口尺寸**：拖动卡片右下角手柄独立调整宽高，支持方向键微调（`Shift` 加速）与无障碍按钮操作；双击手柄、`Enter` / `Home` 或标题栏恢复按钮回到默认自适应布局。
- **窗口尺寸持久化**：每台设备的自定义尺寸按 `deviceId` 保存在浏览器 `localStorage`，刷新或重连后恢复；断开单台设备不影响其他设备的尺寸与画面。
- **新增开放接口**：`GET /status` 增加 `activeId` 与完整的 `sessions` 数组；`/stream`、`/control`、`/disconnect` 支持显式 `deviceId`，可对单台设备独立操作。

### Changed

- 宿主会话管理改为按设备隔离的会话中心；单设备故障、无线异常或手动断开仅清理对应设备，焦点设备断开时自动回退到仍在运行的设备，插件卸载时统一清理所有会话与订阅。
- 多设备面板从单实例升级为多卡片网格；设备卡片缩窄时自动收起次要状态信息，保留设备名称、操作标记与按钮。
- 投屏窗口调整只改变当前设备卡片的显示尺寸和视频排版，不重启视频引擎或会话。

### Compatibility

- 保留原单设备「连接 → 断开」流程与原有 `/status.session`、`autoConnecting`、`recoveryTarget` 字段语义。
- 旧客户端请求不带 `deviceId` 时继续作用于当前焦点会话；仅携带 `tabId` 的 `/disconnect` 只清理该页签建立的会话。
- 会话中心内联在宿主入口中，上游既有隔离 VM 回归测试（含无线断开、恢复取消、`tabId` 清理）无需改动即可通过。
- 合入自 `v0.2.4` 之后的官方 `main` 文档基线（`ecbb61c`），未引入新依赖。

### Verification

- `node --test test/session-manager.test.mjs`：12 项通过。
- `npm run check`（含 `build:check`）：通过。
- `npm test`：上游既有 37 项回归测试全部通过。

[0.4.0]: https://github.com/shy786484/dsh-adb-easycast/releases/tag/v0.4.0
[0.3.0]: https://github.com/shy786484/dsh-adb-easycast/releases/tag/v0.3.0
[0.5.0]: https://github.com/shy786484/dsh-adb-easycast/releases/tag/v0.5.0
[0.6.0]: https://github.com/shy786484/dsh-adb-easycast/releases/tag/v0.6.0
