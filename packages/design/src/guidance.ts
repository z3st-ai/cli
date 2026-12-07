/**
 * Design guidance shared by both modes: sent to the design generator in every
 * brief and to the orchestration model in its system prompt. It states principles, not a
 * house style: the right answer depends on the project and the brief.
 */
export const DESIGN_PRINCIPLES = `Design principles:
- Start from the content and the audience. Every section must earn its place; cut sections that repeat what another already says.
- Build a clear visual hierarchy: one primary action per view, a deliberate type scale, and spacing that groups related things and separates unrelated ones.
- Use a consistent spacing scale and a small set of type sizes and weights. Align to a grid; keep left edges consistent.
- Choose color with intent: a restrained palette, sufficient contrast (WCAG AA: 4.5:1 for body text, 3:1 for large text), color reinforcing meaning rather than decorating.
- Design every breakpoint: no horizontal scrolling, readable line lengths, touch targets of at least 24×24 px (44 px preferred) on small screens.
- Respect an existing design system: reuse its tokens, components and voice instead of inventing new ones.
- Make interaction states visible (hover, focus, active, disabled) and keep motion purposeful and brief; honor reduced-motion preferences.
- Write real, specific copy for the subject. Never leave placeholder text.

Avoid the patterns that make generated designs look generic:
- gradients without a purpose, especially purple-to-blue hero backgrounds;
- putting every block in a rounded card;
- heavy or stacked shadows;
- generic dashboard layouts that ignore the actual data;
- the same section pattern repeated down the page (three feature cards, then three more);
- decorative elements that carry no meaning (blobs, random icons, floating shapes);
- emoji as icons, and centered text for long passages.`;
