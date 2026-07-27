---
name: Aetheric Precision
colors:
  surface: '#fcf8fb'
  surface-dim: '#dcd9dc'
  surface-bright: '#fcf8fb'
  surface-container-lowest: '#ffffff'
  surface-container-low: '#f6f3f5'
  surface-container: '#f0edef'
  surface-container-high: '#eae7ea'
  surface-container-highest: '#e4e2e4'
  on-surface: '#1b1b1d'
  on-surface-variant: '#4c4546'
  inverse-surface: '#303032'
  inverse-on-surface: '#f3f0f2'
  outline: '#7e7576'
  outline-variant: '#cfc4c5'
  surface-tint: '#5e5e5e'
  primary: '#000000'
  on-primary: '#ffffff'
  primary-container: '#1b1b1b'
  on-primary-container: '#848484'
  inverse-primary: '#c6c6c6'
  secondary: '#005cba'
  on-secondary: '#ffffff'
  secondary-container: '#5095fe'
  on-secondary-container: '#002d61'
  tertiary: '#000000'
  on-tertiary: '#ffffff'
  tertiary-container: '#1b1b1b'
  on-tertiary-container: '#848484'
  error: '#ba1a1a'
  on-error: '#ffffff'
  error-container: '#ffdad6'
  on-error-container: '#93000a'
  primary-fixed: '#e2e2e2'
  primary-fixed-dim: '#c6c6c6'
  on-primary-fixed: '#1b1b1b'
  on-primary-fixed-variant: '#474747'
  secondary-fixed: '#d7e3ff'
  secondary-fixed-dim: '#aac7ff'
  on-secondary-fixed: '#001b3e'
  on-secondary-fixed-variant: '#00458e'
  tertiary-fixed: '#e2e2e2'
  tertiary-fixed-dim: '#c6c6c6'
  on-tertiary-fixed: '#1b1b1b'
  on-tertiary-fixed-variant: '#474747'
  background: '#fcf8fb'
  on-background: '#1b1b1d'
  surface-variant: '#e4e2e4'
  surface-gray: '#F5F5F7'
  border-subtle: '#D2D2D7'
  glass-bg: rgba(255, 255, 255, 0.72)
typography:
  display-lg:
    fontFamily: Inter
    fontSize: 56px
    fontWeight: '600'
    lineHeight: '1.1'
    letterSpacing: -0.02em
  display-lg-mobile:
    fontFamily: Inter
    fontSize: 40px
    fontWeight: '600'
    lineHeight: '1.1'
    letterSpacing: -0.01em
  headline-xl:
    fontFamily: Inter
    fontSize: 32px
    fontWeight: '600'
    lineHeight: '1.2'
    letterSpacing: -0.01em
  headline-lg:
    fontFamily: Inter
    fontSize: 24px
    fontWeight: '600'
    lineHeight: '1.3'
  body-lg:
    fontFamily: Inter
    fontSize: 19px
    fontWeight: '400'
    lineHeight: '1.5'
  body-md:
    fontFamily: Inter
    fontSize: 17px
    fontWeight: '400'
    lineHeight: '1.47'
  label-md:
    fontFamily: Inter
    fontSize: 14px
    fontWeight: '500'
    lineHeight: '1.3'
    letterSpacing: 0.02em
  label-sm:
    fontFamily: Inter
    fontSize: 12px
    fontWeight: '600'
    lineHeight: '1.2'
rounded:
  sm: 0.25rem
  DEFAULT: 0.5rem
  md: 0.75rem
  lg: 1rem
  xl: 1.5rem
  full: 9999px
spacing:
  base: 8px
  container-max: 1200px
  gutter: 24px
  margin-mobile: 20px
  margin-desktop: 40px
  section-gap: 120px
---

## Brand & Style

The design system is rooted in the principles of technical precision and effortless elegance. It targets a sophisticated audience that values clarity, performance, and a premium aesthetic experience. The personality is quiet yet confident, emphasizing the content through intentional restraint.

The design style is **Minimalist with Glassmorphic accents**. It utilizes generous white space (macro-typography) to create an airy, breathable environment. High-quality typography serves as the primary visual driver, while subtle structural elements like ultra-thin borders and translucent backdrops provide depth without clutter. The interface should feel like a high-end physical object—precise, weighted, and meticulously finished.

## Colors

This design system employs a monochromatic core supported by a singular functional accent. The palette is dominated by pure white (`#FFFFFF`) and a deep, off-black (`#1D1D1F`) to maintain high legibility and a classic editorial feel.

- **Primary:** Pure black is used for high-impact headlines and essential iconography.
- **Secondary:** A vivid, digital blue is reserved strictly for interactive elements like links and primary calls-to-action.
- **Neutral:** A spectrum of cool grays provides soft differentiation between background sections and secondary text.
- **Surface:** The use of `#F5F5F7` creates a subtle distinction from the pure white background for container-based layouts.

## Typography

The typography strategy is centered on the "Inter" family, chosen for its neutral, neo-grotesque architecture that closely mirrors the precision of San Francisco. 

Hierarchy is established through significant size shifts and tight tracking in larger headlines. For body text, a slightly larger default size (17px-19px) ensures a comfortable, premium reading experience. Line heights are kept generous for body copy to enhance the airy feel, while display headings use tighter leading to maintain visual density. Captions and labels often utilize a slight increase in letter spacing to maintain legibility at smaller scales.

## Layout & Spacing

The layout follows a **Fixed Grid** philosophy for desktop, centering content within a 1200px container to ensure focus and readability. On mobile, the system transitions to a fluid model with consistent side margins.

Spacing is governed by an 8px linear scale. A defining characteristic of the design system is "Extreme Whitespace"—using `section-gap` units to separate major content blocks. This creates a rhythmic "breathing" effect as the user scrolls. Gutters are kept wide to prevent visual crowding. Elements should be grouped logically using smaller increments (8px, 16px) while structural components use larger increments (48px, 64px) to define the page architecture.

## Elevation & Depth

Depth is achieved through layering and optical effects rather than heavy shadows.

- **Tonal Layers:** Using `#F5F5F7` surfaces against `#FFFFFF` backgrounds provides the primary method of separation.
- **Glassmorphism:** Global navigation and floating headers must use a high-quality backdrop blur (20px-30px) with a 72% opaque white tint. This keeps the interface feeling "light" while maintaining context of the content beneath.
- **Ambient Shadows:** When shadows are necessary for high-level modals or cards, they must be "long and soft"—low opacity (8-10%), large blur radius (30px+), and zero spread, mimicking natural light.
- **Hairline Borders:** Use 1px borders in `#D2D2D7` for subtle definition on non-elevated containers.

## Shapes

The shape language is defined by "Squircle-adjacent" roundedness. A standard radius of 0.5rem (8px) is used for small components like inputs and buttons, while larger containers like cards use 1rem (16px) or 1.5rem (24px) to appear softer and more approachable. This consistent rounding across all elements creates a cohesive, "molded" look that feels intentional and high-quality.

## Components

- **Buttons:** Primary buttons are either solid black with white text or clear with blue text (ghost style). They should feature a subtle hover state—a slight decrease in opacity or a faint scale-down effect (0.98).
- **Input Fields:** Use a minimalist approach—no heavy borders. Preferred style is a subtle gray background (`#F5F5F7`) with a 1px border that darkens on focus.
- **Cards:** Cards should be flat with a 1px border or elevated with the "Ambient Shadow" style. Avoid heavy internal padding; let the content breathe.
- **Chips:** Small, pill-shaped tags with neutral backgrounds and medium-weight typography for categorization without distraction.
- **Lists:** Use generous vertical padding and thin horizontal dividers (`#D2D2D7`). Icons within lists should be monochromatic and use "regular" or "light" stroke weights.
- **Navigation:** The Top Nav should always be glassmorphic, pinning to the top of the viewport with a blurred background effect to create a sense of persistent accessibility.