# 0002. Auto-Choreographed Read-Only Stage (No User Drag/Resize)

We removed user drag-and-drop and manual card resizing from the `8×5` Stage in favor of automatic per-track layout choreography driven by each Backdrop's Subject map.

## Considered Options
- **User-customizable snap-grid (`localStorage`):** Lets visitors manually rearrange cards, but requires drag chrome, resize handles, and conflicts with automatic subject-avoiding layouts on track changes.
- **Auto-choreography with temporary drag:** Adds interaction complexity and layout-reset ambiguity for a passive listening showcase.

## Consequences
- Card chrome is cleaner (no drag dots or corner resize handles) and `grid.js` simplifies to a deterministic subject-aware layout solver + smooth spring transition engine.
- Switching tracks triggers a coordinated Backdrop crossfade and spring-animated resize/reposition of all cards around the new Subject.
