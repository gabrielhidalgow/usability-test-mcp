import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceLimitation, personaSchema, resolveDevice, roundInputSchema } from '../../src/config/schema.js';
import { mismatches } from '../../src/core/run-comparison.js';
import type { UsabilityReport } from '../../src/core/types.js';

test('web honours a profile device; designs and native keep the device they have', () => {
  const persona = { device: 'mobile' as const };
  assert.deepEqual(resolveDevice({ platform: 'web', viewport: 'desktop', persona }), { device: 'mobile' });
  assert.deepEqual(resolveDevice({ platform: 'web', viewport: 'mobile', persona: {} }), { device: 'mobile' });
  assert.deepEqual(resolveDevice({ platform: 'prototype', viewport: 'desktop', persona }), { device: 'desktop', unavailable: 'mobile' });
  assert.deepEqual(resolveDevice({ platform: 'prototype', viewport: 'mobile', persona }), { device: 'mobile' });
  assert.deepEqual(resolveDevice({ platform: 'prototype', viewport: 'mobile', persona: { device: 'desktop' } }), { device: 'mobile', unavailable: 'desktop' });
  assert.deepEqual(resolveDevice({ platform: 'native', viewport: 'desktop', persona: { device: 'desktop' } }), { device: 'mobile', unavailable: 'desktop' });
  assert.match(deviceLimitation({ platform: 'prototype', persona: { name: 'P3' } }, 'mobile', 'desktop'), /P3's desktop profile ran on phone because this design has no desktop frames/);
  assert.match(deviceLimitation({ platform: 'native', persona: { name: 'P1' } }, 'mobile', 'desktop'), /prepared test device/);
  assert(!personaSchema.safeParse({ context: 'Visitor', device: 'tablet' }).success);
});

test('phone participants are web-only, generated, and leave someone on desktop', () => {
  const round = { target: 'https://example.com/', scenario: 'First use', goal: 'Find a plan', participantCount: 3 };
  assert(roundInputSchema.safeParse({ ...round, phoneParticipants: 1 }).success);
  assert(!roundInputSchema.safeParse({ ...round, phoneParticipants: 3 }).success);
  assert(!roundInputSchema.safeParse({ ...round, phoneParticipants: 1, personas: [{ context: 'A' }, { context: 'B' }, { context: 'C' }] }).success);
  assert(!roundInputSchema.safeParse({ ...round, platform: 'prototype', target: 'prototype-00000000-0000-0000-0000-000000000000', accessibilityChecks: false, phoneParticipants: 1 }).success);
});

const report = (viewport: UsabilityReport['viewport'], devices: (string | undefined)[], platform: UsabilityReport['platform'] = 'web') => ({
  kind: 'round', platform, viewport, target: 'https://example.com/', scenario: 's', goal: 'g',
  sessions: devices.map((device, i) => ({ id: `s${i}`, device, persona: { id: `p${i}`, context: 'c' } })),
}) as unknown as UsabilityReport;

test('retests flag a changed device mix without breaking older saved reports', () => {
  const baseline = report('mixed', ['desktop', 'mobile']);
  assert.deepEqual(mismatches(baseline, report('mixed', ['desktop', 'mobile'])), []);
  assert.deepEqual(mismatches(baseline, report('mixed', ['mobile', 'desktop'])), ['different participant profiles']);
  assert.deepEqual(mismatches(baseline, report('desktop', ['desktop', 'desktop'])), ['viewport mixed vs desktop', 'different participant profiles']);
  // Reports saved before per-session devices existed.
  assert.deepEqual(mismatches(report('desktop', [undefined, undefined]), report('desktop', ['desktop', 'desktop'])), []);
  assert.deepEqual(mismatches(report(undefined, [undefined, undefined], 'prototype'), report(undefined, ['desktop', 'desktop'], 'prototype')), []);
});
