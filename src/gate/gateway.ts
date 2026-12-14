import { withSessionLock } from '../auth/session-lock.js';
import type { Session } from '../auth/storage.js';
import { readSession } from '../auth/storage.js';
import { CentsysReadClient } from '../cloud/client.js';
import { decodeDevices } from '../cloud/cloud-protocol.js';
import type { ActivationResponse, LiveState, Target } from '../cloud/mqtt-codec.js';
import { gateSession } from '../cloud/mqtt-session.js';
import type { GateConfig } from '../configuration.js';
import { CentsysError } from '../errors.js';
import type { CommandTiming } from './command-timing.js';
import { StepTimer } from './command-timing.js';
import type { Overview } from './gate-model.js';
import { LIVE_REFRESH_MS, TRIGGER_READING_MS } from './gate-model.js';

export class CloudGateway {
  #session: Session | undefined;
  #client: CentsysReadClient | undefined;
  #certificate: { pfx: Buffer; password: string } | undefined;
  #certificateAt = 0;
  /** `at`: the gate last answered. `liveAt`: `live` was last read, for obstruction and lockout. */
  readonly #verified = new Map<string, { at: number; live: LiveState; liveAt: number }>();
  #reading: { abort: AbortController; promise: Promise<Overview[]> } | undefined;
  #command = false;
  readonly #runSession: typeof gateSession;
  readonly #timeZone: string | undefined;
  readonly #onTiming: ((timing: CommandTiming) => void) | undefined;
  constructor(
    readonly directory: string,
    readonly onActivationResponse?: (response: ActivationResponse & { attempt: number }) => void,
    dependencies: {
      runSession?: typeof gateSession;
      timeZone?: string;
      onTiming?: (timing: CommandTiming) => void;
    } = {},
  ) {
    this.#runSession = dependencies.runSession ?? gateSession;
    this.#timeZone = dependencies.timeZone;
    this.#onTiming = dependencies.onTiming;
  }
  async #load() {
    const session = await readSession(this.directory);
    if (
      !this.#client ||
      this.#session?.token !== session.token ||
      this.#session?.mobileNumber !== session.mobileNumber ||
      this.#session?.region !== session.region
    ) {
      this.#session = session;
      this.#client = new CentsysReadClient({
        mobileNumber: session.mobileNumber,
        region: session.region,
        sessionToken: session.token,
      });
      this.#certificate = undefined;
      this.#verified.clear();
    }
    return { session, client: this.#client };
  }
  async #lockedSession(options: Parameters<typeof gateSession>[0]) {
    return withSessionLock(
      this.directory,
      options.signal ?? new AbortController().signal,
      (signal) => this.#runSession({ ...options, signal }),
    );
  }
  async #getCertificate(client: CentsysReadClient, signal: AbortSignal) {
    if (!this.#certificate || Date.now() - this.#certificateAt > 3_600_000) {
      this.#certificate = await client.certificate(signal);
      this.#certificateAt = Date.now();
    }
    signal.throwIfAborted();
    return this.#certificate;
  }
  #key(gate: GateConfig) {
    return `${gate.serialNumber}/${gate.macAddress}`;
  }
  read(gates: readonly GateConfig[], signal: AbortSignal): Promise<Overview[]> {
    if (this.#command || this.#reading) return Promise.reject(new CentsysError('busy'));
    const abort = new AbortController();
    const promise = this.#read(gates, AbortSignal.any([signal, abort.signal]));
    const reading = { abort, promise };
    this.#reading = reading;
    void promise
      .finally(() => {
        if (this.#reading === reading) this.#reading = undefined;
      })
      .catch(() => {});
    return promise;
  }
  async #read(gates: readonly GateConfig[], signal: AbortSignal): Promise<Overview[]> {
    const { session, client } = await this.#load();
    const refreshed = new Set<string>();
    for (const gate of gates) {
      signal.throwIfAborted();
      if (!gate.macAddress) throw new CentsysError('state-unavailable');
      const key = this.#key(gate);
      const previous = this.#verified.get(key);
      if (previous && Date.now() - previous.at < LIVE_REFRESH_MS) continue;
      // Neither failure nor cancellation renews the old proof, so the next read probes again.
      const result = await this.#lockedSession({
        session,
        serialNumber: gate.serialNumber,
        macAddress: gate.macAddress,
        certificate: await this.#getCertificate(client, signal),
        signal,
      });
      signal.throwIfAborted();
      this.#verified.set(key, { at: Date.now(), live: result.live, liveAt: Date.now() });
      refreshed.add(key);
    }
    const rows = await client.overview(
      decodeDevices(gates.map((g) => ({ serialNumber: g.serialNumber }))),
      signal,
    );
    signal.throwIfAborted();
    return gates.map((gate) => {
      const key = this.#key(gate);
      const proof = this.#verified.get(key)!;
      const row = rows.find((r) => r.serialNumber === gate.serialNumber);
      return {
        serialNumber: gate.serialNumber,
        state: refreshed.has(key) ? proof.live.state : (row?.state ?? 'unknown'),
        stateCode: refreshed.has(key) ? null : (row?.stateCode ?? null),
        powerSupplyCode: row?.powerSupplyCode ?? null,
        closingBeamCode: row?.closingBeamCode ?? null,
        openingBeamCode: row?.openingBeamCode ?? null,
        theftAlarmCode: row?.theftAlarmCode ?? null,
        liveVerifiedAt: proof.at,
      };
    });
  }
  /** The cloud's current position plus the last live obstruction and lockout reading. */
  async #knownState(client: CentsysReadClient, gate: GateConfig, signal: AbortSignal) {
    const last = this.#verified.get(this.#key(gate));
    if (!last) return undefined;
    const expiresAt = last.liveAt + TRIGGER_READING_MS;
    if (Date.now() > expiresAt) return undefined;
    const rows = await client.overview(
      decodeDevices([{ serialNumber: gate.serialNumber }]),
      signal,
    );
    return rows[0] && { live: { ...last.live, state: rows[0].state }, expiresAt };
  }
  async activate(
    gate: GateConfig,
    target: Target,
    signal: AbortSignal,
    onState: (state: LiveState) => void,
  ) {
    if (!gate.enableControl || !gate.macAddress) throw new CentsysError('control-disabled');
    if (this.#command) throw new CentsysError('busy');
    this.#command = true;
    const timer = new StepTimer();
    const cloud = new AbortController();
    try {
      // The broker uses one account client ID. Finish monitoring teardown before control connects.
      const reading = this.#reading;
      reading?.abort.abort();
      await reading?.promise.catch(() => {});
      timer.end('stop-monitoring');
      signal.throwIfAborted();
      const { session, client } = await this.#load();
      // Fetched while the session connects, so the position costs no extra time.
      const knownState = this.#knownState(
        client,
        gate,
        AbortSignal.any([signal, cloud.signal]),
      ).catch(() => undefined);
      const certificate = await this.#getCertificate(client, signal);
      timer.end('certificate');
      const result = await this.#lockedSession({
        session,
        serialNumber: gate.serialNumber,
        macAddress: gate.macAddress,
        certificate,
        target,
        knownState,
        ...(this.#timeZone ? { timeZone: this.#timeZone } : {}),
        signal,
        onState: (live) => {
          if (signal.aborted) return;
          this.#verified.set(this.#key(gate), { at: Date.now(), live, liveAt: Date.now() });
          onState(live);
        },
        onStageEnd: (stage) => timer.end(stage),
        onActivationResponse: (reply) => this.onActivationResponse?.(reply),
        beforeActivation: async () => {
          const current = await readSession(this.directory);
          if (
            current.token !== session.token ||
            current.mobileNumber !== session.mobileNumber ||
            current.region !== session.region
          )
            throw new CentsysError('authentication');
          signal.throwIfAborted();
        },
      });
      // Accepting a trigger proves the gate is online; only telemetry renews `live`.
      const last = this.#verified.get(this.#key(gate));
      if (result.activated && last) last.at = Date.now();
      return result;
    } catch (error) {
      this.#verified.delete(this.#key(gate));
      throw error;
    } finally {
      cloud.abort();
      this.#command = false;
      this.#onTiming?.({ serialNumber: gate.serialNumber, target, steps: timer.steps });
    }
  }
}
