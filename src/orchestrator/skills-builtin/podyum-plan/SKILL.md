---
name: podyum-plan
description: Use for changes that touch several files or steps, before editing code: write a short plan with files, steps and acceptance criteria.
---

# Plan before a multi-step change

Read the relevant code first. Then write a plan the user can check in a minute:

- Goal: one or two sentences on the outcome.
- Approach: the chosen design and why, plus any alternative you rejected.
- Files: each file to create or change and what changes in it.
- Steps: small ordered steps, each ending in something that can be checked (a test, a command, a visible result).
- Acceptance criteria: concrete, testable statements of done.
- Risks and open questions.

Keep it short. Prefer the smallest change that meets the goal; leave out speculative extras.

When the user approves, follow the plan step by step, run the checks after each step, and say when reality forces a change to the plan.
