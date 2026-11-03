import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../../src/mcp/server.js';
import { startFixture } from '../fixtures/site.js';
import { makeDecision } from '../fixtures/provider.js';
import { renderPrototypeFixture } from '../fixtures/prototype.js';

const fresh = { mode: 'first-visit', isolation: 'host-reported fresh', exposure: [] };
const answers = { purpose: 'Product', audience: 'Two roles', priority: 'Read', success: 'Visible', boundaries: 'Read only' };

async function setup() {
  const fixture = await startFixture(); const root = await mkdtemp(join(tmpdir(), 'devices-'));
  const server = createServer({ artifactRoot: root, headless: true }); const client = new Client({ name: 'device-test-double', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair(); await server.connect(b); await client.connect(a);
  const call = async (name: string, args: Record<string, unknown>, error = false) => {
    const r = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(r.isError), error, JSON.stringify(r.content).slice(0, 400));
    const text = (r.content as { type: string; text: string }[]).find(c => c.type === 'text')!.text;
    try { return JSON.parse(text); } catch { return text; }
  };
  /** Finishes whichever participants are pending; a test double's decisions, not research. */
  const finish = async (start: { runId: string; requestId: string; phase: string }) => {
    let s = start;
    while (s.phase !== 'finished') {
      if (s.phase === 'awaiting_findings') { s = await call('usability_submit_findings', { runId: s.runId, requestId: s.requestId, findings: [] }); continue; }
      const decision = makeDecision({ type: 'finish', outcome: 'completed', reason: 'Done', visibleEvidence: 'Screen' }); decision.contextIsolation = 'host-reported fresh';
      s = await call('usability_advance_session', { runId: s.runId, requestId: s.requestId, decision });
    }
    return s.runId;
  };
  const widths = (report: { journeys: { steps: { before: { viewport: { width: number } } }[] }[] }) => report.journeys.map(j => j.steps[0]!.before.viewport.width);
  const close = async () => { await client.close(); await server.close(); await fixture.close(); await rm(root, { recursive: true, force: true }); };
  return { fixture, root, call, finish, widths, close };
}

test('a mixed round opens each participant on its own device and reports it honestly', async () => {
  const { fixture, call, finish, widths, close } = await setup();
  try {
    await call('usability_quick_test', { target: fixture.url, goal: 'Read the heading', contextCheck: fresh, device: 'mixed' }, true);
    const runId = await finish(await call('usability_quick_test', { target: fixture.url, goal: 'Read the heading', contextCheck: fresh, device: 'mixed', participantCount: 3 }));
    const report = await call('usability_get_report', { id: runId });
    assert.equal(report.viewport, 'mixed');
    assert.deepEqual(report.sessions.map((s: { device: string }) => s.device), ['desktop', 'desktop', 'mobile']);
    const [desktop, , phone] = widths(report); assert(phone! < 500, `phone width ${phone}`); assert(desktop! >= 1000, `desktop width ${desktop}`);
    assert(report.limitations.some((l: string) => /different devices/.test(l)));
    const summary = await call('usability_get_report', { id: runId, format: 'markdown' });
    assert.match(summary, /desktop and mobile web/); assert.match(summary, /\(phone\)/);
    assert.match(await call('usability_get_report', { id: runId, format: 'details' }), /device: phone/);
  } finally { await close(); }
});

test('runner-style project runs reach every profile, combine across devices and refuse a different task', async () => {
  const { fixture, root, call, finish, widths, close } = await setup();
  try {
    const saved = await call('usability_save_project', { name: 'Two devices', target: fixture.url, answers,
      personas: [{ id: 'office', name: 'Office', context: 'Works at a desk' }, { id: 'site', name: 'Site', context: 'Works on site', device: 'mobile' }],
      journeys: [{ id: 'read', personaIds: ['office', 'site'], scenario: 'On a break', goal: 'Read the heading', successCriteria: ['Heading read'] }] });
    await call('usability_approve_project', { projectId: saved.profile.id, ownerApproved: true });
    const options = { contextCheck: fresh, accessibilityChecks: false };
    const run = async (personaId: string) => {
      const state = await call('usability_run_project', { projectId: saved.profile.id, journeyId: 'read', options: { ...options, personaId } });
      assert.equal(state.participant.persona.id, personaId);
      const id = await finish(state);
      await writeFile(join(root, 'sessions', id, 'participant-run.json'), JSON.stringify({ isolation: 'headless-process', host: 'claude', method: 'test', canary: { terms: [], passed: true }, startedAt: '', finishedAt: '', firstDecisionContext: 'host-reported fresh', completed: true }));
      return id as string;
    };
    await call('usability_run_project', { projectId: saved.profile.id, journeyId: 'read', participantCount: 2, options: { ...options, personaId: 'site' } }, true);
    const preview = await call('usability_preview_project_run', { projectId: saved.profile.id, journeyId: 'read', participantCount: 2, options });
    assert.deepEqual(preview.assignment.participants.map((p: { device: string }) => p.device), ['desktop', 'mobile']);
    const ids = [await run('office'), await run('site')];
    const combined = await call('usability_combine_sessions', { sessionIds: ids });
    const report = await call('usability_get_report', { id: combined.roundId });
    assert.equal(report.viewport, 'mixed'); const [desktop, phone] = widths(report); assert(phone! < desktop!);
    const other = await finish(await call('usability_quick_test', { target: fixture.url, goal: 'Something else entirely', contextCheck: fresh }));
    await writeFile(join(root, 'sessions', other, 'participant-run.json'), JSON.stringify({ isolation: 'headless-process', host: 'claude', method: 'test', canary: { terms: [], passed: true }, startedAt: '', finishedAt: '', firstDecisionContext: 'host-reported fresh', completed: true }));
    await call('usability_combine_sessions', { sessionIds: [ids[0], other] }, true);
  } finally { await close(); }
});

test('a phone profile on a desktop-only design runs on the desktop frames and says so', async () => {
  const { manifest } = await renderPrototypeFixture();
  const { call, finish, close } = await setup();
  try {
    const imported = await call('usability_import_prototype', manifest);
    const prototypeId = imported.prototype.prototypeId;
    const saved = await call('usability_save_project', { name: 'Desktop design', platform: 'prototype', target: prototypeId, answers,
      personas: [{ id: 'desk', name: 'Desk', context: 'At a desk' }, { id: 'phone', name: 'Phone', context: 'On the go', device: 'mobile' }],
      journeys: [{ id: 'start', personaIds: ['desk', 'phone'], scenario: 'First use', goal: 'Start using the product', successCriteria: ['Reached a plan'] }] });
    await call('usability_approve_project', { projectId: saved.profile.id, ownerApproved: true });
    const options = { contextCheck: fresh };
    const preview = await call('usability_preview_project_run', { projectId: saved.profile.id, journeyId: 'start', participantCount: 2, options });
    const phone = preview.assignment.participants[1];
    assert.equal(phone.device, 'desktop'); assert.match(phone.deviceWarning, /phone profile ran on desktop.*no mobile frames.*not tested/);
    assert.equal(preview.assignment.participants[0].deviceWarning, undefined);
    const state = await call('usability_run_project', { projectId: saved.profile.id, journeyId: 'start', options: { ...options, personaId: 'phone' } });
    assert.equal(state.participant.persona.device, undefined);
    const report = await call('usability_get_report', { id: await finish(state) });
    assert.equal(report.sessions[0].device, 'desktop'); assert.equal(report.sessions[0].requestedDevice, 'mobile');
    assert.notEqual(report.viewport, 'mixed');
    assert(report.limitations.some((l: string) => /phone behaviour was not tested/.test(l)));
    const round = await finish(await call('usability_run_project', { projectId: saved.profile.id, journeyId: 'start', participantCount: 2, options }));
    assert.notEqual((await call('usability_get_report', { id: round })).viewport, 'mixed');
  } finally { await close(); }
});
