# Design

## Source of truth

- Status: Active
- Last refreshed: 2026-11-26
- Primary product surfaces: Electron desktop application; shared React Web renderer
- Evidence reviewed: `docs/design/ui-design.md`, `packages/app-ui/src/App.tsx`, all files under `packages/app-ui/src/components` and `packages/app-ui/src/pages`

## Brand

- Personality: calm, precise, native-feeling, trustworthy developer tooling
- Trust signals: visible system status, restrained color, clear hierarchy, predictable confirmation dialogs
- Avoid: web-dashboard gradients, oversized cards, neon colors, playful consumer styling, fake macOS traffic lights

## Product goals

- Goals: make the workflow feel like a focused macOS productivity application; keep dense Jira and diagnostic data readable
- Non-goals: pixel-copy a specific Apple app; hide operational detail; redesign information architecture
- Success signals: every current screen shares one visual system; primary actions are obvious; tables and long-form diagnostics remain efficient

## Personas and jobs

- Primary personas: developers, support engineers, technical leads
- User jobs: find a Jira ticket, inspect evidence, supervise an automated repair, approve gated actions, review results
- Key contexts of use: long desktop sessions, information-dense workflows, light and dark macOS appearances

## Information architecture

- Primary navigation: an always-visible sidebar on the left edge, with the MX mark above the main navigation. The main group scrolls independently of page content; Runtime Logs and Settings stay at the bottom below a divider. General Settings exposes a persisted Show navigation menu labels preference, off by default: compact icon-only items retain translated native hover tooltips and accessible names; enabled items show icon and text. The right-hand toolbar contains global search and status controls; the app name is not repeated below the native window title.
- Log entries stay distinct: **运行日志 / Runtime Logs** is for Workflow diagnostics and task traces; **Jira 日志 / Jira Logs** is for downloaded Jira issue log attachments. Settings configures the download folder but does not duplicate the Jira Logs browser.
- Core routes/screens: ticket list, ticket detail, task flow, Task Center, archive/history, MCP management, Skill management and Settings; system-notification preferences remain intentionally unavailable rather than rendered as an active control
- Task flow: put **查看报告 / View Report** immediately before report export. View the task report in a scrollable modal, without saving a file.
- Task activity: place the current and previous log-analysis and repair actions in the existing flow sections. Distinguish model work, human confirmation and host verification; never display hidden reasoning, raw logs or source as progress messages.
- Content hierarchy: persistent left navigation alongside the window toolbar → page toolbar → grouped cards/tables → secondary metadata

- A toolbar toggle opens ticket chat in a right-hand panel without leaving the current screen. It is closed by default and never creates a top-level route. Ticket detail and the loaded task flow supply their exact Jira key; other screens let the user select a ticket explicitly. Multiple chat sessions are grouped by key, independently of repair tasks and approvals.

## Design principles

- Native restraint: use macOS system fonts, materials, radii, shadows and control dimensions without decorative excess
- Dense but breathable: preserve data density while using consistent 8px spacing and grouped surfaces
- State before decoration: status, selection, focus and destructive intent must remain visually unambiguous
- Tradeoffs: native familiarity and readability take priority over brand novelty

## Visual language

- Color: semantic system-blue accent, neutral translucent chrome, semantic red/orange/green statuses, automatic dark appearance
- Typography: `-apple-system`, BlinkMacSystemFont and system fallbacks; 13px application body, compact metadata, strong page titles
- Spacing/layout rhythm: 4/8/12/16/24px scale; compact toolbar; 56px icon-only / up to 208px labeled navigation sidebar
- Shape/radius/elevation: 6px controls, 10–14px grouped surfaces, subtle 1px borders and layered shadows
- Motion: 120–180ms state transitions; disabled when reduced motion is requested
- Imagery/iconography: restrained monochrome Unicode/SF-symbol-like navigation marks; no decorative raster imagery

## Components

- Existing components to reuse: AppLayout, GlobalSearch, StatusBadge, FilterPanel, DuplicatePanel
- New/changed components: CSS token layer, macOS toolbar and navigation sidebar, grouped tables, sheets/dialogs, empty states
- Task execution: reuse the ticket detail/list and flow screens. Manual execution remains the default; a per-task authorization sheet selects automatic execution, repository, isolated branch, exact file/directory scopes, log handling, confidence threshold, expiry, and separate commit/push/Jira grants. Never remember or silently reuse write grants for another task.
- Log acquisition: preserve the N2 node identity and standalone manual attachment controls. The flow shows the log Agent's running, downloading, completed, cancelled or manual-required state with a compact unframed status band. Confirming retained private artifacts and explicitly retrying the Agent are distinct actions; a retry returns to download consent rather than starting hidden I/O. Before N2 downloads, inspect the configured folder for the exact Jira key. Nonempty content requires an explicit keep-and-continue or clear-and-download choice; keep is the primary action. Clearing must be bound to the inspected folder and must not run under ordinary automatic download approval.
- Variants and states: default, hover, active, focus-visible, disabled, primary, destructive, success/warning/error
- Agent collaboration: the Agent screen reuses compact cards and tables for durable runs, structured results, artifacts and pending interactions. JSON input submission and explicit permission approval/refusal are separate actions; the host verifies schema, revision and human authority. Interrupted runs are not presented as resumed, and private host paths are redacted in displayed diagnostics.
- Ticket chat: use the DeepSeek Chat Demo interaction pattern (conversation history, streamed Markdown transcript and bottom composer) with Workflow's existing tokens. Put the saved AI connection/model selector near the composer. Enter sends, Shift+Enter wraps, and Stop cancels the exact active reply. Show the selected connection and scope clearly: only the active conversation's text is sent, and this panel never executes Jira or repository tools.
- Token/component ownership: `packages/app-ui/src/styles.css`; structural hooks live with React components

## Accessibility

- Target standard: WCAG 2.1 AA for text and interactive controls
- Keyboard/focus behavior: all controls retain native keyboard behavior and receive a visible system-blue focus ring
- Contrast/readability: semantic colors are paired with tinted backgrounds and borders; dark mode has separate tokens
- Screen-reader semantics: preserve native button/input/table elements; navigation items use buttons and active state
- Reduced motion and sensory considerations: honor `prefers-reduced-motion`

## Responsive behavior

- Supported breakpoints/devices: desktop-first Electron; renderer remains usable down to 820px
- Layout adaptations: the search domain selector and search field are horizontally centered together in the toolbar. On narrower windows, they share a separate row below the status controls. Page toolbars wrap, and two-column detail/flow panels collapse to one column.
- Right chat shares the window with the main view on wide screens and overlays it on narrow windows to avoid squeezing work tables; it can be closed without changing the active page or losing saved history.
- Touch/hover differences: minimum 28px desktop controls; hover is supplementary, never the only state signal

## Interaction states

- Loading: compact inline progress copy in a muted status surface
- Empty: centered grouped empty state with next action
- Error: tinted red message surface, preserving actionable detail
- Success: restrained green confirmation surface
- Disabled: lower contrast without removing labels
- Offline/slow network: show stale/error state rather than silently replacing data
- Automatic tasks: show execution mode, authorization expiry, current gate and any handoff reason in the existing flow. Missing authority, low confidence, oversized attachments and unsupported Jira fields retain the human gate. Takeover revokes further automatic decisions and pauses at the next safe boundary. Failed tasks and application restarts require manual continuation; retries do not renew automatic authority.

## Content voice

- Tone: concise, technical, calm
- Terminology: retain Jira, MCP, Agent, Skill and gate names from the domain documents
- Microcopy rules: action labels start with verbs; destructive actions state their effect; avoid celebratory language

## Implementation constraints

- Framework/styling system: React 18 and plain CSS; no new dependency
- Design-token constraints: all shared color, spacing, radius and elevation values come from CSS custom properties
- Performance constraints: no large images; backdrop filters restricted to persistent chrome and modal overlays
- Compatibility constraints: Electron `file://` production build and Vite renderer development server (not a standalone Web release); light/dark appearance
- Test/screenshot expectations: Vitest remains green; production build is launched in Electron and checked by screenshot/CDP

## Open questions

- [ ] Decide whether Windows/Linux should emulate the same visual system or receive platform-specific chrome later / product / low impact
- [x] User-selectable system/light/dark appearance overrides `prefers-color-scheme` and is stored locally
