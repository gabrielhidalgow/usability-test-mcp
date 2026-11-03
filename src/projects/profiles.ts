import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { deviceLimitation, discoveryIdSchema, focusSchema, focusStartUrl, PROTOTYPE_ID, personaSchema, resolveDevice, sessionBaseSchema, sessionInputSchema, roundInputSchema, isHttpUrlWithoutCredentials, type Device } from '../config/schema.js';
import { EvidenceRecorder } from '../evidence/recorder.js';

const answer = z.string().trim().min(1).max(2000);
export const projectIdSchema = z.string().regex(/^project-[0-9a-f-]{36}$/);
export const intakeSchema = z.strictObject({ purpose: answer, audience: answer, priority: answer, success: answer, boundaries: answer, focus: answer.optional() });
export const questions = {
  purpose: 'What does the product help people do?',
  audience: 'Who are its main users, what knowledge and information needs differ, and which details come from research versus assumptions?',
  priority: 'Which user outcome or journey matters most for this test?',
  success: 'What visible evidence would show that the user succeeded?',
  boundaries: 'What is safe to test, and what must be avoided? Do not include passwords or secrets.',
  focus: 'Which feature, page or flow should this test focus on? Leave blank to test from the home page.',
};
export const planSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  target: z.string().min(1).max(4000),
  platform: z.enum(['web', 'native', 'prototype']).optional(),
  native: sessionBaseSchema.shape.native,
  discoveryId: discoveryIdSchema.optional(),
  answers: intakeSchema,
  personas: z.array(personaSchema).min(1).max(5),
  focusAreas: z.array(focusSchema.required({ id: true })).max(8).optional(),
  journeys: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9-]{1,60}$/),
    focusAreaId: z.string().regex(/^[a-z0-9-]{1,60}$/).optional(),
    personaIds: z.array(z.string().regex(/^[a-z0-9-]{1,60}$/)).min(1).max(5).optional(),
    scenario: answer, goal: answer,
    successCriteria: z.array(answer).min(1).max(10),
  })).min(1).max(5),
}).refine(p => p.platform === 'native' ? /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/.test(p.target) && Boolean(p.native) : p.platform === 'prototype' ? PROTOTYPE_ID.test(p.target) && !p.native : isHttpUrlWithoutCredentials(p.target) && !p.native, 'Supply a web URL, a native app ID with prepared-device configuration, or an imported prototype ID').refine(p => new Set(p.journeys.map(j => j.id)).size === p.journeys.length, 'Journey IDs must be unique').refine(p => {
  const ids = p.personas.map(persona => persona.id).filter(id => id !== undefined);
  return new Set(ids).size === ids.length && p.journeys.every(j => !j.personaIds ||
    new Set(j.personaIds).size === j.personaIds.length && j.personaIds.every(id => ids.includes(id)));
}, 'Persona IDs must be unique and journey personaIds must reference existing profiles without duplicates').refine(p => {
  const ids = (p.focusAreas ?? []).map(f => f.id);
  return new Set(ids).size === ids.length && p.journeys.every(j => !j.focusAreaId || ids.includes(j.focusAreaId));
}, 'Focus area IDs must be unique and each journey focusAreaId must reference a saved focus area').refine(
  p => (p.platform ?? 'web') === 'web' || (p.focusAreas ?? []).every(f => !f.startPath && !f.includePaths.length),
  'Native app and prototype focus areas can have a name and description only');
const profileSchema = z.strictObject({ id: projectIdSchema, createdAt: z.string(), approvedAt: z.string().nullable(), plan: planSchema });
export type ProjectProfile = z.infer<typeof profileSchema>;

// Plans are immutable: edits create a new draft ID requiring a new review.
export class ProjectProfiles {
  private recorder: EvidenceRecorder;
  constructor(private root: string) { this.recorder = new EvidenceRecorder(root); }
  private path(id: string) { return join(this.root, 'projects', `${projectIdSchema.parse(id)}.json`); }
  async save(raw: unknown): Promise<ProjectProfile> {
    const profile: ProjectProfile = { id: `project-${randomUUID()}`, createdAt: new Date().toISOString(), approvedAt: null, plan: planSchema.parse(raw) };
    await mkdir(join(this.root, 'projects'), { recursive: true, mode: 0o700 });
    await this.recorder.json(this.path(profile.id), profile);
    return this.get(profile.id);
  }
  async get(id: string): Promise<ProjectProfile> { return profileSchema.parse(JSON.parse(await readFile(this.path(id), 'utf8'))); }
  async list() {
    let files: string[];
    try { files = await readdir(join(this.root, 'projects')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    return Promise.all(files.filter(f => f.endsWith('.json') && projectIdSchema.safeParse(f.slice(0, -5)).success).map(async f => {
      const p = await this.get(f.slice(0, -5));
      return { id: p.id, name: p.plan.name, target: p.plan.target, approvedAt: p.approvedAt };
    }));
  }
  async approve(id: string) {
    const profile = await this.get(id);
    profile.approvedAt ??= new Date().toISOString();
    await this.recorder.json(this.path(id), profile);
    return profile;
  }
}
export const projectRunOptionsSchema = sessionBaseSchema.pick({ handoff: true, contextCheck: true, rerun: true, presentation: true, timeoutMs: true, maxActions: true, accessibilityChecks: true, viewport: true, interactionMode: true }).partial().extend({ startingStateConfirmed: z.boolean().optional(), personaId: z.string().regex(/^[a-z0-9-]{1,60}$/).optional() });
/** designDevice is the device a prototype's frames were imported for. */
export function projectRun(profile: ProjectProfile, journeyId: string, participantCount: number, options: unknown = {}, designDevice?: Device) {
  const { startingStateConfirmed, personaId, ...settings } = projectRunOptionsSchema.parse(options);
  if (!profile.approvedAt) throw new Error('Review and approve this draft plan before running it.');
  const journey = profile.plan.journeys.find(j => j.id === journeyId);
  if (!journey) throw new Error('Choose a journey ID from the saved plan.');
  if (!Number.isInteger(participantCount) || participantCount < 1 || participantCount > profile.plan.personas.length) throw new Error('The plan needs one persona per requested participant.');
  // Owner priorities, evaluator criteria, and suggested routes never enter participant inputs.
  if (profile.plan.discoveryId && (settings.handoff?.discoveryId !== profile.plan.discoveryId || settings.handoff.context !== 'host-reported fresh')) throw new Error('Discovery-assisted plans require a fresh-context handoff matching the saved discovery ID.');
  if (profile.plan.platform === 'native' && (participantCount !== 1 || !(settings.handoff?.startingStateConfirmed || startingStateConfirmed))) throw new Error('Native plans require one participant and confirmation of the starting state in handoff.');
  const assigned = journey.personaIds
    ? journey.personaIds.map(id => profile.plan.personas.find(p => p.id === id)!)
    : profile.plan.personas.length === 1 ? profile.plan.personas : undefined;
  if (!assigned) throw new Error('This journey has no participant assignment. Save and approve a new draft with stable persona IDs and journey personaIds; no profile was chosen automatically.');
  if (participantCount > assigned.length) throw new Error('This journey needs one assigned persona per requested participant.');
  if (personaId && participantCount !== 1) throw new Error('personaId selects one profile; run it with one participant.');
  const chosen = personaId ? assigned.find(p => p.id === personaId) : undefined;
  if (personaId && !chosen) throw new Error('This journey does not assign that profile. Choose one of its personaIds.');
  const selected = chosen ? [chosen] : assigned.slice(0, participantCount);
  const platform = profile.plan.platform ?? 'web';
  const viewport = platform === 'prototype' ? designDevice ?? settings.viewport ?? 'desktop' : settings.viewport ?? 'desktop';
  const assignment = { journeyId, focusArea: journey.focusAreaId, participants: selected.map(p => {
    const { device, unavailable } = resolveDevice({ platform, viewport, persona: p });
    return { id: p.id, name: p.name, device, ...(unavailable ? { deviceWarning: deviceLimitation({ platform, persona: p }, device, unavailable) } : {}) };
  }) };
  // One focus area per journey. Participants start on its page but never see its boundary.
  const focus = journey.focusAreaId ? profile.plan.focusAreas?.find(f => f.id === journey.focusAreaId) : undefined;
  const task = { ...settings, viewport, ...(platform === 'native' ? { platform: 'native', native: profile.plan.native, testEnvironment: true, accessibilityChecks: false } : platform === 'prototype' ? { platform: 'prototype', accessibilityChecks: false, interactionMode: 'standard' } : {}),
    ...(focus ? { focus } : {}), target: platform === 'web' ? focusStartUrl(profile.plan.target, focus) : profile.plan.target, scenario: journey.scenario, goal: journey.goal };
  return participantCount === 1
    ? { kind: 'session' as const, assignment, input: sessionInputSchema.parse({ ...task, persona: selected[0] }) }
    : { kind: 'round' as const, assignment, input: roundInputSchema.parse({ ...task, participantCount, personas: selected }) };
}
