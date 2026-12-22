import { useLayoutEffect, useMemo, useRef } from "react";
import type { FrameProps } from "./bridge";

export function VisualizationFrame({ html, title, onMessage }: FrameProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const url = useMemo(() => "data:text/html;charset=utf-8," + encodeURIComponent(html), [html]);
  useLayoutEffect(() => {
    const frame = ref.current;
    function receive(event: MessageEvent) {
      const source = frame?.contentWindow;
      if (!source || event.source !== source) return;
      onMessage(event.data, (id, ok) => {
        if (ref.current === frame) source.postMessage({ type: "paseo-reply", id, ok }, "*");
      });
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [html, onMessage]);
  return (
    <iframe
      ref={ref}
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      title={title}
      style={frameStyle}
    />
  );
}
const frameStyle = { display: "block", width: "100%", height: "100%", border: 0 };
