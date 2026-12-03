---
name: podyum-verify
description: Use before saying work is done, fixed or passing, and before committing: run the checks that prove it and show their output.
---

# Verify before you claim

A claim about code needs fresh evidence from this turn. Earlier runs, "should work" and a sub-agent's report do not count.

1. Name the command that proves the claim: tests, typecheck, lint, build, or running the program and reproducing the original symptom.
2. Run it in full now.
3. Read the output and the exit code. Count failures.
4. Report what the output shows. If it fails, say so with the relevant lines, then fix or explain.

| Claim | Evidence needed |
|---|---|
| Tests pass | Test run with 0 failures |
| Types or lint clean | That tool's output with 0 errors |
| Builds | Build command exits 0 |
| Bug fixed | The original symptom no longer happens |
| Feature works | Every acceptance criterion checked one by one |

Stop and verify when you are about to write "done", "fixed", "works", "should pass", or to commit or open a pull request.

If no check exists or it cannot run here, say exactly what was not verified.
