<p align="center">
  <img src="./assets/readme/hero-en.svg" width="100%" alt="dsh-adb-easycast: Mirror and control multiple Android and iPhone devices inside the DSH right sidebar with independent focus, resizable persistent windows, real-time video and 48 kHz stereo audio">
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.md">中文</a> &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml"><img src="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

Reply to messages, check notifications, or watch videos without picking up your phone while working in DSH. Once installed, this plugin adds a "手机" tab to the DSH right sidebar that streams live video and audio from Android or iPhone devices and lets you drive them with your desktop mouse and keyboard.

**dsh-adb-easycast** is an independently enhanced edition of [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror). It keeps the original dual-platform mirroring and remote-control pipelines and adds concurrent multi-device sessions, uninterrupted focus switching, and per-device mirror windows that can be resized manually and persist automatically. See [CHANGELOG.md](CHANGELOG.md) for release notes.

<p align="center">
  <img src="./docs/example.png" width="100%" alt="DSH Desktop showing the live phone mirror docked in the right sidebar next to the chat workspace, complete with status bar and hardware controls">
</p>

## How It Works

<p align="center">
  <img src="./assets/readme/architecture-en.svg" width="100%" alt="Dual-pipeline architecture of dsh-adb-easycast: Android over scrcpy 5.0.1 and ADB tunnel, iOS 27+ over CoreDevice and local Python sidecar, converging into Worker decoding and AudioWorklet playback in the DSH sidebar">
</p>

The plugin runs two independent device pipelines — no jailbreak and no app installed on the phone:

| Aspect | Android | iPhone / iPad (iOS 27+) |
| --- | --- | --- |
| Protocol & input | `scrcpy 5.0.1` + browser WebCodecs | CoreDevice `DisplayService` + tunnel HID input |
| Video & audio | H.264 + Opus 48 kHz stereo (Android 11+ for audio) | HEVC `hvcC` + AAC-ELD 48 kHz stereo (native resolution) |
| Fallback & bridge | Falls back automatically to `adb screencap` polling if scrcpy fails | Video, audio, touch, and scroll connect directly to a local Python sidecar |
| Wireless | Switches USB to `adb tcpip 5555`; Android 11+ also supports wireless pairing | Completes RemotePairing and learns IP over USB, or dials an IPv4 directly |

Both platforms share the same sidebar lifecycle and media pipeline. Collapsing the sidebar or switching tabs pauses media streaming while keeping the device connected, resuming from a live keyframe when you return. Switching DSH chats keeps the phone tab active on the same session, and closing the last phone tab releases the device.

Stream parsing and decoding run inside a Worker so DSH chat rendering does not stall playback. On iOS, decoded video prefers the browser media pipeline (`VideoTrackGenerator` → `<video>`), inbound media UDP bypasses the userspace IP stack, and local sidecar traffic ignores system proxy variables. Audio plays through an AudioWorklet ring buffer with smooth crossfading on catch-up, raising its buffer floor on wireless links to absorb Wi-Fi jitter and falling back cleanly to silent mode when unsupported.

## Requirements

| Item | Requirement |
| --- | --- |
| DSH | `>= 0.2.0-rc.1 < 0.4.0` |
| Node.js | 20+ (only needed for initial tool fetch or local builds) |
| Host OS | Windows is the primary tested platform; macOS / Linux fetch matching `platform-tools`, and iOS requires a working `usbmuxd` |
| Android device | USB debugging enabled and authorized (per-brand setup: [docs/debugging.md](docs/debugging.md), Chinese); Android 11+ for audio |
| iPhone / iPad | **iOS 27+** with Developer Mode enabled; Windows requires Apple Devices or iTunes. The iOS runtime ships with the plugin (no manual Python install needed) |

## Install & Quick Start

### 1. Install the plugin

```bash
# Install dsh-adb-easycast v0.6.0 (recommended: pin the release tag with prebuilt artifacts)
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#v0.6.0"

# Or pin the release branch of this repository
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#dsh-adb-easycast"
```

Starting with `0.5.0`, the package name, Cordis plugin id, exported name, browser module id, tab kind and HTTP/Worklet/Worker paths are all owned by `dsh-adb-easycast`. `dsh-phone-mirror` is not an install, load or runtime dependency. When installed alone, the historical `/dsh-phone-mirror/...` paths are available only as compatibility aliases. When both plugins are installed, the legacy plugin owns the legacy paths and the new plugin stays in its own namespace.

**Preserved compatibility**: the `localStorage` size key `dsh-phone-mirror:window-sizes:v1`, `DSH_PHONE_MIRROR_IOS_PYTHON` / `PHONE_MIRROR_*` environment variables, Android server jar filename, and iOS runtime npm package name/cache paths are unchanged, so saved window sizes need no migration.

Platform dependencies are prepared automatically on first use:

- **Android**: Downloads `platform-tools` (~8 MB) into the plugin directory. You can also run `npm run fetch:tools` manually or set `adbPath` to reuse an existing `adb`.
- **iOS**: The Windows x64 runtime (embedded Python + `pymobiledevice3` + `PyAV`, ~100 MB zipped) installs via an npm optional dependency kept under its historical name. If missing or skipped, the first connection downloads it from the upstream `liyuhan7/dsh-phone-mirror` `ios-runtime-v1` release into the compatible `~/.dsh/phone-mirror-ios-runtime/` cache; only if both fail does it fall back to local Python 3.11+.

### 2. Connect Android

1. Enable "Developer options → USB debugging" on the phone, connect USB, and accept the prompt with "Always allow".
2. Click "+" in DSH's right sidebar to add the "手机" tab, select "安卓", pick your device, and click "连接".
3. To go wireless, click "转无线" while plugged in — the plugin reads the phone's Wi-Fi IP, switches to `adb tcpip 5555`, and reconnects so you can unplug. On Android 11+, "配对" also supports wireless debugging pairing with a 6-digit code.

### 3. Connect iPhone / iPad

1. Enable "Settings → Privacy & Security → Developer Mode" on the device and reboot when prompted.
2. Connect USB, unlock the phone, tap "Trust", and enter the passcode.
3. In the "手机" tab, switch the platform to "iOS", select `iPhone`, and click "连接". The first connection prepares the runtime and mounts the Developer Disk Image — keep the phone unlocked throughout.
4. For wireless mirroring (full guide and troubleshooting: [docs/ios.md](docs/ios.md), Chinese):
   - **Switch to Wi-Fi**: Keep USB connected and click "转无线". Wait until the wireless address is verified, unplug, then select `iPhone (Wi-Fi)` and click "连接".
   - **Manual IP**: Click "手填地址" and enter the phone's IPv4 address directly; an unpaired device prompts "Trust" on screen and finishes pairing automatically.
   - **Personal Hotspot**: Connect your PC to the iPhone's 5 GHz personal hotspot for near-USB smoothness.

Once connected, live video appears in the sidebar and the header displays `device · resolution · live fps` (for example, `iPhone · 1290×2796 · 60fps`).

## Using the Panel

- **Multiple devices at once**: Connect several Android / iPhone devices simultaneously. Each device keeps its own live mirror card; clicking a card or the "current device" switch only moves display and input focus without rebuilding or interrupting any device's session. Each card's Disconnect button ends only that device.
- **Resizable mirror windows**: Drag the striped grip at the bottom-right of a card to resize just that device's window (`260–1600 × 220–1600 px`). Arrow keys nudge by `20px` (`80px` with `Shift`); double-click the grip, press `Enter` / `Home`, or use the reset button in the card header to return to the automatic layout. Custom sizes are stored per device in browser `localStorage` and survive refreshes and reconnects.
- **Video & touch**: Click, long-press, drag, and mouse-wheel scroll map to native device gestures. Click "重建画面" to request a fresh keyframe if video turns black or stalls, and use "全屏 / 退出全屏" to toggle fullscreen.
- **Android keyboard**: Click the screen to capture keys (`Esc` releases focus). ASCII characters inject per key; composed CJK text pastes through the clipboard.
- **iOS keyboard**: Click the screen to capture keys. Switch your desktop IME to English and type pinyin so the phone's IME composes with its on-screen candidate bar (select with digits, space, or enter). `Esc` forwards to the phone, `Ctrl+Space` switches keyboard language, and rotating the phone returns the on-screen keyboard.
- **Toolbar buttons**: Android provides Back, Home, Recents, Vol-, Vol+, Power, Rotate, Notifications, and Fullscreen; iOS provides Home, Recents, Vol-, Vol+, Power, Rotate, Notifications, Control Center, and Fullscreen.
- **Audio & quality**: The speaker button toggles mute (disabled when audio or a decoder is unavailable). If sound drops after switching into games or other apps, click "重建音频" to restart the audio stream without interrupting video. Quality presets (720 / 1080 / 1600) apply to Android only; iOS always streams at native resolution.
- **Wireless controls**: Dropped iOS wireless sessions auto-reconnect within 90 seconds. Clicking "断开连接" at the bottom stops wireless mirroring and removes the wireless entry from the list while keeping pairing records.

See [CHANGELOG.md](CHANGELOG.md) for release notes.

## MCP tool service (optional)

Starting with `v0.6.0`, the plugin also exposes a standard **MCP (Model Context Protocol, JSON-RPC 2.0)** tool service. The in-host HTTP entry and standalone stdio entry share the JSON-RPC service layer in `lib/mcp/server.js` and the same `lib/mcp/tools.js` registry, argument validation, result envelopes, and error model. Full setup steps, per-tool schema/examples/return fields, and the platform matrix are in **[docs/mcp.md](docs/mcp.md)** (Chinese).

### Two transports

- **In-host HTTP (stateless)**: enabled by default at the read-only, same-origin endpoint `POST /dsh-adb-easycast/mcp` on the same DSH Web server; accepts only loopback same-origin requests. `403` for cross-origin/non-loopback access, `405` for non-`POST`, `415` for non-JSON `Content-Type`, and `413` when the body exceeds **1 MiB**. The body is one JSON-RPC object; batch arrays are not accepted and no SSE is offered. No MCP session is stored and `initialize` is not mandatory before calls; JSON-RPC notifications (no `id`) return **`202`** with an empty body. It shares the plugin process's session hub and default focus with the sidebar. `mcpEnabled: false` disables only this entry.
- **Standalone stdio (NDJSON)**: `package.json` exposes the `easycast-mcp` command (`lib/mcp/stdio.js`; it can also be started with `node`). One UTF-8 JSON-RPC message per line, no `Content-Length` framing; **`stdout` carries only valid JSON-RPC** while diagnostics and warnings go to `stderr`. Notifications produce no response line; responses correlate by `id`, not arrival order. Closing stdin (EOF) or receiving a termination signal releases sessions created by that process; OS-level signal injection has not been tested on Windows. It is an independent process, is not affected by `mcpEnabled`, and does not connect to sidebar sessions. Configure it with `ADB_PATH`, `EASYCAST_MCP_ALLOWED_PATHS`, and `EASYCAST_MCP_OUTPUT_DIR`.

### The 18 `easycast_*` tools

`tools/list` advertises the following tools (per-tool arguments such as `device?` follow the schema and [docs/mcp.md](docs/mcp.md#工具参数与返回字段), Chinese):

| Group | Tool names |
| --- | --- |
| Devices and selection | `easycast_list_devices`, `easycast_select_device`, `easycast_get_device_state` |
| Touch and keys | `easycast_tap`, `easycast_long_press`, `easycast_swipe`, `easycast_press_key` (`back`/`home`/`recents`/`volume_up`/`volume_down`/`volume_mute`) |
| Screen and capture | `easycast_screenshot`, `easycast_screen_on`, `easycast_screen_off`, `easycast_unlock`, `easycast_record_screen` |
| Apps and panels | `easycast_install_app`, `easycast_uninstall_app`, `easycast_notification_panel` (Android: notification shade / quick settings open and close; iOS: notification center / control center open) |
| Text and files | `easycast_input_text`, `easycast_push_file`, `easycast_pull_file` |

### Multi-device routing, structured results, and errors

- **Multi-device targeting**: optional `device` accepts a full `deviceId` (such as `android:9429a549`) or a `serial`. Passing it explicitly never changes default focus. When omitted, resolution is "plugin's current default focus → the only available/connected device"; multiple available devices with no default fail with `DEVICE_AMBIGUOUS`, whose `details.candidates` is an array of summary objects. Only `easycast_select_device` sets the default device/input focus and may automatically prepare a session.
- **Unified envelope**: on success `isError` is absent/`false`; both `content[0].text` and `structuredContent` contain `{ ok: true, tool, device?, data, warnings? }`. Screenshots also append an MCP image content item (`structuredContent` never embeds base64). Failures have `isError: true` with `{ ok: false, tool, error: { code, message, details?, retryable } }` as a tool result, not a top-level JSON-RPC protocol error.
- **14 tool error codes**: `INVALID_PARAMS`, `PATH_NOT_ALLOWED`, `FILE_NOT_FOUND`, `FILE_IO_ERROR`, `DEVICE_NOT_FOUND`, `DEVICE_AMBIGUOUS`, `DEVICE_OFFLINE`, `ADB_UNAVAILABLE`, `SESSION_ERROR`, `NOT_SUPPORTED`, `UNLOCK_REQUIRES_USER`, `COMMAND_FAILED`, `TIMEOUT`, `INTERNAL_ERROR`. `retryable: true` applies only to `DEVICE_OFFLINE`, `ADB_UNAVAILABLE`, `SESSION_ERROR`, and `TIMEOUT`, meaning a retry may succeed after conditions change; it is not permission to auto-retry side-effecting operations. The other 10 are `false`. JSON-RPC protocol errors use `-32700` (parse error), `-32600` (invalid request), `-32601` (unknown method), `-32602` (invalid params/unknown tool, etc.), plus rare outer `-32603`.

### Path allowlists, extension/size limits, and managed output

`mcpOutputDir` is itself always an allowed managed output root: configured value first, then `EASYCAST_MCP_OUTPUT_DIR`, then `<DSH_HOME or ~/.dsh>/tmp/easycast-mcp`. `mcpAllowedPaths` (default `[]`) accepts only existing absolute directories and stores their canonical real paths; `EASYCAST_MCP_ALLOWED_PATHS` (`;`/`:` separated) adds more. Local input for `install_app`/`push_file` and explicit `screenshot`/`record_screen`/`pull_file` output paths must pass canonical `realpath` containment inside an allowed root; outside paths and escaping symlinks are rejected with `PATH_NOT_ALLOWED`. Extensions are checked case-insensitively on the actual path: APKs must end in `.apk`, explicit screenshots in `.png`, recordings in `.mp4` (`pull_file` has no extension restriction). APKs are capped at **1 GiB** and local uploads at **2 GiB**. Without an explicit output path, managed artifacts are saved under `screenshots/`, `recordings/`, or `pulled/` inside `mcpOutputDir` using generated names `<timestamp>-<safeSerial>-<random>…` (pulls keep a sanitized remote basename), returning canonical absolute path, actual bytes, and SHA-256. `mcpOutputDir` is not an isolation sandbox; keep allowed roots minimal.

### Platform support

- **Android**: all 18 tools are implemented. Regular tap, swipe, key, screenshot, screen recording, install/uninstall, notification panel, and file transfer use `adb` directly (using scrcpy's clipboard channel when needed); opening the sidebar mirror first is not required. `notification_panel` with `control_center` returns `NOT_SUPPORTED` on Android.
- **Clipboard semantics of `input_text`**: Android first reuses/ensures a scrcpy session and forces `SET_CLIPBOARD` paste for all text (ASCII, Chinese, Unicode, line breaks), which **overwrites the device clipboard**. Only when scrcpy is unavailable/degraded and the text is printable ASCII without `%` does it fall back to `adb input text`, with an `INPUT_FALLBACK` warning that the IME may rewrite it; all other text is rejected as a whole with `NOT_SUPPORTED`, never partially typed. iOS sends only ASCII representable by the existing HID key table and rejects the rest as a whole.
- **iOS**: reuses existing CoreDevice sidecar capabilities: tap, long press, swipe, mapped keys, opening notification/control center, mapped ASCII text, and automatic sessions. Screenshot, recording, install/uninstall, push/pull, screen on/off, unlock, unsupported control center/keys/characters explicitly return `NOT_SUPPORTED` rather than pretending to succeed.

### Verification status and known limits (honest boundary)

**Passed**: `npm run check` (including `build:check`); `npm test` exit 0 (7 original scripts 37 cases, `mcp-protocol` 23, `mcp-tools` 30); `node --test test/session-manager.test.mjs` 12/12; independent protocol/schema/negative suite 119/119; independent host HTTP suite 22/22; `npm pack --dry-run`. **Independent low-risk real-device subset passed (Android)**: selection/focus 11/11, `back/home/recents` 6/6, `tap`/long press/one narrowly authorized ASCII `input_text` 10/10, `swipe` 6/6, `screenshot` 10/10, `notification_panel` 6/6, `push_file/pull_file` 16/16, `record_screen` 11/11, and read-only discovery/directed checks over three devices including mDNS serials with spaces/parentheses 5/5. The device was returned to its home screen; no probe, session, or device temp files remained.

**Not passed or not verified — never reported as passing**:

- **`screen_off → screen_on → unlock`**: during independent acceptance, `easycast_screen_off` succeeded and the device entered Dozing. A subsequent `easycast_screen_on` call ended with the stdio child exiting after about `205ms` with code `3221226505` (`0xC0000409`), no JSON-RPC response, and empty stderr; the device stopped at a PIN/biometric secure lock screen and was manually unlocked by the user. Real-device retesting of these three tools is **permanently frozen**; no lock credentials are set and secure locks are never bypassed. The cause is recorded only as a high-confidence hypothesis (Windows + Node native fastfail in the current environment; no native dump exists, so it is not proven and is not attributed to `screen_on` business logic). Offline fake-adb replay is normal, and offline `unlock` returns `UNLOCK_REQUIRES_USER` without bypassing credentials. `locked:false` only means nothing currently covers the screen; it does not mean the device has no PIN/pattern/biometric credential.
- **Actual volume-key effect**: `volume_up` / `volume_down` / `volume_mute` return `delivered:true`, meaning only that the key event was delivered. On the tested device `STREAM_MUSIC` stayed at `index=0 / Muted=true` with no observable change; the real effect is unproven, this is not treated as a keycode-mapping bug, and no retest was run.
- **App install/uninstall success chain**: installing the harmless self-built probe `dev.easycast.mcpverify` was rejected by the OEM with `INSTALL_FAILED_USER_RESTRICTED: Install canceled by user`; the tool correctly returned a readable `COMMAND_FAILED`. The probe was never installed, and uninstalling a nonexistent package returned `COMMAND_FAILED`. Failure paths passed, the install→uninstall success chain did not, and no permissions were bypassed and nothing remained installed.
- **iOS real device**: no iPhone or usable runtime is available on this machine; verification is offline fake/unit tests only, not physical iPhone validation.
- **Unicode/emoji `input_text`**: not injected on a real device during independent acceptance; only offline/implementer testing covers it. The narrowly authorized real-device ASCII injection overwrote the device clipboard with `easycast verify 123`, and **the previous contents cannot be recovered** (overwriting the clipboard is expected on the Android main path).
- **Non-blocking advisory**: 21 non-`device` properties in `tools/list` `inputSchema` lack `description`; this does not affect invocation.

**Existing behavior unchanged**: old `/dsh-adb-easycast/api/*` routes (including `/control` and `/stream`), compatibility aliases, client UI, and default config values are untouched; `client.bundle.js` is unchanged.

## Configuration

Override defaults in your profile's `cordis.patch.yml`:

```yaml
- id: dsh-adb-easycast
  config:
    maxSize: 1600
    maxFps: 60
    videoBitRate: 8000000
```

| Field | Default | Description |
| --- | --- | --- |
| `mode` | `auto` | Android mode: `auto` tries scrcpy (retrying without audio), then falls back to screencap |
| `maxSize` | `1280` | Max long-edge pixels, overridden by panel quality presets (Android only) |
| `maxFps` | `60` | Encoder FPS cap (Android only) |
| `videoBitRate` | `8000000` | Encoder bitrate in bps (Android only) |
| `screencapIntervalMs` | `260` | Polling interval (ms) for Android screencap fallback |
| `audio` | `true` | Forward device audio; falls back to silent on unsupported devices |
| `adbPath` | empty | Custom `adb` binary path; uses the bundled copy when empty |
| `serverJar` | empty | Custom `scrcpy-server.jar` path |
| `iosWirelessHost` | empty | Manual iPhone wireless IPv4 (e.g., `10.4.53.159`), overriding the learned address |
| `mcpEnabled` | `true` | Whether to register the in-host MCP route `POST /dsh-adb-easycast/mcp`; does not affect the sidebar or standalone stdio |
| `mcpAllowedPaths` | `[]` | Extra existing absolute roots, checked on canonical paths so symlink escapes are rejected; missing entries are ignored |
| `mcpOutputDir` | empty | Managed output directory and always-allowed output root; falls back to `EASYCAST_MCP_OUTPUT_DIR`, then `<DSH_HOME or ~/.dsh>/tmp/easycast-mcp` |

## FAQ

<details>
<summary><strong><code>adb devices</code> is empty while the phone is plugged in</strong></summary>

Windows may have bound the USB interface to a vendor driver (such as Huawei HDB). Open Device Manager and switch it to "Android ADB Interface", or install the Google USB Driver and reassign it.

</details>

<details>
<summary><strong><code>dsh plugin</code> refuses to modify the desktop profile</strong></summary>

The desktop profile is managed exclusively by Electron. Edit the profile's `package.json` directly: add `"dsh-adb-easycast": "link:D:/path/to/dsh-adb-easycast"` to `dependencies`, add `"dsh-adb-easycast"` to `dsh.profile.bundles`, and run `pnpm install`. If an existing installation still uses the `dsh-phone-mirror` dependency key, replace it with the new package name when upgrading; internal configuration ids and existing data continue to work.

</details>

<details>
<summary><strong>Video works, but there is no sound</strong></summary>

Check whether the speaker button is disabled: on Android, inspect `session.audio` and `session.audioCodec` at `/dsh-adb-easycast/api/status`; on iOS, a disabled button means the host lacks an AAC-ELD decoder. If the button is enabled with no audio, check host and device volume, verify whether the app blocks audio capture, or click "重建音频" to reconnect the audio stream.

</details>

<details>
<summary><strong>iPhone wireless fails to connect or stutters on campus / enterprise Wi-Fi</strong></summary>

Campus and corporate APs often block mDNS multicast or enforce Proxy ARP / controller hair-pinning, breaking discovery or increasing wireless jitter. Reconnect over USB once to refresh the learned IP or use "手填地址". For wireless smoothness close to USB, use a **5 GHz personal/mobile hotspot** or a **USB cable**. See [docs/ios.md](docs/ios.md) (Chinese).

</details>

<details>
<summary><strong>Black screen or single-digit FPS</strong></summary>

DRM-protected video apps on Android render black over secure `MediaCodec` surfaces. When the device screen is static, the encoder emits no new frames, so a single-digit FPS readout is normal.

</details>

## Documentation & License

- [docs/ios.md](docs/ios.md): iPhone / iPad setup, direct pipeline notes, wireless tips, and troubleshooting (Chinese)
- [docs/debugging.md](docs/debugging.md): Per-brand Android USB and wireless debugging setup (Chinese)
- [docs/mcp.md](docs/mcp.md): MCP client setup, configuration, 18 tools with parameter tables and examples, error codes, platform matrix, and verification scope (Chinese)
- [THIRD-PARTY.md](THIRD-PARTY.md): Third-party components and licenses (Chinese)

Released under the MIT License — see [LICENSE](./LICENSE).
