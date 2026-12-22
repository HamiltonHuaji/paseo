import { useMemo, useRef } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { useHtmlPreviewNavigationGuard } from "@/file-panels/html-preview-navigation";
import type { FrameProps } from "./bridge";

const ORIGINS = ["*"];

export function VisualizationFrame({ html, title, onMessage }: FrameProps) {
  const ref = useRef<WebView>(null);
  const source = useMemo(() => ({ html, baseUrl: "about:blank" }), [html]);
  const guard = useHtmlPreviewNavigationGuard(html);
  const receive = useStableEvent((event: WebViewMessageEvent) => {
    onMessage(event.nativeEvent.data, (id, ok) => {
      ref.current?.injectJavaScript(`window.__paseoReply?.(${id},${ok});true;`);
    });
  });
  return (
    <WebView
      ref={ref}
      source={source}
      accessibilityLabel={title}
      originWhitelist={ORIGINS}
      onShouldStartLoadWithRequest={guard}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      domStorageEnabled={false}
      thirdPartyCookiesEnabled={false}
      sharedCookiesEnabled={false}
      cacheEnabled={false}
      incognito
      nestedScrollEnabled
      onMessage={receive}
    />
  );
}
