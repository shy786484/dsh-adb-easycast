<p align="center">
  <img src="./assets/readme/hero-en.svg" width="100%" alt="dsh-adb-easycast: Mirror and control multiple Android and iPhone devices inside the DSH right sidebar with independent focus, resizable persistent windows, real-time video and 48 kHz stereo audio">
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.md">中文</a> &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml"><img src="https://github.com/shy786484/dsh-adb-easycast/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

Reply to messages, check notifications, or watch videos without picking up your phone while working in DSH. Once installed, this plugin adds a "手机" (Phone) tab to the DSH right sidebar that streams live video and audio from Android or iPhone devices and lets you drive them with your desktop mouse and keyboard.

**dsh-adb-easycast** is an independently enhanced edition of [`liyuhan7/dsh-phone-mirror`](https://github.com/liyuhan7/dsh-phone-mirror), adding concurrent multi-device sessions, focus switching without interruption, resizable persistent mirror windows, a phone-operation skill, auto-open mirroring during operations, and operation history.

<p align="center">
  <img src="./docs/example.png" width="100%" alt="An example of the live phone mirror in the DSH Desktop right sidebar: DSH chat on the left, mirror video, status bar and hardware toolbar on the right">
</p>

## How it works

<p align="center">
  <img src="./assets/readme/architecture-en.svg" width="100%" alt="dsh-adb-easycast architecture: Android over scrcpy 5.0.1 and ADB tunnel, iOS 27+ over CoreDevice and a local Python sidecar, both feeding the DSH sidebar Worker decoder and AudioWorklet playback">
</p>

Android and iOS use independent pipelines; no jailbreak or extra app is required on the phone:

| Aspect | Android | iPhone / iPad (iOS 27+) |
| --- | --- | --- |
| Transport & control | `scrcpy 5.0.1` + browser WebCodecs | CoreDevice `DisplayService` + tunnel HID control |
| Video & audio | H.264 + Opus 48 kHz stereo (audio needs Android 11+) | HEVC `hvcC` + AAC-ELD 48 kHz stereo (native resolution) |
| Fallback & runtime | falls back to polling `adb screencap` screenshots when scrcpy fails | audio/video, touch and wheel go through the local Python sidecar |
| Wireless | `adb tcpip 5555` over USB; Android 11+ wireless-debugging pairing | RemotePairing over USB with a learned address, or manual IPv4 connection |

Both pipelines share the sidebar session and media layers. Collapsing the sidebar or switching to another tab pauses media transport while keeping the device connection; switching back resumes from a live keyframe. Switching DSH conversations keeps the current Phone tab connected; the device session is released only when the last Phone tab closes. Media parsing and decoding run in a Worker thread, and audio plays through an AudioWorklet ring buffer, falling back to silent mode on unsupported devices.

## Requirements

| Item | Requirement |
| --- | --- |
| DSH | `>= 0.2.0-rc.1 < 0.4.0` (see `engines.dsh` in `package.json`) |
| Node.js | 20+ (only for first-time tool setup or local builds) |
| Desktop OS | Windows is the main tested platform; macOS / Linux download `platform-tools` per platform; iOS requires a working local `usbmuxd` |
| Android device | USB debugging enabled and authorized (per-brand steps: [docs/debugging.md](docs/debugging.md), Chinese); audio forwarding requires Android 11+ |
| iPhone / iPad | **iOS 27+** with Developer Mode enabled; Windows needs Apple Devices or iTunes. The iOS runtime ships with the plugin, no manual Python install |

## Install & Quick Start

### 1. Install the plugin

```bash
# Install dsh-adb-easycast v0.7.0 (recommended: pin the release tag with prebuilt artifacts)
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#v0.7.0"

# Or pin the release branch of this repository
dsh plugin --profile <profile> add "github:shy786484/dsh-adb-easycast#dsh-adb-easycast"
```

Starting with `0.5.0`, the package name, plugin `id`/exported `name`, browser module id and resource paths are all owned by `dsh-adb-easycast`; `dsh-phone-mirror` is not an install dependency. Historical `/dsh-phone-mirror/...` paths act as compatibility aliases only when the old plugin is absent; with both installed, each keeps its own namespace. The `localStorage` window-size key, compatibility environment variables, scrcpy server jar filename and iOS runtime package name are unchanged.

Platform dependencies are prepared on first use:

- **Android**: downloads `platform-tools` (~8 MB) into the plugin directory; you can also run `npm run fetch:tools` or set `adbPath` to reuse an existing `adb`.
- **iOS**: the Windows x64 runtime (embedded Python + `pymobiledevice3` + `PyAV`, ~100 MB zipped) installs as an optional dependency; if missing, the first connection downloads it from the upstream `liyuhan7/dsh-phone-mirror` `ios-runtime-v1` release into `~/.dsh/phone-mirror-ios-runtime/`, falling back to local Python 3.11+ only when both are unavailable.

### 2. Connect Android

1. Open Developer options → USB debugging on the phone, connect USB, and accept the prompt with "Always allow".
2. In DSH's right sidebar click "+" to add the "手机" tab, pick "安卓", choose your device and click "连接".
3. For wireless use, keep USB connected and click "转无线": the plugin reads the phone's WLAN address, switches to `adb tcpip 5555` and reconnects. Android 11+ can also use "配对" with a wireless-debugging address and 6-digit code.

### 3. Connect iPhone / iPad

1. Open Settings → Privacy & Security → Developer Mode on the phone and confirm the reboot.
2. Connect USB, unlock the phone, tap "Trust" on the prompt and enter the passcode.
3. In the "手机" tab switch the platform to "iOS", select `iPhone` and click "连接". The first connection prepares the runtime and mounts the Developer Disk Image; keep the phone unlocked throughout.
4. Wireless: keep USB connected and click "转无线", wait until the wireless address is verified, unplug, then select `iPhone (Wi-Fi)` and connect; or click "手填地址" to enter an IPv4 address directly; a 5 GHz personal hotspot also works. See [docs/ios.md](docs/ios.md) for the full guide and troubleshooting.

Once connected, live video appears with a status line of `device · resolution · live fps` (for example `iPhone · 1290×2796 · 60fps`).

## Using the Panel

- **Multiple devices at once**: connect several Android / iPhone devices; each keeps an independently refreshing card. Clicking a card or the top "当前操作" strip only moves display and input focus without rebuilding or interrupting any device's session. The "断开" button on a card ends only that device.
- **Resize mirror windows**: drag the striped grip at the bottom-right of a card to resize that device only (`260–1600 × 220–1600 px`); arrow keys nudge by `20 px`, `Shift`-arrow by `80 px`. Double-click the grip, press `Enter` / `Home`, or use the reset button in the card header to restore the automatic layout. Sizes are stored per device in `localStorage` and survive refreshes and reconnects.
- **Video and touch**: click, long-press, drag and mouse wheel act on the focused phone. If video turns black or stalls, "重建画面" requests a fresh keyframe; "全屏 / 退出全屏" toggles fullscreen.
- **Keyboard**: click the video to capture input. On Android, ASCII is injected per key, Chinese text is pasted through the clipboard, and `Esc` releases focus. On iOS, switch your desktop IME to English and type pinyin; the phone's IME composes with candidates shown on the phone screen (not on the desktop), `Esc` is forwarded to the phone, `Ctrl+Space` switches input methods, and rotating the phone returns its on-screen keyboard.
- **Toolbar and audio**: Android offers Back, Home, Recents, Vol-, Vol+, Power, Rotate, Notifications and Fullscreen; iOS offers Home, Recents, Vol-, Vol+, Power, Rotate, Notifications, Control Center and Fullscreen. The speaker button toggles playback mute and is greyed out when there is no audio stream or decoder; if sound drops after opening a game, "重建音频" reconnects only the audio stream.
- **Quality presets**: Smooth `720` / Standard `1080` / HD `1600` / **Original**, Android only; iOS always streams at native resolution. **Original** uses the device's native resolution (no scrcpy `max_size`, no downscaling) with at least a `20 Mbps` bitrate (higher configured `videoBitRate` is preserved); switching presets reconnects only the current device.
- **Wireless management**: dropped iOS wireless sessions reconnect automatically within 90 seconds. The bottom "断开连接" button stops wireless mirroring and removes the wireless entry while keeping pairing records.

## Phone-operation skill (easycast-phone)

The plugin registers `easycast-phone` through the DSH skill provider. When the user asks to operate a phone, the model automatically loads the skill and uses its bundled CLI against connected Android phones or iPhones; no external client or extra switch is needed.

- Skill file: `skills/easycast-phone/SKILL.md`; CLI script: `skills/easycast-phone/scripts/easycast.mjs`.
- After loading the skill, run `node <resource-dir>/scripts/easycast.mjs <action> [--key value ...]` or `node <resource-dir>/scripts/easycast.mjs <action> --json '{"key":"value"}'`.
- Each call prints one JSON line: success `{ok:true,action,device?,data,warnings?}`; failure `{ok:false,action,error:{code,message,details?,retryable}}`.
- `node <resource-dir>/scripts/easycast.mjs --help` lists actions; `<action> --help` shows parameters.

| Group | 18 actions |
| --- | --- |
| Devices and selection | `list-devices`, `select-device`, `get-device-state` |
| Touch and keys | `tap`, `long-press`, `swipe`, `press-key` |
| Screen and capture | `screenshot`, `screen-on`, `screen-off`, `unlock`, `record-screen` |
| Apps and panels | `install-app`, `uninstall-app`, `notification-panel` |
| Text and files | `input-text`, `push-file`, `pull-file` |

- **Multi-device**: `--device` accepts a full `deviceId` (such as `android:9429a549`) or a `serial`; passing it explicitly never changes the default focus. When omitted, the default focus or the only available device is used; several available devices with no default focus return `DEVICE_AMBIGUOUS`. Only `select-device` changes the default device and input focus.
- **Error codes**: `INVALID_PARAMS`, `PATH_NOT_ALLOWED`, `FILE_NOT_FOUND`, `FILE_IO_ERROR`, `DEVICE_NOT_FOUND`, `DEVICE_AMBIGUOUS`, `DEVICE_OFFLINE`, `ADB_UNAVAILABLE`, `SESSION_ERROR`, `NOT_SUPPORTED`, `UNLOCK_REQUIRES_USER`, `COMMAND_FAILED`, `TIMEOUT`, `INTERNAL_ERROR`; only `DEVICE_OFFLINE`, `ADB_UNAVAILABLE`, `SESSION_ERROR` and `TIMEOUT` are marked retryable.
- **Paths and platforms**: local paths must stay inside allowed roots; the default managed output directory is `$DSH_HOME/tmp/easycast`, `EASYCAST_OUTPUT_DIR` overrides it, and `EASYCAST_ALLOWED_PATHS` adds allowed roots (separated by the system path separator). APKs ≤1 GiB, uploads ≤2 GiB; APKs must end in `.apk`, explicit screenshot paths in `.png`, recordings in `.mp4`. Android implements all 18 actions; iOS reuses the existing sidecar and supports only tap, long-press, swipe, mapped keys, opening the notification/control center, mapped ASCII text and automatic sessions; other actions return `NOT_SUPPORTED`.
- **Input and safety**: Android `input-text` prefers or ensures a scrcpy session and forces clipboard paste (overwriting the device clipboard); if scrcpy is unavailable and the text is safe ASCII it falls back to adb with an `INPUT_FALLBACK` warning, otherwise the whole call is rejected. `unlock` only dismisses a non-secure keyguard and returns `UNLOCK_REQUIRES_USER` on a secure lock screen without bypassing credentials; confirm destructive actions such as uninstalling apps, turning the screen off or overwriting files first.

## Auto-open on phone operations & operation history

### Setting switch

DSH Settings → 手机投屏 provides **"操作手机时自动打开侧栏并投屏"** (Config field `autoOpenScreenOnAction`, default off, volatile and applied immediately). It can also be set under `dsh-adb-easycast` in the profile's `cordis.patch.yml` as `autoOpenScreenOnAction: true`.

- **Off**: the host does not broadcast operation events and never opens or switches the sidebar automatically.
- **On**: when an active operation is executed on a specified phone and target resolution succeeds, the right sidebar switches to the "手机" tab and connects that device for mirroring. If a running session already exists for the device it is only focused/selected without rebuilding; if the session is connecting, the panel just switches to that device.
- **No focus steal**: if the sidebar is already expanded and its active tab is the Phone tab, nothing is opened or switched and the current focus is preserved.

**Triggering actions (15)**: `tap`, `long-press`, `swipe`, `screenshot`, `press-key`, `screen-on`, `screen-off`, `unlock`, `record-screen`, `install-app`, `uninstall-app`, `notification-panel`, `input-text`, `push-file`, `pull-file`. `list-devices`, `select-device`, `get-device-state` do not trigger, nor do operations with parameter-validation or target-resolution failures (`select-device` changes the default device but does not trigger auto-open).

**Event path**: before an active operation starts, the action layer writes `operation-start` (action and target device metadata); after completion it writes `operation`. The CLI writes `$DSH_HOME/tmp/easycast/events.jsonl`; the host polls every second and pushes events over SSE `/dsh-adb-easycast/api/events`; nothing is broadcast while the switch is off.

### Operation history

- **Source**: when the model runs actions through the `easycast-phone` skill CLI, the action layer (`lib/phone/actions.js`) records each call, including successes and failures (read-only actions are recorded too but do not trigger auto-open).
- **Display**: the "操作历史" section at the bottom of the Phone tab lists time, action and device; hovering a row shows status and error code. Filter by phone or action type, and search action, device or error code (case-insensitive). Manual refresh is available, and the list refreshes every 5 seconds while the tab is visible.
- **Storage**: `$DSH_HOME/tmp/easycast/history.json`; override with `EASYCAST_HISTORY_FILE`, or set `EASYCAST_HISTORY_DISABLE=1` to keep records in memory only.
- **Retention**: the latest 500 records (oldest evicted first); metadata only (time, duration, action, title, device identity, success/failure, error code) — never input text, file paths or file contents.
- **Endpoints**: `GET /dsh-adb-easycast/api/history?device=&action=&q=&ok=&limit=&offset=`, `DELETE /dsh-adb-easycast/api/history`, `GET /dsh-adb-easycast/api/events` (SSE) and `GET /dsh-adb-easycast/api/config`; local same-origin requests only.

## Configuration

Override defaults in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-adb-easycast
  config:
    maxSize: 1600
    maxFps: 60
    videoBitRate: 8000000
```

| Field | Default | Description |
| --- | --- | --- |
| `mode` | `auto` | Android mode: `auto` tries scrcpy and falls back to screenshots if it still fails |
| `maxSize` | `1280` | Max long-edge pixels (Android only, 0–4096), overridden by panel presets; `0` means Original (native resolution) |
| `maxFps` | `60` | Encoder FPS cap (Android only, 0–120) |
| `videoBitRate` | `8000000` | Encoder bitrate in bps (Android only) |
| `audio` | `true` | Whether to forward device audio; starts silent automatically on unsupported devices |
| `screencapIntervalMs` | `260` | Android screenshot-fallback refresh interval (ms, 80–5000) |
| `adbPath` | empty | Custom `adb` executable path; uses the bundled copy when empty |
| `serverJar` | empty | Custom `scrcpy-server.jar` path |
| `iosWirelessHost` | empty | Manual iPhone wireless IPv4 (e.g. `10.4.53.159`), takes priority over the learned address |
| `autoOpenScreenOnAction` | `false` | When on, active AI phone operations auto-open the sidebar and connect that device for mirroring; volatile, editable in Settings |

## Verification and known limits

**Verified**: `npm run check` (including `build:check`); `npm test` all passed (14 scripts, 93 cases: 7 original scripts 37 cases, `android-crop` 2, `quality-original` 3, `phone-actions` 32, `skill-package` 6, `host-plugin` 4, `history-autoopen` 7, `clear-reverse` 2); `node --test test/session-manager.test.mjs` 12/12.

**Not verified or not passing (stated honestly, never reported as passing)**:

- **Real browser UI**: the settings switch rendering/write-back, the actual sidebar open-and-connect flow, and the rendered history filter interface have not yet been manually verified end-to-end on a refreshed real DSH page; automated tests and real-profile API/CLI behavior have been verified.
- **`screen-off → screen-on → unlock`**: real-device retesting is permanently frozen (historical incident: after `screen-on` the CLI child exited with `3221226505` and the device stopped at a secure lock screen, manually unlocked by the user; the cause is only a high-confidence hypothesis, unproven). Offline fake-adb replay is normal; `locked:false` only means no lock screen currently covers the display, not that no credential is set.
- **Actual volume-key effect**: `volume_up`/`volume_down`/`volume_mute` returning `delivered:true` only means the event was delivered; `STREAM_MUSIC` showed no observable change, so the real effect is unproven.
- **App install/uninstall success chain**: installing the harmless self-built probe `dev.easycast.verify` was rejected by the OEM (`INSTALL_FAILED_USER_RESTRICTED`); error paths passed, the success chain did not.
- **iOS real device**: no iPhone or usable runtime on this machine; offline fakes and unit tests only.
- **Unicode/emoji `input-text`**: not injected on a real device; offline tests only. Real-device ASCII injection once overwrote the device clipboard and the previous contents cannot be recovered.

## FAQ

<details>
<summary><strong><code>adb devices</code> is empty while the phone is plugged in</strong></summary>

Windows may have bound the USB interface to a vendor driver (such as Huawei HDB). Open Device Manager and switch the driver to "Android ADB Interface", or install Google USB Driver and reassign it.

</details>

<details>
<summary><strong><code>dsh plugin</code> cannot modify the desktop profile</strong></summary>

The desktop profile is managed by Electron. Edit that profile's `package.json` directly: add `"dsh-adb-easycast": "link:D:/path/to/dsh-adb-easycast"` to `dependencies`, add `"dsh-adb-easycast"` to `dsh.profile.bundles`, then run `pnpm install`.

</details>

<details>
<summary><strong>Video works but there is no sound</strong></summary>

Check whether the speaker button is greyed out: on Android inspect `session.audio` and `session.audioCodec` at `/dsh-adb-easycast/api/status`; on iOS greyed out means the host lacks an AAC-ELD decoder. If the button is enabled but silent, check desktop and phone volume, confirm the app does not block audio capture, or click "重建音频".

</details>

<details>
<summary><strong>iPhone wireless fails to connect or stutters on campus / enterprise Wi-Fi</strong></summary>

Campus and corporate Wi-Fi often blocks multicast or uses Proxy ARP, breaking mDNS discovery or increasing jitter. Reconnect over USB once to refresh the learned address, or use "手填地址"; for near-USB smoothness use a 5 GHz personal hotspot or a USB cable. See [docs/ios.md](docs/ios.md) (Chinese).

</details>

<details>
<summary><strong>Black screen or single-digit FPS</strong></summary>

DRM-protected video apps on Android render black over secure surfaces. When the phone screen is static the encoder emits no new frames, so a single-digit FPS readout is normal.

</details>

## Documentation & License

- [docs/ios.md](docs/ios.md): iPhone / iPad connection, wireless tips and troubleshooting (Chinese)
- [docs/debugging.md](docs/debugging.md): per-brand Android USB and wireless debugging setup (Chinese)
- [docs/skill.md](docs/skill.md): phone-operation skill layout, action parameters and boundaries (Chinese)
- [CHANGELOG.md](CHANGELOG.md): release history
- [THIRD-PARTY.md](THIRD-PARTY.md): third-party components and licenses (Chinese)

Released under the MIT License — see [LICENSE](./LICENSE).
