# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
`dsh-adb-easycast` 是基于上游 [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror) 的 `v0.2.4` / `main` 衍生的独立增强版本，发布在 [`shy786484/dsh-adb-easycast`](https://github.com/shy786484/dsh-adb-easycast)。`0.3.0` 曾沿用上游包名 `dsh-phone-mirror`；从 `0.4.0` 起公开仓库名、发行包名与文档品牌统一为 `dsh-adb-easycast`；`0.5.0` 起安装与运行身份也完全独立，可与旧插件共存；`0.6.0` 曾提供外部工具协议服务，相关实现已在 `0.7.0` 移除并改为 skill 包。

## [0.7.0] - 2026-12-23

### Added

- **手机操作 skill 包 `easycast-phone`**：新增 `skills/easycast-phone/SKILL.md` 与 `skills/easycast-phone/scripts/easycast.mjs`，通过 `lib/skill-provider.js` 注册到 DSH skill provider。模型在用户提出“操作手机”类请求时自动加载该 skill，并通过自带 CLI 调用 18 个手机动作；不再依赖外部工具协议或额外开关。
- **手机动作层与 CLI**：`lib/phone/actions.js` 保留原有 18 项手机操作、参数校验、多设备路由、路径白名单与平台分支；`lib/phone/runtime.js` 提供独立运行时，`lib/phone/cli.js` 提供 `easycast <action> [--key value ...]` / `--json` 调用方式，输出单行 JSON。
- **投屏“原画”挡位**：客户端画质下拉新增 `原画`（`maxSize=0`，不传 scrcpy `max_size`，使用设备原生分辨率不缩放）；Android provider 对原画使用至少 20 Mbps 视频码率（`ORIGINAL_VIDEO_BIT_RATE`，若 `videoBitRate` 配置更高则保留更高值）。`/connect` 允许 `maxSize=0` 原画哨兵，其余挡位仍按旧的 240..2048 范围与配置码率处理；切换原画与其他挡位一样只重连当前设备，不影响其他设备。
- **操作手机时自动打开侧栏并投屏**：`autoOpenScreenOnAction`（默认关闭，volatile 可热更新）开启后，15 个主动手机动作在目标解析成功时写入 `operation-start`，宿主每秒轮询事件日志并经 SSE 推送到前端；前端仅在侧栏未展开在手机页签时打开手机页签并连接、聚焦目标设备，不抢焦点。
- **手机页签操作历史**：手机页签底部新增操作历史，记录时间、设备、动作与状态，支持按手机与操作类型筛选及文本搜索；历史只保存最近 500 条元数据，不保存输入文本、文件路径或内容。

### Fixed

- **并发/异常退出后 scrcpy reverse 残留**：`clearReverse` 仅移除本地端口已停止监听（连接被拒绝）的 `localabstract:scrcpy_*` 转发，保留仍存活的其他转发，避免自动打开投屏或新 CLI 会话误删正在使用的 scrcpy 转发（`scripts/clear-reverse.test.mjs` 覆盖）。
- **投屏一段时间后画面被裁切**：移除 `lib/engine.js` 中按像素内容猜黑边的 `detectCrop` 逻辑。此前每个关键帧都会把 `cropDirty` 置位，若关键帧恰好是深色/黑底画面，正常全屏内容会被误判为黑边并裁成局部区域；现在始终按解码帧完整显示尺寸绘制。另保留画布 backing 的 16px 量化，但把 `renderScale` 改为按实际 backing 取可完整容纳的最大比例（`min(backingW/width, backingH/height)`），避免量化向下取整时缩放后的画面被画布边缘裁掉。

### Removed

- 移除旧外部工具协议实现目录、协议与工具测试、相关配置字段、旧可执行入口与旧协议文档。
- 宿主插件配置只保留投屏相关字段与 `autoOpenScreenOnAction` 开关；手机操作 CLI 使用 `ADB_PATH`、`EASYCAST_ALLOWED_PATHS`、`EASYCAST_OUTPUT_DIR` 环境变量。

### Compatibility

- 原有 `/dsh-adb-easycast/api/*`（含 `/status`、`/connect`、`/disconnect`、`/activate`、`/select`、`/control`、`/adb/*`、`/stream` 及 worklet/engine 资源）、旧兼容别名、客户端界面与旧配置默认值保持兼容；原画挡位与裁切修复保留。
- 手机操作能力保持 18 项：`list-devices`、`select-device`、`get-device-state`、`tap`、`long-press`、`swipe`、`screenshot`、`press-key`、`screen-on`、`screen-off`、`unlock`、`record-screen`、`install-app`、`uninstall-app`、`notification-panel`、`input-text`、`push-file`、`pull-file`。

### Verification

- `npm run check`（含 `build:check`）通过；`npm test` 全部通过（14 个脚本共 93 项：原有 7 脚本 37 项、`android-crop` 2、`quality-original` 3、`phone-actions` 32、`skill-package` 6、`host-plugin` 4、`history-autoopen` 7、`clear-reverse` 2）；`node --test test/session-manager.test.mjs` 12/12。
- 真实 web profile 已重载并自动注入 `easycast-phone` skill；模型实际加载该 skill 并通过 CLI 对真实设备完成只读 `list-devices` 与 `get-device-state`（`ok:true`，1080×2400，前台应用 `easycast.shy.top`）。
- 裁切回归测试 `scripts/android-crop.test.mjs` 在修复前稳定失败（深色关键帧被 9 参数裁剪绘制、390px 视口 backing 宽仅 384px），修复后 2/2 通过；`scripts/quality-original.test.mjs` 覆盖原画 `maxSize=0`、20 Mbps 码率下限、更高配置码率保留、其他挡位不变与客户端原画选项。

## [0.6.0] - 2026-12-17

历史版本：曾提供外部工具协议服务；相关实现、测试、配置与文档已在 `0.7.0` 中移除。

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
[0.7.0]: https://github.com/shy786484/dsh-adb-easycast/releases/tag/v0.7.0
[0.6.0]: https://github.com/shy786484/dsh-adb-easycast/releases/tag/v0.6.0
