---
name: drone-ui-design
description: Thin cross-repo design pointer for Gyoungwe/Drone. Use when editing packages/backend/src/nsh-host/mobile-gateway/mobile-web-styles*.ts, mobile Web views, or static WebView HTML/CSS in Drone so tokens, radii, 4px spacing, and M3 breakpoints stay aligned with the single source of truth at ../drone-nsh/DESIGN.md alongside modern-web-guidance.
---

# Drone UI Design (Cross-Repo Thin Index)

> **Single Source of Truth**: `Gyoungwe/drone-nsh/DESIGN.md` (`../drone-nsh/DESIGN.md` when checked out side-by-side).
> **Anti-Drift Rule**: Never copy the full token table, palette matrix, or `drone-nsh` skill body into `Gyoungwe/Drone`. Keep this file a thin pointer (`<= 70` lines, `<= 3 KiB`).

## Scope

- **In scope (this repo)**: `packages/backend/src/nsh-host/mobile-gateway/mobile-web-styles*.ts`, mobile Web gateway HTML/views, and any static WebView HTML/CSS served by `Drone`.
- **Out of scope**: Native desktop/tablet/mobile app UI lives in `Gyoungwe/drone-nsh`; make those changes there using `drone-nsh`'s `DESIGN.md` and full 6-step `drone-ui-design` workflow.

## Orthogonal Precedence

1. **Design Tokens, Layout & Visual Identity (`../drone-nsh/DESIGN.md` wins)**:
   - Read `../drone-nsh/DESIGN.md` first whenever a sibling checkout exists.
   - Align **Warm Alabaster** exact colors (zero cold SaaS blue `#2563EB`/`#007AFF`), **8-level `RADIUS`** (`dialog/panel/avatar/overlay/control/tag/swatch/none`, `999` pills only), **4px spacing grid** (`2/6/10` optical only; no half-pixel font sizes), and **M3 5-tier breakpoints** (`@media (min-width: 600px)` tablet reading column & `@media (min-width: 840px)` two-pane drawer).
2. **Browser CSS/HTML & Web Platform APIs (`modern-web-guidance` wins)**:
   - Run `modern-web-guidance` for modern browser CSS/DOM best practices (safe-area insets, viewport units, media queries, accessibility, touch targets `>= 44px`).
   - `modern-web-guidance` applies strictly to Web HTML/CSS in this repo and WebView pages; it is orthogonal to native NSH TSX in `drone-nsh`.

## Mandatory Verification for Mobile Web Views

Before claiming completion on any `mobile-gateway/` or WebView styling change:
1. Run repo gates (`npm run lint` and relevant tests).
2. Capture and attach **2× Retina Before/After comparison screenshots** for both:
   - **Phone**: `390×844` (M3 `compact`)
   - **Tablet**: `768×1024` (M3 `medium`)
3. Confirm zero clipping/overflow, crisp Warm Alabaster contrast, `>= 44px` touch targets, and no duplicated token tables introduced into `Drone`.
