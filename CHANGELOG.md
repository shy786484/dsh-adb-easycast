# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
`dsh-adb-easycast` 是基于上游 [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror) 的 `v0.2.4` / `main` 衍生的独立增强版本，发布在 [`shy786484/dsh-adb-easycast`](https://github.com/shy786484/dsh-adb-easycast)。`0.3.0` 曾沿用上游包名 `dsh-phone-mirror`；从 `0.4.0` 起公开仓库名、发行包名与文档品牌统一为 `dsh-adb-easycast`。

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
