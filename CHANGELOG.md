# Changelog

## Unreleased

### Upgrade notes
- Existing configurations keep working as before: every new setting is off, or keeps the previous behavior, until it
  is set.
- One change applies to everyone, with no setting to undo it: each request to a device now closes its connection when
  done, instead of leaving it open for reuse (see *Fixed*).
- The *Poll interval* field on the settings page is now called *Full check interval*. The `pollInterval` key and its
  default are unchanged.
- Going back to an earlier version: it ignores the new settings, so devices are checked every `pollInterval` again.
  A device with `grouping` set to `device` returns to one accessory per scene, which replaces its accessories, so Home
  app scenes and automations using its switches have to be set up again.

### Added
- **State checks** (`statePollInterval`): for devices that don't push changes (string, permanent outdoor and holiday
  lights), a lighter check of only power and the active scene between full checks, e.g. every 5 s with `pollInterval`
  at 60 s. Unset, every check is a full check as before. The full check interval is rounded to a multiple of the state
  check interval. Devices with an open event stream skip it.
- **Per-device polling**: `devices[].pollInterval` and `devices[].statePollInterval` override the global settings.
- **Scene list method** (`sceneListMethod`, also per device): how to read the scene list of devices that leave it out of
  their info (string, permanent outdoor and holiday lights). The default, `auto`, uses `effectsList` as before and
  switches to `requestAll`, the call the Essentials API docs describe, for a device that rejects it; before, such a
  device's switches stayed unavailable. `effectsList` keeps the previous behavior exactly; `requestAll` uses only the
  documented call, which leaves out scenes with newer motions such as Checkerboard or Weave.
- **Grouping** (`grouping`): `device` shows all scenes of a device as switches of one accessory named after the device,
  e.g. *Balcony Lights Scenes* with *Balcony Lights Scenes - Sky Dive* and so on. The default, `none`, keeps one accessory per
  scene exactly as before. Each device can override the setting (`devices[].grouping`).
- **Device names** (`devices[].name`): the name a grouped device gets in HomeKit. Devices only report their factory
  name (e.g. *Nanoleaf OSL A1B*), not the name set in the Nanoleaf app. The configured name is also used in the log.
- **Group name suffix** (`groupSuffix`): the word after the device name in a grouped accessory's name, default
  *Scenes*. A single space gives just the device name (*Balcony Lights*, *Balcony Lights - Sky Dive*); the settings
  page drops an emptied field. Changing it renames the accessory and its switches without replacing them.
- The settings help for `namePrefix` says to enter a space for bare scene names, as an emptied field goes back to the
  default.
- Changing the grouping removes the switches of the previous layout; renames made in the Home app are kept until the
  plugin's own naming changes, as for scene accessories.

### Fixed
- **The plugin kept the device's connections busy**: after each request the connection stayed open for a few seconds,
  so with polling every 5 s one of the few connections Essentials devices accept was nearly always taken, and other
  clients of the device were often reset (`ECONNRESET`). Each request now closes its connection when done.
- **The other scene switches turned off only after the device answered**, which on polled devices could take a second
  or two. Turning on a scene switch now turns the others off in HomeKit right away; if the device call fails they show
  the active scene again.
- **"Not paired yet" for a device that could not be reached**: with a mistyped address, or a device that was offline,
  the log asked to enable *Connect to API*, which cannot help. It now says the device cannot be reached and why
  (e.g. an unknown hostname), repeats that once an hour, and reports *Not paired yet* only once the device answers.
- A device that was offline at startup checks the tokens saved for other entries again once it answers, instead of
  asking to be paired again although one of them is its own.
- The checks of saved tokens are logged at debug level (without the tokens); before, their failures were silent.

## 1.1.0

### Changed
- **Node.js 26 support**: the plugin now declares Node.js 22, 24 and 26 (the versions Homebridge supports), so
  Homebridge no longer warns about the Node.js version on Node 26. Node.js 20, which reached end of life, is no longer
  listed. Tested on Node.js 26.14 with Homebridge 2.6.0-beta.8 and Homebridge UI 5.30.2.
- Declares the `supports-hap` keyword, as Homebridge UI 5.28+ expects.
- Updated `@homebridge/plugin-ui-utils` to 2.3.1.

### Fixed
- A network error of automatic discovery (e.g. the mDNS port 5353 not being available) could crash the child bridge;
  it is now logged instead, and devices added by IP address keep working.

## 1.0.1

### Fixed
- **Switches showed "No Response" after Nanoleaf firmware 5.x** (e.g. NL73K1 with 5.2.57): the scene list and the
  active scene now come wrapped in an object (`{"effectsList": […]}`, `{"select": "…"}`), which stopped the plugin with
  `scenes.join is not a function`. Both the old and the new format are read now, and an unexpected answer is reported
  clearly in the log.
- A device that stays unreachable is reported again every hour instead of only once, so the problem stays visible in
  the log.

## 1.0.0

First stable release, tested with a Nanoleaf Outdoor String Lights (NL73K1) in Homebridge 2.4 and Homebridge UI 5.29.

### Changed
- Switches are named **Nanoleaf - <scene>** by default (e.g. *Nanoleaf - Sky Dive*). Set `namePrefix` to change the
  prefix, or empty it for the bare scene names.
- Existing switches take the new name in the Home app too (via `ConfiguredName`). A switch renamed in the Home app keeps
  its name; the plugin only renames it again when its own naming changes.

## 0.3.0

### Added
- **Scene selection on the settings page**: the scenes of every device are listed with ticks, so you choose which ones
  appear in HomeKit without typing names. *Add new scenes automatically* decides whether scenes created later in the
  Nanoleaf app show up too. Switches you keep stay the same accessories, so Home app scenes using them keep working.
- The plugin stores the scene list of each device (`nanoleaf-scene-bridge-scenes.json` in the Homebridge storage
  folder) for the settings page.
- The log reports switches removed because their scene was deselected or deleted.

## 0.2.1

### Fixed
- **No scenes on newer models** such as the Nanoleaf Outdoor String Lights (NL73K1, firmware 4.x): their device info
  has no scene list, so it is now read from the `/effects` endpoints.
- These models reset a third parallel connection (`ECONNRESET`); requests to a device are now sent one at a time.
- Devices without an event stream are only polled, without retrying the stream every 10 seconds.
- Scene names keep the characters HomeKit accepts (`&`, `!`, `(`, `:` …), e.g. *Relax & Refresh*.

## 0.2.0

### Added
- **Automatic discovery**: Nanoleaf devices on the network are found via mDNS without entering IP addresses
  (`discovery`, on by default). Address changes are followed automatically.
- Pairing through **Connect to API** in the Nanoleaf app is mentioned in the log and settings, as an alternative to the
  power button.

### Changed
- `devices` is optional; it is only needed for devices discovery cannot find. Existing configurations keep working,
  and a device that is both configured and discovered is handled once, without pairing again.
- With discovery on, cached switches of devices that are not found are kept instead of being removed.

## 0.1.0

First release.

- One HomeKit switch per Nanoleaf scene, tracking the active scene
- Instant updates through the device's event stream, polling as a fallback
- Automatic pairing with the power button, token stored in the Homebridge storage folder
- Scene list sync: switches for new scenes are added, switches of deleted scenes are removed
- Accessories stay stable across restarts and IP address changes; offline devices show *No Response*
- `offAction`, `namePrefix`, `include`, `exclude` and `pollInterval` options
- `nanoleaf-scene-bridge` command line helper for pairing and listing scenes
