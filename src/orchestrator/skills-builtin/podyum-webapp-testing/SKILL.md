---
name: podyum-webapp-testing
description: Use to check a local web app in a real browser: start it, click through the flow, read console errors and take screenshots.
---

# Test a web app in a browser

1. Find how the app starts (package.json scripts, README, Makefile). Start the dev server in the background and wait until its URL answers.
2. Use the browser tool you have. Prefer a browser MCP or Playwright already in the project. Otherwise use Playwright through the project's package manager, e.g. `npx playwright screenshot <url> shot.png`, or a short Playwright script in a temporary folder outside the repo.
3. Exercise the change the way a user would: load the page, follow the flow, submit forms, try an empty and an invalid input.
4. Collect evidence: screenshots at a phone width (390px) and a desktop width (1440px), browser console errors, failed network requests.
5. Look at the screenshots yourself. Check layout, overflow, contrast and that the change is actually visible.
6. Report what you tested, what passed, and each problem with the screenshot or error that shows it. Stop the dev server when done.

Never test against production or with real user accounts unless the user asks.
