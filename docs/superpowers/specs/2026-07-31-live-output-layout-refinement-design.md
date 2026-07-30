# Live Output Layout Refinement Design

**Date:** 2026-07-31
**Status:** Approved

## Goal

Improve the runtime dashboard hierarchy and reduce empty output noise:

- place Live Output directly below Execution Graph in the center column;
- hide completed tool/content cards that carry no meaningful content;
- collapse Activity Log by default;
- expand each Activity Log event in place to show parsed details.

## Layout

The desktop dashboard keeps its three primary columns:

```text
Active Runs | Center Column                 | Node Inspector
            | Execution Graph               |
            | Live Output                   |
            | Activity Log (collapsed)      |
```

Live Output moves from the lower full-width area into the center column,
immediately after Execution Graph. Node Inspector remains in the right column.
Activity Log moves with Live Output and appears immediately below it.

At the existing responsive breakpoint, the panels continue to stack in reading
order:

```text
Active Runs → Execution Graph → Live Output → Activity Log → Node Inspector
```

## Live Output visibility rules

### Messages and thinking

- Do not render a message or thinking record whose parsed text is empty.
- Whitespace-only content is empty for visibility purposes, but the underlying
  persisted event is not modified.
- Completed content continues to use the authoritative end event.

### Tools

- A running tool record remains visible even before content arrives, so the
  operator can observe active work.
- After completion, retain the card only when at least one meaningful field is
  available:
  - parsed input;
  - parsed output;
  - summary or error;
  - duration or another useful completion datum.
- A completed `read`, `task`, `glob`, or other tool that contains only its tool
  name and completion status is hidden from Live Output.
- Hidden tool records remain available through Activity Log and Raw Events.
- Tool names are not hard-coded into the filter. Visibility depends on parsed
  content, so the rule also applies to future tool types.

## Activity Log interaction

### Panel state

- Activity Log is collapsed by default for each selected run.
- The collapsed header shows its title and operational event count.
- Clicking the header expands or collapses the panel.
- Changing the selected run resets Activity Log to collapsed.

### Event rows

- Expanding the panel shows the existing filtered operational events.
- Event rows remain selectable and continue to update Node Inspector.
- Clicking a row also toggles an inline details area within that row.
- Only one event row is expanded at a time.

The inline details area presents normalized, already-redacted data in this
order:

1. `summary` — preferred human-readable fields;
2. `metadata` — remaining structured fields;
3. `payload` — formatted nested values when more detail is available.

Objects and arrays are rendered as structured key/value content rather than
`[object Object]`. Long values use the existing safe formatting and scrolling
rules. Raw reasoning or secrets must never be reconstructed or displayed.

### Raw Events

- The Raw Events toggle is available inside the expanded Activity Log.
- Raw Events still means every persisted normalized event, not unsupported
  upstream records.
- Collapsing Activity Log hides the toggle and event list but does not change
  the selected event or Node Inspector.

## State and data flow

No backend event contract changes are required.

The existing Live Output projection remains the source for logical output
records. UI-level selectors derive visible items without removing persisted
events:

```ts
visibleLiveItems = state.items.filter(isMeaningfulLiveItem)
```

The layout and interaction state is local to `App`:

- `activityExpanded: boolean`;
- `expandedActivityEventId?: string`;
- `showRawEvents: boolean` remains, but its control is rendered only while the
  panel is expanded.

Selecting a different run clears the expanded event row and collapses Activity
Log. Existing `selectedEventId` and `selectedNodeId` behavior remains intact.

## Accessibility

- Activity Log header is a button with `aria-expanded` and
  `aria-controls`.
- Each event expander is keyboard accessible and exposes `aria-expanded`.
- Inline details use a stable region label derived from the event type.
- Hidden empty records are not emitted into the accessibility tree.
- Focus indication uses the dashboard's existing visible focus treatment.

## Testing

Add UI and projection tests for:

- Live Output appears after Execution Graph in DOM order.
- A running empty tool is visible.
- The same tool is hidden after empty completion.
- Completed tools with input, output, summary, error, or duration remain.
- Empty message and thinking records are hidden.
- Activity Log begins collapsed.
- Header click expands and collapses it.
- Changing runs resets it to collapsed.
- Clicking an event expands parsed summary/metadata/payload inline.
- Expanding another event closes the previous row.
- Event click still updates Node Inspector.
- Raw Events control is visible only while Activity Log is expanded.
- Raw Events still exposes the complete normalized event stream.
- Desktop and responsive layout styles keep the specified reading order.

Run the full dashboard tests, TypeScript checks, production build, and complete
test suite before completion.

## Acceptance criteria

1. Execution Graph is immediately followed by Live Output in the center column.
2. Empty completed tool/message/thinking cards do not consume Live Output space.
3. Running tools remain observable.
4. Activity Log is collapsed by default and shows its event count.
5. Expanded Activity Log rows show parsed, redacted details in place.
6. Node Inspector selection remains functional.
7. Raw Events remains available without dominating the default layout.
8. Accessibility, tests, type checking, and dashboard build pass.
