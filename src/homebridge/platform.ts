import type {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge';
import type { CentsysConfig } from '../configuration.js';
import { parseConfig } from '../configuration.js';
import { CentsysError, formatError } from '../errors.js';
import { formatTiming } from '../gate/command-timing.js';
import type { Gateway } from '../gate/coordinator.js';
import { GateCoordinator } from '../gate/coordinator.js';
import { CloudGateway } from '../gate/gateway.js';
import { PLATFORM_NAME, PLUGIN_NAME, storageDirectory, VERSION } from '../settings.js';

export class CentsysPlatform implements DynamicPlatformPlugin {
  readonly #cached = new Map<string, PlatformAccessory>();
  readonly #config: CentsysConfig | undefined;
  readonly #coordinator: GateCoordinator | undefined;
  readonly #lastErrors = new Map<string, { signature: string; since: number }>();
  constructor(
    readonly log: Logger,
    readonly config: PlatformConfig,
    readonly api: API,
    dependencies: { gateway?: Gateway } = {},
  ) {
    try {
      const parsed = parseConfig(config);
      this.#config = parsed;
      this.#coordinator = new GateCoordinator(
        this.#config.gates,
        dependencies.gateway ??
          new CloudGateway(
            storageDirectory(api.user.storagePath()),
            (reply) => {
              this.log.info(
                `Gate activation reply: attempt=${reply.attempt}, code=${reply.code}, configVersion=${reply.configVersion}.`,
              );
            },
            {
              ...(parsed.timeZone ? { timeZone: parsed.timeZone } : {}),
              ...(parsed.diagnosticLogging
                ? {
                    onTiming: (timing) => {
                      const index = parsed.gates.findIndex(
                        (gate) => gate.serialNumber === timing.serialNumber,
                      );
                      this.log.info(`Gate ${index + 1} ${formatTiming(timing)}`);
                    },
                  }
                : {}),
            },
          ),
        this.#config.pollInterval,
      );
    } catch {
      log.error('CENTSYS configuration is invalid. Open the plugin settings to correct it.');
    }
    api.on('shutdown', () => this.#coordinator?.close());
    api.on('didFinishLaunching', () => this.#launch());
  }
  configureAccessory(accessory: PlatformAccessory) {
    this.#cached.set(accessory.UUID, accessory);
    // Homebridge otherwise restores a stale successful value from its accessory cache.
    const C = this.api.hap.Characteristic;
    const {
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE },
    } = this.api.hap;
    const service = accessory.getService(this.api.hap.Service.GarageDoorOpener);
    const unavailable = () => {
      throw new this.api.hap.HapStatusError(SERVICE_COMMUNICATION_FAILURE);
    };
    service?.getCharacteristic(C.CurrentDoorState).onGet(unavailable);
    service?.getCharacteristic(C.TargetDoorState).onGet(unavailable).onSet(unavailable);
    service?.getCharacteristic(C.ObstructionDetected).onGet(unavailable);
  }
  #launch() {
    if (!this.#config || !this.#coordinator) return;
    if (this.#config.gates.length === 0) {
      for (const accessory of this.#cached.values())
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.#cached.clear();
      this.log.info('CENTSYS is not configured. Open the plugin settings to add a gate.');
      return;
    }
    const {
      Service: S,
      Characteristic: C,
      HapStatusError,
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE, INVALID_VALUE_IN_REQUEST },
    } = this.api.hap;
    const selected = new Set<string>();
    const updates: (() => void)[] = [];
    for (const [index, gate] of this.#config.gates.entries()) {
      const uuid = this.api.hap.uuid.generate(`centsys:gate:${gate.serialNumber}`);
      selected.add(uuid);
      let accessory = this.#cached.get(uuid);
      const fresh = !accessory;
      accessory ??= new this.api.platformAccessory(gate.name, uuid);
      accessory.displayName = gate.name;
      accessory.context = {};
      accessory
        .getService(S.AccessoryInformation)
        ?.setCharacteristic(C.Manufacturer, 'CENTURION / CENTSYS')
        .setCharacteristic(C.Model, 'SMART+ gate')
        .setCharacteristic(C.SerialNumber, uuid)
        .setCharacteristic(C.FirmwareRevision, VERSION);
      const service =
        accessory.getService(S.GarageDoorOpener) ??
        accessory.addService(S.GarageDoorOpener, gate.name);
      service.setCharacteristic(C.Name, gate.name);
      const unavailable = () => new HapStatusError(SERVICE_COMMUNICATION_FAILURE);
      const current = () => {
        const state = this.#coordinator!.snapshot(gate.serialNumber);
        if (state.error || state.state === 'unknown') throw unavailable();
        return {
          open: 0,
          closed: 1,
          opening: 2,
          closing: 3,
          'partly-open': 4,
          'partly-closed': 4,
        }[state.state];
      };
      const target = () => {
        const state = this.#coordinator!.snapshot(gate.serialNumber);
        if (state.error || state.state === 'unknown') throw unavailable();
        const value =
          state.target ??
          (state.state === 'open' || state.state === 'opening'
            ? 'open'
            : state.state === 'closed' || state.state === 'closing'
              ? 'closed'
              : undefined);
        if (value === undefined) throw unavailable();
        return value === 'open' ? 0 : 1;
      };
      const obstruction = () => {
        const state = this.#coordinator!.snapshot(gate.serialNumber);
        if (state.error || state.state === 'unknown') throw unavailable();
        // HomeKit has no unknown Boolean. Report detected obstructions only;
        // absence of a report is not clearance for an activation. Keep the
        // coordinator's nullable telemetry unchanged for command checks.
        return state.obstruction === true;
      };
      service.getCharacteristic(C.CurrentDoorState).onGet(current);
      service
        .getCharacteristic(C.TargetDoorState)
        .onGet(target)
        .onSet((value) => {
          if (value !== 0 && value !== 1) throw new HapStatusError(INVALID_VALUE_IN_REQUEST);
          const report = (error: unknown) => {
            const message =
              error instanceof CentsysError
                ? this.#config!.diagnosticLogging
                  ? formatError(error)
                  : error.message
                : 'Gate request failed. Check the gate before trying again.';
            this.log.warn(
              this.#config!.diagnosticLogging
                ? `Gate ${index + 1} command failed: ${message}`
                : message,
            );
          };
          if (this.#config!.diagnosticLogging)
            this.log.info(
              `Gate ${index + 1} ${value === 0 ? 'open' : 'close'} requested from HomeKit.`,
            );
          try {
            this.#coordinator!.requestTarget(
              gate.serialNumber,
              value === 0 ? 'open' : 'closed',
              report,
            );
          } catch (error) {
            report(error);
            throw unavailable();
          }
        });
      service.getCharacteristic(C.ObstructionDetected).onGet(obstruction);
      updates.push(() => {
        for (const [type, get] of [
          [C.CurrentDoorState, current],
          [C.TargetDoorState, target],
          [C.ObstructionDetected, obstruction],
        ] as const) {
          try {
            service.updateCharacteristic(type, get());
          } catch {
            service.updateCharacteristic(type, unavailable());
          }
        }
      });
      this.#cached.set(uuid, accessory);
      if (fresh) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      else this.api.updatePlatformAccessories([accessory]);
    }
    for (const [uuid, accessory] of this.#cached)
      if (!selected.has(uuid)) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.#cached.delete(uuid);
      }
    this.#coordinator.on('update', () => {
      updates.forEach((update) => {
        update();
      });
      for (const [index, gate] of this.#config!.gates.entries()) {
        const state = this.#coordinator!.snapshot(gate.serialNumber);
        const previous = this.#lastErrors.get(gate.serialNumber);
        if (state.error) {
          const error = new CentsysError(state.error, state.diagnostic);
          // Numeric lengths can vary on repeated malformed replies. Deduplicate
          // by failure category so that those changes cannot flood the log.
          const { operation, stage, reason, field } = error.diagnostic;
          const signature = JSON.stringify(
            this.#config!.diagnosticLogging
              ? [error.code, operation, stage, reason, field]
              : [error.code],
          );
          if (signature !== previous?.signature)
            this.log.warn(
              this.#config!.diagnosticLogging
                ? `Gate ${index + 1} status unavailable: ${formatError(error)}`
                : error.message,
            );
          this.#lastErrors.set(gate.serialNumber, {
            signature,
            since: previous?.since ?? Date.now(),
          });
        } else if (previous) {
          if (this.#config!.diagnosticLogging)
            this.log.info(
              `Gate ${index + 1} status recovered after ${Math.max(0, Math.round((Date.now() - previous.since) / 1000))}s.`,
            );
          this.#lastErrors.delete(gate.serialNumber);
        }
      }
    });
    updates.forEach((update) => {
      update();
    });
    this.#coordinator.start();
    this.log.info(
      `CENTSYS ${VERSION} monitoring started${this.#config.diagnosticLogging ? ' (diagnostic logging enabled)' : ''}. Configure sign-in and gates in the plugin settings.`,
    );
  }
}
