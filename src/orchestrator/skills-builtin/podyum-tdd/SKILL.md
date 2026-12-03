---
name: podyum-tdd
description: Use when adding a feature or fixing a bug in code that already has tests: write the failing test first, then the code.
---

# Test first

1. Red. Write one small test for the next behaviour. Run it and watch it fail for the expected reason. A test that passes at once proves nothing; fix the test.
2. Green. Write the least code that makes it pass. Run the tests.
3. Refactor while green. Run the tests again.
4. Repeat for the next behaviour.

For a bug: first write a test that reproduces it and fails, then fix.

Good tests check behaviour through public interfaces, have one reason to fail, use real code over mocks where cheap, and read as a description of the feature.

Follow the project's existing test framework, file layout and naming. Run the narrowest test command while iterating, then the full relevant suite before finishing.

Skip test-first only for throwaway prototypes, generated code or pure configuration, and say so.
