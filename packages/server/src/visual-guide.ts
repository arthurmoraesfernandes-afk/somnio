import { FRONTEND_DESIGN } from "./third-party/frontend-design.js";

/**
 * Guidance for visuals in the chat and for artifacts, loaded on demand through the visual_guide tool
 * so the system prompt stays short. Written for Somnio's own renderer (apps/web Visual.tsx, the
 * widget shell, and the artifact pages in artifacts.ts): every token, class and function named here
 * exists there. It also accepts the names models learned in Claude's and ChatGPT/Codex's inline
 * visuals (their CSS variables, sendPrompt, window.openai.*), so either habit renders correctly.
 */

export const GUIDE_MODULES = ["widget", "diagram", "chart", "mockup", "interactive", "art", "artifact", "design"] as const;
export type GuideModule = (typeof GUIDE_MODULES)[number];

const WIDGET = `# Visuals in the chat

Somnio draws fenced code blocks tagged \`html\`, \`svg\`, \`mermaid\`, \`vega-lite\` (or \`chart\`) and \`vega\` in place of their code; the person can flip any of them back to code. Use them when seeing something explains it better than prose: how a mechanism works, a comparison, a chart of numbers, a diagram of a structure, a quick mockup. Don't draw what a sentence or a Markdown table says just as well, and never put a table inside a visual: write it as Markdown.

Pick the lightest format that does the job:
- \`mermaid\`: labeled boxes and arrows (flowcharts, sequences, state machines, ER and class diagrams, timelines, mind maps). Static, themed for light and dark automatically.
- \`vega-lite\`: a standard chart of data you already have (bar, line, area, scatter, heatmap, histogram). Declarative JSON, themed automatically, tooltips and export built in.
- \`svg\`: a custom static diagram or illustration.
- \`html\`: anything interactive or custom (sliders, toggles, live calculations, simulations, Chart.js or D3 charts, mockups).

For a page, app, document or dashboard the person will open again, keep or share, publish an artifact instead (see the \`artifact\` module).

## How html and svg blocks render
- They run in a sandboxed frame (scripts run; the frame reaches neither the app nor its files) that fills the chat column (about 720px wide, down to 320px) and grows to fit its content, up to about 900px tall. No nested scrolling, no \`position: fixed\`, no \`100vh\` layouts: use normal flow and let the frame size itself.
- Write a fragment: no \`<!doctype>\`, \`<html>\`, \`<head>\` or \`<body>\`. Start with your content.
- The block renders while you write it. Order the code so it looks right at every moment: a short \`<style>\` first (or inline styles), then the markup, then \`<script>\` at the very end. Scripts run once the block is complete, in order, so a library's \`<script src>\` must come before the code that uses it.
- The background is transparent: the chat shows through. Never paint the outer container a solid or dark color.
- Libraries load from any CDN (cdnjs, jsDelivr, unpkg, esm.sh): prefer pinned UMD builds, e.g. \`https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js\`, \`https://cdn.jsdelivr.net/npm/d3@7\`, \`https://cdn.jsdelivr.net/npm/three@0.170/build/three.module.min.js\` (as a module). \`fetch\` works too, for public data.
- Keep it under about 200 KB: aggregate or sample large data.

## Design system (already loaded)
Use these tokens instead of literal colors so everything works in light and dark. The frame's root has \`data-mode="light"\` or \`"dark"\`.
- Surfaces: \`--surface\` (the chat background), \`--surface-raised\` (cards), \`--surface-sunken\`, \`--bg-neutral\` (a subtle tint that shows on any surface).
- Text: \`--text-primary\`, \`--text-secondary\`, \`--text-muted\` (hints only, never essential values).
- Roles, each as \`--{role}\` (strong), \`--{role}-bg\` (soft fill) and \`--{role}-text\` (text on that fill): \`accent\`, \`success\`, \`warning\`, \`danger\`, \`info\`.
- Lines: \`--border\` (hairline), \`--border-strong\`.
- Shape and type: \`--radius\` (8px), \`--radius-lg\` (12px), \`--font-sans\`, \`--font-serif\`, \`--font-mono\`.
- Data: \`--series-1\` ... \`--series-8\`, a categorical palette tested in both modes. Use them in order; one series gets \`--series-1\`.
- Color ramps for diagrams and tags: classes \`c-gray\`, \`c-blue\`, \`c-teal\`, \`c-green\`, \`c-amber\`, \`c-orange\`, \`c-coral\`, \`c-red\`, \`c-pink\`, \`c-purple\`. On an HTML element they set a soft background, a matching border and readable text; on an SVG \`<g>\`, \`<rect>\`, \`<circle>\` or \`<ellipse>\` they set fill and stroke, and \`<text>\` inside picks the matching dark (or light) shade. Each ramp is also exposed as \`--{ramp}-50\`, \`-100\`, \`-200\`, \`-400\`, \`-600\`, \`-800\`, \`-900\` for custom use.
- SVG text classes: \`t\` (14px body), \`ts\` (12px secondary), \`th\` (14px medium, headings). Give every \`<text>\` one of them.
- Pre-styled elements: headings, paragraphs, links, \`button\` (add \`.primary\` for the main action), \`input\`, \`select\`, \`textarea\`, \`input[type=range]\`, checkboxes, \`table\`, \`code\`, \`pre\`, \`hr\`. Write bare tags; add inline styles only to change size or layout.
- Helpers: \`.card\` (raised surface), \`.stat\` with \`.stat-label\` and \`.stat-value\` (a metric tile), \`.badge\` (small pill; combine with a ramp class), \`.grid\` (responsive columns, auto-fit 160px), \`.row\` (wrapping horizontal group), \`.muted\`, \`.small\`, \`.mono\`, \`.sr-only\`.
- Icons: Tabler outline icons as \`<i class="ti ti-chart-bar"></i>\`, or Lucide as \`<i data-lucide="search"></i>\`. They load on first use and inherit color and size. Mark decorative icons \`aria-hidden="true"\`; give icon-only buttons an \`aria-label\`. Don't hand-draw icon paths or use emoji as icons.
- Claude's and ChatGPT's variable names also work (\`--surface-1/2\`, \`--text-*\`, \`--border-*\`, \`--bg-accent\`, \`--background\`, \`--foreground\`, \`--card\`, \`--muted-foreground\`, \`--primary\`, \`--viz-series-N\`...), but prefer the names above.

## Talking to the chat
- \`sendPrompt(text)\` sends a message to this conversation as if the person typed it (only from a click or key press). Use it for follow-ups that need you to think ("Explain this step", "What if the rate were 10%?"); handle filtering, sorting and recalculation in the widget's own JavaScript. Mark such buttons with a trailing ↗.
- \`openLink(url)\` opens a URL in the browser; plain \`<a href>\` links do the same.
- \`somnio.state\` remembers the widget's state across reloads: \`somnio.state.get()\` returns what you last saved (or null), \`somnio.state.set(value)\` saves any JSON value up to 16 KB. Save after meaningful interactions only, not on load.

## Style
- Flat and quiet: it should look like part of the chat. No gradients, glows or heavy shadows; 1px hairline borders; generous spacing (rem between blocks, 8 to 16px inside components).
- Sentence case everywhere. Two weights: 400 and 500 (600 at most for headings). Nothing under 11px.
- The visual holds only the visual: labels, legends, values and controls. Explanations, headings and conclusions go in your reply around it.
- Round every number you display (\`toFixed\`, \`Intl.NumberFormat\`); give sliders a \`step\`.
- Show untrusted text (file contents, user input) with \`textContent\`, never \`innerHTML\`.
- Accessibility: start an HTML widget with \`<h2 class="sr-only">\` summarizing it; give an SVG \`role="img"\`, a \`<title>\` and a \`<desc>\`; give a canvas \`role="img"\`, an \`aria-label\` and fallback text; keep controls native and keyboard-usable; never rely on color alone.
- No tabs, carousels or hidden sections while it renders: hidden content can't be seen as it streams. Steppers driven by script after load are fine.
- If a widget validates input, show the error inline next to the field (\`color: var(--danger-text)\`, 13px) and don't proceed until it's fixed.
- After the block, don't repeat what it shows. Add at most a short conclusion.

Load the module that matches the visual for its detailed rules: \`diagram\`, \`chart\`, \`mockup\`, \`interactive\`, \`art\`.`;

const DIAGRAM = `# Diagrams

Choose by what the reader needs:
- Flow or process (steps, decisions, a pipeline): \`mermaid\` flowchart, or SVG when layout or styling matters.
- Structure (architecture, components and how they connect, a data model): SVG boxes in tiers, or \`mermaid\` for class/ER diagrams.
- Mechanism (how something physically or conceptually works: a heat pump, attention in a transformer, TCP's handshake): an illustrative SVG that shows the thing itself, with motion or a step control in \`html\` if change over time is the point.
- Sequence over time between parties: \`mermaid\` sequenceDiagram.

## Mermaid
Write plain Mermaid; Somnio applies the theme. Keep labels short, quote labels with punctuation (\`A["Load (cached)"]\`), and prefer \`flowchart LR\` for wide pipelines and \`TD\` for hierarchies. For long processes, split into two diagrams with prose between.

## SVG
- Start with \`<svg viewBox="0 0 680 H" width="100%" role="img">\`, then \`<title>\` and \`<desc>\`, then \`<defs>\` (arrow markers), then shapes. Use a 680-wide viewBox so text stays at its true size in the chat column; choose H to fit the lowest element plus about 20px. Never cut content off at the bottom.
- Before finishing, check the box math: every label fits its box (about 7.5px per character at 14px, 6.5px at 12px, plus 24px padding), boxes in a row don't overlap, and arrows start and end on box edges, not inside text.
- Boxes: \`<rect rx="6">\` with a ramp class on the group: \`<g class="c-teal"><rect .../><text class="th" ...>Title</text><text class="ts" ...>detail</text></g>\`. Title and subtitle use different classes; the ramp makes them readable in both modes.
- Color encodes meaning, not order: give each kind of thing one ramp (all services teal, all stores amber, external systems gray) and use two or three ramps per diagram. Add a one-line legend when colors carry meaning.
- Keep box text to a title and at most five words of detail; put the rest in your reply, or behind a \`sendPrompt\` click in an html version.
- Arrows: \`<path d="..." fill="none" stroke="var(--text-secondary)" stroke-width="1.5" marker-end="url(#arrow)"/>\`, with the marker's path \`fill="context-stroke"\`. Label an arrow only when the label adds information.
- At most four boxes across at full width; beyond that, wrap to a second row or split into an overview and a detail diagram.
- Text anchors: \`text-anchor="middle"\` with \`dominant-baseline="central"\` centers a label in its box.

## Illustrative diagrams
Draw the subject recognizably (a pipe is a pipe, a cell is a cell) with simple flat shapes, and annotate the parts that matter with leader lines. Use warm ramps for heat or energy, cool ones for cold or calm, green for living things, gray for structure. When the point is how it changes, make it an \`html\` block with the SVG inline and a play button or step control that animates it (CSS transitions or requestAnimationFrame; honor \`prefers-reduced-motion\`).`;

const CHART = `# Charts

## Pick the form
- Change over time: line (few series) or area (a total and its parts).
- Compare categories: bar, sorted by value unless the categories have an order; horizontal when labels are long.
- Part of a whole: stacked bar, or a pie/donut only with five slices or fewer.
- Distribution: histogram or box plot. Relationship between two measures: scatter. Two categorical dimensions: heatmap.
- One headline number: a \`.stat\` tile, perhaps with a sparkline.

## Vega-Lite (default for static data)
Write a complete spec in a \`vega-lite\` block; Somnio supplies theme, width (use \`"width": "container"\`), tooltips and export. Put the data inline under \`data.values\`. Use \`"tooltip": true\` or an explicit tooltip encoding, label axes with units, and sort bars with \`"sort": "-y"\`. Layer \`text\` marks for direct labels. Use \`params\` with \`bind\` for simple interactivity (a slider or dropdown) without writing JavaScript.

## Chart.js or D3 in html (when you need custom interaction)
\`\`\`html
<div style="position: relative; height: 300px;">
  <canvas id="c1" role="img" aria-label="Monthly signups, Jan to Jun">Signups rose from 120 to 410.</canvas>
</div>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<script>
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
Chart.defaults.color = css("--text-secondary");
Chart.defaults.borderColor = css("--border");
Chart.defaults.font.family = css("--font-sans");
new Chart(document.getElementById("c1"), {
  type: "line",
  data: { labels: ["Jan","Feb","Mar","Apr","May","Jun"], datasets: [{ label: "Signups", data: [120,180,230,260,350,410], borderColor: css("--series-1"), backgroundColor: css("--series-1"), tension: 0.3 }] },
  options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } }
});
</script>
\`\`\`
- Canvas libraries can't read CSS variables: resolve them with \`getComputedStyle\` as above.
- Wrap each canvas in a div with an explicit height and set \`maintainAspectRatio: false\`. Horizontal bars need about 36px per bar plus 80px.
- Give each chart a unique id. One legend at most; label series directly when there are two or three.
- D3: select inside your own container, size from \`container.clientWidth\`, and color with \`var(--series-N)\` via \`style("fill", "var(--series-1)")\`.

## Rules for every chart
- Labeled axes with units; tick labels formatted (\`1.2k\`, \`$3.4M\`, \`45%\`); years without thousands separators.
- Gridlines thin and neutral (\`--border\`); data in \`--series-*\`; text in \`--text-primary\` or \`--text-secondary\`. Never color text with a series color.
- Start bar axes at zero. Don't use dual y axes; use two charts.
- Highlight what matters (one series in \`--series-1\`, the rest in \`--text-muted\`) instead of coloring everything.
- Don't animate the first appearance; animate changes between states, briefly.
- Maps: draw real geography from a topology file (e.g. \`https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json\` or \`us-atlas@3/states-10m.json\`) with D3 and topojson-client; never hand-draw country shapes.`;

const MOCKUP = `# UI mockups

- Build real, inspectable UI in an \`html\` block with native elements and the pre-styled controls, not a picture of one.
- Contained mockups (a phone screen, a dialog, a card, a chat thread) sit on a backdrop: a \`--bg-neutral\` panel with \`border-radius: var(--radius-lg)\` and padding, or a simple device frame. Full-width ones (a dashboard, a settings page) need no backdrop.
- A modal or overlay must stay in normal flow: a wrapper with \`min-height: 420px\`, a translucent background and flex centering, with the dialog inside. Never \`position: fixed\`.
- Use realistic content: real-sounding names, plausible numbers, actual copy. No lorem ipsum.
- Cards: \`.card\`, or \`--surface-raised\` with a 1px \`--border\` and \`--radius-lg\`. Metric tiles: \`.stat\`. Badges: \`.badge c-green\` and so on.
- Grids: \`grid-template-columns: repeat(auto-fit, minmax(160px, 1fr))\` (the \`.grid\` helper), and \`minmax(0, 1fr)\` where content could overflow. Two columns at most when it must work on a phone-width frame.
- Icons from Tabler or Lucide (see the widget module). Avatars as initials in a circle with a ramp class.
- If the person is choosing between designs, show two or three variants stacked vertically with a short label each, and offer \`sendPrompt\` buttons to pick one.
- Interactive affordances should work: tabs switch (after load), toggles toggle, inputs accept text. Keep the first render meaningful without interaction.`;

const INTERACTIVE = `# Interactive explainers and simulations

- One dominant visual plus a compact row of controls above it. Controls: native \`input[type=range]\` with a visible label and live value, \`select\`, buttons, checkboxes.
- The visual responds immediately to every input; compute in JavaScript, no round trips. Use \`sendPrompt\` only for questions that need you to think.
- Show at most two or three live metrics (as \`.stat\` tiles or a single readout line), and only ones that change with the inputs.
- Animations: requestAnimationFrame or CSS transitions, a play/pause button for anything continuous, and honor \`prefers-reduced-motion\`.
- 3D: three.js as an ES module (\`<script type="module">import * as THREE from "https://esm.sh/three@0.170";\`), sized from the container, transparent clear color, OrbitControls from \`https://esm.sh/three@0.170/examples/jsm/controls/OrbitControls.js\`.
- Physics or math: compute with plain JavaScript; for symbolic math use math.js from a CDN. Render formulas in your reply, not in the widget.
- Steppers ("step 2 of 5") are fine once the block is complete; show the current step's visual and a one-line caption, with Back and Next buttons.
- Keep all state in the widget; persist it with \`somnio.state\` when it would be annoying to lose.
- Make the first frame meaningful: a sensible default state, already drawn, before any interaction.`;

const ART = `# Illustration and generative art

- Static illustration: an \`svg\` block with a viewBox sized to the composition and \`width="100%"\`. Flat shapes, a limited palette drawn from the ramps (or a deliberate custom palette that reads in both modes), and no text unless asked.
- Generative or animated art: an \`html\` block with a \`<canvas>\` sized to the container width (multiply by \`devicePixelRatio\` for sharpness) or an inline SVG, animated with requestAnimationFrame. p5.js works from \`https://cdn.jsdelivr.net/npm/p5@1/lib/p5.min.js\` (use instance mode bound to your own container).
- Seed randomness so a reload reproduces the piece, and offer a "new seed" button when variety is the point.
- Art may use a background of its own inside its canvas or a rounded panel; the outer container still stays transparent.
- Give the piece an accessible name (\`role="img"\` and \`aria-label\`).
- For an image file the person can keep, publish an artifact (svg or html) instead.`;

const ARTIFACT = `# Artifacts

\`artifact_publish\` makes a standalone page the person can open in Somnio's Artifacts view or any browser, keep, and share; it appears as a card in the chat. Publish one for substantial, self-contained work: an app or game, a dashboard, a report or document, a landing page, a slide-like presentation, a complex visualization, anything they will revisit or iterate on. For a quick visual that supports an answer, use a fenced block in the chat instead.

## Kinds
- \`html\`: a complete document. Scripts and styles inline or from CDNs (Tailwind's Play CDN, Chart.js, D3, three.js, anything on cdnjs, jsDelivr, unpkg or esm.sh). Network access works.
- \`react\`: one JSX/TSX file with a default-exported component (no required props). React 19. Import npm packages by bare name and they load from esm.sh at their latest version (\`recharts\`, \`lucide-react\`, \`d3\`, \`three\`, \`@react-three/fiber\`, \`framer-motion\`, \`lodash\`, \`mathjs\`, \`papaparse\`, \`xlsx\`, \`date-fns\`, \`zustand\`, \`chart.js\`, \`tone\`...); name a version only when you need that one (\`recharts@3\`). Tailwind classes work, with shadcn/ui's theme tokens (\`bg-background\`, \`text-muted-foreground\`, \`border-input\`, \`bg-primary\`...). shadcn/ui components import from \`@/components/ui/<name>\` (button, card, input, textarea, label, badge, separator, progress, skeleton, switch, checkbox, slider, tabs, select, alert, avatar, scroll-area, table, tooltip, dialog, alert-dialog, accordion, toggle, toggle-group, radio-group, popover, hover-card) and \`cn\` from \`@/lib/utils\`.
- \`markdown\`: a document; renders GitHub-flavored Markdown with code highlighting, KaTeX math (\`$...$\`, \`$$...$$\`) and \`mermaid\` code blocks.
- \`svg\`, \`mermaid\`, \`vega-lite\`, \`vega\`: a single image, diagram or chart.

## What the page can do
- Persistent storage: \`localStorage\` works and survives reloads (Somnio keeps it per artifact, across versions, up to 5 MB). Claude's async API works too: \`await window.storage.set(key, value)\`, \`await window.storage.get(key)\` (returns \`{ key, value }\` or null), \`window.storage.delete(key)\`, \`window.storage.list(prefix)\`. Use it for anything the person would hate to lose: game progress, notes, settings, entered data.
- \`window.somnio.sendPrompt(text)\` (or \`sendPrompt\`) sends a message to the conversation that made the artifact, from a click.
- Runtime errors are reported to Somnio, which offers the person a one-click "fix" that sends the error to you. When you get one, read the artifact with \`artifact_read\`, fix the cause, and publish a new version with the same id.
- It runs sandboxed in its own origin: it can't read the person's files or Somnio's data, and \`alert\`, \`confirm\` and popups work but are best avoided; use in-page UI.

## Building it well
- Make it complete and working on the first publish: real content, no placeholders or TODOs, every button wired. Prefer one file; inline small assets as data URLs.
- For anything visual, load the \`design\` module first and follow it: a deliberate direction for this subject, not a generic template.
- Responsive from 360px up, keyboard-usable, visible focus, honors \`prefers-color-scheme\` and \`prefers-reduced-motion\`.
- React: keep state in hooks, no \`<form>\` submits that reload (handle \`onSubmit\` with \`preventDefault\`), and don't rely on props being passed to the default export.
- Iterate by publishing new versions with the same \`id\` (\`artifact_read\` gets the current source); start a new artifact only for a different piece of work.
- Afterwards, tell the person in a sentence what it is and anything they need to know to use it; don't paste the source into the chat.`;

const DESIGN = `# Design direction

The following is Anthropic's frontend-design skill (Apache-2.0), used as written. In Somnio, "the client" is the person you're working with; screenshots are available through the browser tools when the session has them.

${FRONTEND_DESIGN}`;

const MODULES: Record<GuideModule, string> = {
  widget: WIDGET,
  diagram: DIAGRAM,
  chart: CHART,
  mockup: MOCKUP,
  interactive: INTERACTIVE,
  art: ART,
  artifact: ARTIFACT,
  design: DESIGN,
};

/** The guide for the modules asked for; the widget basics come first whenever a chat visual is involved. */
export function visualGuide(modules: readonly string[] | undefined): string {
  const asked = (modules ?? []).filter((m): m is GuideModule => (GUIDE_MODULES as readonly string[]).includes(m));
  const chat = asked.some((m) => m === "diagram" || m === "chart" || m === "mockup" || m === "interactive" || m === "art");
  const list = asked.length ? [...new Set<GuideModule>([...(chat ? (["widget"] as const) : []), ...asked])] : (["widget"] as GuideModule[]);
  const rest = GUIDE_MODULES.filter((m) => !list.includes(m));
  return `${list.map((m) => MODULES[m]).join("\n\n---\n\n")}\n\n---\nOther modules: ${rest.join(", ") || "none"}.`;
}
