import type { ProjectInfo } from '@zest/workspace';
import type { AcceptanceCriteria, AcceptanceResult } from './acceptance.js';
import { DESIGN_PRINCIPLES } from './guidance.js';
import type { TokenReport } from './tokens.js';

export interface BriefContext {
  /** The user's request, verbatim. */
  requirement: string;
  project?: ProjectInfo;
  tokens?: TokenReport;
  /** ZEST.md: the project's own design instructions. */
  instructions?: string;
  criteria: AcceptanceCriteria;
  /** The generator's prompt limit (for example 32 000 characters for Juice-1). */
  maxChars: number;
}

const TOKEN_LINES = 60;

function tokenSummary(tokens: TokenReport): string {
  const lines = tokens.tokens.slice(0, TOKEN_LINES).map((t) => `${t.name}: ${t.value} (${t.category})`);
  const more = tokens.tokens.length > TOKEN_LINES ? `\n…and ${tokens.tokens.length - TOKEN_LINES} more.` : '';
  return lines.join('\n') + more;
}

function projectSummary(p: ProjectInfo): string {
  const parts = [
    p.name ? `Project: ${p.name}` : undefined,
    p.frameworks.length ? `Frameworks: ${p.frameworks.join(', ')}` : undefined,
    p.styling.length ? `Styling: ${p.styling.join(', ')}` : undefined,
    p.uiLibraries.length ? `UI libraries: ${p.uiLibraries.join(', ')}` : undefined,
  ].filter(Boolean);
  return parts.join('\n');
}

/** Cuts text to `max` characters at a line break where possible. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf('\n', max - 20);
  return `${text.slice(0, cut > max / 2 ? cut : max - 20)}\n[…cut]`;
}

/**
 * The first brief for a design generator: the request, the project's design
 * context, and the principles. The request is kept whole; context is cut first
 * when the brief would exceed the generator's limit.
 */
export function composeBrief(ctx: BriefContext): string {
  const request = ctx.requirement.trim();
  const sections: Array<[string, string]> = [];
  if (ctx.criteria.requirements.length) sections.push(['Requirements that must hold', ctx.criteria.requirements.map((r) => `- ${r}`).join('\n')]);
  if (ctx.instructions?.trim()) sections.push(["The project's design instructions (ZEST.md)", ctx.instructions.trim()]);
  if (ctx.tokens && ctx.tokens.tokens.length) sections.push(["The project's design tokens; use these values", tokenSummary(ctx.tokens)]);
  if (ctx.project) {
    const summary = projectSummary(ctx.project);
    if (summary) sections.push(['Project context', summary]);
  }
  sections.push(['Quality bar', DESIGN_PRINCIPLES]);
  sections.push([
    'Delivery',
    `Deliver one complete, responsive HTML page. It is checked at these viewports: ${ctx.criteria.viewports.join(', ')}. Use semantic HTML, alt text for every meaningful image, labels for every form field, and a lang attribute.`,
  ]);
  const head = request;
  let budget = ctx.maxChars - head.length - 4;
  const out = [head];
  for (const [title, body] of sections) {
    const block = `\n\n## ${title}\n${body}`;
    if (block.length <= budget) {
      out.push(block);
      budget -= block.length;
    } else if (budget > 400) {
      out.push(clip(block, budget));
      budget = 0;
    }
  }
  return out.join('').slice(0, ctx.maxChars);
}

export interface RefinementContext {
  /** The first brief, as sent. */
  originalBrief: string;
  acceptance: AcceptanceResult;
  /** Critique findings that are not blocking but worth fixing. */
  suggestions: string[];
  iteration: number;
  maxChars: number;
}

/**
 * The brief for a refinement round. The earlier page goes along as a
 * reference (its generation id, or its HTML for generators that take pages),
 * so the generator sees it; the brief lists exactly what to change and asks to
 * keep the rest.
 */
export function refinementBrief(ctx: RefinementContext): string {
  const issues: string[] = [];
  for (const f of ctx.acceptance.blocking) {
    issues.push(`- [${f.viewport}] ${f.kind}${f.selector ? ` at \`${f.selector}\`` : ''}: ${f.message}`);
  }
  for (const f of ctx.acceptance.critiqueBlocking) {
    issues.push(`- [${f.viewport ?? 'all viewports'}] ${f.area} at ${f.location}: ${f.issue} Change: ${f.suggestion}`);
  }
  for (const r of ctx.acceptance.unmetRequirements) issues.push(`- Requirement not met: ${r}`);
  const optional = ctx.suggestions.length ? `\n\nAlso consider, if it does not conflict with the above:\n${ctx.suggestions.map((s) => `- ${s}`).join('\n')}` : '';
  const head = `Revise the current page (refinement round ${ctx.iteration}). Keep its content, structure and visual direction; fix only these problems, which were measured or seen in screenshots of the rendered page:\n${issues.join('\n')}${optional}\n\nThe attached images are screenshots of the current page.`;
  const remaining = ctx.maxChars - head.length - 40;
  const original = remaining > 500 ? `\n\n## The original brief\n${clip(ctx.originalBrief, remaining)}` : '';
  return (head + original).slice(0, ctx.maxChars);
}
