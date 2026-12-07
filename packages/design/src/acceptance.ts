import type { Critique } from '@zest/vision';
import type { DiagnosticReport, Finding } from '@zest/renderer';

export type BlockingLevel = 'error' | 'warning' | 'none';

/** When a design is done. Measured checks and the user's explicit requirements, never a score. */
export interface AcceptanceCriteria {
  /** Viewport presets to render and check. */
  viewports: string[];
  /** Deterministic findings at or above this severity block acceptance. Default "error". */
  blockOn: BlockingLevel;
  /** Finding kinds that never block (e.g. "small-text" for a dense data view). */
  ignore: string[];
  /** The user's explicit requirements, judged by the vision model when one is configured. */
  requirements: string[];
  /** Critique findings of this severity block acceptance. Default "major". */
  critiqueBlockOn: 'major' | 'minor' | 'none';
}

export const DEFAULT_CRITERIA: AcceptanceCriteria = {
  viewports: ['desktop', 'mobile'],
  blockOn: 'error',
  ignore: [],
  requirements: [],
  critiqueBlockOn: 'major',
};

export interface AcceptanceResult {
  passed: boolean;
  /** Findings that block, per viewport. */
  blocking: Array<Finding & { viewport: string }>;
  /** Critique findings that block. */
  critiqueBlocking: Critique['findings'];
  /** Requirements the critique judged not met. */
  unmetRequirements: string[];
  /** Requirements no model could judge (no vision model, or "unclear"). */
  unverifiedRequirements: string[];
  reasons: string[];
}

const RANK = { error: 0, warning: 1, info: 2 } as const;

export function isBlocking(finding: Finding, criteria: AcceptanceCriteria): boolean {
  if (criteria.blockOn === 'none' || criteria.ignore.includes(finding.kind)) return false;
  return RANK[finding.severity] <= RANK[criteria.blockOn];
}

/**
 * Decides acceptance from measurements and, when available, the vision
 * model's critique. Requirements that nothing could judge do not block, but
 * they are reported as unverified rather than as met.
 */
export function evaluateAcceptance(reports: readonly DiagnosticReport[], critique: Critique | undefined, criteria: AcceptanceCriteria): AcceptanceResult {
  const blocking = reports.flatMap((r) => r.findings.filter((f) => isBlocking(f, criteria)).map((f) => ({ ...f, viewport: r.viewport.name })));
  const critiqueRank = { major: 0, minor: 1, suggestion: 2 } as const;
  const critiqueBlocking =
    critique && criteria.critiqueBlockOn !== 'none' ? critique.findings.filter((f) => critiqueRank[f.severity] <= critiqueRank[criteria.critiqueBlockOn as 'major' | 'minor']) : [];
  const unmetRequirements: string[] = [];
  const unverifiedRequirements: string[] = [];
  for (const requirement of criteria.requirements) {
    const verdict = critique?.requirements.find((r) => r.requirement.trim().toLowerCase() === requirement.trim().toLowerCase())?.verdict;
    if (verdict === 'not_met') unmetRequirements.push(requirement);
    else if (verdict !== 'met') unverifiedRequirements.push(requirement);
  }
  const reasons: string[] = [];
  if (blocking.length) reasons.push(`${blocking.length} blocking finding(s) from the automated checks`);
  if (critiqueBlocking.length) reasons.push(`${critiqueBlocking.length} ${criteria.critiqueBlockOn} issue(s) from the visual critique`);
  if (unmetRequirements.length) reasons.push(`${unmetRequirements.length} requirement(s) not met`);
  return {
    passed: blocking.length === 0 && critiqueBlocking.length === 0 && unmetRequirements.length === 0,
    blocking,
    critiqueBlocking,
    unmetRequirements,
    unverifiedRequirements,
    reasons,
  };
}
