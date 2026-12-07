/**
 * The page html and svg blocks in the chat render inside: Somnio's design tokens (light and dark),
 * pre-styled controls, color ramps, icons on demand, and a bridge to the app (size, prompts, links,
 * saved state, errors). The block's code arrives by postMessage, so it can draw while the agent is
 * still writing it; scripts run once, when the block is complete.
 *
 * Token and class names are the ones the visual_guide tool teaches (packages/server/src/visual-guide.ts);
 * Claude's and ChatGPT's inline-visual variable names are aliased so either habit renders.
 */

type Ramp = [string, string, string, string, string, string, string]; // 50 100 200 400 600 800 900
const RAMPS: Record<string, Ramp> = {
  gray: ["#fafaf9", "#f5f5f4", "#e7e5e4", "#a8a29e", "#57534e", "#292524", "#1c1917"],
  blue: ["#eff6ff", "#dbeafe", "#bfdbfe", "#60a5fa", "#2563eb", "#1e40af", "#1e3a8a"],
  teal: ["#f0fdfa", "#ccfbf1", "#99f6e4", "#2dd4bf", "#0d9488", "#115e59", "#134e4a"],
  green: ["#f0fdf4", "#dcfce7", "#bbf7d0", "#4ade80", "#16a34a", "#166534", "#14532d"],
  amber: ["#fffbeb", "#fef3c7", "#fde68a", "#fbbf24", "#d97706", "#92400e", "#78350f"],
  orange: ["#fff7ed", "#ffedd5", "#fed7aa", "#fb923c", "#ea580c", "#9a3412", "#7c2d12"],
  coral: ["#fff4f1", "#ffe1d9", "#fdc3b3", "#f58b6f", "#d4532f", "#8f2e17", "#6b220f"],
  red: ["#fef2f2", "#fee2e2", "#fecaca", "#f87171", "#dc2626", "#991b1b", "#7f1d1d"],
  pink: ["#fdf2f8", "#fce7f3", "#fbcfe8", "#f472b6", "#db2777", "#9d174d", "#831843"],
  purple: ["#f5f3ff", "#ede9fe", "#ddd6fe", "#a78bfa", "#7c3aed", "#5b21b6", "#4c1d95"],
};
const STOPS = [50, 100, 200, 400, 600, 800, 900];

const LIGHT = {
  surface: "#faf9f6",
  "surface-raised": "#ffffff",
  "surface-sunken": "#f3f1ec",
  "bg-neutral": "rgba(30, 25, 15, 0.05)",
  "text-primary": "#1f1d1a",
  "text-secondary": "#57534c",
  "text-muted": "#8f8a80",
  border: "rgba(30, 25, 15, 0.12)",
  "border-strong": "rgba(30, 25, 15, 0.24)",
  accent: "#6b5ce7",
  "accent-bg": "rgba(107, 92, 231, 0.12)",
  "accent-text": "#4b3fc4",
  success: "#2f9e6a",
  "success-bg": "rgba(47, 158, 106, 0.12)",
  "success-text": "#1d7049",
  warning: "#c98a1b",
  "warning-bg": "rgba(201, 138, 27, 0.14)",
  "warning-text": "#8a5c0c",
  danger: "#d14b4b",
  "danger-bg": "rgba(209, 75, 75, 0.12)",
  "danger-text": "#a52f2f",
  info: "#2563eb",
  "info-bg": "rgba(37, 99, 235, 0.1)",
  "info-text": "#1e40af",
  series: ["#4f6bed", "#e8833a", "#2fa37a", "#d6497f", "#8b5cf6", "#c9a227", "#3ba7c9", "#8c8579"],
};
const DARK: typeof LIGHT = {
  surface: "#1d1c1a",
  "surface-raised": "#2a2926",
  "surface-sunken": "#181715",
  "bg-neutral": "rgba(255, 250, 240, 0.06)",
  "text-primary": "#ecebe7",
  "text-secondary": "#b6b2a9",
  "text-muted": "#8a867e",
  border: "rgba(255, 250, 240, 0.12)",
  "border-strong": "rgba(255, 250, 240, 0.24)",
  accent: "#9286ff",
  "accent-bg": "rgba(146, 134, 255, 0.16)",
  "accent-text": "#c2b9ff",
  success: "#4cc191",
  "success-bg": "rgba(76, 193, 145, 0.14)",
  "success-text": "#8fe0bb",
  warning: "#e0a63c",
  "warning-bg": "rgba(224, 166, 60, 0.16)",
  "warning-text": "#f3cd85",
  danger: "#ec6b6b",
  "danger-bg": "rgba(236, 107, 107, 0.15)",
  "danger-text": "#f6a5a5",
  info: "#60a5fa",
  "info-bg": "rgba(96, 165, 250, 0.14)",
  "info-text": "#a9cdfb",
  series: ["#7b93f5", "#f09a5a", "#4cc196", "#e8739f", "#a585f9", "#dcbb4a", "#5ec2e0", "#a8a296"],
};

function tokens(t: typeof LIGHT, dark: boolean): string {
  const v: string[] = [];
  for (const [k, val] of Object.entries(t)) if (k !== "series") v.push(`--${k}:${val as string}`);
  t.series.forEach((c, i) => v.push(`--series-${i + 1}:${c}`, `--viz-series-${i + 1}:${c}`));
  const alias: Record<string, string> = {
    // Claude's inline-visual names.
    "surface-0": "surface-sunken",
    "surface-1": "surface",
    "surface-2": "surface-raised",
    "bg-accent": "accent-bg",
    "bg-success": "success-bg",
    "bg-warning": "warning-bg",
    "bg-danger": "danger-bg",
    "bg-info": "info-bg",
    "text-accent": "accent-text",
    "text-success": "success-text",
    "text-warning": "warning-text",
    "text-danger": "danger-text",
    "text-info": "info-text",
    "border-accent": "accent",
    "border-success": "success",
    "border-warning": "warning",
    "border-danger": "danger",
    "border-stronger": "text-muted",
    "fill-accent": "accent",
    "fill-ghost-hover": "bg-neutral",
    // ChatGPT/Codex and shadcn names.
    background: "surface",
    foreground: "text-primary",
    card: "surface-raised",
    "card-foreground": "text-primary",
    popover: "surface-raised",
    "popover-foreground": "text-primary",
    primary: "text-primary",
    "primary-foreground": "surface-raised",
    secondary: "bg-neutral",
    "secondary-foreground": "text-primary",
    muted: "bg-neutral",
    "muted-foreground": "text-secondary",
    "accent-foreground": "accent-text",
    destructive: "danger",
    "destructive-foreground": "surface-raised",
    input: "border-strong",
    ring: "accent",
  };
  for (const [k, to] of Object.entries(alias)) v.push(`--${k}:var(--${to})`);
  for (const [name, ramp] of Object.entries(RAMPS)) ramp.forEach((c, i) => v.push(`--${name}-${STOPS[i]}:${c}`));
  for (const [k, name] of Object.entries({ blue: "blue", orange: "orange", green: "green", red: "red", purple: "purple", yellow: "amber", teal: "teal", pink: "pink" })) v.push(`--${k}:var(--${name}-${dark ? 400 : 600})`);
  return v.join(";");
}

function rampCss(): string {
  const out: string[] = [];
  const shapes = ["rect", "circle", "ellipse", "polygon", "path"];
  for (const name of Object.keys(RAMPS)) {
    const c = `.c-${name}`;
    const v = (s: number) => `var(--${name}-${s})`;
    // SVG: fill and stroke on shapes (in a ramp group, or the shape itself), readable text inside.
    const svgShape = shapes.map((s) => `svg ${c} ${s}:not([fill]),svg ${s}${c}`).join(",");
    const svgText = `svg ${c} text`;
    out.push(`${svgShape}{fill:${v(50)};stroke:${v(600)}}`);
    out.push(`${svgText},${svgText}.t,${svgText}.th{fill:${v(800)}}${svgText}.ts{fill:${v(600)}}`);
    out.push(`[data-mode=dark] :is(${svgShape}){fill:${v(800)};stroke:${v(200)}}`);
    out.push(`[data-mode=dark] :is(${svgText},${svgText}.t,${svgText}.th){fill:${v(100)}}[data-mode=dark] ${svgText}.ts{fill:${v(200)}}`);
    // HTML: a soft tint with a matching border and text.
    out.push(`${c}:not(svg *){background:${v(50)};color:${v(800)};border-color:${v(200)}}`);
    out.push(`[data-mode=dark] ${c}:not(svg *){background:color-mix(in srgb,${v(800)} 55%,transparent);color:${v(100)};border-color:${v(600)}}`);
  }
  return out.join("\n");
}

const BASE = `
*,*::before,*::after{box-sizing:border-box}
html{color-scheme:light;background:transparent;--radius:8px;--radius-lg:12px;--font-sans:ui-sans-serif,-apple-system,"Segoe UI Variable Text","Segoe UI",Inter,Roboto,"Helvetica Neue",sans-serif;--font-serif:ui-serif,Georgia,"Times New Roman",serif;--font-voice:var(--font-serif);--font-mono:ui-monospace,"Cascadia Code","SF Mono",Menlo,Consolas,monospace;--font-size-base:15px;--pad-sm:8px;--pad-md:12px;--pad-lg:16px;--pad-xl:24px;--gap-xs:4px;--gap-sm:8px;--gap-md:12px;--gap-lg:16px;--gap-xl:24px}
html[data-mode=dark]{color-scheme:dark}
body{margin:0;display:flow-root;font:400 15px/1.6 var(--font-sans);color:var(--text-primary);background:transparent;-webkit-font-smoothing:antialiased;overflow:hidden}
h1,h2,h3,h4{color:var(--text-primary);font-weight:600;line-height:1.3;margin:0 0 .5em}h1{font-size:22px}h2{font-size:18px}h3{font-size:16px}h4{font-size:15px}
p{margin:0 0 .75em}a{color:var(--accent-text)}small,.small{font-size:13px}.muted{color:var(--text-secondary)}.mono,code,kbd,pre{font-family:var(--font-mono)}
code{font-size:.9em;background:var(--bg-neutral);padding:1px 5px;border-radius:5px}pre{background:var(--bg-neutral);padding:12px;border-radius:var(--radius);overflow:auto;font-size:13px}pre code{background:none;padding:0}
hr{border:0;border-top:1px solid var(--border);margin:1rem 0}
button,input,select,textarea{font:inherit;color:inherit}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px;padding:0 12px;border:1px solid var(--border-strong);border-radius:var(--radius);background:transparent;cursor:pointer;font-size:14px;transition:background .12s,transform .06s}
button:hover{background:var(--bg-neutral)}button:active{transform:scale(.98)}button:disabled{opacity:.5;cursor:default}
button.primary,.btn-primary{background:var(--text-primary);color:var(--surface-raised);border-color:transparent}button.primary:hover,.btn-primary:hover{opacity:.88;background:var(--text-primary)}
button[aria-pressed=true],button.is-selected,button[aria-selected=true]{background:var(--accent-bg);border-color:var(--accent);color:var(--accent-text)}
input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=color]):not([type=file]),select,textarea{min-height:34px;padding:6px 10px;border:1px solid var(--border-strong);border-radius:var(--radius);background:var(--surface-raised);font-size:14px;outline:none}
textarea{min-height:72px;width:100%;resize:vertical}
input:focus-visible,select:focus-visible,textarea:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
input[type=range],input[type=checkbox],input[type=radio]{accent-color:var(--accent)}input[type=range]{cursor:pointer}
label{font-size:14px;color:var(--text-secondary)}
table{border-collapse:collapse;width:100%;font-size:14px}th{text-align:left;font-weight:500;font-size:13px;color:var(--text-secondary)}th,td{padding:6px 8px;border-bottom:1px solid var(--border)}td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
svg text{font-family:var(--font-sans)}svg .t{font-size:14px;fill:var(--text-primary)}svg .ts{font-size:12px;fill:var(--text-secondary)}svg .th{font-size:14px;font-weight:500;fill:var(--text-primary)}
.card{background:var(--surface-raised);border:1px solid var(--border);border-radius:var(--radius-lg);padding:1rem 1.25rem}
.stat{background:var(--bg-neutral);border-radius:var(--radius);padding:.85rem 1rem}.stat-label{font-size:13px;color:var(--text-secondary)}.stat-value{font-size:24px;font-weight:500;font-variant-numeric:tabular-nums;line-height:1.3}
.badge{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:1.5;padding:1px 8px;border-radius:999px;border:1px solid var(--border);background:var(--bg-neutral)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px}.row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.tabular-nums{font-variant-numeric:tabular-nums}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
i.ti{font-size:1.15em;line-height:1;vertical-align:-.12em}[data-lucide],svg.lucide{width:1.15em;height:1.15em;vertical-align:-.15em}
#somnio-error{margin-top:8px;font:12px/1.45 var(--font-mono);color:var(--danger-text);white-space:pre-wrap}
`;

/** Runs in the frame. Talks to the app only by postMessage; the app checks which frame sent each message. */
const BRIDGE = `(()=>{
const root=document.getElementById("somnio-root");
const post=(m)=>parent.postMessage(Object.assign({somnioWidget:1},m),"*");
let state=null,done=false,pending=null,frame=0;
const active=()=>!navigator.userActivation||navigator.userActivation.isActive;
const sendPrompt=(t)=>{if(typeof t==="string"&&t.trim()&&active())post({prompt:t.slice(0,8000)})};
const openLink=(u)=>{try{const url=new URL(String(u),"https://x.invalid/");if(/^(https?|mailto):$/.test(url.protocol)&&url.host!=="x.invalid")post({link:url.href})}catch{}};
window.sendPrompt=sendPrompt;window.openLink=openLink;
window.somnio={sendPrompt,openLink,state:{get:()=>state,set:(v)=>{let s;try{s=JSON.stringify(v??null)}catch{return false}if(s.length>16384)return false;state=v??null;post({state:s});return true}}};
window.openai={get widgetState(){return state},setWidgetState:async(v)=>{window.somnio.state.set(v)},sendFollowUpMessage:async(o)=>sendPrompt(typeof o==="string"?o:o&&o.prompt),openExternal:(o)=>openLink(typeof o==="string"?o:o&&o.href),get theme(){return document.documentElement.dataset.mode}};
document.addEventListener("click",(e)=>{const a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;const h=a.getAttribute("href");if(!h||h.startsWith("#"))return;e.preventDefault();openLink(a.href)},true);
const err=(e)=>{const t=String(e&&(e.message||e)||e);let box=document.getElementById("somnio-error");if(!box){box=document.createElement("div");box.id="somnio-error";document.body.append(box)}if(box.childElementCount<3){const d=document.createElement("div");d.textContent=t.slice(0,400);box.append(d)}post({error:t.slice(0,2000)})};
addEventListener("error",(e)=>err(e.error||e.message));addEventListener("unhandledrejection",(e)=>err(e.reason));
let h=0;const size=()=>{const v=Math.ceil(document.body.getBoundingClientRect().height);if(v!==h){h=v;post({height:v})}};
new ResizeObserver(size).observe(document.body);addEventListener("load",size);
let tabler=false,lucide=null;
const icons=()=>{if(!tabler&&root.querySelector("i.ti,[class*='ti-']")){tabler=true;const l=document.createElement("link");l.rel="stylesheet";l.href="https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3/dist/tabler-icons.min.css";document.head.append(l)}
if(done&&root.querySelector("[data-lucide]")){if(window.lucide&&window.lucide.createIcons)window.lucide.createIcons();else if(!lucide){lucide=document.createElement("script");lucide.src="https://cdn.jsdelivr.net/npm/lucide@0/dist/umd/lucide.min.js";lucide.onload=()=>window.lucide&&window.lucide.createIcons();document.head.append(lucide)}}};
const strip=(s)=>s.replace(/<script\\b[\\s\\S]*?(<\\/script\\s*>|$)/gi,"");
const run=async()=>{for(const old of [...root.querySelectorAll("script")]){const s=document.createElement("script");for(const a of old.attributes)s.setAttribute(a.name,a.value);s.textContent=old.textContent;const wait=s.src&&!old.hasAttribute("async")&&s.type!=="module"?new Promise((r)=>{s.onload=s.onerror=r}):null;if(s.src&&!old.hasAttribute("async"))s.async=false;old.replaceWith(s);if(wait)await wait}
document.dispatchEvent(new Event("DOMContentLoaded"));dispatchEvent(new Event("load"));icons();size()};
const draw=()=>{frame=0;const m=pending;pending=null;if(!m||done)return;if(m.final){done=true;root.innerHTML=m.html;icons();run()}else{root.innerHTML=strip(m.html);icons()}size()};
addEventListener("message",(e)=>{if(e.source!==parent)return;const m=e.data;if(!m||!m.somnioHost)return;
if(m.mode)document.documentElement.dataset.mode=m.mode;
if(typeof m.state==="string"&&!done){try{state=JSON.parse(m.state)}catch{}}
if(typeof m.html==="string"){pending={html:m.html,final:!!m.final};if(m.final)draw();else if(!frame)frame=requestAnimationFrame(draw)}});
post({ready:true});
})()`;

const CSS = `:root{${tokens(LIGHT, false)}}\n[data-mode=dark]{${tokens(DARK, true)}}\n${BASE}\n${rampCss()}`;

/** The shell page, without content: the app posts the block's code once the frame says it is ready. */
export function widgetShell(dark: boolean): string {
  return `<!doctype html><html data-mode="${dark ? "dark" : "light"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${CSS}</style></head><body><div id="somnio-root"></div><script>${BRIDGE}</script></body></html>`;
}
