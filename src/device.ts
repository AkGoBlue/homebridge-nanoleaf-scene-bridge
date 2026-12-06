import type { PlatformAccessory, Service } from 'homebridge';

import {
  DEFAULT_PORT,
  EVENT_EFFECTS,
  EVENT_STATE,
  NanoleafClient,
  NanoleafEvent,
  NanoleafHttpError,
  NanoleafInfo,
  requestToken,
  isNoAnswer,
} from './client';
import type { NanoleafSceneBridgePlatform } from './platform';
import { PLUGIN_NAME } from './settings';

/** What turning off the switch of the active scene does. */
export type OffAction = 'off' | 'previous' | 'none';

/**
 * How the scenes of a device appear in HomeKit:
 * - `none`: one accessory per scene (the original layout),
 * - `device`: one accessory per device, holding one switch per scene.
 */
export type Grouping = 'none' | 'device';

/**
 * How to read the scene list of devices whose info leaves it out (string, permanent outdoor and holiday lights).
 * `auto` uses `effectsList` and falls back to `requestAll` if the device rejects it.
 */
export type SceneListMethod = 'auto' | 'effectsList' | 'requestAll';

export interface DeviceConfig {
  host: string;
  port?: number;
  token?: string;
  /** Name for this device in HomeKit, e.g. "Balcony Lights". Defaults to the name the device reports (its factory name). */
  name?: string;
  /** Overrides the global `grouping` for this device. */
  grouping?: Grouping;
  /** Overrides the global `pollInterval` for this device. */
  pollInterval?: number;
  /** Overrides the global `statePollInterval` for this device. */
  statePollInterval?: number;
  /** Overrides the global `sceneListMethod` for this device. */
  sceneListMethod?: SceneListMethod;
}

/** A device to run: a configured one, or one found by discovery. */
export interface DeviceOptions extends DeviceConfig {
  /** Stable identity used for the stored token and cached accessories. Configured devices use their host. */
  key: string;
  /** Name the device announced during discovery, logged until the device reports its own. */
  discoveredName?: string;
}

/** Context of a scene accessory (grouping `none`). Accessories cached before grouping existed have no `kind`. */
export interface SceneContext {
  kind?: 'scene';
  serialNo: string;
  host: string;
  deviceKey?: string;
  effect: string;
  /** The name last given to the switch by the plugin. */
  namedAs?: string;
}

/** Context of a device's group accessory (grouping `device`); its switches have the scene name as subtype. */
export interface GroupContext {
  kind: 'group';
  serialNo: string;
  host: string;
  deviceKey?: string;
  /** The name last given to the accessory by the plugin. */
  namedAs?: string;
  /** The name last given to each switch by the plugin, keyed by scene. */
  switchNames?: Record<string, string>;
}

/** One scene switch: its own accessory (grouping `none`) or a service of the group accessory (grouping `device`). */
interface SceneSwitch {
  accessory: PlatformAccessory;
  service: Service;
}

const PAIRING_RETRY_MS = 5_000;
const EVENT_RECONNECT_MS = 10_000;
/** Reopen the event stream periodically so a silently dropped connection cannot linger. */
const EVENT_STREAM_MAX_MS = 30 * 60_000;
const DEFAULT_POLL_SECONDS = 15;
const FAILURE_REMINDER_MS = 60 * 60_000;
export const DEFAULT_NAME_PREFIX = 'Nanoleaf - ';
/** Default word after the device name in its group accessory's name, e.g. "Balcony Lights Scenes". */
export const DEFAULT_GROUP_SUFFIX = 'Scenes';
/** HAP allows 100 services per accessory, including Accessory Information; leave some room. */
export const MAX_GROUP_SWITCHES = 98;
const MIN_POLL_SECONDS = 5;
const MIN_STATE_POLL_SECONDS = 2;

/**
 * One Nanoleaf device: pairs with it, keeps its power and active scene in sync
 * through the event stream (plus polling as a fallback), and owns one switch
 * accessory per scene.
 */
export class NanoleafDevice {
  hasSynced = false;

  private client?: NanoleafClient;
  private info?: NanoleafInfo;
  private reachable = false;
  private isOn = false;
  private currentEffect = '';
  private previousEffect?: string;
  /** The scene being selected from HomeKit right now; the switches show it until the device has answered. */
  private pendingEffect?: string;
  private token?: string;
  private configTokenRejected = false;
  private scenesKey = '';
  private streamAbort?: AbortController;
  /** True while the event stream is open: the device pushes changes, so no state checks are needed. */
  private streaming = false;
  private wake?: () => void;

  /** Scene switches, keyed by effect name. */
  private readonly scenes = new Map<string, SceneSwitch>();
  /** The group accessory holding every switch, with grouping `device`. */
  private group?: PlatformAccessory;
  private readonly lastSwitchState = new Map<string, boolean>();
  private readonly abort = new AbortController();
  /** Time between checks. */
  private readonly checkMs: number;
  /** Every how many checks a full check is due; the others only read power and the active scene. */
  private readonly checksPerFullCheck: number;
  private readonly sceneListMethod: SceneListMethod;
  /** With `auto`: the call that last returned the scene list, tried first next time. */
  private sceneListCall: 'effectsList' | 'requestAll' = 'effectsList';
  private port: number;

  constructor(
    private readonly platform: NanoleafSceneBridgePlatform,
    private readonly config: DeviceOptions,
  ) {
    this.port = config.port ?? DEFAULT_PORT;
    // Without `statePollInterval` every check is a full check, as before it existed.
    const fullSeconds = Math.max(MIN_POLL_SECONDS,
      seconds(config.pollInterval) ?? seconds(platform.config.pollInterval) ?? DEFAULT_POLL_SECONDS);
    const stateSeconds = Math.min(fullSeconds, Math.max(MIN_STATE_POLL_SECONDS,
      seconds(config.statePollInterval) ?? seconds(platform.config.statePollInterval) ?? fullSeconds));
    this.checkMs = stateSeconds * 1000;
    this.checksPerFullCheck = Math.max(1, Math.round(fullSeconds / stateSeconds));
    this.sceneListMethod = validSceneListMethod(config.sceneListMethod) ??
      validSceneListMethod(platform.config.sceneListMethod) ?? 'auto';
  }

  get key(): string {
    return this.config.key;
  }

  get host(): string {
    return this.config.host;
  }

  /** The device's own setting, else the global one, else `none` (the original layout). */
  get grouping(): Grouping {
    return validGrouping(this.config.grouping) ?? validGrouping(this.platform.config.grouping) ?? 'none';
  }

  private get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  start(): void {
    // Cached accessories of the other layout (the grouping setting changed) are removed.
    const retired: PlatformAccessory[] = [];
    for (const accessory of this.platform.claimAccessoriesForDevice(this.key, this.host)) {
      if (!this.adoptCached(accessory)) {
        retired.push(accessory);
      }
    }
    if (retired.length > 0) {
      this.log('info', `Removing ${retired.length} accessories of the previous layout (grouping is now "${this.grouping}").`);
      this.platform.unregisterAccessories(retired);
    }
    this.run().catch((err) => this.log('error', `Stopped unexpectedly: ${errorMessage(err)}`));
  }

  /** Takes over a cached accessory if it fits the current layout; returns false otherwise. */
  private adoptCached(accessory: PlatformAccessory): boolean {
    const { Service } = this.platform;
    const context = accessory.context as Partial<SceneContext> | GroupContext;
    if (context.kind === 'group') {
      if (this.grouping !== 'device' || this.group) {
        return false;
      }
      this.adoptGroup(accessory);
      return true;
    }
    const effect = (context as Partial<SceneContext>).effect;
    if (this.grouping !== 'none' || !effect || this.scenes.has(effect)) {
      return false;
    }
    const service = accessory.getService(Service.Switch) ?? accessory.addService(Service.Switch, this.sceneName(effect));
    this.scenes.set(effect, { accessory, service });
    this.configureSceneAccessory(accessory, service, effect);
    return true;
  }

  /** Uses `accessory` as the group accessory and wires up the switches it already has. */
  private adoptGroup(accessory: PlatformAccessory): void {
    const { Service } = this.platform;
    this.group = accessory;
    for (const service of accessory.services) {
      if (service.UUID === Service.Switch.UUID && service.subtype && !this.scenes.has(service.subtype)) {
        this.scenes.set(service.subtype, { accessory, service });
        this.wireSwitch(service, service.subtype);
      }
    }
  }

  stop(): void {
    this.abort.abort();
  }

  /** Follows a new address reported by discovery and reconnects right away. */
  updateAddress(host: string, port: number): void {
    if (host === this.config.host && port === this.port) {
      return;
    }
    this.log('info', `Address changed from ${this.config.host}:${this.port} to ${host}:${port}.`);
    this.config.host = host;
    this.port = port;
    this.client = undefined;
    this.streamAbort?.abort();
    this.wake?.();
  }

  private async run(): Promise<void> {
    let failingSince: number | undefined;
    let lastWarning = 0;
    let checksUntilFull = 0;
    while (!this.stopped) {
      if (!this.client) {
        this.token ??= await this.obtainToken();
        if (!this.token) {
          return;
        }
        this.client = new NanoleafClient(this.host, this.port, this.token);
        this.listen(this.client);
        checksUntilFull = 0;
      }

      try {
        const wasSynced = this.hasSynced;
        // A full check reads the device info and the scene list. In between, a state check reads only
        // power and the active scene, and is skipped while the event stream pushes changes.
        if (checksUntilFull <= 0 || !this.reachable) {
          await this.refresh(this.client);
          checksUntilFull = this.checksPerFullCheck;
        } else if (!this.streaming) {
          await this.refreshState(this.client);
        }
        if (failingSince !== undefined && wasSynced) {
          this.log('info', 'Reachable again.');
        }
        failingSince = undefined;
      } catch (err) {
        if (this.stopped) {
          return;
        }
        if (err instanceof NanoleafHttpError && err.status === 401) {
          this.log('error', 'The auth token was rejected, pairing again.');
          this.forgetToken();
          continue;
        }
        this.setReachable(false);
        // Warn on the first failure and then once an hour, so a lasting problem stays visible in the log.
        const now = Date.now();
        if (failingSince === undefined || now - lastWarning >= FAILURE_REMINDER_MS) {
          const since = failingSince === undefined ? '' : ` (failing since ${new Date(failingSince).toLocaleString()})`;
          this.log('warn', `Cannot reach the device${since}: ${errorMessage(err)}`);
          lastWarning = now;
        } else {
          this.log('debug', `Cannot reach the device: ${errorMessage(err)}`);
        }
        failingSince ??= now;
      }

      checksUntilFull--;
      await this.sleep(this.checkMs);
    }
  }

  private async obtainToken(): Promise<string | undefined> {
    if (this.config.token && !this.configTokenRejected) {
      return this.config.token;
    }
    const stored = this.platform.tokens.get(this.key) ?? this.platform.tokens.get(this.host);
    if (stored) {
      this.platform.tokens.set(this.key, stored);
      return stored;
    }
    const known = await this.tryKnownTokens();
    if (known.token) {
      return known.token;
    }

    // Only a device that answers can be paired. Until it does, say that it cannot be reached rather than that it is
    // not paired, which sends people to the Nanoleaf app for an address problem.
    let state: 'unknown' | 'unreachable' | 'waiting' = 'unknown';
    let unreachableSince = 0;
    let lastWarning = 0;
    let attempts = 0;
    let checkedKnownTokens = known.complete;
    while (!this.stopped) {
      try {
        const token = await requestToken(this.host, this.port);
        this.platform.tokens.set(this.key, token);
        this.log('info', 'Paired successfully, the auth token is saved.');
        return token;
      } catch (err) {
        const now = Date.now();
        if (err instanceof NanoleafHttpError) {
          if (state === 'unreachable') {
            this.log('info', `Reachable again (${this.address}).`);
          }
          // Saved tokens could not be checked while the device was away: check them before asking to pair.
          if (!checkedKnownTokens) {
            const retry = await this.tryKnownTokens();
            if (retry.token) {
              return retry.token;
            }
            // If the device stopped answering during the check, check again the next time it answers.
            checkedKnownTokens = retry.complete;
          }
          if (state !== 'waiting') {
            state = 'waiting';
            attempts = 0;
            this.log('warn', `Not paired yet (${this.host}). In the Nanoleaf app open this device's settings and enable ` +
              '"Connect to API", or hold the power button for 5-7 seconds. Pairing completes automatically.');
          } else {
            attempts++;
            // A reminder roughly every minute while waiting for the button press.
            const level = attempts % 12 === 0 ? 'info' : 'debug';
            this.log(level, `Waiting for pairing mode (${errorMessage(err)}).`);
          }
        } else if (state !== 'unreachable') {
          state = 'unreachable';
          unreachableSince = now;
          lastWarning = now;
          this.log('warn', `Cannot reach ${this.address} to pair: ${errorMessage(err)}. Check the address in the ` +
            'plugin settings and that Homebridge can reach the device; pairing starts once it answers.');
        } else if (now - lastWarning >= FAILURE_REMINDER_MS) {
          // Once an hour, so a lasting problem stays visible in the log.
          lastWarning = now;
          this.log('warn', `Still cannot reach ${this.address} to pair (since ` +
            `${new Date(unreachableSince).toLocaleString()}): ${errorMessage(err)}`);
        } else {
          this.log('debug', `Cannot reach ${this.address} to pair: ${errorMessage(err)}`);
        }
      }
      await this.sleep(PAIRING_RETRY_MS);
    }
    return undefined;
  }

  /**
   * A device found again under a new identity or address (e.g. one that is also configured by hand) already
   * accepts one of the known tokens, so it does not need to pair again. `complete` is false when the device stopped
   * answering (it could not be reached), so the check is worth repeating once it answers.
   */
  private async tryKnownTokens(): Promise<{ token?: string; complete: boolean }> {
    const candidates = this.platform.knownTokens();
    for (const [index, candidate] of candidates.entries()) {
      // Never log the tokens themselves.
      const which = `Saved token ${index + 1} of ${candidates.length}`;
      try {
        await new NanoleafClient(this.host, this.port, candidate).getInfo();
        this.platform.tokens.set(this.key, candidate);
        this.log('debug', `${which} is accepted by this device.`);
        return { token: candidate, complete: true };
      } catch (err) {
        if (!(err instanceof NanoleafHttpError)) {
          // The other checks would only wait for the same timeout.
          this.log('debug', `${which} could not be checked, no answer from ${this.address}: ${errorMessage(err)}`);
          return { complete: false };
        }
        this.log('debug', `${which} is not this device's (${errorMessage(err)}).`);
      }
    }
    return { complete: true };
  }

  /** Host and port, for messages. */
  private get address(): string {
    return `${this.host}:${this.port}`;
  }

  private forgetToken(): void {
    if (this.config.token) {
      this.configTokenRejected = true;
    }
    this.platform.tokens.delete(this.key);
    this.platform.tokens.delete(this.host);
    this.token = undefined;
    this.client = undefined;
    this.streamAbort?.abort();
    this.setReachable(false);
  }

  /** Keeps an event stream open for as long as `client` is the current client. */
  private listen(client: NanoleafClient): void {
    const streamAbort = new AbortController();
    this.streamAbort = streamAbort;
    const loop = async () => {
      while (!this.stopped && this.client === client) {
        const signal = AbortSignal.any([this.abort.signal, streamAbort.signal, AbortSignal.timeout(EVENT_STREAM_MAX_MS)]);
        try {
          await client.streamEvents([EVENT_STATE, EVENT_EFFECTS], (id, events) => this.onEvents(id, events), signal,
            () => (this.streaming = true));
        } catch (err) {
          // Some models (e.g. NL73K1) answer 500 or 404: they have no event stream at all.
          if (err instanceof NanoleafHttpError && (err.status === 500 || err.status === 404)) {
            this.log('info', `This device does not push changes; they are picked up by polling every ${this.checkMs / 1000} s.`);
            return;
          }
          if (!this.stopped && !signal.aborted) {
            this.log('debug', `Event stream error: ${errorMessage(err)}`);
          }
        } finally {
          // A stream of a replaced client (new address) must not clear the flag of the current one.
          if (this.client === client) {
            this.streaming = false;
          }
        }
        if (!signal.aborted) {
          await this.sleep(EVENT_RECONNECT_MS);
        }
      }
    };
    loop().catch((err) => this.log('debug', `Event stream stopped: ${errorMessage(err)}`));
  }

  private onEvents(id: number, events: NanoleafEvent[]): void {
    for (const event of events) {
      if (id === EVENT_STATE && event.attr === 1) {
        this.isOn = Boolean(event.value);
      } else if (id === EVENT_EFFECTS && event.attr === 1) {
        this.setCurrentEffect(String(event.value));
      }
    }
    this.log('debug', `Event ${id}: ${JSON.stringify(events)}`);
    this.updateSwitches();
  }

  private async refresh(client: NanoleafClient): Promise<void> {
    const info = await client.getInfo();
    if (!this.platform.claimSerial(info.serialNo, this)) {
      this.log('debug', `Already handled as another device entry (serial ${info.serialNo}), ignoring this one.`);
      this.stop();
      return;
    }
    if (!info.effects) {
      info.effects = { effectsList: await this.readSceneList(client), select: await client.getSelectedEffect() };
    }
    this.info = info;
    this.isOn = Boolean(info.state?.on?.value);
    this.setCurrentEffect(info.effects.select ?? '');
    this.platform.sceneCatalog.record(info.serialNo, info.name, info.model, info.effects.effectsList ?? []);
    this.syncScenes(info);
    this.setReachable(true);
    this.updateSwitches();

    if (!this.hasSynced) {
      this.hasSynced = true;
      this.log('info', `Connected to ${info.name} (${info.model}, firmware ${info.firmwareVersion}), ` +
        `${this.scenes.size} scenes exposed.`);
      this.platform.onDeviceSynced();
    }
  }

  /**
   * For devices whose info leaves out the scene list. With `auto`, a call the device rejects (an error status
   * or an answer in another format) is followed by the other one, and the one that worked is used from then on.
   */
  private async readSceneList(client: NanoleafClient): Promise<string[]> {
    if (this.sceneListMethod !== 'auto') {
      return this.callSceneList(client, this.sceneListMethod);
    }
    const first = this.sceneListCall;
    try {
      return await this.callSceneList(client, first);
    } catch (err) {
      // Without an answer the device is unreachable, and the other call would only wait for the same timeout.
      if (this.stopped || isNoAnswer(err)) {
        throw err;
      }
      const second = first === 'effectsList' ? 'requestAll' : 'effectsList';
      let list: string[];
      try {
        list = await this.callSceneList(client, second);
      } catch (secondErr) {
        this.log('debug', `Reading the scene list with ${second} failed too: ${errorMessage(secondErr)}`);
        throw err;
      }
      this.sceneListCall = second;
      this.log('info', `Reading the scene list with ${second}, as ${first} failed: ${errorMessage(err)}`);
      return list;
    }
  }

  private callSceneList(client: NanoleafClient, call: 'effectsList' | 'requestAll'): Promise<string[]> {
    return call === 'requestAll' ? client.getEffectsListByRequestAll() : client.getEffectsList();
  }

  /** Between full checks: reads only power and the active scene. */
  private async refreshState(client: NanoleafClient): Promise<void> {
    const on = await client.getPower();
    const effect = await client.getSelectedEffect();
    this.isOn = on;
    this.setCurrentEffect(effect);
    this.setReachable(true);
    this.updateSwitches();
  }

  private setCurrentEffect(effect: string): void {
    if (effect === this.currentEffect) {
      return;
    }
    // Only remember real scenes, not pseudo effects such as "*Solid*".
    if (this.scenes.has(this.currentEffect)) {
      this.previousEffect = this.currentEffect;
    }
    this.currentEffect = effect;
  }

  private setReachable(reachable: boolean): void {
    if (reachable !== this.reachable) {
      this.reachable = reachable;
      this.lastSwitchState.clear();
    }
  }

  /** Creates, reuses and removes switches so they match the device's scene list. */
  private syncScenes(info: NanoleafInfo): void {
    const wanted = this.filterScenes(info.effects?.effectsList ?? []);
    const key = `${this.grouping}|${this.groupName(info)}|${info.serialNo}|${info.model}|${info.firmwareVersion}|` +
      wanted.join('|');
    if (key === this.scenesKey) {
      return;
    }
    this.scenesKey = key;

    const { added, removed } = this.grouping === 'device' ? this.syncGroup(info, wanted) : this.syncSceneAccessories(info, wanted);

    // On the first sync only removals are news (e.g. scenes deselected in the settings).
    if (added > 0 && this.hasSynced || removed > 0) {
      this.log('info', `Scene list changed: ${added} added, ${removed} removed.`);
    }
  }

  /** Grouping `none`: one accessory per scene. */
  private syncSceneAccessories(info: NanoleafInfo, wanted: string[]): { added: number; removed: number } {
    const { api, Service } = this.platform;
    const added: PlatformAccessory[] = [];
    const reused: PlatformAccessory[] = [];
    const wantedSet = new Set(wanted);

    for (const effect of wanted) {
      let sceneSwitch = this.scenes.get(effect);
      if (!sceneSwitch) {
        const uuid = api.hap.uuid.generate(`${PLUGIN_NAME}:${info.serialNo}:${effect}`);
        let accessory = this.platform.claimAccessory(uuid);
        if (accessory) {
          reused.push(accessory);
        } else {
          accessory = new api.platformAccessory(this.sceneName(effect), uuid);
          added.push(accessory);
        }
        const service = accessory.getService(Service.Switch) ?? accessory.addService(Service.Switch, this.sceneName(effect));
        sceneSwitch = { accessory, service };
        this.scenes.set(effect, sceneSwitch);
      }
      this.configureSceneAccessory(sceneSwitch.accessory, sceneSwitch.service, effect, info);
    }

    const removed: PlatformAccessory[] = [];
    for (const [effect, { accessory }] of this.scenes) {
      if (!wantedSet.has(effect)) {
        removed.push(accessory);
        this.scenes.delete(effect);
        this.lastSwitchState.delete(effect);
      }
    }

    this.platform.registerAccessories(added);
    if (reused.length > 0) {
      api.updatePlatformAccessories(reused);
    }
    this.platform.unregisterAccessories(removed);
    return { added: added.length, removed: removed.length };
  }

  /** Grouping `device`: one accessory for the device, with one switch per scene. */
  private syncGroup(info: NanoleafInfo, wanted: string[]): { added: number; removed: number } {
    const { api, Service, Characteristic } = this.platform;
    if (wanted.length > MAX_GROUP_SWITCHES) {
      this.log('warn', `${wanted.length} scenes are more than one accessory can hold; only the first ` +
        `${MAX_GROUP_SWITCHES} are exposed. Hide some in the plugin settings.`);
      wanted = wanted.slice(0, MAX_GROUP_SWITCHES);
    }

    let isNew = false;
    if (!this.group) {
      const uuid = api.hap.uuid.generate(`${PLUGIN_NAME}:${info.serialNo}:scenes`);
      const cached = this.platform.claimAccessory(uuid);
      if (cached) {
        this.adoptGroup(cached);
      } else {
        this.group = new api.platformAccessory(this.groupName(info), uuid);
        isNew = true;
      }
    }
    const group = this.group!;

    const previous = group.context as Partial<GroupContext>;
    const context: GroupContext = {
      kind: 'group',
      serialNo: info.serialNo,
      host: this.host,
      deviceKey: this.key,
      namedAs: previous.namedAs,
      switchNames: { ...previous.switchNames },
    };
    group.context = context;
    this.setAccessoryInformation(group, info);

    // Like the switches, the accessory takes a new name only when the plugin's naming changed.
    const name = this.groupName(info);
    if (context.namedAs !== name) {
      group.updateDisplayName(name);
      group.getService(Service.AccessoryInformation)!.setCharacteristic(Characteristic.Name, name);
      context.namedAs = name;
    }

    let added = 0;
    const wantedSet = new Set(wanted);
    for (const effect of wanted) {
      let sceneSwitch = this.scenes.get(effect);
      if (!sceneSwitch) {
        const service = group.getServiceById(Service.Switch, effect) ??
          group.addService(Service.Switch, this.groupSwitchName(info, effect), effect);
        sceneSwitch = { accessory: group, service };
        this.scenes.set(effect, sceneSwitch);
        added++;
      }
      this.nameSwitch(sceneSwitch.service, this.groupSwitchName(info, effect), context.switchNames![effect],
        (named) => (context.switchNames![effect] = named));
      this.wireSwitch(sceneSwitch.service, effect);
    }

    let removed = 0;
    for (const [effect, { service }] of this.scenes) {
      if (!wantedSet.has(effect)) {
        group.removeService(service);
        delete context.switchNames![effect];
        this.scenes.delete(effect);
        this.lastSwitchState.delete(effect);
        removed++;
      }
    }

    if (isNew) {
      this.platform.registerAccessories([group]);
    } else {
      api.updatePlatformAccessories([group]);
    }
    return { added, removed };
  }

  private filterScenes(effects: string[]): string[] {
    const include = normalizedSet(this.platform.config.include);
    const exclude = normalizedSet(this.platform.config.exclude);
    const seen = new Set<string>();
    return effects.filter((effect) => {
      const name = effect.trim().toLowerCase();
      if (!effect || seen.has(effect) || exclude.has(name) || (include.size > 0 && !include.has(name))) {
        return false;
      }
      seen.add(effect);
      return true;
    });
  }

  /**
   * Grouping `none`: names the scene accessory's switch and wires its handlers; with `info`
   * (once connected) also updates the accessory details.
   */
  private configureSceneAccessory(accessory: PlatformAccessory, service: Service, effect: string, info?: NanoleafInfo): void {
    if (info) {
      const { namedAs } = accessory.context as Partial<SceneContext>;
      const context: SceneContext = { kind: 'scene', serialNo: info.serialNo, host: this.host, deviceKey: this.key, effect, namedAs };
      accessory.context = context;
      this.setAccessoryInformation(accessory, info);
    }
    const context = accessory.context as Partial<SceneContext>;
    this.nameSwitch(service, this.sceneName(effect), context.namedAs, (named) => (context.namedAs = named));
    this.wireSwitch(service, effect);
  }

  private setAccessoryInformation(accessory: PlatformAccessory, info: NanoleafInfo): void {
    const { Service, Characteristic } = this.platform;
    accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, info.manufacturer || 'Nanoleaf')
      .setCharacteristic(Characteristic.Model, info.model || 'Nanoleaf')
      .setCharacteristic(Characteristic.SerialNumber, info.serialNo)
      .setCharacteristic(Characteristic.FirmwareRevision, info.firmwareVersion);
  }

  /**
   * The Home app keeps the name a switch had when it was added and only follows ConfiguredName
   * afterwards. Push our name only when it changed here (`namedAs` is the name pushed last), so a
   * rename in the Home app is kept.
   */
  private nameSwitch(service: Service, name: string, namedAs: string | undefined, remember: (name: string) => void): void {
    const { Characteristic } = this.platform;
    service.setCharacteristic(Characteristic.Name, name);
    if (!service.testCharacteristic(Characteristic.ConfiguredName)) {
      service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    }
    if (namedAs !== name) {
      service.setCharacteristic(Characteristic.ConfiguredName, name);
      remember(name);
    }
  }

  private wireSwitch(service: Service, effect: string): void {
    service.getCharacteristic(this.platform.Characteristic.On)
      .onGet(() => this.getSceneState(effect))
      .onSet((value) => this.setSceneState(effect, Boolean(value)));
  }

  private sceneName(effect: string): string {
    return toHomeKitName(`${this.platform.config.namePrefix ?? DEFAULT_NAME_PREFIX}${effect}`);
  }

  /** The device's name: the configured one, else the one it reports (its factory name, e.g. "Nanoleaf OSL A1B"). */
  private deviceName(info?: NanoleafInfo): string {
    return this.config.name?.trim() || info?.name || this.config.discoveredName || this.host;
  }

  /**
   * Grouping `device`: the group accessory's name, the device name followed by `groupSuffix`
   * (default "Scenes"), e.g. "Balcony Lights Scenes". An empty suffix leaves the device name alone.
   */
  private groupName(info: NanoleafInfo): string {
    const suffix = (this.platform.config.groupSuffix ?? DEFAULT_GROUP_SUFFIX).trim();
    return toHomeKitName(suffix ? `${this.deviceName(info)} ${suffix}` : this.deviceName(info));
  }

  /** Grouping `device`: a switch's name, e.g. "Balcony Lights Scenes - Sky Dive". */
  private groupSwitchName(info: NanoleafInfo, effect: string): string {
    return toHomeKitName(`${this.groupName(info)} - ${effect}`);
  }

  private isSceneActive(effect: string): boolean {
    return this.isOn && this.currentEffect === effect;
  }

  /** What a switch shows: the scene being selected from HomeKit, else the device's active scene. */
  private isSceneShownActive(effect: string): boolean {
    return this.pendingEffect !== undefined ? this.pendingEffect === effect : this.isSceneActive(effect);
  }

  private getSceneState(effect: string): boolean {
    if (!this.reachable) {
      throw this.communicationFailure();
    }
    return this.isSceneShownActive(effect);
  }

  private async setSceneState(effect: string, on: boolean): Promise<void> {
    const client = this.client;
    if (!client || !this.reachable) {
      throw this.communicationFailure();
    }

    try {
      if (on) {
        // Only one scene can be active: turn the other switches off right away instead of after the device
        // answered (which can take a second or two on polled devices). They go back if the device call fails.
        this.pendingEffect = effect;
        this.updateSwitches();
        await client.selectEffect(effect);
        if (!this.isOn) {
          await client.setOn(true);
        }
        this.isOn = true;
        this.setCurrentEffect(effect);
        this.log('info', `Scene "${effect}" activated.`);
      } else if (this.isSceneActive(effect)) {
        await this.deactivateScene(client, effect);
      }
    } catch (err) {
      this.log('error', `Could not ${on ? 'activate' : 'deactivate'} scene "${effect}": ${errorMessage(err)}`);
      throw this.communicationFailure();
    } finally {
      // A later tap on another switch keeps showing its own scene.
      if (this.pendingEffect === effect) {
        this.pendingEffect = undefined;
      }
      // HAP stores the written value after this handler returns, so correct the
      // switches (e.g. with offAction "none") only afterwards.
      setTimeout(() => {
        this.lastSwitchState.clear();
        this.updateSwitches();
      }, 100);
    }
  }

  private async deactivateScene(client: NanoleafClient, effect: string): Promise<void> {
    const offAction = this.platform.config.offAction ?? 'off';
    if (offAction === 'none') {
      return;
    }
    const previous = this.previousEffect;
    if (offAction === 'previous' && previous && previous !== effect && this.info?.effects?.effectsList.includes(previous)) {
      await client.selectEffect(previous);
      this.setCurrentEffect(previous);
      this.log('info', `Scene "${effect}" deactivated, back to "${previous}".`);
      return;
    }
    await client.setOn(false);
    this.isOn = false;
    this.log('info', `Scene "${effect}" deactivated, lights turned off.`);
  }

  /** Pushes switch states to HomeKit, only for the switches whose state changed. */
  private updateSwitches(): void {
    if (!this.reachable) {
      return;
    }
    const { Characteristic } = this.platform;
    for (const [effect, { service }] of this.scenes) {
      const active = this.isSceneShownActive(effect);
      if (this.lastSwitchState.get(effect) !== active) {
        this.lastSwitchState.set(effect, active);
        service.updateCharacteristic(Characteristic.On, active);
      }
    }
  }

  private communicationFailure(): Error {
    const { hap } = this.platform.api;
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** Resolves after `ms`, or immediately when the device is stopped. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const signal = this.abort.signal;
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        if (this.wake === done) {
          this.wake = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
      this.wake = done;
    });
  }

  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void {
    this.platform.log[level](`[${this.deviceName(this.info)}] ${message}`);
  }
}

/**
 * HomeKit names may only contain letters, numbers, spaces and ' ’ & ! . _ : ; ( ) / , -
 * and must start and end with a letter or number (same rule as HAP-NodeJS checkName).
 */
export function toHomeKitName(name: string): string {
  const cleaned = name
    .replace(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return cleaned || 'Nanoleaf Scene';
}

function validGrouping(value: unknown): Grouping | undefined {
  return value === 'none' || value === 'device' ? value : undefined;
}

function validSceneListMethod(value: unknown): SceneListMethod | undefined {
  return value === 'auto' || value === 'effectsList' || value === 'requestAll' ? value : undefined;
}

/** A positive number of seconds, or undefined for anything else (an unset or emptied field). */
function seconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizedSet(values: string[] | undefined): Set<string> {
  return new Set((values ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean));
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? `${err.message} (${cause.message})` : err.message;
  }
  return String(err);
}
