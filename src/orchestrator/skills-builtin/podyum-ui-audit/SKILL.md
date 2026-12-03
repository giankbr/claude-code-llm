---
name: podyum-ui-audit
description: Use when asked to review or polish a web UI for accessibility, usability or visual quality; reports findings as file:line.
---

# UI audit

Review the UI code (and screenshots if available) against these checks. Report findings as `file:line: problem, fix`, grouped by severity.

Accessibility
- Every interactive element is a real button, link or input, reachable by keyboard, with a visible focus style.
- Icon-only buttons have an accessible name. Images have alt text, or empty alt when decorative.
- Form fields have labels; errors are tied to their field and say how to fix the problem.
- Text contrast meets WCAG AA. Colour is never the only signal.
- Motion respects prefers-reduced-motion. Nothing traps focus except open dialogs, which return focus on close.

Layout and states
- Works from 320px wide to large screens; no horizontal scroll, touch targets at least 40px.
- Long text, empty lists, loading, errors and slow networks all have a designed state.
- Spacing and type follow one scale; alignment is consistent.

Interaction
- Actions say what they do; destructive ones confirm or can be undone.
- Feedback within 100 ms for clicks; pending buttons cannot be pressed twice.
- URLs reflect navigable state where users expect to share or go back.

Only report what you can point to in the code. If the project has a design system or DESIGN.md, check against it first.
