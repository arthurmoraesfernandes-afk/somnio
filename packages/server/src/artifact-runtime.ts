/**
 * What every served artifact page gets on top of its own code: persistent storage (a page runs in an
 * opaque origin, where the browser's localStorage throws), error reporting and follow-up prompts to
 * the app that shows it, and, for React artifacts, shadcn/ui-style components under `@/components/ui/*`.
 */

const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/** The most an artifact may keep in its storage. */
export const MAX_ARTIFACT_STORAGE = 5 * 1024 * 1024;

/**
 * The bridge script, first in the page's <head>. Storage starts from the snapshot the server inlines and
 * saves the whole snapshot back (debounced) with a plain POST, which an opaque origin may send. It backs
 * localStorage, sessionStorage (in memory), and the window.storage API Claude's artifacts use.
 */
export function bridgeScript(id: string, initial: Record<string, string>): string {
  return `<script>(()=>{
const ID=${json(id)},URL_=${json(`/a/${id}/storage`)},data=new Map(Object.entries(${json(initial)}));
let timer=0,changed=new Map(),cleared=false;
const flush=(now)=>{if(!changed.size&&!cleared)return;const set={},del=[];for(const [k,v] of changed)v===null?del.push(k):set[k]=v;const body=JSON.stringify({clear:cleared,set,del});changed=new Map();cleared=false;try{fetch(URL_,{method:"POST",mode:"no-cors",keepalive:!!now&&body.length<60000,body}).catch(()=>{})}catch{}};
const save=(k,v)=>{if(k===undefined){cleared=true;changed=new Map()}else changed.set(k,v);clearTimeout(timer);timer=setTimeout(flush,150)};
addEventListener("pagehide",()=>flush(true));
const make=(m,persist)=>{const api={getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v));persist&&save(String(k),String(v))},removeItem:k=>{m.delete(String(k));persist&&save(String(k),null)},clear:()=>{m.clear();persist&&save()},key:i=>[...m.keys()][i]??null,get length(){return m.size}};
return new Proxy(api,{get:(t,k)=>k in t?t[k]:typeof k==="string"&&m.has(k)?m.get(k):undefined,set:(t,k,v)=>{if(k in t)return false;t.setItem(k,v);return true},deleteProperty:(t,k)=>{t.removeItem(k);return true},has:(t,k)=>k in t||m.has(k),ownKeys:()=>[...m.keys()],getOwnPropertyDescriptor:(t,k)=>m.has(k)?{value:m.get(k),enumerable:true,configurable:true,writable:true}:undefined})};
const local=make(data,true),session=make(new Map(),false);
for(const [k,v] of [["localStorage",local],["sessionStorage",session]]){try{window[k].length}catch{try{Object.defineProperty(window,k,{configurable:true,get:()=>v})}catch{}}}
const ok=(k)=>{if(typeof k!=="string"||!k)throw new Error("storage keys are non-empty strings")};
window.storage={
get:async(k)=>{ok(k);return data.has(k)?{key:k,value:data.get(k),shared:false}:null},
set:async(k,v)=>{ok(k);const s=typeof v==="string"?v:JSON.stringify(v);data.set(k,s);save(k,s);return{key:k,value:s,shared:false}},
delete:async(k)=>{ok(k);const had=data.delete(k);save(k,null);return{key:k,deleted:had,shared:false}},
list:async(p)=>({keys:[...data.keys()].filter(k=>!p||k.startsWith(p)),prefix:p,shared:false})};
const up=(m)=>{try{if(parent!==window)parent.postMessage(Object.assign({somnioArtifact:ID},m),"*")}catch{}};
const text=(e)=>String(e&&(e.stack||e.message)||e);
addEventListener("error",(e)=>up({error:text(e.error||e.message)}));
addEventListener("unhandledrejection",(e)=>up({error:text(e.reason)}));
const prompt=(t)=>{if(typeof t==="string"&&t.trim()&&(!navigator.userActivation||navigator.userActivation.isActive))up({prompt:t.slice(0,8000)})};
window.somnio={sendPrompt:prompt,reportError:(e)=>up({error:text(e)})};
window.sendPrompt??=prompt;
})()</script>`;
}

/** Puts the bridge first in an HTML document, after its doctype, <html> and <head> tags where present. */
export function injectBridge(html: string, bridge: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + bridge + html.slice(head.index + head[0].length);
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${bridge}</head>` + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + bridge + html.slice(doctype[0].length);
  return bridge + html;
}

/**
 * Tailwind (Play CDN) set up with shadcn/ui's theme tokens, so `bg-background`, `text-muted-foreground`,
 * `border-input` and the like work, in light and dark.
 */
export const TAILWIND_SETUP = `<script>tailwind.config={darkMode:"media",theme:{extend:{colors:{border:"hsl(var(--border))",input:"hsl(var(--input))",ring:"hsl(var(--ring))",background:"hsl(var(--background))",foreground:"hsl(var(--foreground))",primary:{DEFAULT:"hsl(var(--primary))",foreground:"hsl(var(--primary-foreground))"},secondary:{DEFAULT:"hsl(var(--secondary))",foreground:"hsl(var(--secondary-foreground))"},destructive:{DEFAULT:"hsl(var(--destructive))",foreground:"hsl(var(--destructive-foreground))"},muted:{DEFAULT:"hsl(var(--muted))",foreground:"hsl(var(--muted-foreground))"},accent:{DEFAULT:"hsl(var(--accent))",foreground:"hsl(var(--accent-foreground))"},popover:{DEFAULT:"hsl(var(--popover))",foreground:"hsl(var(--popover-foreground))"},card:{DEFAULT:"hsl(var(--card))",foreground:"hsl(var(--card-foreground))"}},borderRadius:{lg:"var(--radius)",md:"calc(var(--radius) - 2px)",sm:"calc(var(--radius) - 4px)"}}}}</script>
<style>:root{--background:0 0% 100%;--foreground:240 10% 3.9%;--card:0 0% 100%;--card-foreground:240 10% 3.9%;--popover:0 0% 100%;--popover-foreground:240 10% 3.9%;--primary:240 5.9% 10%;--primary-foreground:0 0% 98%;--secondary:240 4.8% 95.9%;--secondary-foreground:240 5.9% 10%;--muted:240 4.8% 95.9%;--muted-foreground:240 3.8% 46.1%;--accent:240 4.8% 95.9%;--accent-foreground:240 5.9% 10%;--destructive:0 84.2% 60.2%;--destructive-foreground:0 0% 98%;--border:240 5.9% 90%;--input:240 5.9% 90%;--ring:240 5.9% 10%;--radius:0.5rem}
@media (prefers-color-scheme:dark){:root{--background:240 10% 3.9%;--foreground:0 0% 98%;--card:240 10% 3.9%;--card-foreground:0 0% 98%;--popover:240 10% 3.9%;--popover-foreground:0 0% 98%;--primary:0 0% 98%;--primary-foreground:240 5.9% 10%;--secondary:240 3.7% 15.9%;--secondary-foreground:0 0% 98%;--muted:240 3.7% 15.9%;--muted-foreground:240 5% 64.9%;--accent:240 3.7% 15.9%;--accent-foreground:0 0% 98%;--destructive:0 62.8% 30.6%;--destructive-foreground:0 0% 98%;--border:240 3.7% 15.9%;--input:240 3.7% 15.9%;--ring:240 4.9% 83.9%}}
body{background:hsl(var(--background));color:hsl(var(--foreground))}</style>`;

/**
 * shadcn/ui's common components, small and dependency-free, for `@/components/ui/<name>` imports
 * (and `cn` from `@/lib/utils`). Same names, props and Tailwind classes as shadcn/ui, so code written
 * for Claude's artifacts, or for a shadcn project, renders here as written.
 */
export const UI_MODULE = String.raw`
import * as React from "react";
const h = React.createElement;
export function cn(...a) { const out = []; const add = (v) => { if (!v) return; if (typeof v === "string" || typeof v === "number") out.push(String(v)); else if (Array.isArray(v)) v.forEach(add); else if (typeof v === "object") for (const k in v) if (v[k]) out.push(k); }; a.forEach(add); return out.join(" "); }
const el = (tag, base, name) => { const C = React.forwardRef(({ className, asChild, children, ...p }, ref) => asChild && React.isValidElement(children) ? React.cloneElement(children, { ...p, ref, className: cn(base, className, children.props.className) }) : h(tag, { ref, className: cn(base, className), ...p }, children)); C.displayName = name; return C; };
export const cva = (base, cfg = {}) => (props = {}) => cn(base, ...Object.entries(cfg.variants || {}).map(([k, m]) => m[props[k] ?? (cfg.defaultVariants || {})[k]]), props.className);

const btn = cva("inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0", { variants: { variant: { default: "bg-primary text-primary-foreground hover:bg-primary/90", destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90", outline: "border border-input bg-background hover:bg-accent hover:text-accent-foreground", secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80", ghost: "hover:bg-accent hover:text-accent-foreground", link: "text-primary underline-offset-4 hover:underline" }, size: { default: "h-10 px-4 py-2", sm: "h-9 rounded-md px-3", lg: "h-11 rounded-md px-8", icon: "h-10 w-10" } }, defaultVariants: { variant: "default", size: "default" } });
export const buttonVariants = btn;
export const Button = React.forwardRef(({ className, variant, size, asChild, children, ...p }, ref) => asChild && React.isValidElement(children) ? React.cloneElement(children, { ...p, ref, className: cn(btn({ variant, size }), className, children.props.className) }) : h("button", { ref, className: btn({ variant, size, className }), ...p }, children));

export const Card = el("div", "rounded-lg border bg-card text-card-foreground shadow-sm", "Card");
export const CardHeader = el("div", "flex flex-col space-y-1.5 p-6", "CardHeader");
export const CardTitle = el("h3", "text-2xl font-semibold leading-none tracking-tight", "CardTitle");
export const CardDescription = el("p", "text-sm text-muted-foreground", "CardDescription");
export const CardContent = el("div", "p-6 pt-0", "CardContent");
export const CardFooter = el("div", "flex items-center p-6 pt-0", "CardFooter");

export const Input = React.forwardRef(({ className, ...p }, ref) => h("input", { ref, className: cn("flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50", className), ...p }));
export const Textarea = React.forwardRef(({ className, ...p }, ref) => h("textarea", { ref, className: cn("flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50", className), ...p }));
export const Label = el("label", "text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70", "Label");

const badge = cva("inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors", { variants: { variant: { default: "border-transparent bg-primary text-primary-foreground", secondary: "border-transparent bg-secondary text-secondary-foreground", destructive: "border-transparent bg-destructive text-destructive-foreground", outline: "text-foreground" } }, defaultVariants: { variant: "default" } });
export const badgeVariants = badge;
export const Badge = ({ className, variant, ...p }) => h("div", { className: badge({ variant, className }), ...p });

export const Separator = ({ className, orientation = "horizontal", decorative, ...p }) => h("div", { role: decorative ? "none" : "separator", "aria-orientation": orientation, className: cn("shrink-0 bg-border", orientation === "horizontal" ? "h-[1px] w-full" : "h-full w-[1px]", className), ...p });
export const Progress = ({ className, value = 0, indicatorClassName, ...p }) => h("div", { role: "progressbar", "aria-valuenow": value, "aria-valuemin": 0, "aria-valuemax": 100, className: cn("relative h-4 w-full overflow-hidden rounded-full bg-secondary", className), ...p }, h("div", { className: cn("h-full w-full flex-1 bg-primary transition-all", indicatorClassName), style: { transform: "translateX(-" + (100 - (Number(value) || 0)) + "%)" } }));
export const Skeleton = el("div", "animate-pulse rounded-md bg-muted", "Skeleton");

function useControlled(value, def, onChange) { const [inner, set] = React.useState(def); const v = value !== undefined ? value : inner; return [v, (n) => { if (value === undefined) set(n); onChange && onChange(n); }]; }

export const Switch = React.forwardRef(({ className, checked, defaultChecked = false, onCheckedChange, disabled, ...p }, ref) => { const [on, set] = useControlled(checked, defaultChecked, onCheckedChange); return h("button", { ref, type: "button", role: "switch", "aria-checked": on, "data-state": on ? "checked" : "unchecked", disabled, onClick: () => set(!on), className: cn("peer inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50", on ? "bg-primary" : "bg-input", className), ...p }, h("span", { className: cn("pointer-events-none block h-5 w-5 rounded-full bg-background shadow-lg ring-0 transition-transform", on ? "translate-x-5" : "translate-x-0") })); });
export const Checkbox = React.forwardRef(({ className, checked, defaultChecked = false, onCheckedChange, disabled, ...p }, ref) => { const [on, set] = useControlled(checked, defaultChecked, onCheckedChange); return h("button", { ref, type: "button", role: "checkbox", "aria-checked": on, "data-state": on ? "checked" : "unchecked", disabled, onClick: () => set(!on), className: cn("peer h-4 w-4 shrink-0 rounded-sm border border-primary ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 inline-flex items-center justify-center", on ? "bg-primary text-primary-foreground" : "", className), ...p }, on ? h("svg", { viewBox: "0 0 24 24", width: 12, height: 12, fill: "none", stroke: "currentColor", strokeWidth: 3 }, h("path", { d: "M20 6 9 17l-5-5" })) : null); });
export const Slider = React.forwardRef(({ className, value, defaultValue = [0], onValueChange, onValueCommit, min = 0, max = 100, step = 1, disabled, ...p }, ref) => { const [v, set] = useControlled(value, defaultValue, onValueChange); const n = Array.isArray(v) ? v[0] : v; return h("input", { ref, type: "range", min, max, step, value: n, disabled, onChange: (e) => set([Number(e.target.value)]), onPointerUp: (e) => onValueCommit && onValueCommit([Number(e.currentTarget.value)]), className: cn("w-full cursor-pointer disabled:cursor-not-allowed disabled:opacity-50", className), style: { accentColor: "hsl(var(--primary))" }, ...p }); });

const TabsCtx = React.createContext(null);
export const Tabs = ({ value, defaultValue, onValueChange, className, children, ...p }) => { const [v, set] = useControlled(value, defaultValue, onValueChange); return h(TabsCtx.Provider, { value: { v, set } }, h("div", { className, ...p }, children)); };
export const TabsList = el("div", "inline-flex h-10 items-center justify-center rounded-md bg-muted p-1 text-muted-foreground", "TabsList");
export const TabsTrigger = ({ value, className, children, ...p }) => { const t = React.useContext(TabsCtx); const on = t && t.v === value; return h("button", { type: "button", role: "tab", "aria-selected": on, "data-state": on ? "active" : "inactive", onClick: () => t && t.set(value), className: cn("inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50", on && "bg-background text-foreground shadow-sm", className), ...p }, children); };
export const TabsContent = ({ value, className, children, ...p }) => { const t = React.useContext(TabsCtx); return t && t.v === value ? h("div", { role: "tabpanel", className: cn("mt-2 ring-offset-background focus-visible:outline-none", className), ...p }, children) : null; };

const SelectCtx = React.createContext(null);
export const Select = ({ value, defaultValue, onValueChange, children, disabled }) => { const [v, set] = useControlled(value, defaultValue, onValueChange); const [open, setOpen] = React.useState(false); const labels = React.useRef({}); const ref = React.useRef(null); React.useEffect(() => { const f = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }; document.addEventListener("pointerdown", f); return () => document.removeEventListener("pointerdown", f); }, []); return h(SelectCtx.Provider, { value: { v, set: (n) => { set(n); setOpen(false); }, open, setOpen, labels, disabled } }, h("div", { ref, className: "relative" }, children)); };
export const SelectGroup = el("div", "", "SelectGroup");
export const SelectLabel = el("div", "py-1.5 pl-8 pr-2 text-sm font-semibold", "SelectLabel");
export const SelectSeparator = el("div", "-mx-1 my-1 h-px bg-muted", "SelectSeparator");
export const SelectValue = ({ placeholder }) => { const s = React.useContext(SelectCtx); return h("span", { className: s && s.v === undefined ? "text-muted-foreground" : "" }, s && s.v !== undefined ? (s.labels.current[s.v] ?? s.v) : placeholder); };
export const SelectTrigger = ({ className, children, ...p }) => { const s = React.useContext(SelectCtx); return h("button", { type: "button", disabled: s && s.disabled, "aria-expanded": s && s.open, onClick: () => s && s.setOpen(!s.open), className: cn("flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50", className), ...p }, children, h("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", strokeWidth: 2, className: "opacity-50" }, h("path", { d: "m6 9 6 6 6-6" }))); };
export const SelectContent = ({ className, children }) => { const s = React.useContext(SelectCtx); return h("div", { role: "listbox", hidden: !(s && s.open), className: cn("absolute z-50 mt-1 max-h-72 w-full min-w-[8rem] overflow-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md", className) }, children); };
export const SelectItem = ({ value, className, children, disabled }) => { const s = React.useContext(SelectCtx); if (s && typeof children === "string") s.labels.current[value] = children; const on = s && s.v === value; return h("div", { role: "option", "aria-selected": on, "aria-disabled": disabled, onClick: () => !disabled && s && s.set(value), className: cn("relative flex w-full cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 text-sm outline-none hover:bg-accent hover:text-accent-foreground", disabled && "pointer-events-none opacity-50", className) }, on ? h("span", { className: "absolute left-2 flex h-3.5 w-3.5 items-center justify-center" }, "✓") : null, children); };

const alert = cva("relative w-full rounded-lg border p-4 [&>svg~*]:pl-7 [&>svg+div]:translate-y-[-3px] [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:text-foreground", { variants: { variant: { default: "bg-background text-foreground", destructive: "border-destructive/50 text-destructive [&>svg]:text-destructive" } }, defaultVariants: { variant: "default" } });
export const Alert = ({ className, variant, ...p }) => h("div", { role: "alert", className: alert({ variant, className }), ...p });
export const AlertTitle = el("h5", "mb-1 font-medium leading-none tracking-tight", "AlertTitle");
export const AlertDescription = el("div", "text-sm [&_p]:leading-relaxed", "AlertDescription");

export const Avatar = el("span", "relative flex h-10 w-10 shrink-0 overflow-hidden rounded-full", "Avatar");
export const AvatarImage = ({ className, ...p }) => h("img", { className: cn("aspect-square h-full w-full", className), ...p });
export const AvatarFallback = el("span", "flex h-full w-full items-center justify-center rounded-full bg-muted", "AvatarFallback");
export const ScrollArea = el("div", "relative overflow-auto", "ScrollArea");
export const AspectRatio = ({ ratio = 1, style, ...p }) => h("div", { style: { aspectRatio: String(ratio), ...style }, ...p });

export const Table = ({ className, ...p }) => h("div", { className: "relative w-full overflow-auto" }, h("table", { className: cn("w-full caption-bottom text-sm", className), ...p }));
export const TableHeader = el("thead", "[&_tr]:border-b", "TableHeader");
export const TableBody = el("tbody", "[&_tr:last-child]:border-0", "TableBody");
export const TableFooter = el("tfoot", "border-t bg-muted/50 font-medium", "TableFooter");
export const TableRow = el("tr", "border-b transition-colors hover:bg-muted/50", "TableRow");
export const TableHead = el("th", "h-12 px-4 text-left align-middle font-medium text-muted-foreground", "TableHead");
export const TableCell = el("td", "p-4 align-middle", "TableCell");
export const TableCaption = el("caption", "mt-4 text-sm text-muted-foreground", "TableCaption");

const Pass = ({ children }) => h(React.Fragment, null, children);
export const TooltipProvider = Pass;
const TipCtx = React.createContext(null);
export const Tooltip = ({ children }) => { const [tip, setTip] = React.useState(null); return h(TipCtx.Provider, { value: { tip, setTip } }, h("span", { className: "relative inline-flex" }, children)); };
export const TooltipTrigger = ({ asChild, children }) => { const t = React.useContext(TipCtx); const props = { onMouseEnter: () => t && t.setTip(true), onMouseLeave: () => t && t.setTip(null), onFocus: () => t && t.setTip(true), onBlur: () => t && t.setTip(null) }; return asChild && React.isValidElement(children) ? React.cloneElement(children, props) : h("span", props, children); };
export const TooltipContent = ({ className, children }) => { const t = React.useContext(TipCtx); return t && t.tip ? h("div", { role: "tooltip", className: cn("absolute bottom-full left-1/2 z-50 mb-1 -translate-x-1/2 whitespace-nowrap rounded-md border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md", className) }, children) : null; };

const DialogCtx = React.createContext(null);
export const Dialog = ({ open, defaultOpen = false, onOpenChange, children }) => { const [o, set] = useControlled(open, defaultOpen, onOpenChange); return h(DialogCtx.Provider, { value: { o, set } }, children); };
export const DialogTrigger = ({ asChild, children }) => { const d = React.useContext(DialogCtx); const onClick = () => d && d.set(true); return asChild && React.isValidElement(children) ? React.cloneElement(children, { onClick }) : h("button", { type: "button", onClick }, children); };
export const DialogClose = ({ asChild, children }) => { const d = React.useContext(DialogCtx); const onClick = () => d && d.set(false); return asChild && React.isValidElement(children) ? React.cloneElement(children, { onClick }) : h("button", { type: "button", onClick }, children); };
export const DialogContent = ({ className, children }) => { const d = React.useContext(DialogCtx); if (!d || !d.o) return null; return h("div", { className: "fixed inset-0 z-50 flex items-center justify-center bg-black/80", onClick: (e) => e.target === e.currentTarget && d.set(false) }, h("div", { role: "dialog", className: cn("relative grid w-full max-w-lg gap-4 border bg-background p-6 shadow-lg sm:rounded-lg", className) }, children, h("button", { type: "button", "aria-label": "Close", onClick: () => d.set(false), className: "absolute right-4 top-4 rounded-sm opacity-70 hover:opacity-100" }, "✕"))); };
export const DialogHeader = el("div", "flex flex-col space-y-1.5 text-center sm:text-left", "DialogHeader");
export const DialogFooter = el("div", "flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2", "DialogFooter");
export const DialogTitle = el("h2", "text-lg font-semibold leading-none tracking-tight", "DialogTitle");
export const DialogDescription = el("p", "text-sm text-muted-foreground", "DialogDescription");
export { Dialog as AlertDialog, DialogTrigger as AlertDialogTrigger, DialogContent as AlertDialogContent, DialogHeader as AlertDialogHeader, DialogFooter as AlertDialogFooter, DialogTitle as AlertDialogTitle, DialogDescription as AlertDialogDescription, DialogClose as AlertDialogCancel, DialogClose as AlertDialogAction };

const AccCtx = React.createContext(null);
const ItemCtx = React.createContext(null);
export const Accordion = ({ type = "single", collapsible, value, defaultValue, onValueChange, className, children }) => { const multi = type === "multiple"; const [v, set] = useControlled(value, defaultValue ?? (multi ? [] : undefined), onValueChange); const isOpen = (k) => (multi ? (v || []).includes(k) : v === k); const toggle = (k) => set(multi ? (isOpen(k) ? v.filter((x) => x !== k) : [...(v || []), k]) : isOpen(k) ? (collapsible === false ? k : undefined) : k); return h(AccCtx.Provider, { value: { isOpen, toggle } }, h("div", { className }, children)); };
export const AccordionItem = ({ value, className, children }) => h(ItemCtx.Provider, { value }, h("div", { className: cn("border-b", className) }, children));
export const AccordionTrigger = ({ className, children }) => { const a = React.useContext(AccCtx); const k = React.useContext(ItemCtx); const on = a && a.isOpen(k); return h("h3", { className: "flex" }, h("button", { type: "button", "aria-expanded": on, "data-state": on ? "open" : "closed", onClick: () => a && a.toggle(k), className: cn("flex flex-1 items-center justify-between py-4 font-medium transition-all hover:underline", className) }, children, h("span", { className: cn("transition-transform", on && "rotate-180") }, "▾"))); };
export const AccordionContent = ({ className, children }) => { const a = React.useContext(AccCtx); const k = React.useContext(ItemCtx); return a && a.isOpen(k) ? h("div", { className: cn("overflow-hidden pb-4 pt-0 text-sm", className) }, children) : null; };

const ToggleGroupCtx = React.createContext(null);
export const Toggle = ({ pressed, defaultPressed = false, onPressedChange, className, ...p }) => { const [on, set] = useControlled(pressed, defaultPressed, onPressedChange); return h("button", { type: "button", "aria-pressed": on, "data-state": on ? "on" : "off", onClick: () => set(!on), className: cn("inline-flex h-10 items-center justify-center rounded-md px-3 text-sm font-medium transition-colors hover:bg-muted hover:text-muted-foreground", on && "bg-accent text-accent-foreground", className), ...p }); };
export const ToggleGroup = ({ type = "single", value, defaultValue, onValueChange, className, children }) => { const multi = type === "multiple"; const [v, set] = useControlled(value, defaultValue ?? (multi ? [] : ""), onValueChange); return h(ToggleGroupCtx.Provider, { value: { multi, v, set } }, h("div", { role: "group", className: cn("flex items-center justify-center gap-1", className) }, children)); };
export const ToggleGroupItem = ({ value, className, ...p }) => { const g = React.useContext(ToggleGroupCtx); const on = g && (g.multi ? g.v.includes(value) : g.v === value); return h("button", { type: "button", "aria-pressed": on, "data-state": on ? "on" : "off", onClick: () => g && g.set(g.multi ? (on ? g.v.filter((x) => x !== value) : [...g.v, value]) : on ? "" : value), className: cn("inline-flex h-10 items-center justify-center rounded-md px-3 text-sm font-medium transition-colors hover:bg-muted", on && "bg-accent text-accent-foreground", className), ...p }); };
export const RadioGroup = ({ value, defaultValue, onValueChange, className, children }) => { const [v, set] = useControlled(value, defaultValue, onValueChange); return h(ToggleGroupCtx.Provider, { value: { radio: true, v, set } }, h("div", { role: "radiogroup", className: cn("grid gap-2", className) }, children)); };
export const RadioGroupItem = ({ value, className, id, ...p }) => { const g = React.useContext(ToggleGroupCtx); const on = g && g.v === value; return h("button", { type: "button", role: "radio", id, "aria-checked": on, "data-state": on ? "checked" : "unchecked", onClick: () => g && g.set(value), className: cn("aspect-square h-4 w-4 rounded-full border border-primary text-primary ring-offset-background focus:outline-none focus-visible:ring-2 focus-visible:ring-ring inline-flex items-center justify-center", className), ...p }, on ? h("span", { className: "h-2.5 w-2.5 rounded-full bg-current" }) : null); };

const PopCtx = React.createContext(null);
export const Popover = ({ open, defaultOpen = false, onOpenChange, children }) => { const [o, set] = useControlled(open, defaultOpen, onOpenChange); return h(PopCtx.Provider, { value: { o, set } }, h("span", { className: "relative inline-block" }, children)); };
export const PopoverTrigger = ({ asChild, children }) => { const p = React.useContext(PopCtx); const onClick = () => p && p.set(!p.o); return asChild && React.isValidElement(children) ? React.cloneElement(children, { onClick }) : h("button", { type: "button", onClick }, children); };
export const PopoverContent = ({ className, children }) => { const p = React.useContext(PopCtx); return p && p.o ? h("div", { className: cn("absolute z-50 mt-2 w-72 rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-none", className) }, children) : null; };
export { Popover as HoverCard, PopoverTrigger as HoverCardTrigger, PopoverContent as HoverCardContent };
export const toast = (o) => console.info("toast", o);
export const useToast = () => ({ toast, toasts: [], dismiss: () => {} });
export const Toaster = () => null;
`;
