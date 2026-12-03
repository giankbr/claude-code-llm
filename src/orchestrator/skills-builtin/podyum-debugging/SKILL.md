---
name: podyum-debugging
description: Use when a bug, failing test, crash or unexpected behaviour shows up, before proposing a fix: find the root cause first.
---

# Root cause first

Do not change code to make a symptom go away until you can explain why it happens.

1. Reproduce. Get a command or steps that show the failure every time. Read the full error and stack trace.
2. Look at what changed recently: git diff, git log, new dependencies, config, environment.
3. Trace the bad value or state backwards to where it first goes wrong. Add temporary logging at component boundaries if needed.
4. Find a similar piece of code that works and list the differences.
5. State one hypothesis: "X happens because Y". Test it with the smallest possible change or experiment. One variable at a time.
6. Fix the cause, not the symptom. Add a test that failed before the fix when the project has tests.
7. Verify: the reproduction now passes and nothing else broke. Remove temporary logging.

If three fixes in a row fail, stop patching. The design or your model of the system is likely wrong: re-read the code path and say what you learned.

Avoid: guessing several changes at once, catching and hiding errors, retrying or sleeping to mask timing bugs, and "fixed" without re-running the reproduction.
