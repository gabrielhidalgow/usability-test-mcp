import { resolve } from 'node:path';
import { z } from 'zod';

export function isHttpUrlWithoutCredentials(value: string): boolean {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}
export const capabilitySchema = z.enum([
  'formSubmission', 'accountCreation', 'communication', 'publicPosting',
  'deletion', 'accountClosure', 'payment',
]);
export const deviceSchema = z.enum(['desktop', 'mobile']);
export type Device = z.infer<typeof deviceSchema>;
export const personaSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/).optional(),
  name: z.string().min(1).max(80).default('Participant'),
  context: z.string().min(1).max(2000),
  technicalConfidence: z.enum(['low', 'average', 'high']).default('average'),
  productKnowledge: z.enum(['none', 'some', 'experienced']).default('none'),
  basis: z.enum(['owner-research', 'assumption', 'unspecified']).optional(),
  informationNeeds: z.array(z.string().min(1).max(300)).max(10).optional(),
  constraints: z.array(z.string().max(300)).max(10).default([]),
  device: deviceSchema.optional(),
});
export const discoveryIdSchema = z.string().regex(/^discovery-[0-9a-f-]{36}$/);
export const handoffSchema = z.strictObject({ discoveryId: discoveryIdSchema, context: z.enum(['shared', 'host-reported fresh', 'unknown']), startingStateConfirmed: z.boolean().optional() });
export const contextCheckSchema = z.strictObject({
  mode: z.enum(['first-visit', 'informed-walkthrough']).default('first-visit'),
  isolation: z.enum(['shared', 'host-reported fresh', 'unknown']),
  exposure: z.array(z.enum(['source-code', 'discovery', 'prior-findings', 'prior-journeys'])).default([]),
});
export const rerunSchema = z.strictObject({
  priorRunId: z.string().regex(/^(session|round)-[0-9a-f-]{36}$/),
  reason: z.enum(['wrong-participant', 'policy-adjustment', 'context-contamination', 'interrupted', 'other']),
  changes: z.string().trim().min(1).max(1000),
});
// Same-origin path prefixes only: no scheme, host, query or fragment.
// Rejecting '//' and backslashes stops protocol-relative paths from escaping the product origin.
const focusPath = z.string().regex(/^\/(?!\/)[^?#\s\\]{0,199}$/, 'Use a same-origin path such as /checkout');
export const focusSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/).optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).optional(),
  startPath: focusPath.optional(),
  includePaths: z.array(focusPath).max(10).default([]),
  leaveLimit: z.number().int().min(1).max(10).default(3),
});
export type Focus = z.infer<typeof focusSchema>;
export function isInFocus(focus: Focus | undefined, location: string): boolean {
  if (!focus?.includePaths.length) return true;
  let path: string;
  try { path = new URL(location).pathname; } catch { return false; }
  return focus.includePaths.some(prefix => {
    // '/' means the home page only; an unfocused test already covers the whole site.
    if (prefix === '/') return path === '/' || path === '';
    const base = prefix.replace(/\/+$/, '');
    return path === base || path.startsWith(`${base}/`);
  });
}
/** Resolve a focus start page against the product URL; never leaves the product's origin. */
export function focusStartUrl(target: string, focus: Focus | undefined): string {
  if (!focus?.startPath) return target;
  const base = new URL(target);
  const start = new URL(focus.startPath, base);
  if (start.origin !== base.origin) throw new Error('Focus start page must stay on the product origin.');
  return start.href;
}
export const sessionBaseSchema = z.strictObject({
  target: z.string().min(1).max(4000),
  platform: z.enum(['web', 'native', 'prototype']).default('web'),
  native: z.strictObject({ deviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/), os: z.enum(['ios', 'android']), preparedTestDevice: z.literal(true) }).optional(),
  persona: personaSchema,
  scenario: z.string().min(1).max(4000),
  goal: z.string().min(1).max(2000),
  maxActions: z.number().int().min(1).max(100).default(30),
  timeoutMs: z.number().int().min(1000).max(600000).default(180000),
  presentation: z.enum(['visible', 'background']).optional(),
  handoff: handoffSchema.optional(),
  contextCheck: contextCheckSchema.optional(),
  rerun: rerunSchema.optional(),
  exercise: z.enum(['task', 'first-impression']).default('task'),
  focus: focusSchema.optional(),
  viewport: deviceSchema.default('desktop'),
  accessibilityChecks: z.boolean().default(true),
  interactionMode: z.enum(['standard', 'keyboard']).default('standard'),
  testEnvironment: z.boolean().default(false),
  allowedCapabilities: z.array(capabilitySchema).default([]),
});
export const PROTOTYPE_ID = /^prototype-[0-9a-f-]{36}$/;
function validTarget(x: z.infer<typeof sessionBaseSchema>): boolean {
  if (x.platform === 'web') return isHttpUrlWithoutCredentials(x.target) && !x.native;
  // Static designs have nothing to submit or scan; they only accept screen taps.
  if (x.platform === 'prototype') return PROTOTYPE_ID.test(x.target) && !x.native && x.allowedCapabilities.length === 0 && !x.accessibilityChecks && x.interactionMode === 'standard';
  return /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$/.test(x.target) && Boolean(x.native) && x.testEnvironment && x.allowedCapabilities.length === 0 && !x.accessibilityChecks && x.interactionMode === 'standard';
}
export const sessionInputSchema = sessionBaseSchema.refine(validTarget,
  'Web requires an HTTP(S) URL without credentials. Native requires an app ID, a prepared test device, testEnvironment=true, no capability overrides, no axe scans and standard interaction. Prototype requires an imported prototype ID, no axe scans, standard interaction and no capability overrides.').refine(
  x => x.platform === 'web' || (!x.focus?.startPath && !x.focus?.includePaths.length),
  'Native app and prototype focus areas can have a name and description only; page paths cannot be tracked there.').refine(
  x => x.testEnvironment || x.allowedCapabilities.length === 0,
  'Capability overrides require testEnvironment: true',
);
/**
 * The device a participant can actually use. Web can show either; a design only has the frames it was
 * imported with, and a native run uses its prepared test device. Frames are never scaled to fake another device.
 */
export function resolveDevice(input: { platform: 'web' | 'native' | 'prototype'; viewport: Device; persona: { device?: Device | undefined } }): { device: Device; unavailable?: Device } {
  if (input.platform === 'web') return { device: input.persona.device ?? input.viewport };
  const device = input.platform === 'native' ? 'mobile' : input.viewport;
  return input.persona.device && input.persona.device !== device ? { device, unavailable: input.persona.device } : { device };
}
export function deviceLimitation(input: { platform: 'web' | 'native' | 'prototype'; persona: { name: string } }, device: Device, unavailable: Device): string {
  const name = (d: Device) => d === 'mobile' ? 'phone' : 'desktop';
  const why = input.platform === 'native' ? 'native runs use the prepared test device' : `this design has no ${unavailable} frames`;
  return `${input.persona.name}'s ${name(unavailable)} profile ran on ${name(device)} because ${why}; ${name(unavailable)} behaviour was not tested.`;
}
export const roundInputSchema = sessionBaseSchema.omit({ persona: true }).extend({
  personas: z.array(personaSchema).min(1).max(5).optional(),
  participantCount: z.number().int().min(1).max(5).default(3),
  personaContext: z.string().min(1).max(2000).default('A first-time visitor pursuing the supplied goal'),
  phoneParticipants: z.number().int().min(0).max(4).default(0),
}).refine(x => x.phoneParticipants === 0 || (x.platform === 'web' && !x.personas && x.phoneParticipants < x.participantCount),
  'phoneParticipants needs a web round of generated profiles with at least one participant left on desktop; set device on each profile when supplying personas').refine(x => (x.platform === 'web' && !x.native && isHttpUrlWithoutCredentials(x.target)) || (x.platform === 'prototype' && PROTOTYPE_ID.test(x.target) && !x.accessibilityChecks && x.interactionMode === 'standard' && x.allowedCapabilities.length === 0), 'Rounds support web targets and imported prototypes (without axe scans)').refine(x => x.exercise === 'task', 'First-impression exercises are single sessions and are never pooled into rounds').refine(x => x.testEnvironment || x.allowedCapabilities.length === 0,
  'Capability overrides require testEnvironment: true')
  .refine(x => !x.personas || x.personas.length === x.participantCount,
    'personas length must equal participantCount');

const envSchema = z.object({
  USABILITY_ARTIFACT_DIR: z.string().min(1).default('.usability'),
  USABILITY_HEADLESS: z.enum(['true', 'false']).default('false'),
});
export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) throw new Error('Invalid Usability Test MCP environment configuration; check .env.example');
  const e = parsed.data;
  return {
    artifactRoot: resolve(e.USABILITY_ARTIFACT_DIR), headless: e.USABILITY_HEADLESS === 'true',
  };
}
export type AppConfig = ReturnType<typeof readConfig>;
export type SessionInput = z.infer<typeof sessionInputSchema>;
export type Persona = z.infer<typeof personaSchema>;
export type Capability = z.infer<typeof capabilitySchema>;
