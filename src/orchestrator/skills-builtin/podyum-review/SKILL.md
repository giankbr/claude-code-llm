---
name: podyum-review
description: Use when asked to review a diff, branch or pull request, and when answering review feedback on your own changes.
---

# Code review

Reviewing:
1. Read the diff (git diff against the base) and enough surrounding code to understand it. Know the intent: the task, plan or PR description.
2. Look for problems that matter: wrong behaviour, missed edge cases, broken error handling, security issues, data loss, races, breaking API or schema changes, missing tests for changed behaviour.
3. Skip taste. Style, naming and formatting are out of scope unless they hide a bug or break the project's stated rules.
4. Report each finding as: severity (high, medium, low), file and line, what goes wrong and in which situation, and a suggested fix. Most severe first.
5. If nothing is wrong, say "No issues found." Do not invent findings.

Receiving feedback:
1. Read every item before changing anything. Restate unclear items as questions instead of guessing.
2. Check each claim against the code. Reviewers can be wrong; push back with evidence when they are.
3. Fix high severity first, one item at a time, and re-run the checks after each.
4. Report what you changed per item, and which items you did not change and why.
