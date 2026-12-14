import type { Target } from '../cloud/mqtt-codec.js';

/** Durations only; safe to log once the serial number is replaced by the gate's position. */
export interface CommandTiming {
  serialNumber: string;
  target: Target;
  steps: readonly { step: string; ms: number }[];
}

/** Records how long each consecutive step of one command took. */
export class StepTimer {
  readonly steps: { step: string; ms: number }[] = [];
  #at = performance.now();
  end(step: string) {
    const now = performance.now();
    this.steps.push({ step, ms: now - this.#at });
    this.#at = now;
  }
}

export function formatTiming({ target, steps }: CommandTiming): string {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
  const total = (list: typeof steps) => seconds(list.reduce((sum, { ms }) => sum + ms, 0));
  // The trigger packet is published on entering `ack`, so everything before it is the delay.
  const sent = steps.findIndex(({ step }) => step === 'ack');
  return `${target} timing: ${
    sent < 0
      ? `trigger not sent, ended after ${total(steps)}`
      : `trigger sent after ${total(steps.slice(0, sent))}`
  } (${steps.map(({ step, ms }) => `${step}=${seconds(ms)}`).join(', ')}).`;
}
