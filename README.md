# LG webOS PIP for Home Assistant

Show a Home Assistant camera, or any video feed, as a **small picture-in-picture box on your LG TV**, on top of whatever you're watching: live TV, HDMI, Netflix, the home screen. Typical use: someone rings the doorbell and the door camera appears in the corner of the TV for 30 seconds.

```
┌──────────────────────────────────────────┐
│ live TV / HDMI / any app   ┌───────────┐ │
│                            │  camera   │ │
│                            │ Doorbell  │ │
│                            └───────────┘ │
└──────────────────────────────────────────┘
```

The repository has two parts that work together:

| Part | Where | What it does |
|---|---|---|
| **HA PIP** TV app | [`webos-app/`](webos-app) | A webOS app that stays running in the background and draws the PIP box in a transparent window. It has its own setup screen for the HA connection and defaults. |
| **LG webOS PIP** integration | [`custom_components/lg_webos_pip/`](custom_components/lg_webos_pip) | A Home Assistant integration with a UI for choosing *what* to show, *when* (triggers), *where* and *for how long*. It launches the TV app through HA's built-in LG webOS TV integration. |

Verified on an LG OLED G4 (webOS 24, firmware 43.21.73) in Developer Mode, without rooting.

## How it works

1. A trigger fires in Home Assistant, e.g. the doorbell's binary sensor turns `on`.
2. The integration calls `webostv.command` → `system.launcher/launch` with the HA PIP app ID and parameters: camera, position, size, timeout.
3. The app draws the PIP in a transparent, passive window (a private webOS window type that takes neither focus nor the remote). Only the PIP box is visible over the current picture, and the remote keeps controlling what you're watching.
4. The app connects to Home Assistant's WebSocket API with a long-lived token and asks HA for a signed stream URL. MJPEG by default; HLS, WebRTC, snapshots and `live` (snapshots until WebRTC starts) are also available.
5. After the timeout the box disappears, and the app keeps running out of sight for the next PIP.

**Why the app stays running:** launching any app makes webOS stop the app in front. YouTube, for one, unloads its video and leaves a black screen. Relaunching an app that's already running doesn't. So the integration starts the TV app in the background whenever the TV sits on its home screen, where that interrupts nothing, and every PIP after that is a relaunch. Turn this off with the **Keep the TV app running in the background** option.

## Requirements

- An LG webOS TV with the **LG webOS TV** integration set up in Home Assistant. See [Tested TVs](#tested-tvs).
- Home Assistant **2025.3** or newer.
- To install the TV app: the free **Developer Mode** app on the TV and an LG developer account. See [Install the TV app](#1-install-the-tv-app).
- A computer with Node.js 18+ for the webOS CLI.

### Tested TVs

| TV | Firmware | Result | Reported in |
|---|---|---|---|
| OLED83G45LW (G4, 2024) | 43.21.96 | MJPEG, WebRTC and live (UniFi doorbell); YouTube, Netflix and Oneplay keep playing under a PIP | maintainer |
| OLED65G4 (G4, 2024) | 23.23.30 | Works with MJPEG | #7 |
| 32LR60006LA | 13.50.35 | Works | #8 |
| OLED65C1PVA (C1, 2021, webOS 6) | | MJPEG and WebRTC; Netflix and YouTube keep playing under a PIP (main after #16) | #15 |
| 55UH650V (webOS 3) and UH650V (webOS 3.5) | | MJPEG and snapshot | #17 |
| OLED CX (2020, webOS 5) | | PIP doesn't appear over HDMI or Netflix; testing the overlay build | #18 |
| webOS 22 TV | | Works after the PIP sizing fix | #6 |
| C8 (2018, webOS 4) | | MJPEG works with a CSS sizing fix that #6 has since replaced; not retested | #10 |
| OLED55C9PTA (C9, 2019, webOS 4.5) | 05.50.00 | MJPEG via [pull mode](#pull-mode-tv-on-a-network-home-assistant-cant-reach). The default build shows over live TV only. The **overlay build** (`WINDOW_TYPE=overlay`) shows over YouTube and Netflix, which keep playing. The pull-mode service doesn't survive a power-off, so open the app once after turning the TV on | this fork |
| G4 (2024) | | WebRTC with a Nest Hello doorbell | #10 |

Tried it on another model? Open an issue with the model, firmware and what worked, and it'll be added here.

## Setup

### 1. Install the TV app

The TV app isn't in the LG Content Store, so it's installed through Developer Mode.

1. **Enable Developer Mode on the TV**
   1. Create a free account at [webostv.developer.lge.com](https://webostv.developer.lge.com) and sign in.
   2. On the TV, install **Developer Mode** from the LG Content Store and sign in with that account.
   3. Turn on **Dev Mode Status** (the TV reboots), then open the app again and turn on **Key Server**.
   4. Note the **IP address** and **passphrase** shown in the app.

2. **Install the webOS CLI** on your computer:

   ```bash
   npm install -g @webos-tools/cli
   ```

3. **Register the TV and get its key.** Replace `192.168.1.50` with the TV's IP. Enter the passphrase when asked:

   ```bash
   ares-setup-device -a tv -i "host=192.168.1.50" -i "port=9922" -i "username=prisoner" -i "default=true"
   ares-novacom --device tv --getkey
   ```

   If `--getkey` fails, the Key Server toggle is off. It turns itself off again after a reboot.

4. **Install the app.** Download `io.github.idaddycz.lgwebospip_*.ipk` from the [latest release](https://github.com/iDaddyCz/ha-lg-webos-pip/releases/latest), then:

   ```bash
   ares-install -d tv io.github.idaddycz.lgwebospip_1.0.0_all.ipk
   ```

   Or build it from source: `cd webos-app && npm install && npm run install-tv`.

> **Developer Mode sessions last ~50 hours.** Open the Developer Mode app and press **Extend** now and then, or the TV removes the app when the session expires. A rooted TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel) doesn't have this limit.

### 2. Connect the TV app to Home Assistant

The app needs your HA URL and a long-lived access token. Create the token in HA under **your profile → Security → Long-lived access tokens**. A dedicated non-admin HA user for the TV is a good idea. Then do **one** of the following:

- **From Home Assistant (easiest):** enter the URL and token in the integration (step 3). HA sends them to the TV app, and you never type the token with the remote.
- **On the TV:** open **HA PIP** from the TV's app list. The setup screen appears:

  | Setting | |
  |---|---|
  | Home Assistant URL | e.g. `http://192.168.1.10:8123` (use an IP if the TV can't resolve `homeassistant.local`) |
  | Long-lived access token | Type it with the on-screen keyboard. The **LG ThinQ** phone app's keyboard can paste it from your phone. |
  | Test connection | Shows the HA version, the user and how many cameras were found |
  | Camera, Stream, Position, Size, Close after | Defaults, used when HA doesn't say otherwise |
  | Preview | Shows the PIP with the current (unsaved) settings. **OK** or **Back** returns to setup. |

  Navigate with **▲▼**, change choices with **◀▶**, press **OK** to type in a field or press a button. The Magic Remote pointer also works. Press **Save** before exiting.

### 3. Install the Home Assistant integration

**HACS (recommended):** HACS → ⋮ → **Custom repositories** → add `https://github.com/iDaddyCz/ha-lg-webos-pip` as type **Integration**. Install **LG webOS PIP**, then restart Home Assistant.

**Manual:** copy `custom_components/lg_webos_pip` to `/config/custom_components/lg_webos_pip`, then restart Home Assistant.

Then go to **Settings → Devices & services → Add integration → LG webOS PIP**:

| Field | |
|---|---|
| TV | your LG TV's media player (from the LG webOS TV integration) |
| Home Assistant URL as seen from the TV | prefilled with your internal URL |
| Long-lived access token for the TV app | optional; when set, it's sent to the TV app with every launch |
| Default stream type / position / size / close after | defaults for this TV |
| Keep the TV app running in the background | on by default; see [How it works](#how-it-works) |
| TV app ID | leave as is unless you built the app with another ID |

Everything except the TV can be changed later with **Configure**.

### 4. Add PIP triggers

On the integration page, click **Add PIP trigger**. Each trigger says *when X happens, show Y*:

| Field | |
|---|---|
| Name | e.g. `Doorbell` |
| Trigger entities | one or more entities, e.g. `binary_sensor.doorbell` or `event.doorbell_ring` |
| Trigger state | optional. Empty means binary sensors, switches and input booleans fire on `on`, and everything else (e.g. **event entities**) fires on every change. Set it to fire on a specific state, like `open`. |
| Camera *or* URL | what to show (see [Sources](#sources)) |
| Label, stream type, position, size, close after | optional per-trigger overrides |

Each trigger gets its own device with:
- **Enabled**, a switch to pause the trigger, e.g. at night.
- **Test**, a button that shows the PIP now.

Edit a trigger later with its **⋮ → Reconfigure** menu.

**Nothing is ever sent to a TV that is off** (its media player is `off`, `unavailable` or `unknown`; `playing`, `paused` and `idle` while an app plays media all count as on). Triggers and the `show` / `close` actions skip quietly, so automations don't fail. Buttons report that the TV is off.

**Screen-off mode counts as off** (the TV is on with the picture turned off, e.g. for music). No PIP is shown then, since nobody would see it. Only `close` still goes through, so a PIP left open can be dismissed.

The TV also gets three buttons: **Send connection to TV**, **Open setup on TV** and **Close PIP**.

## Using it from automations and scripts

Beyond triggers, you can call the integration's actions anywhere:

```yaml
# Show the driveway camera bottom-left for 20 s when a car arrives
action: lg_webos_pip.show
data:
  camera: camera.driveway
  position: bottom-left
  size: 25
  timeout: 20

# Close it again, e.g. when the door opens
action: lg_webos_pip.close
```

| Action | Fields |
|---|---|
| `lg_webos_pip.show` | `camera` or `url` (required), `title`, `mode`, `position`, `size`, `timeout`, `muted`, `tv` |
| `lg_webos_pip.close` | `tv` |
| `lg_webos_pip.send_connection` | `tv`: sends the URL and token from the integration options to the TV app |

`tv` is only needed when you've set up more than one TV.

### Sources

- **Camera entity**: any HA camera. HA signs the stream URLs, so the token never appears in a URL.
- **URL**:
  - `.m3u8` plays as HLS.
  - URLs that look like MJPEG (`mjpeg`, `.cgi`, `action=stream`) or images display as an image stream.
  - Anything else plays in a video player, e.g. `.mp4`.
  - HA paths such as `/media/local/doorbell.mp4` are signed automatically.

### Stream types

| Type | Notes |
|---|---|
| `mjpeg` (default) | Drawn as an image, so it works over live TV without a second video decoder. HA converts the stream, which costs some HA CPU. Verified on the G4. |
| `snapshot` | Polls still images (2 per second by default). Works with every camera. |
| `hls` | Real video with audio, a few seconds behind. Needs a second hardware decoder while the TV plays something, which depends on the model and content. |
| `webrtc` | Lowest latency (HA 2024.11+ with go2rtc). Same decoder caveat as HLS. The first frame waits for the camera's next keyframe, so it can take a few seconds to appear. |
| `live` | Shows snapshots straight away and starts WebRTC underneath them. The video takes over from its first frame. If WebRTC fails or shows nothing for 15 s, MJPEG takes over, then snapshots if MJPEG fails too. Use it when WebRTC is slow to start on your TV or camera. |

## Pull mode (TV on a network Home Assistant can't reach)

The normal setup has HA **launch** the TV app, so HA must reach the TV. If the TV is on another router or
ISP (for example the faster line, while HA sits on the home LAN), HA can't. In pull mode the TV app keeps a
WebSocket open to HA instead and waits for commands. Only the TV connects out, and a non-admin token is
enough.

1. **Create a helper in HA:** Settings → Devices & services → Helpers → Create helper → **Text**, e.g.
   `LG TV PIP` (`input_text.lg_tv_pip`), with **max length 255**.
2. **Build the TV app with pull mode on.** In `webos-app/.env` set `HA_URL` to an address the TV can reach
   (e.g. your public HA URL), `HA_TOKEN`, and `HA_WATCH=input_text.lg_tv_pip`. Then `npm run install-tv`.
   Open the app once from the TV's app list and press Home: it keeps watching from the background.
3. **Show a PIP from any automation** by setting the helper:

   ```yaml
   action: input_text.set_value
   target:
     entity_id: input_text.lg_tv_pip
   data:
     value: >-
       PIP {"camera":"camera.front_door","title":"Front door","timeout":30,"t":{{ now().timestamp() | int }}}
   ```

   - `PIP ` stops HA's template engine from turning the JSON into a dict.
   - `t` makes every command a new state, so the same camera can be shown twice in a row.
   - The fields match the [launch parameters](#launch-parameters-advanced). `PIP {"close":true}` closes the PIP.

**The watching runs in a bundled JS service** (`webos-app/services/io.github.idaddycz.lgwebospip.service`),
not in the app. webOS freezes a web app in the background: its timers and socket callbacks stop until it
is relaunched, so the app can't react on its own. The service runs in its own Node process. It keeps the HA
WebSocket open and, on a command, calls `luna://com.webos.applicationManager/launch` for the app, the same
call HA's `webostv.command` makes, so the PIP appears over whatever is playing. The app hands the
connection to the service (`start`) on every launch. It watches in-app only where there is no service,
such as a desktop browser or the mock. `luna://io.github.idaddycz.lgwebospip.service/status` reports
the connection state and counters.

The service targets **Node v0.12**, the JS-service runtime on webOS 4.5 (verified on an LG OLED C9). So
it's ES5 only, and `ws` is pinned to 1.1.5, the last release that supports Node 0.12. `npm run package`
installs it from the service's lockfile. When the app (re)connects it ignores
the helper's current value, so turning the TV on never replays an old popup. It pings HA every 30 s and
reconnects with backoff if the connection drops.

Limits: the app must have been opened once since the TV last rebooted, which starts the service (on a
rooted TV, start it from a Homebrew Channel startup script). The HA integration's background keep-alive and TV-off checks don't
apply, because the integration isn't used.

## Launch parameters (advanced)

To launch the TV app another way (e.g. `webostv.command` directly, or `ares-launch`), these are its parameters:

```yaml
action: webostv.command
target:
  entity_id: media_player.lg_tv
data:
  command: system.launcher/launch
  payload:
    id: io.github.idaddycz.lgwebospip
    params:
      camera: camera.front_door
      timeout: 30
```

| Param | Meaning |
|---|---|
| `camera` / `url` | what to show (`url` wins) |
| `title` | label in the box (default: camera name) |
| `mode` | `mjpeg`, `snapshot`, `hls`, `webrtc`, `live` |
| `position` | `top-right`, `top-left`, `bottom-right`, `bottom-left` |
| `size` | width in % of the screen (10–100) |
| `timeout` | seconds until it closes, `0` = until closed |
| `muted` | `false` to play audio (HLS, WebRTC, video URLs) |
| `refresh` | ms between stills in `snapshot` and `live` mode (default 500) |
| `debug: true` | show what is on screen and how long each step took, e.g. `webrtc: snapshot 0.3 s · ice 0.4 s · live 5.3 s` |
| `close: true` | close the PIP |
| `connect: {url, token}` | store the HA connection on the TV |
| `standby: true` | start (or keep) the app running in the background without showing anything |
| `settings: true` (or no params) | open the setup screen |

Launching again while the PIP is open swaps the feed and restarts the timer.

## Good to know

- **The PIP doesn't take the remote.** Keys keep controlling what you're watching, so the PIP closes on its timeout, with the **Close PIP** button or with the `close` action. Keep timeouts short for popups. Only a **Preview** from the setup screen closes with **Back** or **OK**.
- **The first PIP after the app was closed can still stop a video.** That happens if the TV went straight into an app at power-on, without showing its home screen, or if webOS closed the background app. Once the TV shows its home screen, the app runs in the background again.
- If HA or the camera doesn't answer, the PIP shows the error and retries every 3 s until it times out.
- The token is stored in the TV app's local storage, and in the integration's options if you entered it there.

## Troubleshooting

| Problem | Fix |
|---|---|
| Nothing happens on a trigger | Check the trigger's **Enabled** switch and that the TV's media player is `on`, then press the trigger's **Test** button. Look in **Settings → System → Logs** for `lg_webos_pip`. |
| "The LG webOS TV integration is not set up" | Set up HA's LG webOS TV integration and make sure the TV is paired. |
| PIP shows "Not set up yet" | Enter the URL and token in the integration and press **Send connection to TV**, or use the TV setup screen. |
| "Authentication failed" | The token was deleted or mistyped. Create a new one. |
| A video stops (black screen) when the PIP appears | The TV app wasn't running yet. Check the **Keep the TV app running in the background** option, and go to the TV's home screen once after turning it on. |
| WebRTC takes several seconds to start | Use `mode: live` to see snapshots until the video starts. To find out where the time goes, launch with `debug: true` (see [Launch parameters](#launch-parameters-advanced)). If most of it comes after `ice`, the TV is waiting for the camera's next keyframe: a shorter keyframe interval in the camera's settings helps. |
| Black box, spinner forever | Try `mode: snapshot`. Check that the TV can reach the HA URL (not `homeassistant.local` unless the TV resolves it). |
| The PIP never appears over other apps, but nothing is interrupted (webOS 5 and older) | The TV likely ignores the window switch the app uses. Build the overlay version: `cd webos-app && npm install && WINDOW_TYPE=overlay npm run install-tv`. Each PIP then starts the app, which can briefly interrupt the video. Please report the result in [#18](https://github.com/iDaddyCz/ha-lg-webos-pip/issues/18). |
| App vanished from the TV | The Developer Mode session expired. Extend it and reinstall the app. |
| `ares-novacom --getkey` fails | Turn **Key Server** on in the Developer Mode app. |

## Development

```bash
# TV app: run against a fake Home Assistant in a desktop browser
cd webos-app && npm install
npm run mock                  # then open http://localhost:8124/tv.html
                              #   ?camera=camera.garden&mode=hls  -> PIP
                              #   ?camera=camera.garden&mode=live&debug=true&rtc=slow
                              #       WebRTC answers after 6 s (rtc=dark: no video, rtc=fail: error)
                              #   (no params)                     -> setup screen
npm run install-tv            # build, package and install on the TV registered as "tv"
npm run inspect               # Chrome DevTools for the app on the TV
cp .env.example .env          # optional: bake defaults into your own build (never publish it)
WINDOW_TYPE=overlay npm run install-tv   # overlay app for webOS 5 and older (see Troubleshooting)

# Integration
python3 -m venv .venv && .venv/bin/pip install -r requirements_test.txt
.venv/bin/pytest
python3 scripts/gen_translations.py   # after editing strings.json
```

Releases: publishing a GitHub release builds the IPK, with the version taken from the tag, and attaches it to the release.

## License

MIT
