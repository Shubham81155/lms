# Soft Depth UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Tinted, softly glowing backgrounds in both themes and short, consistent transitions.

**Architecture:** Colours stay in the tokens of `apps/web/src/app/globals.css`. One fixed `body::before` paints the glows behind every page, so page wrappers become transparent. Motion is a few CSS classes plus two small helpers in `src/lib/motion.ts`.

**Tech Stack:** Next.js 15, React 19, Tailwind 3, Vitest. No new dependencies.

**Spec:** docs/superpowers/specs/2026-12-26-soft-depth-ui-design.md

## Global Constraints

- Text 4.5:1 on every surface and on the strongest point of every glow, for any brand colour the app accepts.
- Reduced motion means none, including animations started from script.
- No menu, structure or wording changes. Certificates print as before.

## Review Focus

- An organisation with a near-black brand colour: text over the glow stays legible (Task 1 test).
- Reduced motion with scripted animations, which CSS cannot stop (Task 2 test).
- Browsers without view transitions or `Element.animate`: theme and pages still work (Task 2 test).
- A pop-up opened while the page is still entering: it must fill the window (page lift uses `top`, not `transform`).
- Printing a certificate: no glow on the paper (print rule on `body::before`).

### Task 1: Colours and background

**Files:** `src/app/globals.css`, `tailwind.config.ts`, `src/lib/branding.ts`, page wrappers; tests `test/contrast.test.ts`.
**Produces:** tokens `--glow-second`, `--glow-third`, `--shadow`, alphas `--glow-brand-alpha`, `--glow-second-alpha`, `--glow-third-alpha`.

- [x] Failing tests: all text tokens at 4.5:1 over each glow and over a black brand glow; `CANVAS` equals the canvas tokens.
- [x] New tokens; remove the `!important` light overrides, which forced a near-white page and white fields.
- [x] Remove the opaque background from page wrappers and the duplicate glows on the sign-in pages.
- [x] Violet-tinted shadows through the Tailwind shadow scale.

### Task 2: Motion

**Files:** create `src/lib/motion.ts`, `src/hooks/usePageEnter.ts`; modify `ThemeContext.tsx`, `AppShell.tsx`, all pop-ups, clickable cards; test `test/motion.test.tsx`.
**Produces:** `prefersReducedMotion(): boolean`, `crossFade(update: () => void): void`, `usePageEnter(ref: RefObject<HTMLElement | null>, screen?: string): void`, CSS classes `pop-overlay`, `lift`.

- [x] Failing tests for the helpers, including reduced motion and missing browser support.
- [x] Page enter 220 ms, pop-up 200 ms, theme cross-fade 260 ms, hover lift 2 px.

### Task 3: Verify

- [x] Contrast and unit tests, type check, lint, format, production build.
- [x] Each role's main screens in a browser: both themes, desktop and phone, measured contrast over the glows.
