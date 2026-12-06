# homebridge-nanoleaf-scene-bridge

A [Homebridge](https://homebridge.io) plugin (v1.8+ and v2) that brings the **scenes** of your Wi-Fi Nanoleaf
devices (including Matter over Wi-Fi models) into Apple Home. Every scene becomes a switch that shows whether the
scene is active, so you can build real Home app scenes, automations and Siri commands from them.

[![npm](https://img.shields.io/npm/v/homebridge-nanoleaf-scene-bridge)](https://www.npmjs.com/package/homebridge-nanoleaf-scene-bridge)
[![Build and test](https://github.com/zozika/homebridge-nanoleaf-scene-bridge/actions/workflows/build.yml/badge.svg)](https://github.com/zozika/homebridge-nanoleaf-scene-bridge/actions/workflows/build.yml)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20me%20a%20coffee-☕-yellow)](https://www.buymeacoffee.com/palmaiz)

> 🇭🇺 Magyar leírás lent: [Magyarul](#magyarul)

## Why switches?

Homebridge cannot create Home app scenes: HomeKit scenes live in your Home (iCloud) and can only be created by you or
by an iOS app. This plugin exposes one switch per Nanoleaf scene; you then create a Home app scene once per Nanoleaf
scene that turns its switch on. From then on it works like any other HomeKit scene.

## Features

- One switch per Nanoleaf scene; the switch of the active scene is on, all others are off (radio-button behaviour)
- Instant updates when the scene is changed in the Nanoleaf app or on the device (server-sent events), with polling as a fallback
- New scenes get a switch automatically, deleted scenes are removed
- Stable accessories: the switches keep their identity across restarts and IP address changes, so your Home app scenes keep working
- When the device is offline the switches show *No Response* instead of being deleted
- Automatic discovery: every Nanoleaf on your network is found without entering IP addresses, and address changes are followed
- Pairing from the Nanoleaf app (**Connect to API**) or with the power button; the token is stored for you
- Configurable behaviour when the active scene's switch is turned off: lights off, back to the previous scene, or nothing
- Choose the scenes on the settings page: tick the ones you want in HomeKit, and decide whether scenes created later are added automatically
- Switches are named like *Nanoleaf - Sky Dive*; the prefix can be changed or removed, and renames made in the Home app are kept
- Scene names are cleaned up for HomeKit (e.g. emoji are removed)
- Multiple devices
- Runs on Homebridge 1.8+ and 2.x (including the 2.6 beta) with Node.js 22, 24 or 26
- Lightweight: a single small runtime dependency (`bonjour-service` for discovery)

Thread-only Nanoleaf devices are not supported, because they do not offer the local Wi-Fi OpenAPI.

## Install

From the Homebridge UI search for `homebridge-nanoleaf-scene-bridge`, or:

```bash
npm install -g homebridge-nanoleaf-scene-bridge
```

## Setup

1. Install the plugin and restart Homebridge. The log lists the devices it finds, each with *Not paired yet*.
2. Pair each device once, while Homebridge is running: in the Nanoleaf app open the device's settings and enable
   **Connect to API**, or hold its power button for 5–7 seconds until the light flashes. The log shows *Paired successfully*.
3. If a device is not found (e.g. it is on another network without an mDNS reflector), add it by IP address under
   *Devices added by address*.
4. On the plugin's settings page, tick the scenes you want in HomeKit (all are ticked at first). Turn off
   *Add new scenes automatically* if only the ticked ones should appear, even after you create new scenes. Save and restart.
5. In the Home app, move the scene switches to a room of their own (e.g. "Nanoleaf") so they don't clutter your Home view.
6. For each Nanoleaf scene you want: Home app → **+** → **Add Scene** → **Custom**, name it (e.g. *Aurora*), add the
   *Nanoleaf - Aurora* switch and set it to **On**. You can add other accessories to the same scene too.

## Configuration

```json
{
  "platform": "NanoleafSceneBridge",
  "name": "Nanoleaf Scenes",
  "discovery": true,
  "offAction": "off"
}
```

| Key | Description |
| --- | --- |
| `discovery` | Find Nanoleaf devices on the network automatically, default `true` |
| `devices[].host` | IP address or `.local` hostname. Needed for devices discovery cannot find, and to give a device its own `name`, `grouping`, polling or scene list settings |
| `devices[].port` | API port, default `16021` |
| `devices[].token` | Optional auth token. Leave empty to pair automatically; the token is saved to `nanoleaf-scene-bridge-tokens.json` in the Homebridge storage folder |
| `devices[].name` | Name of the device when its scenes are grouped, e.g. `"Balcony Lights"`. Default: the name the device reports, which is its factory name (e.g. *Nanoleaf OSL A1B*), not the name set in the Nanoleaf app |
| `devices[].grouping` | `none` or `device`: overrides `grouping` for this device |
| `devices[].pollInterval`, `devices[].statePollInterval`, `devices[].sceneListMethod` | Override `pollInterval`, `statePollInterval` and `sceneListMethod` for this device |
| `grouping` | How scenes appear in HomeKit: `none` gives one accessory per scene (default); `device` gives one accessory per device, named *&lt;device name&gt; Scenes*, with a switch per scene named *&lt;device name&gt; Scenes - &lt;scene&gt;*. See [Grouping](#grouping) |
| `groupSuffix` | Word put after the device name to name a grouped accessory, default `"Scenes"` (e.g. *Balcony Lights Scenes*). A single space (or `""` in the JSON) for just the device name |
| `offAction` | Turning off the active scene's switch: `off` turns the lights off (default), `previous` switches back to the previous scene, `none` does nothing |
| `namePrefix` | Text put in front of every scene name, default `"Nanoleaf - "` (e.g. *Nanoleaf - Sky Dive*). A single space (or `""` in the JSON) for the bare scene names. Not used for grouped scenes |
| `include` | Only expose these scenes (case-insensitive). Empty means all. Normally set with the ticks on the settings page |
| `exclude` | Hide these scenes. Normally set with the ticks on the settings page |
| `pollInterval` | Seconds between full checks of the device (details, scene list, active scene), default `15`, minimum `5`. See [Polling](#polling) |
| `statePollInterval` | Seconds between lighter checks of only power and the active scene, run between full checks, minimum `2`. Unset (default), every check is a full check. `pollInterval` is then rounded to a multiple of it |
| `sceneListMethod` | How to read the scene list of string, permanent outdoor and holiday lights, which leave it out of their device info: `auto` (default) uses `effectsList` and switches to `requestAll` for a device that rejects it; `effectsList` or `requestAll` uses only that call (`requestAll` leaves out scenes with newer motions). See [Scene list](#scene-list) |

### Polling

Panels, Shapes and Blocks push every change through an event stream, so polling is only a fallback for them. String
lights, permanent outdoor lights and holiday lights don't push anything: a scene changed in the Nanoleaf app or by a
schedule only shows up in HomeKit at the next check. A full check takes three requests. To pick up changes quickly without that load,
check the state often and the scene list rarely:

```json
{
  "pollInterval": 60,
  "statePollInterval": 5
}
```

This reads power and the active scene every 5 seconds (two short requests) and the full details every 60 seconds.
A full check takes the place of every nth state check, so its interval is rounded to a whole number of state checks:
`23` with `2` gives a full check every 24 seconds. Devices that push changes skip the state checks while their event
stream is open. Each request closes its connection when done, because these devices accept only a few connections at a
time and an idle one can get other clients, such as the Nanoleaf app, disconnected.

### Scene list

Panels, Shapes and Blocks send their scene list with the device info. String lights, permanent outdoor lights and
holiday lights leave it out, so the plugin asks for it separately at each full check. `GET /effects/effectsList` is
short and answered by these devices, but the Essentials API docs don't mention it; the call they describe is
`PUT /effects` with `{"write": {"command": "requestAll"}}`, which returns every scene's full definition (a few KB). With
`auto` the plugin uses `effectsList` and, if a device rejects it (an error status or an answer it cannot read), switches
to `requestAll` for that device and logs it once. A device that doesn't answer at all is reported as unreachable, as
before.

`requestAll` leaves out scenes that use a motion the device doesn't list, e.g. Checkerboard or Weave on firmware 5.2.59.
The device still plays them by name, but they won't appear in HomeKit with `requestAll`; `auto` and `effectsList` show
them.

### Grouping

With `"grouping": "device"` each Nanoleaf device becomes one accessory holding a switch for every scene, so several
devices with many scenes stay tidy in the Home app (and well below the 150 accessories a Homebridge bridge can hold).

```json
{
  "platform": "NanoleafSceneBridge",
  "name": "Nanoleaf Scenes",
  "discovery": false,
  "grouping": "device",
  "devices": [
    { "host": "192.168.0.120", "name": "Balcony Lights" },
    { "host": "192.168.0.121", "name": "Blocks", "grouping": "none" }
  ]
}
```

Here *Balcony Lights Scenes* appears as one tile with the switches *Balcony Lights Scenes - Sky Dive*,
*Balcony Lights Scenes - Northern Lights* and so on, while the Blocks keep one accessory per scene. Each switch can still
be added to Home app scenes on its own; the Home app can also show them as separate tiles (accessory settings →
*Show as Separate Tiles*).

- The device reports its factory name (e.g. *Nanoleaf OSL A1B*), not the name set in the Nanoleaf app, so set `name` to
  get a friendly one.
- `groupSuffix` changes the word after the device name: `"Effects"` gives *Balcony Lights Effects* and
  *Balcony Lights Effects - Sky Dive*; a single space gives *Balcony Lights* and *Balcony Lights - Sky Dive*. (The
  settings page drops an emptied field, which brings back *Scenes*; a space, or `""` in the JSON, stays.) Changing
  it only renames the accessory and its switches, so Home app scenes keep working. Without a suffix the group may have
  the same name as the light itself in the Home app, which can confuse Siri.
- Changing `grouping` replaces the device's switches with new ones: Home app scenes and automations that use them have
  to be set up again.
- One accessory can hold at most 98 scene switches; hide scenes you do not need if a device has more.

## Troubleshooting

- **A device is not found.** Discovery uses mDNS (Bonjour), which does not cross networks / VLANs unless your router
  reflects it. Add the device by IP address instead.
- **Pairing does not complete.** Pairing mode lasts about 30 seconds; the plugin retries every 5 seconds while it waits.
  Make sure Homebridge can reach the device on port 16021 (same network / VLAN routing).
- **"Cannot reach … to pair".** The device gave no answer at that address, so it cannot be paired yet. Check the IP
  address or hostname in the plugin settings and that Homebridge can reach the device on port 16021. Pairing starts
  as soon as the device answers; the log then shows *Not paired yet*.
- **"The auth token was rejected".** The device was reset or the token was revoked. Pair it again.
- **Command line helper.** `npx nanoleaf-scene-bridge pair <host>` requests a token,
  `npx nanoleaf-scene-bridge info <host> <token>` lists the scenes the device reports.

## Support

If this plugin lights up your home, you can [buy me a coffee](https://www.buymeacoffee.com/palmaiz) ☕. Thank you!

## Development

```bash
npm install
npm test        # builds and runs the tests
npm run watch
```

---

## Magyarul

A plugin a Wi-Fi-s (a Matter over Wi-Fi-s is) Nanoleaf eszközök **scene-jeit** hozza át az Apple Home-ba. Minden
scene-ből egy kapcsoló lesz, amely mutatja, hogy a scene aktív-e. Ezekből a Home appban rendes jeleneteket,
automatizálásokat és Siri-parancsokat készíthetsz.

### Miért kapcsolók?

Homebridge plugin nem tud Home app jelenetet létrehozni, ezt csak te vagy egy iOS app teheti meg. Ezért minden Nanoleaf
scene-hez egyszer létre kell hoznod egy jelenetet a Home appban, amely bekapcsolja a scene kapcsolóját. Utána úgy
működik, mint bármely más HomeKit jelenet.

### Tudja

- Scene-enként egy kapcsoló; mindig az aktív scene kapcsolója van bekapcsolva
- A Nanoleaf appban vagy az eszközön végzett váltást azonnal követi
- Új scene-hez automatikusan új kapcsoló jön létre, törölt scene-hez a kapcsoló eltűnik
- A kapcsolók újraindítás és IP-cím változás után is ugyanazok maradnak, így a Home app jelenetek nem vesznek el
- Offline eszköznél a kapcsolók „Nem válaszol” állapotba kerülnek, nem törlődnek
- Automatikus felderítés: IP-cím megadása nélkül megtalálja a hálózaton lévő összes Nanoleafet, és követi a címváltozást
- Párosítás a Nanoleaf appból (**Connect to API**) vagy a bekapcsológombbal
- Beállítható, mi történjen, ha az aktív scene kapcsolóját kikapcsolod
- A beállítási oldalon bepipálhatod, mely scene-ek jelenjenek meg, és hogy a később létrehozottak automatikusan bekerüljenek-e
- A kapcsolók neve pl. *Nanoleaf - Sky Dive*; az előtag átírható vagy elhagyható, és a Home appban adott saját nevet nem írja felül

A csak Threadet tudó Nanoleaf eszközöket nem támogatja.

### Beállítás

1. Telepítsd a plugint, és indítsd újra a Homebridge-et. A log kiírja a talált eszközöket, mindegyiknél: *Not paired yet*.
2. Minden eszközt egyszer párosíts, miközben a Homebridge fut: a Nanoleaf appban az eszköz beállításainál kapcsold be a
   **Connect to API** opciót, vagy tartsd nyomva a bekapcsológombot 5–7 másodpercig. A logban megjelenik: *Paired successfully*.
3. Ha egy eszközt nem talál (pl. másik hálózaton van mDNS reflector nélkül), add meg IP-címmel a *Devices added by address* résznél.
4. A plugin beállítási oldalán pipáld be a kívánt scene-eket (kezdetben mind be van pipálva). Kapcsold ki az
   *Új scene-ek automatikus hozzáadása* opciót, ha csak a bepipáltak jelenjenek meg, az új scene-ek se. Mentés, újraindítás.
5. A Home appban tedd a kapcsolókat egy külön szobába (pl. „Nanoleaf”).
6. Minden kívánt scene-hez: Home app → **+** → **Jelenet hozzáadása** → **Egyéni**, nevezd el (pl. *Aurora*), add hozzá
   a *Nanoleaf - Aurora* kapcsolót, és állítsd **BE**-re.

### Hibaelhárítás

- **Nem találja az eszközt:** a felderítés mDNS-sel (Bonjour) működik, ami routeres továbbítás nélkül nem jut át másik hálózatra / VLAN-ra. Ilyenkor add meg az eszközt IP-címmel.
- **Nem sikerül a párosítás:** a párosítási mód kb. 30 másodpercig tart, a plugin 5 másodpercenként próbálkozik.
  Ellenőrizd, hogy a Homebridge eléri-e az eszközt a 16021-es porton.
- **„The auth token was rejected”:** az eszközt visszaállították, vagy a token érvénytelen lett. Párosítsd újra.

### Támogatás

Ha a plugin bevilágítja az otthonod, meghívhatsz egy [kávéra](https://www.buymeacoffee.com/palmaiz) ☕. Köszönöm!
