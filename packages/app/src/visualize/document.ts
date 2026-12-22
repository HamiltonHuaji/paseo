import type { Kit } from "./source";
import { MAX_STATE_BYTES, type WidgetState } from "./bridge";

const REMOTE = [
  "https://cdnjs.cloudflare.com",
  "https://esm.sh",
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
  "https://fonts.bunny.net",
  "https://persistent.oaistatic.com/plugins/visualize/",
].join(" ");

function policy(online: boolean) {
  const assets = "blob: data:" + (online ? " " + REMOTE : "");
  return [
    "default-src 'none'",
    "connect-src blob: data:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "worker-src blob:",
    "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' " + assets,
    "style-src 'unsafe-inline' " + assets,
    "img-src " + assets,
    "font-src " + assets,
    "media-src " + assets,
  ].join("; ");
}

const BASIC_STYLE = `
:root{--font-size-base:14px;--background:Canvas;--foreground:CanvasText;
--muted-foreground:color-mix(in srgb,CanvasText 66%,Canvas);--muted:color-mix(in srgb,CanvasText 6%,Canvas);
--card:var(--muted);--border:color-mix(in srgb,CanvasText 20%,Canvas);
--blue:#438af4;--red:#e44b45;--green:#2d9f70;--orange:#df8535;--purple:#936adb;--yellow:#d9b22d;
--viz-series-1:var(--blue);--viz-series-2:var(--orange);--viz-series-3:var(--green);
--viz-series-4:var(--purple);--viz-series-5:var(--red);--viz-series-6:var(--yellow)}
body{font:var(--font-size-base)/1.5 system-ui;color:CanvasText;background:Canvas}
.viz-controls,.form-check{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.text-muted{color:var(--muted-foreground)}.text-small{font-size:.87em}.tabular-nums{font-variant-numeric:tabular-nums}
button,input,select{font:inherit}.card{padding:12px;background:var(--card);border-radius:8px}
`;

// Install the API before any authored script. Only acknowledgements travel back into
// the frame. Neither HTML nor a frame message can choose the host, chat or filename.
const BOOTSTRAP = String.raw`
(() => {
  const el = document.currentScript;
  const {token,theme,initial,maxBytes,native,allowed}=JSON.parse(document.getElementById("paseo-init").textContent);
  el.remove();
  document.getElementById("paseo-init").remove();
  const send = native
    ? window.ReactNativeWebView.postMessage.bind(window.ReactNativeWebView)
    : (data => parent.postMessage(data,"*"));
  const stringify=JSON.stringify.bind(JSON);
  const post = message => send(stringify({...message,token}));
  let lastInteraction=-Infinity;
  for (const event of ["pointerdown","click","input","change","keydown","touchstart"]) {
    addEventListener(event,e=>{if(e.isTrusted) lastInteraction=performance.now()},true);
  }
  const interactive=()=>performance.now()-lastInteraction<5000;
  const pending=new Map();
  let nextId=0;
  function request(message){
    return new Promise((resolve,reject)=>{
      const id=++nextId;
      const timeout=setTimeout(()=>{pending.delete(id); reject(Error("Host timed out"))},message.type==="state"?30000:300000);
      pending.set(id,ok=>{clearTimeout(timeout);ok||message.type==="follow"?resolve():reject(Error("State was not saved"))});
      post({...message,id});
    });
  }
  function finish(id,ok){pending.get(id)?.(ok);pending.delete(id)}
  if(native) window.__paseoReply=finish;
  else addEventListener("message",e=>{
    if(e.source===parent && e.data?.type==="paseo-reply") finish(e.data.id,e.data.ok);
  });
  function notify(globals) {
    dispatchEvent(new CustomEvent("openai:set_globals",{detail:{globals}}));
  }
  let current=initial;
  window.openai={
    widgetState:current,theme,visualizationTheme:theme,visualizationStyleVariables:{},
    statePersistence:"local",stateModelContext:"best-effort",
    async setWidgetState(next) {
      const obj=typeof next==="function"?next(current):next;
      if(!obj || typeof obj!=="object" || Array.isArray(obj) || obj.imageIds?.length) throw TypeError("Invalid widget state");
      const text=stringify({modelContent:obj.modelContent??null,privateContent:obj.privateContent??null},(_,value)=>{
        if(["undefined","symbol","function"].includes(typeof value) || (typeof value==="number"&&!Number.isFinite(value))) throw TypeError("Expected JSON");
        return value;
      });
      if(new TextEncoder().encode(text).length>maxBytes) throw TypeError("Widget state exceeds 16 KiB");
      const state=JSON.parse(text);
      current=state;
      window.openai.widgetState=state;
      const result=request({type:"state",state,interactive:interactive()});
      notify({widgetState:state});
      return result;
    },
    async sendFollowUpMessage({prompt,title}) {
      if(!interactive()) return;
      if(typeof prompt!=="string"||!prompt.trim()||prompt.length>8192) throw TypeError("Invalid prompt");
      return request({type:"follow",prompt,title:typeof title==="string"?title.slice(0,250):undefined});
    },
    openExternal({href}) {if(interactive()) post({type:"external",href})},
  };
  addEventListener("click",e=>{
    if(e.defaultPrevented) return;
    const link=e.target?.closest?.("a[href]");
    const href=link?.getAttribute("href")?.trim();
    if(!href || href.startsWith("#")) return;
    e.preventDefault();
    if(e.isTrusted && /^https?:\/\//i.test(href)) window.openai.openExternal({href});
  });
  addEventListener("keydown",e=>{if(e.key==="Escape"&&!e.defaultPrevented) post({type:"close"})});
  addEventListener("securitypolicyviolation",e=>{
    if(allowed.some(prefix=>e.blockedURI.startsWith(prefix)))post({type:"network"});
  });
  addEventListener("error",e=>{if(e.error || e.target?.tagName==="SCRIPT")post({type:"error"})},true);
  addEventListener("DOMContentLoaded",()=>{
    notify(window.openai);
    let previous=0;
    const measure=()=>{
      const height=Math.ceil(Math.max(document.body.scrollHeight,document.body.getBoundingClientRect().height));
      if(height>0 && previous!==height){previous=height;post({type:"height",height})}
    };
    new ResizeObserver(measure).observe(document.body);
    measure();
  });
})();
`;

function script(source: string) {
  return "<script>" + source.replace(/<\/script/gi, "<\\/script") + "</script>";
}

export function visualizationDocument(input: {
  fragment: string;
  kit: Kit | null;
  token: string;
  theme: "light" | "dark";
  initial: WidgetState | null;
  native: boolean;
  online: boolean;
}) {
  const { fragment, kit, theme, online } = input;
  const config = JSON.stringify({
    theme,
    token: input.token,
    initial: input.initial,
    native: input.native,
    maxBytes: MAX_STATE_BYTES,
    allowed: REMOTE.split(" ").map((origin) => (origin.endsWith("/") ? origin : origin + "/")),
  }).replace(/</g, "\\u003c");
  const css = (kit?.css || BASIC_STYLE).replace(/<\/style/gi, "<\\/style");
  const marker = "<!--__INLINE_VISUALIZATION_FRAGMENT__-->";
  const base = kit?.template.includes(marker) ? kit.template : marker;
  // The kit preloads a CDN icon library even for a plain, fully offline diagram.
  const template = /data-lucide|viz-carousel|\blucide\b/i.test(fragment)
    ? base
    : base.replace(
        /<script\b[^>]*\bid=["']codex-visualization-lucide["'][^>]*>\s*<\/script>/gi,
        "",
      );
  const bundled = kit && !/\/plugins\/visualize\/widgets\/[^/]+\/element\.js/.test(fragment);
  const calendar =
    bundled && /<viz-calendar\b/i.test(fragment) && !/\/calendar\.js/.test(fragment)
      ? script(kit.calendar)
      : "";
  const sources =
    bundled && /<dash-sources\b/i.test(fragment) && !/\/sources\.js/.test(fragment)
      ? script(kit.sources)
      : "";
  return `<!doctype html><html data-theme="${theme}"><head>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy(online)}">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}
html[data-theme]{color-scheme:${theme}}html>body{display:flow-root;margin:0;padding:2px}</style>
</head><body><script id="paseo-init" type="application/json">${config}</script>
${script(BOOTSTRAP)}${template.replace(marker, () => calendar + sources + fragment)}</body></html>`;
}
