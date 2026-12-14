import assert from 'node:assert/strict';
import { test } from '../test-compat.test-support.js';
import { formatTiming } from './command-timing.js';

const serialNumber = '00112233445566778899AABB';
test('timing separates the delay before the trigger from the reply, without identifiers', () => {
  const message = formatTiming({
    serialNumber,
    target: 'open',
    steps: [
      { step: 'connect', ms: 700 },
      { step: 'telemetry', ms: 12_000 },
      { step: 'ack', ms: 150 },
    ],
  });
  assert.equal(
    message,
    'open timing: trigger sent after 12.70s (connect=0.70s, telemetry=12.00s, ack=0.15s).',
  );
  assert.ok(!message.includes(serialNumber));
});
test('timing never claims a trigger that was not sent', () => {
  assert.equal(
    formatTiming({
      serialNumber,
      target: 'closed',
      steps: [
        { step: 'connect', ms: 500 },
        { step: 'telemetry', ms: 24_500 },
      ],
    }),
    'closed timing: trigger not sent, ended after 25.00s (connect=0.50s, telemetry=24.50s).',
  );
});
