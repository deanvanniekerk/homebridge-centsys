import { readFile } from 'node:fs/promises';
import type { ConnectionOptions } from 'node:tls';
import type { IClientOptions, MqttClient } from 'mqtt';
import mqtt from 'mqtt';
import type { Session } from '../auth/storage.js';
import { gateIdentity } from '../configuration.js';
import { CentsysError } from '../errors.js';
import { datacentres } from './datacentre.js';
import type { ActivationResponse, LiveState, Target } from './mqtt-codec.js';
import {
  challengeFrom,
  decodeActivationResponse,
  decodeGateTelemetry,
  identityPacket,
  isResponse,
  needsTrigger,
  timePacket,
  triggerPacket,
} from './mqtt-codec.js';
import { controllerTimeZone } from './time-zone.js';

type ConnectOptions = IClientOptions & Pick<ConnectionOptions, 'pfx' | 'passphrase'>;
type Stage =
  | 'connect'
  | 'subscribe'
  | 'gate-reply'
  | 'identity'
  | 'telemetry'
  | 'time'
  | 'activating'
  | 'ack';
export interface KnownState {
  live: LiveState;
  /** When the obstruction and lockout reading becomes too old to support a trigger. */
  expiresAt: number;
}
interface Options {
  /** Test seam only; not configurable through Homebridge. */
  connect?: (options: ConnectOptions) => MqttClient;
  timeoutMs?: number;
  session: Session;
  serialNumber: string;
  macAddress: string;
  certificate: { pfx: Buffer; password: string };
  target?: Target;
  /** IANA zone for controller time sync; defaults from the host, then the datacentre. */
  timeZone?: string;
  signal?: AbortSignal;
  /** Recheck local session/configuration immediately before a physical command. */
  beforeActivation?: () => Promise<void>;
  onState?: (state: LiveState) => void;
  /**
   * The gate's state from another source, so a command need not wait about 12 seconds for
   * the first broadcast. Used only when it calls for a trigger; telemetry decides otherwise.
   */
  knownState?: Promise<KnownState | undefined>;
  /** Called as each stage ends, including the one a session finishes or fails in. */
  onStageEnd?: (stage: Stage) => void;
  /** Numeric protocol diagnostics only; never raw packets or device/account identifiers. */
  onActivationResponse?: (response: ActivationResponse & { attempt: number }) => void;
}
export interface MqttResult {
  /** Live telemetry, or the known state when a command triggered before any arrived. */
  live: LiveState;
  activated: boolean;
}

/** One bounded session. Only explicit configuration mismatch permits one corrected-version retry. */
export async function gateSession(options: Options): Promise<MqttResult> {
  if (options.target !== undefined && options.target !== 'open' && options.target !== 'closed')
    throw new CentsysError('configuration');
  if (
    options.timeoutMs !== undefined &&
    (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 5 || options.timeoutMs > 30000)
  )
    throw new CentsysError('configuration');
  const datacentre = datacentres[options.session.region];
  if (!datacentre) throw new CentsysError('configuration');
  const serial = gateIdentity(options.serialNumber);
  const identity = identityPacket(options.session.mobileNumber, options.macAddress);
  const ca = await readFile(new URL('../../resources/centsys-ca.crt', import.meta.url));
  const clientId = `mcr:${options.session.mobileNumber}`;
  const topic = (suffix: string) => `${serial}/${suffix}`;
  const props = (suffix: string) => ({
    responseTopic: topic(suffix),
    userProperties: { ClientId: clientId },
  });
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let client: MqttClient | undefined;
    let done = false,
      awaitingOutcome = false,
      activated = false,
      ready = false,
      operatorConnected = false;
    let attempts = 0;
    let configVersion = 0;
    let challenge: Buffer | undefined;
    let live: LiveState | undefined;
    let known: KnownState | undefined;
    let liveAt = 0;
    let stage: Stage = 'connect';
    const enter = (next: Stage) => {
      options.onStageEnd?.(stage);
      stage = next;
    };
    const finish = (error?: CentsysError) => {
      if (done) return;
      error = error?.withContext({ operation: 'mqtt', stage });
      done = true;
      options.onStageEnd?.(stage);
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', aborted);
      const settle = () => {
        if (error)
          reject(
            awaitingOutcome && error.code !== 'command-rejected'
              ? new CentsysError('command-uncertain', error.diagnostic)
              : error,
          );
        else if (live) resolve({ live, activated });
        else
          reject(
            new CentsysError('protocol', {
              operation: 'mqtt',
              stage,
              reason: 'missing-telemetry',
            }),
          );
      };
      if (client?.connected && operatorConnected) {
        // Do not hand the shared account client ID to another session before teardown.
        const closingClient = client;
        const cleanup = setTimeout(() => {
          closingClient.end(true);
          settle();
        }, 250);
        closingClient.publish(
          topic('disconnect'),
          Buffer.alloc(0),
          { qos: 0, retain: false, properties: props('disconnect') },
          () =>
            closingClient.end(true, {}, () => {
              clearTimeout(cleanup);
              settle();
            }),
        );
      } else {
        client?.end(true);
        settle();
      }
    };
    const aborted = () => finish(new CentsysError('cancelled'));
    const timer = setTimeout(
      () =>
        // At this stage the broker has accepted us; only the gate's own reply is missing.
        finish(new CentsysError(stage === 'gate-reply' ? 'gate-unresponsive' : 'timeout')),
      options.timeoutMs ?? 25_000,
    );
    options.signal?.addEventListener('abort', aborted, { once: true });
    const publish = (suffix: string, payload: Buffer, response: string, qos: 0 | 2 = 0) => {
      if (done) return;
      client!.publish(
        topic(suffix),
        payload,
        { qos, retain: false, properties: props(response) },
        (error) => {
          if (error) finish(new CentsysError('transport'));
        },
      );
    };
    const knownStateTriggers = () => {
      if (!known || Date.now() > known.expiresAt || options.target === undefined) return false;
      try {
        return needsTrigger(options.target, known.live);
      } catch {
        return false;
      }
    };
    const proceed = () => {
      if (done || !ready || !challenge || stage !== 'telemetry') return;
      if (!live && known && knownStateTriggers()) {
        live = known.live;
        liveAt = Date.now();
      }
      if (!live) return;
      try {
        if (options.target === undefined || !needsTrigger(options.target, live)) {
          finish();
          return;
        }
        enter('time');
        publish(
          'userRemoteTrigger',
          timePacket(
            options.macAddress,
            controllerTimeZone(options.session.region, options.timeZone),
          ),
          'userRemoteTriggerResponse',
        );
      } catch (error) {
        finish(error instanceof CentsysError ? error : new CentsysError('protocol'));
      }
    };
    const activate = async () => {
      if (done || stage !== 'time' || !challenge || !live || options.target === undefined) return;
      enter('activating');
      try {
        await options.beforeActivation?.();
        if (done) return;
        if (Date.now() - liveAt > 5000) throw new CentsysError('state-unavailable');
        if (!needsTrigger(options.target, live)) {
          finish();
          return;
        }
        const packet = triggerPacket(options.macAddress, challenge, configVersion);
        enter('ack');
        attempts++;
        awaitingOutcome = true;
        publish('userRemoteTrigger', packet, 'userRemoteTriggerResponse');
      } catch (error) {
        finish(error instanceof CentsysError ? error : new CentsysError('protocol'));
      }
    };
    options.knownState?.then(
      (state) => {
        known = state;
        proceed();
      },
      () => {}, // Telemetry still decides.
    );
    try {
      const connectionOptions: ConnectOptions = {
        protocol: 'mqtts',
        host: datacentre.mqttHost,
        port: 8880,
        servername: 'CentsysQA',
        ca,
        pfx: options.certificate.pfx,
        passphrase: options.certificate.password,
        rejectUnauthorized: true,
        protocolVersion: 5,
        clientId,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 10_000,
        keepalive: 15,
      };
      client = (options.connect ?? mqtt.connect)(connectionOptions);
      client.on('error', () => finish(new CentsysError('transport')));
      client.on('close', () => {
        if (!done) finish(new CentsysError('transport'));
      });
      client.on('disconnect', () => finish(new CentsysError('transport')));
      client.on('connect', () => {
        if (done) return;
        enter('subscribe');
        client!.subscribe(
          [
            topic('connectionRequestResponse'),
            topic('userRemoteTriggerResponse'),
            topic('deviceOverview'),
          ],
          { qos: 0 },
          (error, granted) => {
            if (error || !granted || granted.some((g) => g.qos > 2)) {
              finish(
                new CentsysError('protocol', {
                  reason: 'subscription-rejected',
                }),
              );
              return;
            }
            enter('gate-reply');
            publish('connectionRequest', Buffer.alloc(0), 'connectionRequestResponse', 2);
          },
        );
      });
      client.on('message', (name, payload, packet) => {
        if (done || packet.retain) return;
        try {
          if (name === topic('connectionRequestResponse') && stage === 'gate-reply') {
            if (payload.length !== 1)
              throw new CentsysError('protocol', {
                reason: 'packet-length',
                bytes: payload.length,
              });
            operatorConnected = true;
            enter('identity');
            publish('userRemoteTrigger', identity, 'userRemoteTriggerResponse');
          } else if (name === topic('userRemoteTriggerResponse')) {
            if (stage === 'identity') {
              challenge = challengeFrom(payload, options.macAddress);
              ready = true;
              enter('telemetry');
              proceed();
            } else if (stage === 'time' && isResponse(payload, 6)) void activate();
            else if (stage === 'ack') {
              const response = decodeActivationResponse(payload, options.macAddress);
              awaitingOutcome = false;
              activated = response.code === 1;
              options.onActivationResponse?.({
                ...response,
                attempt: attempts,
              });
              if (
                response.code === 7 &&
                attempts === 1 &&
                response.configVersion !== configVersion
              ) {
                // The controller explicitly rejected this version. Match the pinned
                // reference's single negotiation, with all pre-command checks repeated.
                configVersion = response.configVersion;
                enter('time');
                void activate();
              } else finish(activated ? undefined : new CentsysError('command-rejected'));
            }
          } else if (name === topic('deviceOverview') && ready) {
            live = decodeGateTelemetry(payload);
            liveAt = Date.now();
            options.onState?.(live);
            proceed();
          }
        } catch (error) {
          finish(error instanceof CentsysError ? error : new CentsysError('protocol'));
        }
      });
    } catch {
      finish(new CentsysError('transport'));
    }
  });
}
