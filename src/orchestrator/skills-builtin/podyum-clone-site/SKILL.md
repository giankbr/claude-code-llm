---
name: podyum-clone-site
description: Use when asked to clone, copy, recreate, imitate or take inspiration from an existing website or page, or to research how a site looks and works before building one.
---

# Recreate a website from a reference

Work from what the site really renders, not from memory or from its raw HTML alone.

## 1. Study the reference

Use the browser tool (a Playwright browser MCP: `browser_navigate`, `browser_snapshot`, `browser_take_screenshot`, `browser_evaluate`, `browser_resize`).

1. Open the URL. Take full-page screenshots at 1440px and at 390px wide.
2. Take an accessibility snapshot to get the section order, headings, nav items and buttons.
3. Pull the design tokens with `browser_evaluate`, for example:
   ```js
   () => {
     const pick = (el) => { const c = getComputedStyle(el); return { tag: el.tagName, font: c.fontFamily, size: c.fontSize, weight: c.fontWeight, line: c.lineHeight, color: c.color, bg: c.backgroundColor, radius: c.borderRadius, pad: c.padding, gap: c.gap, maxW: c.maxWidth, shadow: c.boxShadow }; };
     const els = [...document.querySelectorAll("body, header, nav, h1, h2, h3, p, a, button, section, footer, [class*=card]")].slice(0, 80);
     return { vars: [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } }).filter((r) => r.selectorText === ":root").map((r) => r.cssText).join("\n").slice(0, 4000), els: els.map(pick) };
   }
   ```
4. Note interactions: hover states, sticky header, menus, sliders, scroll animations, what changes at the phone width.
5. Write a short spec before coding: sections in order, layout of each (grid, columns, widths), type scale, colour palette, spacing scale, radius, shadows, breakpoints, interactions.

## 2. Build

- Use the stack the user asked for or the one already in the project. Default to plain HTML and CSS, or the project's framework.
- Put the tokens from step 1 into CSS variables first, then build the sections in order.
- Match structure, layout, spacing, type scale and behaviour closely.
- Do not copy the brand: replace logos, product photos, illustrations, written copy and the name with the user's own or with neutral placeholders, unless the user owns the site. Do not hotlink their images, fonts or scripts. Use free fonts that look close when theirs are licensed.

## 3. Compare and fix

1. Serve the result locally and screenshot it at the same widths.
2. Put the two screenshots side by side and list the differences: section by section, then spacing, sizes, colours, alignment.
3. Fix the biggest differences first. Repeat until a section-by-section pass finds nothing worth fixing, at most four rounds.
4. Check the phone width and the console for errors.

## 4. Report

Say what was matched, what was left different on purpose (brand, assets, copy), the local URL, and the screenshots of both sites.

If the browser tool is missing, say so and ask the user to turn on Settings, MCP servers, Browser for agents. Never log in, pass a paywall or a bot check on the reference site.
