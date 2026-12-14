import { ArrowLeft, ArrowRight, RotateCw, X } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { BackHandler, Platform, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { WebView, type WebViewNavigation, type WebViewProps } from "react-native-webview";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import {
  PaneContentToolbar,
  ToolbarButton,
  paneContentToolbarIconSize,
} from "@/components/ui/pane-content-toolbar";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { usePaneContext } from "@/panels/pane-context";
import type { Theme } from "@/styles/theme";
import { createWorkspaceBrowser, useBrowserStore } from "../store";
import { isAllowedBrowserUrl, normalizeBrowserUrl } from "../store/state";

interface BrowserPaneProps {
  browserId: string;
  serverId: string;
  workspaceId: string;
  cwd: string | null;
  isInteractive?: boolean;
  onFocusPane?: () => void;
}

const BackIcon = withUnistyles(ArrowLeft);
const ForwardIcon = withUnistyles(ArrowRight);
const RefreshIcon = withUnistyles(RotateCw);
const StopIcon = withUnistyles(X);
const iconProps = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const Address = withUnistyles(EditingTextInput);
const addressProps = (theme: Theme) => ({ placeholderTextColor: theme.colors.foregroundMuted });

// WebView hands non-whitelisted links to the OS before consulting our callback.
const CHECK_ALL_ORIGINS = ["*"];
function allowNavigation({ url }: { url: string }) {
  return isAllowedBrowserUrl(url);
}

export function BrowserPane({ browserId, isInteractive, onFocusPane }: BrowserPaneProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const compact = useIsCompactFormFactor();
  const size = paneContentToolbarIconSize(compact);
  const active = useRetainedPanelActive();
  const { openTab } = usePaneContext();
  const browser = useBrowserStore((state) => state.browsersById[browserId]);
  const update = useBrowserStore((state) => state.updateBrowser);
  const webView = useRef<WebView>(null);
  const address = useRef<EditingTextInputHandle>(null);
  const url = browser?.url;
  // Android does not pass the initial source through onShouldStartLoadWithRequest.
  const source = useMemo(() => (url && isAllowedBrowserUrl(url) ? { uri: url } : null), [url]);
  const back = useCallback(() => webView.current?.goBack(), []);
  const forward = useCallback(() => webView.current?.goForward(), []);
  const reload = useCallback(() => webView.current?.reload(), []);
  const stop = useCallback(() => {
    webView.current?.stopLoading();
    update(browserId, { isLoading: false });
  }, [browserId, update]);

  useEffect(() => {
    if (Platform.OS !== "android" || !active || !isInteractive || !browser?.canGoBack) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      back();
      return true;
    });
    return () => subscription.remove();
  }, [active, back, browser?.canGoBack, isInteractive]);

  const syncAddress = useCallback(() => {
    if (url && !address.current?.isFocused()) address.current?.replaceText(url);
  }, [url]);
  useEffect(syncAddress, [syncAddress]);

  const navigate = useCallback(() => {
    const value = address.current?.getText().trim();
    if (!value) return;
    const next = normalizeBrowserUrl(value);
    if (!isAllowedBrowserUrl(next)) {
      toast.error(t("workspace.browser.errors.invalidUrl"));
      return;
    }
    if (next === url) reload();
    else update(browserId, { url: next, title: "", lastError: null, isLoading: true });
  }, [browserId, reload, t, toast, update, url]);

  const onNavigation = useCallback(
    (event: WebViewNavigation) => {
      if (!isAllowedBrowserUrl(event.url)) return;
      update(browserId, {
        url: event.url,
        title: event.title ?? "",
        isLoading: event.loading,
        canGoBack: event.canGoBack,
        canGoForward: event.canGoForward,
        lastError: null,
      });
    },
    [browserId, update],
  );
  const onOpenWindow = useCallback<NonNullable<WebViewProps["onOpenWindow"]>>(
    ({ nativeEvent }) => {
      if (!active || !isInteractive || !isAllowedBrowserUrl(nativeEvent.targetUrl)) return;
      const child = createWorkspaceBrowser({
        initialUrl: nativeEvent.targetUrl,
        routingMode: "local",
      });
      openTab({ kind: "browser", browserId: child.browserId });
    },
    [active, isInteractive, openTab],
  );
  const onError = useCallback<NonNullable<WebViewProps["onError"]>>(
    ({ nativeEvent }) => {
      update(browserId, { isLoading: false, lastError: nativeEvent.description });
    },
    [browserId, update],
  );
  const renderError = useCallback<NonNullable<WebViewProps["renderError"]>>(
    (_domain, _code, message) => (
      <View style={styles.error}>
        <Text style={styles.errorText}>{t("workspace.browser.errors.failedToLoad")}</Text>
        <Text selectable style={styles.errorText}>
          {message}
        </Text>
        <Button onPress={reload}>{t("common.actions.retry")}</Button>
      </View>
    ),
    [reload, t],
  );

  if (!browser) return null;
  return (
    <View style={styles.container} onTouchStart={onFocusPane}>
      <PaneContentToolbar style={styles.toolbar}>
        <ToolbarButton
          label={t("workspace.browser.controls.back")}
          disabled={!browser.canGoBack}
          onPress={back}
        >
          <BackIcon size={size} uniProps={iconProps} />
        </ToolbarButton>
        <ToolbarButton
          label={t("workspace.browser.controls.forward")}
          disabled={!browser.canGoForward}
          onPress={forward}
        >
          <ForwardIcon size={size} uniProps={iconProps} />
        </ToolbarButton>
        <Address
          ref={address}
          style={styles.address}
          uniProps={addressProps}
          initialValue={browser.url}
          accessibilityLabel={t("workspace.browser.controls.browserUrl")}
          placeholder={t("workspace.browser.controls.enterUrl")}
          autoCapitalize="none"
          autoCorrect={false}
          selectTextOnFocus
          keyboardType="url"
          returnKeyType="go"
          onSubmitEditing={navigate}
          onBlur={syncAddress}
        />
        <ToolbarButton
          label={
            browser.isLoading
              ? t("workspace.browser.controls.stopLoading")
              : t("workspace.browser.controls.refresh")
          }
          onPress={browser.isLoading ? stop : reload}
        >
          {browser.isLoading ? (
            <StopIcon size={size} uniProps={iconProps} />
          ) : (
            <RefreshIcon size={size} uniProps={iconProps} />
          )}
        </ToolbarButton>
      </PaneContentToolbar>
      {source ? (
        <WebView
          ref={webView}
          source={source}
          originWhitelist={CHECK_ALL_ORIGINS}
          onShouldStartLoadWithRequest={allowNavigation}
          onNavigationStateChange={onNavigation}
          onOpenWindow={onOpenWindow}
          onError={onError}
          renderError={renderError}
          allowFileAccess={false}
          geolocationEnabled={false}
          allowsBackForwardNavigationGestures
        />
      ) : (
        <Text style={styles.errorText}>{t("workspace.browser.errors.invalidUrl")}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.surface0 },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: theme.spacing[2],
    gap: theme.spacing[1],
  },
  address: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
    fontSize: theme.fontSize.sm,
    borderRadius: theme.borderRadius.lg,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
  },
  error: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[4],
  },
  errorText: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
