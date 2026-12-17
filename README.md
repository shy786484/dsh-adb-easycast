<p align="center">
  <img src="./assets/readme/hero-zh.svg" width="100%" alt="dsh-adb-easycast：在 DSH 右侧栏多设备投屏并反控安卓与 iPhone，支持独立焦点、可调整的持久化窗口，以及画面与 48 kHz 立体声同步转发">
</p>

<p align="center">
  <a href="./README.en.md">English</a> · <strong>中文</strong> &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml"><img src="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

在 DSH 里处理任务时，回消息、看通知或刷视频都不用反复拿起手机。安装这个插件后，DSH 右侧栏会提供一个「手机」页签，把安卓设备或 iPhone 的实时画面和声音直接带到桌面，并用电脑的鼠标和键盘反控操作。

**dsh-adb-easycast** 是基于上游 [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror) 的独立增强版。它在原有双平台投屏与反控能力之上，增加了多设备并行会话、无中断的焦点切换，以及每台设备独立、可手动调整并自动持久化的投屏窗口。升级与版本说明见 [CHANGELOG.md](CHANGELOG.md)。

<p align="center">
  <img src="./docs/example.png" width="100%" alt="DSH Desktop 右侧栏中的手机实时投屏界面示例，左侧为 DSH 对话区，右侧为投屏画面、状态栏与硬件工具栏">
</p>

## 工作原理

<p align="center">
  <img src="./assets/readme/architecture-zh.svg" width="100%" alt="dsh-adb-easycast 双平台独立链路架构图：安卓走 scrcpy 5.0.1 与 ADB 隧道，iOS 27+ 走 CoreDevice 与本地 Python sidecar，共同汇入 DSH 侧边栏的 Worker 解码与 AudioWorklet 音频播放">
</p>

插件针对安卓和苹果设备分别维护了独立链路，不要求手机越狱或额外安装客户端：

| 维度 | 安卓 | iPhone / iPad（iOS 27+） |
| --- | --- | --- |
| 传输与控制 | `scrcpy 5.0.1` + 浏览器 WebCodecs | CoreDevice `DisplayService` + 隧道 HID 反控 |
| 画面与声音 | H.264 + Opus 48 kHz 立体声（需 Android 11+） | HEVC `hvcC` + AAC-ELD 48 kHz 立体声（原生分辨率） |
| 降级与运行时 | scrcpy 启动失败时自动切为 `adb screencap` 轮询截图 | 音视频、触控与滚轮直连本地 Python sidecar |
| 无线连接 | USB 切 `adb tcpip 5555`，Android 11+ 支持无线调试配对 | USB 下完成 RemotePairing 并学习地址，也支持手填 IPv4 直连 |

在 DSH 界面内，两条链路共用同一套侧边栏会话和媒体管线。收起侧边栏或切到其他页签时，插件会暂停媒体传输但保留设备连接，切回来时直接从实时关键帧恢复；切换 DSH 对话时手机页签会保持展示并共用当前连接，只有关闭最后一个手机页签才会释放设备会话。

为了避免被 DSH 主线程的对话渲染拖慢，音视频解析和解码都运行在 Worker 线程中。iOS 侧画面优先经由浏览器媒体管线（`VideoTrackGenerator` → `<video>`）呈现，sidecar 入站媒体 UDP 会旁路用户态协议栈，并自动隔离系统代理。声音通过 AudioWorklet 环形缓冲与平滑交叉淡化播放，无线会话会自动抬高缓冲水位吸收网络抖动；如果设备或环境不支持音频，则自动降级为无声模式。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| DSH | `>= 0.2.0-rc.1 < 0.4.0` |
| Node.js | 20+（仅首次准备工具或本地构建时需要） |
| 电脑系统 | Windows 为主要验证平台；macOS / Linux 按平台下载 `platform-tools`，iOS 需本机 `usbmuxd` 可用 |
| 安卓设备 | 已开启并授权 USB 调试（各品牌开启入口见 [docs/debugging.md](docs/debugging.md)）；音频转发需要 Android 11+ |
| iPhone / iPad | **iOS 27+** 且已开启开发者模式；Windows 需安装 Apple Devices 或 iTunes，iOS 运行时随插件提供，无需手动安装 Python |

## 安装与上手

### 1. 安装插件

```bash
# 安装 dsh-adb-easycast v0.6.0（推荐：锁定发布 tag，包含预构建产物）
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#v0.6.0"

# 也可以固定到本仓库的发布分支
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#dsh-adb-easycast"
```

从 `0.5.0` 起，包名、插件 `id`/导出 `name`、客户端模块 id 与资源路径均独立为 `dsh-adb-easycast`，无需安装 `dsh-phone-mirror`。仅安装新插件时，旧的 `/dsh-phone-mirror/...` 路径作为兼容别名；与旧插件共存时，旧路径归旧插件所有，新插件只使用自己的命名空间。

**兼容保留**：`localStorage` 尺寸键 `dsh-phone-mirror:window-sizes:v1`、`DSH_PHONE_MIRROR_IOS_PYTHON` / `PHONE_MIRROR_*` 环境变量、scrcpy 手机端 jar 名、iOS 运行时 npm 包名与缓存路径保持不变，已有窗口尺寸无需迁移。

首次连接时，插件会按需自动准备平台依赖：

- **安卓**：自动下载 `platform-tools`（约 8 MB）到插件目录；也可以手动执行 `npm run fetch:tools`，或在配置里填写 `adbPath` 复用系统已有的 `adb`。
- **iOS**：Windows x64 运行时（嵌入式 Python + `pymobiledevice3` + `PyAV`，压缩包约 100 MB）会通过兼容历史名称的 npm 可选依赖安装；如果缺失或被跳过，首次连接时会自动从上游 `liyuhan7/dsh-phone-mirror` 的 `ios-runtime-v1` Release 下载到兼容缓存目录 `~/.dsh/phone-mirror-ios-runtime/`，两者都不可用才回退到本机 Python 3.11+。

### 2. 连接安卓

1. 在手机上打开「开发者选项 → USB 调试」，插上数据线并在弹窗勾选「始终允许」。
2. 在 DSH 右侧栏点「+」添加「手机」页签，平台选「安卓」，选中设备后点「连接」。
3. 需要无线使用时，保持 USB 连接点底部「转无线」，插件会读取手机 WLAN 地址、切换到 `adb tcpip 5555` 并自动重连，之后即可拔线。Android 11+ 也可以点「配对」，输入无线调试地址与 6 位配对码直连。

### 3. 连接 iPhone / iPad

1. 在手机上打开「设置 → 隐私与安全性 → 开发者模式」，按提示重启确认。
2. 插上数据线并解锁手机，在「信任此电脑」弹窗点「信任」并输入锁屏密码。
3. 在「手机」页签将平台切到「iOS」，选中 `iPhone` 点「连接」。首次连接会自动准备运行时并挂载开发者镜像，全程保持手机亮屏解锁。
4. 无线连接有三种方式（完整指南与排查见 [docs/ios.md](docs/ios.md)）：
   - **转无线**：保持 USB 连接点「转无线」，等提示无线地址验证通过后再拔线，然后选中 `iPhone (Wi-Fi)` 点「连接」。
   - **手填地址**：点「手填地址」输入手机当前 IPv4 直连；未配对过的设备会在手机弹出「信任」，确认后自动完成配对并保存记录。
   - **个人热点**：让电脑连接手机的 5 GHz 个人热点即可直连，流畅度接近 USB。

连接成功后，面板会显示实时画面，顶部状态栏会呈现 `设备名 · 分辨率 · 实时帧率`（例如 `iPhone · 1290×2796 · 60fps`）。

## 面板操作

- **多设备同时投屏**：可同时连接多台 Android / iPhone，每台设备以独立卡片持续显示与刷新。点击卡片或顶部「当前操作」只切换显示和输入焦点，不会重建或中断任何设备的投屏会话；每张卡片右上角的「断开」只结束该设备，其他设备继续运行。
- **手动调整投屏窗口**：拖动每张卡片右下角的斜纹手柄，可单独调整该设备的宽高（`260–1600 × 220–1600 px`）；方向键每次微调 `20px`，按住 `Shift` 时每次 `80px`。双击手柄、按 `Enter` / `Home` 或点击卡片标题栏的循环按钮可恢复默认自适应布局。尺寸按设备保存在浏览器 `localStorage`，刷新或重连后仍保留。
- **画面与触控**：点按、长按、拖拽和鼠标滚轮都会直接作用于手机。画面发黑、花屏或卡住时，点「重建画面」可以请求新的关键帧；点「全屏 / 退出全屏」可以切换铺满窗口。
- **安卓键盘**：点击画面接管键盘，`Esc` 释放焦点。英文和数字逐键注入，中文经由剪贴板粘贴上屏。
- **iOS 键盘**：点击画面接管键盘，把电脑输入法切到英文后直接敲拼音，由手机输入法组字并在手机屏幕上显示候选条（用数字、空格或回车选字）。`Esc` 会转发给手机，`Ctrl+空格` 切换输入法；转动手机朝向会自动交还手机软键盘。
- **工具栏按钮**：安卓提供返回、Home、任务、音量-、音量+、电源、旋转、通知、全屏；iOS 提供 Home、任务、音量-、音量+、电源、旋转、通知、控制、全屏。
- **声音与画质**：喇叭按钮控制播放静音，置灰代表当前没有音频流或缺少解码器。切进游戏等应用后如果突然无声，点「重建音频」可以单独重连音频流而不中断画面。画质档位（流畅 720 / 标准 1080 / 高清 1600）只对安卓生效，iOS 固定按原生分辨率出流。
- **无线管理**：iOS 无线掉线后会在 90 秒内自动重连；点底部「断开连接」会停止无线投屏并将无线条目从列表移出，同时保留配对记录。

当前版本的变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## MCP 工具服务（可选）

除侧边栏外，`v0.6.0` 还提供标准 **MCP（Model Context Protocol，JSON-RPC 2.0）** 工具服务。宿主 HTTP 与 standalone stdio 共用 `lib/mcp/server.js` 的 JSON-RPC 服务层与同一套 `lib/mcp/tools.js` 注册表、参数校验、结果与错误模型。完整接入步骤、18 个工具的 schema/示例/返回字段和平台矩阵见 **[docs/mcp.md](docs/mcp.md)**（中文）。

### 两种接入方式

- **宿主内 HTTP（无状态）**：默认启用，端点为只读同源 `POST /dsh-adb-easycast/mcp`，挂在 DSH 同一 Web 服务上，只接受本机回环同源请求；跨源/非回环 `403`、非 `POST` `405`、非 JSON `415`、请求体超过 **1 MiB** `413`。请求体为单个 JSON-RPC 对象，不支持批量数组，不提供 SSE。服务不保存会话、不强制先 `initialize`；JSON-RPC 通知（无 `id`）返回 **`202`** 与空响应体。它与侧边栏共享插件进程内的会话中心和默认焦点；`mcpEnabled: false` 只关闭此入口。
- **独立 stdio（NDJSON）**：`package.json` 提供 `easycast-mcp` 可执行命令（入口 `lib/mcp/stdio.js`，也可用 `node` 直接启动）。一行一条 UTF-8 JSON-RPC 消息，不使用 `Content-Length`；**`stdout` 仅输出合法 JSON-RPC**，诊断日志与警告一律写 `stderr`。通知不输出响应行；响应按 `id` 对应，不保证到达顺序。关闭 stdin（EOF）或收到终止信号会释放该进程建立的设备会话；Windows 下未做 OS 级信号注入实测。它是独立进程，不受 `mcpEnabled` 影响，也不连接宿主侧边栏会话；可用 `ADB_PATH`、`EASYCAST_MCP_ALLOWED_PATHS`、`EASYCAST_MCP_OUTPUT_DIR` 配置。

### 18 个 `easycast_*` 工具

`tools/list` 发现以下工具（另有 `device?` 等逐项参数以 schema 与 [docs/mcp.md](docs/mcp.md#工具参数与返回字段) 为准）：

| 分组 | 工具名 |
| --- | --- |
| 设备与选屏 | `easycast_list_devices`、`easycast_select_device`、`easycast_get_device_state` |
| 触控与按键 | `easycast_tap`、`easycast_long_press`、`easycast_swipe`、`easycast_press_key`（`back`/`home`/`recents`/`volume_up`/`volume_down`/`volume_mute`） |
| 屏幕与采集 | `easycast_screenshot`、`easycast_screen_on`、`easycast_screen_off`、`easycast_unlock`、`easycast_record_screen` |
| 应用与面板 | `easycast_install_app`、`easycast_uninstall_app`、`easycast_notification_panel`（Android：通知栏/快捷设置 open、close；iOS：通知中心/控制中心 open） |
| 文本与文件 | `easycast_input_text`、`easycast_push_file`、`easycast_pull_file` |

### 多设备、结构化结果与错误

- **多设备定向**：可选 `device` 接受完整 `deviceId`（如 `android:9429a549`）或 `serial`。显式传入不会改变默认焦点；省略时按“插件内当前默认焦点 → 唯一可用/已连接设备”解析，多台可用但无默认焦点返回 `DEVICE_AMBIGUOUS`，`details.candidates` 为候选设备摘要对象数组。只有 `easycast_select_device` 会设置默认设备/输入焦点并可按需自动建立会话。
- **统一 envelope**：成功时 `isError` 缺省/`false`，`content[0].text` 与 `structuredContent` 均为 `{ ok: true, tool, device?, data, warnings? }`；截图等还会在 `content` 追加 MCP image（`structuredContent` 不放 base64）。失败时 `isError: true`，内容为 `{ ok: false, tool, error: { code, message, details?, retryable } }`，作为工具结果返回而不是 JSON-RPC 顶层协议错误。
- **14 个工具错误码**：`INVALID_PARAMS`、`PATH_NOT_ALLOWED`、`FILE_NOT_FOUND`、`FILE_IO_ERROR`、`DEVICE_NOT_FOUND`、`DEVICE_AMBIGUOUS`、`DEVICE_OFFLINE`、`ADB_UNAVAILABLE`、`SESSION_ERROR`、`NOT_SUPPORTED`、`UNLOCK_REQUIRES_USER`、`COMMAND_FAILED`、`TIMEOUT`、`INTERNAL_ERROR`。`retryable: true` 仅用于 `DEVICE_OFFLINE`、`ADB_UNAVAILABLE`、`SESSION_ERROR`、`TIMEOUT` 四类，表示条件变化后重试**可能**成功，不授权自动重试有副作用操作；其余 10 类为 `false`。JSON-RPC 协议层另有 `-32700`（解析错误）、`-32600`（非法请求）、`-32601`（未知方法）、`-32602`（无效参数/未知工具等）与极少数外层 `-32603`。

### 路径白名单、扩展名/大小限制与托管输出

`mcpOutputDir` 本身是始终允许的托管输出根：配置值优先，宿主留空时回退 `EASYCAST_MCP_OUTPUT_DIR`，再回退 `<DSH_HOME 或 ~/.dsh>/tmp/easycast-mcp`。`mcpAllowedPaths`（默认 `[]`）仅接受实际存在的绝对目录并取规范真实路径；环境变量 `EASYCAST_MCP_ALLOWED_PATHS`（`;`/`:` 分隔）可追加。`install_app`、`push_file` 的本地输入以及显式 `screenshot`/`record_screen`/`pull_file` 输出路径必须经 canonical `realpath` 校验位于允许根内，拒绝根外路径与越界符号链接（返回 `PATH_NOT_ALLOWED`）。输入输出扩展名按实际路径不区分大小写校验：APK 必须 `.apk`、截图显式路径必须 `.png`、录屏必须 `.mp4`（`pull_file` 不限定后缀）；APK 上限 **1 GiB**、上传本地文件上限 **2 GiB**。省略输出路径时产物自动命名保存到 `mcpOutputDir` 下的 `screenshots/`、`recordings/`、`pulled/`（`<timestamp>-<safeSerial>-<随机值>…`，拉取文件保留清理后的远端 basename），返回规范绝对路径、实际字节数与 SHA-256；`mcpOutputDir` 不是隔离沙箱，请最小化配置允许根。

### 平台适配

- **Android**：工具层为全部 18 个工具提供实现。常规点击、滑动、按键、截图、录屏、安装/卸载、通知栏、文件传输直接经 `adb`（按需使用 scrcpy 的剪贴板通道）；不要求先打开侧边栏投屏。`notification_panel` 的 `control_center` 在 Android 返回 `NOT_SUPPORTED`。
- **`input_text` 的剪贴板语义**：Android 优先自动复用/确保 scrcpy 会话并强制 `SET_CLIPBOARD` 粘贴全部文本（ASCII、中文、Unicode、换行），因此**会覆盖设备剪贴板**；仅 scrcpy 不可用/降级且文本为不含 `%` 的纯可打印 ASCII 时回退 `adb input text` 并附 `INPUT_FALLBACK` 警告（可能被输入法改写）；其余整次返回 `NOT_SUPPORTED`，不会部分输入。iOS 仅发送现有 HID 键表可映射的 ASCII，其它整次拒绝。
- **iOS**：复用现有 CoreDevice sidecar 能力，仅点按、长按、滑动、已映射按键、通知中心/控制中心 open、可映射 ASCII 文本与自动会话可用；截屏、录屏、安装/卸载、push/pull、亮/熄屏、解锁、安全控制中心及不支持的按键/字符均明确返回 `NOT_SUPPORTED`，不伪造成功。

### 验证状态与已知限制（如实边界）

**已通过**：`npm run check`（含 `build:check`）；`npm test` 退出 0（原有 7 脚本 37 项、`mcp-protocol` 23 项、`mcp-tools` 30 项）；`node --test test/session-manager.test.mjs` 12/12；独立协议/schema/负向套件 119/119；独立宿主 HTTP 套件 22/22；`npm pack --dry-run`。**独立真机低风险子集通过（Android）**：选屏/焦点 11/11、`back/home/recents` 6/6、`tap`/长按/窄授权 ASCII `input_text` 10/10、`swipe` 6/6、`screenshot` 10/10、`notification_panel` 6/6、`push_file/pull_file` 16/16、`record_screen` 11/11，以及含空格/括号无线 mDNS 条目的设备发现与只读定向 5/5；测试后设备已回桌面，探针与设备临时文件无残留。

**未通过或未验证，不写成通过**：

- **`screen_off → screen_on → unlock`**：独立验收中 `easycast_screen_off` 成功后设备进入 Dozing；随后 `easycast_screen_on` 调用约 `205ms` 后 stdio 子进程异常退出 `3221226505`（`0xC0000409`），无 JSON-RPC 回包、stderr 为空，设备停在需要 PIN/指纹的安全锁屏并由用户手动解锁。已**永久冻结**这三项真机复测，不设置锁屏凭据、不绕过安全锁。根因仅记为高置信度假设（当前 Windows + Node 原生 fastfail，缺少 native dump，未定为已证根因，也不认定是 `screen_on` 业务逻辑错误）；离线 fake-adb 回放正常，`unlock` 安全锁屏分支离线返回 `UNLOCK_REQUIRES_USER` 不绕过凭据。`locked:false` 只表示当前无锁屏遮挡，不代表设备未设 PIN/图案/指纹。
- **音量键真实效果**：`volume_up` / `volume_down` / `volume_mute` 返回 `delivered:true` 只表示按键事件已成功下发；实测该机 `STREAM_MUSIC` 指标维持 `index=0 / Muted=true`，无可观察变化，真实效果未证实，不据此认定键码映射 bug，后续未重测。
- **应用安装/卸载成功链**：自建无害探针 `dev.easycast.mcpverify` 安装被 OEM 拒绝：`INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`，工具正确返回可读 `COMMAND_FAILED`；探针始终未安装，卸载不存在包返回 `COMMAND_FAILED`。错误路径已验证，安装→卸载成功链未通过，未绕过权限、无残留。
- **iOS 真机**：本机无 iPhone/可用运行时，仅离线 fake/单元测试；未做真实 iPhone 验证。
- **Unicode/emoji `input_text`**：未做独立真机注入，仅离线/实现方测试；窄授权真机 ASCII 注入曾把设备剪贴板覆盖为 `easycast verify 123`，**原内容不可恢复**（Android 主路径覆盖剪贴板是已知行为）。
- **非阻断建议**：`tools/list` 的 `inputSchema` 中有 21 个非 `device` 属性缺少 `description`，不影响调用。

**不改旧行为**：原有 `/dsh-adb-easycast/api/*`（含 `/control`、`/stream` 等）、兼容别名、客户端界面与旧配置默认值不变；`client.bundle.js` 未改动。

## 配置

在 profile 的 `cordis.patch.yml` 中按需覆盖默认项：

```yaml
- id: dsh-adb-easycast
  config:
    maxSize: 1600
    maxFps: 60
    videoBitRate: 8000000
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `auto` | 安卓模式：`auto` 优先 scrcpy（音频失败自动无声重试），仍失败时降级为截图 |
| `maxSize` | `1280` | 长边像素上限，可被面板画质档位覆盖（仅安卓） |
| `maxFps` | `60` | 编码帧率上限（仅安卓） |
| `videoBitRate` | `8000000` | 编码码率 bps（仅安卓） |
| `screencapIntervalMs` | `260` | 安卓截图降级模式的刷新间隔（ms） |
| `audio` | `true` | 是否转发设备声音；设备不支持时后续自动以无声启动 |
| `adbPath` | 空 | 自定义 `adb` 可执行文件路径，留空使用插件自带版本 |
| `serverJar` | 空 | 自定义 `scrcpy-server.jar` 路径 |
| `iosWirelessHost` | 空 | 手动指定 iPhone 无线 IPv4（如 `10.4.53.159`），优先级高于自动学习的地址 |
| `mcpEnabled` | `true` | 是否注册宿主 MCP 路由 `POST /dsh-adb-easycast/mcp`；只影响宿主 HTTP，不影响侧边栏或独立 stdio |
| `mcpAllowedPaths` | `[]` | 额外允许的已存在绝对根目录列表（规范路径校验，拒绝符号链接逃逸）；不存在的条目被忽略 |
| `mcpOutputDir` | 空 | MCP 托管输出目录，同时作为始终允许的托管输出根；留空回退到 `EASYCAST_MCP_OUTPUT_DIR`，再回退 `<DSH_HOME 或 ~/.dsh>/tmp/easycast-mcp` |

## 常见问题

<details>
<summary><strong>手机已插线，但 <code>adb devices</code> 为空</strong></summary>

Windows 可能把 USB 接口绑定到了厂商驱动（例如华为 HDB）。打开设备管理器，将该设备驱动切换为「Android ADB Interface」，或安装 Google USB Driver 后重新指定。

</details>

<details>
<summary><strong><code>dsh plugin</code> 提示无法修改 desktop profile</strong></summary>

desktop profile 由 Electron 独占管理。直接编辑该 profile 的 `package.json`，在 `dependencies` 中添加 `"dsh-adb-easycast": "link:D:/path/to/dsh-adb-easycast"`，将 `"dsh-adb-easycast"` 加入 `dsh.profile.bundles`，然后运行 `pnpm install`。已有安装若仍使用 `dsh-phone-mirror` 依赖键，可在升级时替换为该包名；插件内部配置 id 与历史数据会自动沿用。

</details>

<details>
<summary><strong>画面正常，但没有声音</strong></summary>

先观察喇叭按钮是否置灰：安卓可访问 `/dsh-adb-easycast/api/status` 查看 `session.audio` 与 `session.audioCodec`；iOS 置灰表示本机缺少 AAC-ELD 解码器。如果按钮可用但仍无声，请检查电脑和手机音量、确认当前 App 是否禁止音频捕获，或点击「重建音频」重连音频流。

</details>

<details>
<summary><strong>iPhone 无线连不上，或在校园网 / 企业 Wi-Fi 下画面与声音有抖动</strong></summary>

校园网和企业 Wi-Fi 往往屏蔽组播或启用 Proxy ARP / 网关绕行，会导致 mDNS 发现失效或放大无线抖动。连不上时可先插一次 USB 刷新自动学习到的地址，或直接使用「手填地址」；如果无线流畅度明显不如有线，建议改用 **5 GHz 手机个人热点 / 电脑移动热点** 或 **USB 数据线**。详细说明见 [docs/ios.md](docs/ios.md)。

</details>

<details>
<summary><strong>画面发黑，或帧率只显示个位数</strong></summary>

安卓端部分付费视频 App 开启了 DRM 加密保护，受系统安全通路限制仅输出黑屏。当手机画面静止时，编码器不会发送新帧，此时状态栏帧率显示个位数属于正常现象。

</details>

## 文档与许可

- [docs/ios.md](docs/ios.md)：iPhone / iPad 连接流程、直连传输说明、无线建议与故障排查
- [docs/debugging.md](docs/debugging.md)：各品牌安卓手机开启 USB 调试与无线调试的方法
- [docs/mcp.md](docs/mcp.md)：MCP 客户端接入、配置、18 个工具的参数与示例、错误码、平台矩阵与验证范围
- [THIRD-PARTY.md](THIRD-PARTY.md)：第三方组件与许可清单

本插件主体采用 MIT 许可，详见 [LICENSE](./LICENSE)。
