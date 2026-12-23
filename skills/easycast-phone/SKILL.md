---
name: easycast-phone
description: "操作已连接的 Android 手机或 iPhone：列出/选择设备、读取状态、点击、长按、滑动、按键、输入文本、截屏、录屏、通知面板、安装/卸载应用、推送/拉取文件。当用户要求操作手机、控制手机、点手机屏幕、在手机上输入、查看手机状态/截图、安装应用或传输文件时使用。"
whenToUse: "用户提出操作手机、控制手机、点按/滑动/输入/截图/录屏/安装应用/传输文件等请求，且需要真实设备操作时。"
---

# 手机操作（easycast-phone）

## 何时使用

- 用户要求操作、控制或查看已连接的 Android 手机 / iPhone，例如：点一下屏幕、长按、滑动、返回/Home、输入文字、截屏、录屏、打开通知栏、安装/卸载应用、推送/拉取文件。
- 用户要求先查看有哪些手机、当前默认设备、屏幕尺寸/旋转/锁屏/前台应用等状态。
- 用户没有明确说“用 easycast”，但只要意图是操作真实手机，就应使用本 skill。

## 何时不要使用

- 用户只是询问投屏窗口、画质挡位或插件安装问题，不需要操作手机时，不要调用本 skill。
- 没有已连接设备，或用户明确要求不要操作设备时，不要调用。
- 用户要求绕过锁屏密码、PIN、图案、指纹或生物识别时，不要调用；`unlock` 只解除无安全凭据的锁屏，遇到安全锁屏会返回 `UNLOCK_REQUIRES_USER`。
- 用户要求执行卸载应用、熄屏、覆盖文件等有破坏性的操作但尚未确认时，先向用户确认目标与影响，再调用。
- iPhone 不支持截屏、录屏、安装/卸载应用、文件传输、亮屏/熄屏/解锁；遇到这些请求应说明平台限制，不要反复重试。

## 调用方式

本 skill 自带 CLI 脚本。使用 skill 加载结果给出的资源目录路径，执行：

```text
node <资源目录>/scripts/easycast.mjs <action> [--key value ...]
node <资源目录>/scripts/easycast.mjs <action> --json '{"key":"value"}'
```

- 动作名使用小写短横线形式（如 `list-devices`、`get-device-state`、`long-press`）。
- 参数使用 `--kebab-case` 形式，CLI 会转换为动作参数；整数参数会自动转成数字。
- 每次调用输出单行 JSON：成功 `{ok:true,action,device?,data,warnings?}`；失败 `{ok:false,action,error:{code,message,details?,retryable}}`。
- 先读 JSON 的 `ok`、`data`、`warnings`、`error`，不要把失败当成功；`retryable:true` 才考虑重试。
- 可用 `node <资源目录>/scripts/easycast.mjs --help` 查看动作列表，`<action> --help` 查看参数。

## 可用动作与参数

所有动作都支持可选 `--device <deviceId|serial>`：省略时使用当前默认设备；显式指定不会改变默认焦点。只有 `select-device` 会改变默认焦点。

| 动作 | 参数 | 说明 |
|---|---|---|
| `list-devices` | 无 | 只读列出 Android/iPhone、默认设备、会话与 provider 状态；不建立会话。 |
| `select-device` | `--device` 必填 | 选择默认设备与输入焦点；必要时自动确保会话。 |
| `get-device-state` | `--device` 可选 | 读取当前方向屏幕尺寸/旋转、显示、亮灭、锁屏、前台应用；iPhone 部分字段为 null 并带 `STATE_PARTIAL`。 |
| `tap` | `--x` `--y` 必填 | 在当前方向逻辑像素坐标单击。 |
| `long-press` | `--x` `--y` 必填；`--duration-ms` 500..10000，默认 800 | 长按后抬起。 |
| `swipe` | `--from-x` `--from-y` `--to-x` `--to-y` 必填；`--duration-ms` 50..10000，默认 300 | 从起点滑到终点。 |
| `screenshot` | `--output-path` 可选 | Android 截屏保存 PNG；默认写入托管 `screenshots/`；返回路径、宽高、字节数、SHA-256。 |
| `press-key` | `--key` 必填：`back`/`home`/`recents`/`volume_up`/`volume_down`/`volume_mute` | 发送系统按键；iPhone 仅支持 `home`/`recents`/`volume_up`/`volume_down`。 |
| `screen-on` | 无 | Android 发送 WAKEUP 并验证亮屏；iPhone 不支持。 |
| `screen-off` | 无 | Android 发送 SLEEP 并验证熄屏；iPhone 不支持。 |
| `unlock` | 无 | Android 唤醒并解除无凭据锁屏；安全锁屏返回 `UNLOCK_REQUIRES_USER`。 |
| `record-screen` | `--duration-sec` 1..180 默认 5；`--bit-rate` 1000000..20000000 默认 4000000；`--output-path` 可选 | Android 录屏并拉回 MP4；默认写入托管 `recordings/`。 |
| `install-app` | `--apk-path` 必填 | Android 安装允许根内 `.apk`（≤1 GiB）；仅 adb 成功且输出含 Success 时成功。 |
| `uninstall-app` | `--package-name` 必填 | Android 卸载指定包名；仅 adb 成功且输出含 Success 时成功。 |
| `notification-panel` | `--panel` `notifications`/`quick_settings`/`control_center` 默认 `notifications`；`--action` `open`/`close` 默认 `open` | 打开/收起通知或快捷设置面板；平台不支持时返回 `NOT_SUPPORTED`。 |
| `input-text` | `--text` 必填（1..4096 个 Unicode 码点） | Android 优先 scrcpy 剪贴板粘贴，必要时回退 adb；iPhone 仅支持可映射 ASCII。 |
| `push-file` | `--local-path` `--remote-path` 必填 | Android 把允许根内本地文件推到设备绝对 POSIX 路径；返回字节数与 SHA-256。 |
| `pull-file` | `--remote-path` 必填；`--output-path` 可选 | Android 从设备拉取文件到主机；默认写入托管 `pulled/`。 |

## 调用示例

```text
# 1. 先看有哪些设备（只读）
node <资源目录>/scripts/easycast.mjs list-devices

# 2. 读取默认设备状态（只读）
node <资源目录>/scripts/easycast.mjs get-device-state

# 3. 指定设备读取状态
node <资源目录>/scripts/easycast.mjs get-device-state --device android:2211133C

# 4. 点击、滑动、返回
node <资源目录>/scripts/easycast.mjs tap --x 540 --y 1200
node <资源目录>/scripts/easycast.mjs swipe --from-x 540 --from-y 1800 --to-x 540 --to-y 600 --duration-ms 300
node <资源目录>/scripts/easycast.mjs press-key --key back

# 5. 输入文本与截屏
node <资源目录>/scripts/easycast.mjs input-text --text "hello"
node <资源目录>/scripts/easycast.mjs screenshot

# 6. 文件与录屏
node <资源目录>/scripts/easycast.mjs push-file --local-path D:/tmp/a.txt --remote-path /sdcard/Download/a.txt
node <资源目录>/scripts/easycast.mjs pull-file --remote-path /sdcard/Download/a.txt
node <资源目录>/scripts/easycast.mjs record-screen --duration-sec 5
```

## 环境与安全边界

- 本地文件路径必须在允许根内：默认托管输出目录为 `$DSH_HOME/tmp/easycast`（未设置 `DSH_HOME` 时为 `~/.dsh/tmp/easycast`）；可用环境变量 `EASYCAST_OUTPUT_DIR` 指定输出目录，用 `EASYCAST_ALLOWED_PATHS`（多个路径用系统路径分隔符分隔）追加允许根。
- `ADB_PATH` 可指定 adb 可执行文件；未设置时使用 PATH 或插件自带的 platform-tools。
- 不要绕过锁屏凭据；不要在没有用户确认时卸载应用、熄屏或覆盖设备文件。
- 失败时读取 `error.code`：`DEVICE_AMBIGUOUS` 需要先用 `list-devices` 查看候选并显式传 `--device`；`DEVICE_OFFLINE`/`ADB_UNAVAILABLE`/`TIMEOUT` 可重试；`NOT_SUPPORTED` 表示平台不支持，不要重试。
