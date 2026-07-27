---
name: Aetheric Precision Dark
colors:
  surface: '#121317'
  surface-dim: '#121317'
  surface-bright: '#38393d'
  surface-container-lowest: '#0d0e12'
  surface-container-low: '#1a1b1f'
  surface-container: '#1e1f23'
  surface-container-high: '#292a2e'
  surface-container-highest: '#343539'
  on-surface: '#e3e2e7'
  on-surface-variant: '#c0c6d6'
  inverse-surface: '#e3e2e7'
  inverse-on-surface: '#2f3034'
  outline: '#8b91a0'
  outline-variant: '#414754'
  surface-tint: '#aac7ff'
  primary: '#aac7ff'
  on-primary: '#003064'
  primary-container: '#3e90ff'
  on-primary-container: '#002957'
  inverse-primary: '#005db8'
  secondary: '#c8c6c8'
  on-secondary: '#303032'
  secondary-container: '#474649'
  on-secondary-container: '#b6b4b7'
  tertiary: '#ffb691'
  on-tertiary: '#552000'
  tertiary-container: '#eb6a12'
  on-tertiary-container: '#4a1b00'
  error: '#ffb4ab'
  on-error: '#690005'
  error-container: '#93000a'
  on-error-container: '#ffdad6'
  primary-fixed: '#d6e3ff'
  primary-fixed-dim: '#aac7ff'
  on-primary-fixed: '#001b3e'
  on-primary-fixed-variant: '#00468d'
  secondary-fixed: '#e4e2e4'
  secondary-fixed-dim: '#c8c6c8'
  on-secondary-fixed: '#1b1b1d'
  on-secondary-fixed-variant: '#474649'
  tertiary-fixed: '#ffdbcb'
  tertiary-fixed-dim: '#ffb691'
  on-tertiary-fixed: '#341100'
  on-tertiary-fixed-variant: '#793100'
  background: '#121317'
  on-background: '#e3e2e7'
  surface-variant: '#343539'
typography:
  display-lg:
    fontFamily: Inter
    fontSize: 48px
    fontWeight: '700'
    lineHeight: 56px
    letterSpacing: -0.02em
  headline-lg:
    fontFamily: Inter
    fontSize: 32px
    fontWeight: '600'
    lineHeight: 40px
    letterSpacing: -0.01em
  headline-lg-mobile:
    fontFamily: Inter
    fontSize: 28px
    fontWeight: '600'
    lineHeight: 36px
    letterSpacing: -0.01em
  headline-md:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: '600'
    lineHeight: 32px
    letterSpacing: -0.01em
  body-lg:
    fontFamily: Inter
    fontSize: 17px
    fontWeight: '400'
    lineHeight: 24px
    letterSpacing: -0.01em
  body-md:
    fontFamily: Inter
    fontSize: 15px
    fontWeight: '400'
    lineHeight: 22px
    letterSpacing: 0em
  label-md:
    fontFamily: Inter
    fontSize: 13px
    fontWeight: '500'
    lineHeight: 18px
    letterSpacing: 0.01em
  label-sm:
    fontFamily: Inter
    fontSize: 11px
    fontWeight: '600'
    lineHeight: 16px
    letterSpacing: 0.02em
rounded:
  sm: 0.25rem
  DEFAULT: 0.5rem
  md: 0.75rem
  lg: 1rem
  xl: 1.5rem
  full: 9999px
spacing:
  base: 8px
  xs: 4px
  sm: 8px
  md: 16px
  lg: 24px
  xl: 32px
  gutter: 16px
  margin-mobile: 16px
  margin-desktop: 40px
---

## Brand & Style

The design system embodies a high-fidelity, professional aesthetic inspired by modern computing interfaces. It targets power users and professionals who value clarity, performance, and focus. The emotional response is one of "focused calm"—minimizing visual noise to elevate content and functionality.

The design style is **Minimalist** with a **Tonal Layering** approach. It leverages the depth of true black and deep charcoal to create a sense of infinite canvas, using light only to define structure and hierarchy. Every element is intentional, avoiding unnecessary decoration in favor of precise alignment and purposeful contrast.

## Colors

The palette is rooted in a "True Black" foundation to maximize contrast and visual depth.

- **Foundational Neutrals:** The base canvas uses `#000000`. Secondary surfaces and containers use `#1C1C1E` and `#2C2C2E` to create a tiered hierarchy of information without relying on heavy borders.
- **Accents:** A vibrant, Apple-style blue (`#0A84FF`) is used sparingly for primary actions, active states, and critical indicators.
- **Typography:** Headlines and primary labels use pure white (`#FFFFFF`) for maximum legibility. Body text and secondary information use a softer grey (`#AEAEB2`) to reduce eye strain and establish clear information hierarchy.

## Typography

The design system utilizes **Inter** across all levels to ensure a systematic, utilitarian feel that remains highly readable. 

Hierarchy is established through weight and color rather than excessive size variations. Headlines should feel grounded and sturdy, while body text maintains generous line heights for long-form readability. For mobile screens, larger display sizes are scaled down to maintain a comfortable reading width and prevent excessive wrapping.

## Layout & Spacing

The design system follows a strict **8px grid** (Round Eight) for all spacing and alignment.

- **Grid Model:** A 12-column fluid grid is used for desktop layouts with 40px side margins. On mobile, this collapses to a single column with 16px margins.
- **Rhythm:** Use `16px` (md) for standard padding within cards and containers. Use `8px` (sm) for related grouped elements. 
- **Alignment:** All components must snap to the 8px baseline. Content should be left-aligned in most scenarios to reinforce the systematic, professional feel.

## Elevation & Depth

Depth is conveyed through **Tonal Layering** rather than traditional drop shadows. 

1. **Level 0 (Base):** `#000000` — Used for the main background.
2. **Level 1 (Surface):** `#1C1C1E` — Used for primary content containers, cards, and sidebars.
3. **Level 2 (Overlay):** `#2C2C2E` — Used for inputs, buttons, and hovering states.

Subtle, low-opacity 1px borders (`rgba(255, 255, 255, 0.1)`) may be used on Level 1 and 2 elements to provide definition against the pure black background where tonal separation is insufficient.

## Shapes

The shape language is defined by the **Round Eight** philosophy. All standard UI components like buttons and cards utilize a `0.5rem` (8px) corner radius. This provides a modern, approachable feel while maintaining a sense of structural precision. 

- **Standard Elements:** 8px radius.
- **Large Containers:** 16px radius (`rounded-lg`).
- **Small Components (Chips/Tags):** Can use a pill-shape for distinctiveness, but 8px remains the default.

## Components

- **Buttons:** Primary buttons use a solid blue (`#0A84FF`) background with white text. Secondary buttons use the `#2C2C2E` surface color with white text.
- **Input Fields:** Backgrounds should be `#1C1C1E` with a subtle 1px border of `#2C2C2E`. On focus, the border transitions to the primary blue.
- **Cards:** Use `#1C1C1E` for the card body. Use 16px internal padding. Avoid shadows; use the tonal difference from the `#000000` background to define the edge.
- **Lists:** Use subtle `#2C2C2E` dividers (1px height). List items should have a hover state of `#2C2C2E`.
- **Chips:** Small, `#2C2C2E` backgrounds with `label-sm` typography. 
- **Checkboxes/Radios:** When active, fill with primary blue. When inactive, use a `#2C2C2E` border.
- **Navigation Bars:** Use a background of `#1C1C1E` with a 0.8 alpha blur effect if content scrolls beneath it, following the glassmorphism influence common in refined dark interfaces.