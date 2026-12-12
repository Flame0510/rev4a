# Rev4a Design System

Source of truth: `app/design-system.ts` + CSS tokens in `app/globals.css`.

> **Last updated:** 2026-12-12

---

## Responsive breakpoints

Centralized in `app/design-system.ts` as `Breakpoint` object and exposed via the `useResponsive(key)` hook.

| Token | Value | Used by |
|-------|-------|---------|
| `Breakpoint.sm` | 576px | Reserved |
| `Breakpoint.md` | 768px | Dashboard, Lineage, SessionDrawer, Providers |
| `Breakpoint.lg` | 992px | Agents (dense/fold devices), Crons, Skills |
| `Breakpoint.xl` | 1200px | Reserved |
| `Breakpoint.xxl` | 1400px | Reserved |

### CSS tokens (globals.css)

```css
--bp-sm: 576px;
--bp-md: 768px;
--bp-lg: 992px;
--bp-xl: 1200px;
--bp-xxl: 1400px;
```

Use the corresponding literal values in CSS media conditions. Custom properties resolve in declarations.

## Shell layout tokens

The shell sets these properties in `app/globals.css`. The mobile dashboard range ends below 768 px.

| Token | Value |
|---|---|
| `--shell-top` | 48 px for the mobile dashboard top bar row, otherwise 0 |
| `--shell-bottom-nav` | 54 px for the mobile dashboard navigation box, otherwise 0. The box includes its safe-area padding. |
| `--shell-safe-top`, `--shell-safe-bottom` | Mobile device safe insets from `env()`, 0 on desktop |
| `--shell-top-space`, `--shell-bottom-space` | Chrome size plus the corresponding safe inset |
| `--float-size` | 44 px trigger height |
| `--float-gap` | 16 px above the nav box on the mobile dashboard, 24 px elsewhere. If the safe inset exceeds the nav box, the launchers sit above the inset. |
| `--floating-band` | Gap plus trigger height, 60 px on the mobile dashboard and 68 px elsewhere |
| `--floating-clearance` | One floating band when PULSE is enabled or mobile Wizard is visible, otherwise 0 |

With zero safe insets the mobile launchers sit 70 px from the bottom and their top is 114 px from the bottom. Flow uses the clearance as end padding. Surface reserves it below the page.

Inside `.app-shell__flow`, `.ui-page` and `.route-loading-shell` size to their content. The Create Agent form and its loading skeleton share `.create-agent-page` for their width and padding.

UX-19 tracks the mobile navigation's reduced inner height with large bottom insets and the legacy content's flat 48 px top reservation when the top bar grows by the top inset. These cases are pending adoption of `viewport-fit=cover`.

## Visual language

### Shape

Rev4a uses a **square/sharp** visual language:
- Buttons, inputs, modals, cards — **0 border-radius by default** (no rounding).
- `Pill` uses inline rounded shapes where appropriate (status badges).
- No shadows, no gradients (except the login page background).

### Color tokens

Defined in `app/globals.css` as CSS custom properties:

```css
--bg:         var(--color-bg-950)       /* #0A0A0B  Page background */
--bg2:        var(--color-bg-900)       /* #111114  Slightly lighter surface */
--border:     var(--color-border-700)   /* #222228  Default border */
--text:       var(--color-text-100)     /* #E8E8E8  Primary text */
--text-dim:   var(--color-text-400)     /* #888     Muted/secondary text */
--violet:     var(--color-accent-500)   /* #925BFC  Brand accent */
--violet-bg:  rgba(146, 91, 252, 0.08)  /* Violet-tinted hover/active background */
--green:      var(--color-success-500)  /* #22c55e  Success */
--red:        var(--color-danger-500)   /* #ef4444  Error */
--yellow:     var(--color-warning-500)  /* #f59e0b  Warning */
--blue:       var(--color-blue-400)     /* #60a5fa  Info / links */
```

The semantic tokens above point at the palette tokens (`--color-*`) defined at the top of
`app/globals.css`; the hex values are the palette's, quoted for reference.

### Typography

- Monospace by default: `var(--font-mono-stack)`
- Serif (logotype): `var(--font-serif-stack)`
- UI buttons use `monospace` via CSS class or inline `fontFamily`
- No variable fonts — system monospace stack for consistency

## Component design rules

A shared component grows by **variant, never by copy**. `Metric` is the example: `size="sm"`
is the compact form for a grid inside a dialog (smaller value, tighter spacing), and it lives
on the primitive so the modal and the dashboard cannot drift apart. When a new page needs a
pattern that does not exist yet, add it here and to `docs/FRONTEND-ARCHITECTURE.md`'s catalog,
then use it — a one-off copy of markup is the thing this section exists to prevent.

1. **Border radius: 0 everywhere.** `border-radius: 0` or sharp corners. Exceptions: `Pill`, avatar circles, status dots.
2. **No shadows.** Flat design. Use `border: 1px solid var(--border)` to define surfaces.
3. **Violet is the only accent.** `var(--violet)` for active states, primary actions, headings. `var(--violet-bg)` for hover/active backgrounds.
4. **Mono font on buttons and inputs.** All interactive text uses `var(--font-mono-stack)`.
5. **CSS vars over hardcoded colors.** Never inline `#22c55e`, `#ef4444`, `#888` — use the CSS token.
6. **Loading feedback.** Use `loading` prop on `Button` (shows inline spinner). Do not render separate loader elements.
   Every spinner comes from the shared classes in `globals.css` (`.ui-spinner`, `--lg`, `.ui-btn__spinner`, `.ui-switch__spinner`) or the `LoadingSpinner` component, never an inline round `div` with a spin animation. The shared rule sets `flex: none` and `aspect-ratio: 1`, so a spinner next to a long label in a narrow container keeps its round shape instead of being squeezed into an oval (`scripts/test-spinner-shape.mjs` enforces both).
6a. **On/off controls.** Use the shared `Switch` (square track and thumb, violet when on, `loading` shows a spinner in the thumb). No styled buttons or checkboxes for an enabled/disabled state (one documented exception: the Agents list pin, see `AgentCard` in `docs/FRONTEND-ARCHITECTURE.md`).
6b. **Access presets and confirmations.** Use TemplateOption with shared SVG icons and `avatarVariant="icon"`, a Current Pill and an inline disabled reason. The default letter avatar keeps its existing circular shape, 600 weight and colors. Current choices are disabled. Use PropertyList for setup and exact edits, Surface tone="warning" for proxy targets, and Switch for the acknowledgement. Surface compact is the content-height status/callout variant; ItemList provides semantic read-only rows with action slots.
7. **Minimal animation.** Transitions on hover/active (0.1s–0.12s), spin on loading spinner. No bounce, shake, or decorative animations.
8. **Data display: violet for the data, status colours for levels.** A chart series is `var(--violet)` (2px line, 10% wash), grid and axis text are `var(--border)` / `var(--text-dim)`, never the series colour. A `Meter` fill is violet when fine and `var(--yellow)` / `var(--red)` at its warning / critical level, with the level also written out — status never rests on colour alone. Focus on a chart is a 1px `outline` in `var(--violet-dim)`, not a shadow. A figure that is only a share of a whole (the Costs page's agents and models) uses the same `Meter`, always at its `ok` level: it is a proportion, not a warning. See `TimeSeriesChart` and `Meter` in `docs/FRONTEND-ARCHITECTURE.md`.

Subscription quota rows pair the `Meter` with a `Pill` for the pace verdict. Reserve and on-pace
Pills use the neutral tone below 80%. Above-pace and run-out Pills use the warning tone, as does
every Pill from 80% up to the limit. The row uses High usage when no pace verdict is available in
that range and Limit reached at 100%. On the dashboard, the compact row uses a shorter meter track
inside one shared `Surface`.

`Tabs` uses `.ui-tabs` for the strip, `.ui-tabs__tab` for the square buttons and
`.ui-tabs__tab--active` for the violet label and underline. `.ui-tabs--fill` shares the
available width between buttons. `.ui-tabs--scroll` retains each label's width and lets the
strip scroll horizontally when it overflows, as in the agent panel.

On phones, shared buttons in the agent panel have a minimum touch height of 44 px.

### React hook

```ts
import { useResponsive, Breakpoint } from '../design-system';

const isNarrow = useResponsive('md');  // true when ≤767px
const isFoldable = useResponsive('lg'); // true when ≤991px
```

The hook uses `matchMedia` (passive, zero-CPU) and returns `boolean`.

---

## Current page behaviors

| Page | Breakpoint | Behaviour when active |
|------|-----------|----------------------|
| Agents | `md` (768px) | Agents list and detail are separate views with a Back bar above the sticky detail header. |
| Crons | `lg` (992px) | Tab navigation: jobs / runs |
| Skills | `lg` (992px) | Sidebar → Detail step |
| Plugins | none | Single list: header with agent selector and Reload wraps; search and filter wrap; no detail step |
| Dashboard | `md` (768px) | Mobile header nav |
| Lineage | `md` (768px) | Mobile tabs: graph / feed / costs; period and agent become two selects above the two switches |
| SessionDrawer | `md` (768px) | Full-width drawer / compact |
