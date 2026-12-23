<p align="center">
  <img src="./assets/readme/hero-zh.svg" width="100%" alt="dsh-adb-easycast：在 DSH 右侧栏多设备投屏并反控安卓与 iPhone，支持独立焦点、可调整的持久化窗口，以及画面与 48 kHz 立体声同步转发">
</p>

<p align="center">
  <a href="./README.en.md">English</a> · <strong>中文</strong> &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml"><img src="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

在 DSH 里处理任务时，回消息、看通知或刷视频不用反复拿起手机：安装本插件后，右侧栏会出现「手机」页签，把安卓设备或 iPhone 的实时画面与声音带到桌面，并可用电脑的鼠标和键盘反控。

**dsh-adb-easycast** 是上游 [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror) 的独立增强版，提供多设备并行投屏、无中断的焦点切换、可调整并持久化的投屏窗口、手机操作 skill，以及操作时自动打开投屏与操作历史。

<p align="center">
  <img src="./docs/example.png" width="100%" alt="DSH Desktop 右侧栏中的手机实时投屏界面示例，左侧为 DSH 对话区，右侧为投屏画面、状态栏与硬件工具栏">
</p>

## 工作原理

<p align="center">
  <img src="./assets/readme/architecture-zh.svg" width="100%" alt="dsh-adb-easycast 双平台独立链路架构图：安卓走 scrcpy 5.0.1 与 ADB 隧道，iOS 27+ 走 CoreDevice 与本地 Python sidecar，共同汇入 DSH 侧边栏的 Worker 解码与 AudioWorklet 音频播放">
</p>

插件为安卓和苹果设备分别维护独立链路，不要求手机越狱或额外安装客户端：

| 维度 | 安卓 | iPhone / iPad（iOS 27+） |
| --- | --- | --- |
| 传输与控制 | `scrcpy 5.0.1` + 浏览器 WebCodecs | CoreDevice `DisplayService` + 隧道 HID 反控 |
| 画面与声音 | H.264 + Opus 48 kHz 立体声（音频需 Android 11+） | HEVC `hvcC` + AAC-ELD 48 kHz 立体声（原生分辨率） |
| 降级与运行时 | scrcpy 启动失败时切换为 `adb screencap` 轮询截图 | 音视频、触控与滚轮经由本地 Python sidecar |
| 无线连接 | USB 下执行 `adb tcpip 5555`；Android 11+ 支持无线调试配对 | USB 下完成 RemotePairing 并学习地址，也支持手填 IPv4 直连 |

两条链路共用侧边栏会话与媒体管线。收起侧边栏或切到其他页签时暂停媒体传输但保留设备连接，切回后从实时关键帧恢复；切换 DSH 对话时保持当前手机页签连接，只有关闭最后一个手机页签才释放设备会话。音视频解析与解码在 Worker 线程运行，声音通过 AudioWorklet 环形缓冲播放，设备不支持音频时自动降级为无声模式。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| DSH | `>= 0.2.0-rc.1 < 0.4.0`（详见 `package.json` 的 `engines.dsh`） |
| Node.js | 20+（首次准备工具或本地构建时需要） |
| 电脑系统 | Windows 为主要验证平台；macOS / Linux 按平台下载 `platform-tools`；iOS 需本机 `usbmuxd` 可用 |
| 安卓设备 | 已开启并授权 USB 调试（各品牌入口见 [docs/debugging.md](docs/debugging.md)）；音频转发需要 Android 11+ |
| iPhone / iPad | **iOS 27+** 且已开启开发者模式；Windows 需安装 Apple Devices 或 iTunes；iOS 运行时随插件提供，无需手动安装 Python |

## 安装与上手

### 1. 安装插件

```bash
# 安装 dsh-adb-easycast v0.7.0（推荐：锁定发布 tag，包含预构建产物）
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#v0.7.0"

# 或者固定到本仓库的发布分支
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#dsh-adb-easycast"
```

自 `0.5.0` 起，包名、插件 `id`/导出 `name`、客户端模块 id 与资源路径均独立为 `dsh-adb-easycast`，无需安装 `dsh-phone-mirror`。旧的 `/dsh-phone-mirror/...` 路径仅在旧插件未安装时作为兼容别名；两个插件共存时各自使用自己的命名空间。`localStorage` 窗口尺寸键、兼容环境变量、scrcpy 手机端 jar 名与 iOS 运行时包名保持不变。

首次连接时按需准备平台依赖：

- **安卓**：自动下载 `platform-tools`（约 8 MB）到插件目录；也可执行 `npm run fetch:tools`，或在配置中填写 `adbPath` 复用系统已有的 `adb`。
- **iOS**：Windows x64 运行时（嵌入式 Python + `pymobiledevice3` + `PyAV`，压缩包约 100 MB）随可选依赖安装；缺失时首次连接会从上游 `liyuhan7/dsh-phone-mirror` 的 `ios-runtime-v1` Release 下载到 `~/.dsh/phone-mirror-ios-runtime/`，两者都不可用才回退到本机 Python 3.11+。

### 2. 连接安卓

1. 手机打开「开发者选项 → USB 调试」，插上数据线并在弹窗勾选「始终允许」。
2. 在 DSH 右侧栏点「+」添加「手机」页签，平台选「安卓」，选中设备后点「连接」。
3. 需要无线时，保持 USB 连接点底部「转无线」，插件会读取手机 WLAN 地址、切换到 `adb tcpip 5555` 并自动重连；Android 11+ 也可点「配对」输入无线调试地址与 6 位配对码直连。

### 3. 连接 iPhone / iPad

1. 手机打开「设置 → 隐私与安全性 → 开发者模式」，按提示重启确认。
2. 插上数据线并解锁手机，在「信任此电脑」弹窗点「信任」并输入锁屏密码。
3. 在「手机」页签将平台切到「iOS」，选中 `iPhone` 点「连接」。首次连接会自动准备运行时并挂载开发者镜像，全程保持手机亮屏解锁。
4. 无线连接：保持 USB 点「转无线」，验证无线地址后拔线，再选中 `iPhone (Wi-Fi)` 连接；或点「手填地址」输入 IPv4 直连；也可使用手机 5 GHz 个人热点。完整步骤与排查见 [docs/ios.md](docs/ios.md)。

连接成功后显示实时画面，顶部状态栏呈现 `设备名 · 分辨率 · 实时帧率`（例如 `iPhone · 1290×2796 · 60fps`）。

## 面板操作

- **多设备同时投屏**：可同时连接多台 Android / iPhone，每台设备以独立卡片刷新。点击卡片或顶部「当前操作」只切换显示与输入焦点，不中断任何设备的投屏会话；卡片右上角「断开」只结束该设备。
- **调整投屏窗口**：拖动卡片右下角斜纹手柄可单独调整宽高（`260–1600 × 220–1600 px`）；方向键每次微调 `20 px`，按住 `Shift` 为 `80 px`。双击手柄、按 `Enter` / `Home` 或点击标题栏循环按钮恢复默认布局。尺寸按设备保存在 `localStorage`，刷新或重连后保留。
- **画面与触控**：点按、长按、拖拽和滚轮作用于当前手机；画面发黑或卡住时点「重建画面」请求关键帧，「全屏 / 退出全屏」切换铺满窗口。
- **键盘**：点击画面接管键盘。安卓下英文和数字逐键注入，中文经剪贴板粘贴，`Esc` 释放焦点；iOS 下将电脑输入法切到英文后输入拼音，由手机输入法组字并在手机屏幕显示候选（手机端显示，不显示在电脑屏幕上），`Esc` 会转发给手机，`Ctrl+空格` 切换输入法，转动手机朝向会自动交还手机软键盘。
- **工具栏与声音**：安卓提供返回、Home、任务、音量-、音量+、电源、旋转、通知、全屏；iOS 提供 Home、任务、音量-、音量+、电源、旋转、通知、控制、全屏。喇叭按钮控制播放静音，置灰表示无音频流或缺少解码器；进入游戏后突然无声可点「重建音频」单独重连音频流。
- **画质**：档位有流畅 `720` / 标准 `1080` / 高清 `1600` / **原画**，仅对安卓生效；iOS 固定按原生分辨率出流。**原画**使用设备原生分辨率（不传 scrcpy `max_size`、不缩放）并至少使用 `20 Mbps` 码率（若 `videoBitRate` 配置更高则保留更高值）；切换档位只重连当前设备。
- **无线管理**：iOS 无线掉线后会在 90 秒内自动重连；点底部「断开连接」停止无线投屏并将无线条目移出列表，同时保留配对记录。

## 手机操作 skill（easycast-phone）

插件通过 DSH skill provider 注册 `easycast-phone`。用户提出操作手机类请求时，模型会自动加载该 skill，并调用其自带 CLI 操作已连接的 Android 手机或 iPhone，不需要外部客户端或额外开关。

- skill 文件：`skills/easycast-phone/SKILL.md`；CLI 脚本：`skills/easycast-phone/scripts/easycast.mjs`。
- 模型加载 skill 后执行 `node <资源目录>/scripts/easycast.mjs <action> [--key value ...]` 或 `node <资源目录>/scripts/easycast.mjs <action> --json '{"key":"value"}'`。
- 每次输出单行 JSON：成功 `{ok:true,action,device?,data,warnings?}`；失败 `{ok:false,action,error:{code,message,details?,retryable}}`。
- `node <资源目录>/scripts/easycast.mjs --help` 查看动作列表，`<action> --help` 查看参数。

| 分组 | 18 个动作 |
| --- | --- |
| 设备与选屏 | `list-devices`、`select-device`、`get-device-state` |
| 触控与按键 | `tap`、`long-press`、`swipe`、`press-key` |
| 屏幕与采集 | `screenshot`、`screen-on`、`screen-off`、`unlock`、`record-screen` |
| 应用与面板 | `install-app`、`uninstall-app`、`notification-panel` |
| 文本与文件 | `input-text`、`push-file`、`pull-file` |

- **多设备**：`--device` 可传完整 `deviceId`（如 `android:9429a549`）或 `serial`；显式传入不改变默认焦点。省略时按默认焦点或唯一可用设备解析；多台可用但无默认焦点返回 `DEVICE_AMBIGUOUS`。只有 `select-device` 会改变默认设备与输入焦点。
- **错误码**：`INVALID_PARAMS`、`PATH_NOT_ALLOWED`、`FILE_NOT_FOUND`、`FILE_IO_ERROR`、`DEVICE_NOT_FOUND`、`DEVICE_AMBIGUOUS`、`DEVICE_OFFLINE`、`ADB_UNAVAILABLE`、`SESSION_ERROR`、`NOT_SUPPORTED`、`UNLOCK_REQUIRES_USER`、`COMMAND_FAILED`、`TIMEOUT`、`INTERNAL_ERROR`；仅 `DEVICE_OFFLINE`、`ADB_UNAVAILABLE`、`SESSION_ERROR`、`TIMEOUT` 标记为可重试。
- **路径与平台**：本地路径须位于允许根内；默认托管输出目录为 `$DSH_HOME/tmp/easycast`，`EASYCAST_OUTPUT_DIR` 可改输出目录，`EASYCAST_ALLOWED_PATHS` 可追加允许根（以系统路径分隔符分隔）。APK ≤1 GiB、上传文件 ≤2 GiB；APK 须为 `.apk`，截图显式路径为 `.png`，录屏为 `.mp4`。Android 支持全部 18 个动作；iOS 复用现有 sidecar，仅支持点按、长按、滑动、已映射按键、通知/控制中心打开、可映射 ASCII 文本与自动会话，其余返回 `NOT_SUPPORTED`。
- **输入与安全**：安卓 `input-text` 优先复用或建立 scrcpy 会话并强制剪贴板粘贴（会覆盖设备剪贴板）；scrcpy 不可用且为安全 ASCII 时回退 adb 并附 `INPUT_FALLBACK` 警告，其余文本整次拒绝。`unlock` 仅解除无安全凭据的锁屏，遇到安全锁屏返回 `UNLOCK_REQUIRES_USER`，不绕过凭据；卸载应用、熄屏、覆盖文件等破坏性操作需先确认。

## 操作时自动打开投屏与操作历史

### 设置开关

在 DSH「设置 → 手机投屏」分区提供开关 **「操作手机时自动打开侧栏并投屏」**（Config 字段 `autoOpenScreenOnAction`，默认关闭，volatile 即时生效）。也可在 profile 的 `cordis.patch.yml` 中为 `dsh-adb-easycast` 设置 `autoOpenScreenOnAction: true`。

- **关闭时**：宿主不广播操作事件，不自动打开或切换侧栏，不改变当前界面状态。
- **开启后**：对指定手机执行主动操作且目标解析成功时，自动切换到右侧栏「手机」页签，并连接该设备投屏；若该设备已有运行中会话则只聚焦选中，不重建；若会话正在建立则只切换到该设备。
- **不抢焦点**：若侧栏已展开且当前活动页签已是手机页签，则不做任何打开或切换动作、不改变当前焦点。

**触发范围**：`tap`、`long-press`、`swipe`、`screenshot`、`press-key`、`screen-on`、`screen-off`、`unlock`、`record-screen`、`install-app`、`uninstall-app`、`notification-panel`、`input-text`、`push-file`、`pull-file` 共 15 个主动动作。`list-devices`、`select-device`、`get-device-state` 以及参数校验失败或目标解析失败的操作不触发（`select-device` 会改变默认设备，但不触发自动打开）。

**事件链路**：主动操作在开始前由动作层写入 `operation-start`（动作与目标设备元数据），完成后写入 `operation`；CLI 写入 `$DSH_HOME/tmp/easycast/events.jsonl`，宿主每秒轮询并通过 SSE `/dsh-adb-easycast/api/events` 推送给前端，开关关闭时不广播。

### 操作历史

- **来源**：模型通过 `easycast-phone` skill 的 CLI 执行动作时，由动作层（`lib/phone/actions.js`）记录；成功与失败均记录（只读动作也记录，但不触发自动打开）。
- **展示**：手机页签底部「操作历史」区域，列表显示时间、动作与设备；悬停记录可查看状态与错误码。支持按手机、操作类型筛选，以及搜索动作、设备或错误码（大小写不敏感）；可手动刷新，页签可见时每 5 秒自动更新。
- **存放**：`$DSH_HOME/tmp/easycast/history.json`；可用 `EASYCAST_HISTORY_FILE` 指定其他路径，或设置 `EASYCAST_HISTORY_DISABLE=1` 仅保留内存记录（不落盘）。
- **保留**：最多 500 条（超出时淘汰最旧记录）；只保存元数据（时间、耗时、动作、标题、设备标识、成功/失败、错误码），不保存输入文本、文件路径或文件内容。
- **接口**：`GET /dsh-adb-easycast/api/history?device=&action=&q=&ok=&limit=&offset=`、`DELETE /dsh-adb-easycast/api/history`、`GET /dsh-adb-easycast/api/events`（SSE）与 `GET /dsh-adb-easycast/api/config`，仅接受本机同源请求。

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
| `mode` | `auto` | 安卓模式：`auto` 优先 scrcpy，仍失败时降级为截图 |
| `maxSize` | `1280` | 长边像素上限（仅安卓，0–4096），可被面板画质档位覆盖；`0` 表示原画（原生分辨率） |
| `maxFps` | `60` | 编码帧率上限（仅安卓，0–120） |
| `videoBitRate` | `8000000` | 编码码率 bps（仅安卓） |
| `audio` | `true` | 是否转发设备声音；设备不支持时自动以无声启动 |
| `screencapIntervalMs` | `260` | 安卓截图降级模式的刷新间隔（ms，80–5000） |
| `adbPath` | 空 | 自定义 `adb` 可执行文件路径；留空使用插件自带版本 |
| `serverJar` | 空 | 自定义 `scrcpy-server.jar` 路径 |
| `iosWirelessHost` | 空 | 手动指定 iPhone 无线 IPv4（如 `10.4.53.159`），优先级高于自动学习的地址 |
| `autoOpenScreenOnAction` | `false` | 开启后 AI 执行主动手机操作时自动打开侧栏并连接该设备投屏；volatile，可在设置页修改 |

## 验证与已知限制

**已通过**：`npm run check`（含 `build:check`）；`npm test` 全部通过（14 个脚本共 93 项：原有 7 脚本 37 项、`android-crop` 2、`quality-original` 3、`phone-actions` 32、`skill-package` 6、`host-plugin` 4、`history-autoopen` 7、`clear-reverse` 2）；`node --test test/session-manager.test.mjs` 12/12。

**未验证或未通过（如实标注，不写成通过）**：

- **真实浏览器 UI**：设置页开关的渲染与写回、自动打开投屏的实际展开与连接联动、历史筛选界面的实际渲染尚未在刷新后的真实 DSH 页面中完成人工端到端验证；已验证的是自动化测试与真实 profile 的接口/CLI 层行为。
- **`screen-off → screen-on → unlock`**：真机复测永久冻结（历史事故：`screen-on` 后 CLI 子进程异常退出 `3221226505`，设备停在安全锁屏并由用户手动解锁；根因仅为高置信度假设，尚未证实）。离线 fake-adb 回放正常；`locked:false` 只表示当前无锁屏遮挡，不代表设备未设置安全凭据。
- **音量键真实效果**：`volume_up`/`volume_down`/`volume_mute` 返回 `delivered:true` 仅表示事件已下发；实测 `STREAM_MUSIC` 无可观察变化，真实效果未证实。
- **应用安装/卸载成功链**：自建无害探针 `dev.easycast.verify` 安装被 OEM 拒绝（`INSTALL_FAILED_USER_RESTRICTED`），错误路径已验证，成功链未通过。
- **iOS 真机**：本机没有可用 iPhone 或运行时，仅离线 fake 与单元测试。
- **Unicode/emoji `input-text`**：未做独立真机注入，仅离线测试；真机 ASCII 注入曾覆盖设备剪贴板，且原内容不可恢复。

## 常见问题

<details>
<summary><strong>手机已插线，但 <code>adb devices</code> 为空</strong></summary>

Windows 可能把 USB 接口绑定到了厂商驱动（例如华为 HDB）。打开设备管理器，将驱动切换为「Android ADB Interface」，或安装 Google USB Driver 后重新指定。

</details>

<details>
<summary><strong><code>dsh plugin</code> 提示无法修改 desktop profile</strong></summary>

desktop profile 由 Electron 管理。直接编辑该 profile 的 `package.json`，在 `dependencies` 中添加 `"dsh-adb-easycast": "link:D:/path/to/dsh-adb-easycast"`，将 `"dsh-adb-easycast"` 加入 `dsh.profile.bundles`，然后运行 `pnpm install`。

</details>

<details>
<summary><strong>画面正常，但没有声音</strong></summary>

先看喇叭按钮是否置灰：安卓可访问 `/dsh-adb-easycast/api/status` 查看 `session.audio` 与 `session.audioCodec`；iOS 置灰表示本机缺少 AAC-ELD 解码器。按钮可用却无声时，请检查电脑与手机音量、确认当前 App 未禁止音频捕获，或点「重建音频」。

</details>

<details>
<summary><strong>iPhone 无线连不上，或校园网 / 企业 Wi-Fi 下抖动</strong></summary>

校园网与企业 Wi-Fi 常屏蔽组播或启用 Proxy ARP，导致 mDNS 发现失效或无线抖动。可先插 USB 刷新学到的地址，或使用「手填地址」；无线流畅度差时建议用 5 GHz 手机热点或 USB 数据线。详见 [docs/ios.md](docs/ios.md)。

</details>

<details>
<summary><strong>画面发黑，或帧率只显示个位数</strong></summary>

安卓部分付费视频 App 启用了 DRM 保护，安全通路仅输出黑屏。手机画面静止时编码器不发送新帧，帧率显示个位数属正常现象。

</details>

## 文档与许可

- [docs/ios.md](docs/ios.md)：iPhone / iPad 连接流程、无线建议与故障排查
- [docs/debugging.md](docs/debugging.md)：各品牌安卓手机开启 USB 调试与无线调试的方法
- [docs/skill.md](docs/skill.md)：手机操作 skill 的目录、动作参数与边界
- [CHANGELOG.md](CHANGELOG.md)：版本变更记录
- [THIRD-PARTY.md](THIRD-PARTY.md)：第三方组件与许可清单

本插件主体采用 MIT 许可，详见 [LICENSE](./LICENSE)。
