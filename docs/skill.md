# 手机操作 skill（easycast-phone）

`dsh-adb-easycast` 通过 DSH skill provider 注册 `easycast-phone`。模型在用户提出“操作手机”类请求时自动加载该 skill，并调用其自带 CLI 脚本操作已连接的 Android 手机或 iPhone。

## 目录与打包

- `skills/easycast-phone/SKILL.md`：skill 名称、适用场景、触发条件、能力与参数说明、调用示例、禁止/不适用场景。
- `skills/easycast-phone/scripts/easycast.mjs`：skill 自带 CLI 入口，调用 `lib/phone/cli.js`。
- `lib/skill-provider.js`：通过 `ctx.skills.registerProvider` 把 `skills/` 下的 skill 注册到 DSH skill 目录。
- `lib/phone/actions.js`、`lib/phone/runtime.js`、`lib/phone/cli.js`：手机动作层、独立运行时与 CLI。
- `package.json` 的 `files` 包含 `skills`，`bin` 提供 `easycast`。

## 调用方式

模型加载 skill 后执行：

```text
node <资源目录>/scripts/easycast.mjs <action> [--key value ...]
node <资源目录>/scripts/easycast.mjs <action> --json '{"key":"value"}'
```

输出单行 JSON：成功 `{ok:true,action,device?,data,warnings?}`；失败 `{ok:false,action,error:{code,message,details?,retryable}}`。

## 18 个动作

| 动作 | 参数 | 说明 |
|---|---|---|
| `list-devices` | 无 | 只读列出设备、默认设备、会话与 provider 状态。 |
| `select-device` | `--device` 必填 | 选择默认设备与输入焦点。 |
| `get-device-state` | `--device` 可选 | 读取屏幕尺寸/旋转、显示、亮灭、锁屏、前台应用。 |
| `tap` | `--x` `--y` 必填 | 单击。 |
| `long-press` | `--x` `--y` 必填；`--duration-ms` 500..10000 默认 800 | 长按。 |
| `swipe` | `--from-x` `--from-y` `--to-x` `--to-y` 必填；`--duration-ms` 50..10000 默认 300 | 滑动。 |
| `screenshot` | `--output-path` 可选 | Android 截屏保存 PNG。 |
| `press-key` | `--key` 必填 | 发送系统按键。 |
| `screen-on` | 无 | Android 点亮屏幕并验证。 |
| `screen-off` | 无 | Android 熄灭屏幕并验证。 |
| `unlock` | 无 | Android 解除无凭据锁屏；安全锁屏返回 `UNLOCK_REQUIRES_USER`。 |
| `record-screen` | `--duration-sec` 1..180 默认 5；`--bit-rate` 1000000..20000000 默认 4000000；`--output-path` 可选 | Android 录屏并拉回 MP4。 |
| `install-app` | `--apk-path` 必填 | Android 安装允许根内 `.apk`。 |
| `uninstall-app` | `--package-name` 必填 | Android 卸载指定包名。 |
| `notification-panel` | `--panel` 默认 `notifications`；`--action` 默认 `open` | 打开/收起通知或快捷设置面板。 |
| `input-text` | `--text` 必填 | 输入文本；Android 优先 scrcpy 剪贴板粘贴。 |
| `push-file` | `--local-path` `--remote-path` 必填 | Android 推送文件到设备。 |
| `pull-file` | `--remote-path` 必填；`--output-path` 可选 | Android 从设备拉取文件。 |

所有动作支持可选 `--device <deviceId|serial>`；显式指定不改变默认焦点。

## 环境与安全边界

- 默认托管输出目录：`$DSH_HOME/tmp/easycast`（未设置 `DSH_HOME` 时为 `~/.dsh/tmp/easycast`）。
- `EASYCAST_OUTPUT_DIR` 指定输出目录；`EASYCAST_ALLOWED_PATHS` 追加允许根（系统路径分隔符分隔）；`ADB_PATH` 指定 adb。
- 本地输入/输出路径必须位于允许根内，拒绝越界符号链接；APK ≤1 GiB、上传文件 ≤2 GiB；APK 必须 `.apk`、截图显式路径 `.png`、录屏 `.mp4`。
- `unlock` 不绕过安全锁屏；卸载应用、熄屏、覆盖文件等破坏性操作需先确认。
- iOS 仅复用现有 sidecar 可做项；截屏、录屏、安装/卸载、文件传输、亮熄屏、解锁等返回 `NOT_SUPPORTED`。

## 验证状态

已通过：`npm run check`、`npm test`（14 个脚本共 93 项：原有 7 脚本 37 项、`phone-actions` 32、`skill-package` 6、`host-plugin` 4、`android-crop` 2、`quality-original` 3、`history-autoopen` 7、`clear-reverse` 2）、`node --test test/session-manager.test.mjs` 12/12。历史记录中真实 web profile 曾重载并自动注入 `easycast-phone`，模型加载该 skill 后经 CLI 对真实设备完成只读 `list-devices` 与 `get-device-state`；本轮未重新执行真实 profile 重载。

未验证边界：`screen-off → screen-on → unlock` 真机复测永久冻结；音量键真实效果未证实；应用安装/卸载成功链被 OEM 拒绝；iOS 无真机；Unicode/emoji `input-text` 未做独立真机注入。
