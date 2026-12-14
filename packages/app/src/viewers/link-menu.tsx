import { useState, type MouseEvent } from "react";
import { Dimensions, type GestureResponderEvent } from "react-native";
import { useTranslation } from "react-i18next";
import {
  buildViewerDeepLink,
  parseViewerDeepLink,
  type ViewerDeepLinkTarget,
} from "@getpaseo/protocol/viewer-deep-link";
import {
  useAssistantFileLinkEnvironment,
  type AssistantFileLinkResolverConfig,
} from "@/assistant-file-links/provider";
import { MenuItem, MenuSurface } from "@/components/ui/menu";
import { MenuContextProvider, useMenuState } from "@/components/ui/menu/menu-context";
import { isWeb } from "@/constants/platform";
import { canUseWorkspaceBrowser } from "@/desktop/browser/availability";
import { useStableEvent } from "@/hooks/use-stable-event";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { useOpenViewer } from "./use-open-viewer";

interface ViewerLink {
  href: string;
  target: ViewerDeepLinkTarget;
}

// One surface per workspace, shared by inline Markdown links and result rows.
export function useViewerLinkMenu({
  serverId,
  onOpenBrowserUrl,
  toast,
}: AssistantFileLinkResolverConfig) {
  const { t } = useTranslation();
  const [link, setLink] = useState<ViewerLink | null>(null);
  const state = useMenuState({ compactMode: "sheet" });
  const openViewer = useOpenViewer(toast);
  const showViewerMenu = useStableEvent(
    (href: string, point?: { pageX: number; pageY: number }) => {
      const target = parseViewerDeepLink(href);
      if (!target) return false;
      // Native Markdown reports the URL without coordinates. A wide tablet needs
      // an anchor even when the compact menu would have used a sheet.
      const { width, height } = Dimensions.get("window");
      state.setAnchorRect({
        x: point?.pageX ?? width / 2,
        y: point?.pageY ?? height / 2,
        width: 0,
        height: 0,
      });
      setLink({ href, target });
      state.setOpen(true);
      return true;
    },
  );
  const openInApp = useStableEvent(() => {
    if (!link || !onOpenBrowserUrl) return;
    openViewer({
      ...link.target,
      openInApp: { workspaceServerId: serverId, openUrl: onOpenBrowserUrl },
    });
  });
  const openExternal = useStableEvent(() => {
    if (link) openViewer(link.target);
  });
  const copyLink = useStableEvent(() => {
    if (!link) return;
    void copyToClipboard(link.href)
      .then(() => toast?.copied())
      .catch(() => toast?.error(t("workspace.tabs.toasts.copyFailed")));
  });
  return {
    showViewerMenu: onOpenBrowserUrl && canUseWorkspaceBrowser() ? showViewerMenu : undefined,
    menu:
      state.open && link ? (
        <MenuContextProvider value={state}>
          <MenuSurface sheetTitle={link.href} testID="viewer-link-menu">
            <MenuItem onSelect={openInApp} testID="viewer-link-open-in-app">
              {t("workspace.browser.openInApp")}
            </MenuItem>
            <MenuItem onSelect={openExternal}>{t("workspace.browser.openExternal")}</MenuItem>
            <MenuItem onSelect={copyLink}>{t("workspace.browser.copyLink")}</MenuItem>
          </MenuSurface>
        </MenuContextProvider>
      ) : null,
  };
}

export function useViewerMenuTrigger(target: ViewerDeepLinkTarget, enabled: boolean) {
  const { onViewerMenu } = useAssistantFileLinkEnvironment();
  const show = useStableEvent(() => onViewerMenu?.(buildViewerDeepLink(target)));
  const onContextMenu = useStableEvent((event: MouseEvent) => {
    if (onViewerMenu?.(buildViewerDeepLink(target), event)) {
      event.preventDefault();
      event.stopPropagation();
    }
  });
  const onLongPress = useStableEvent((event: GestureResponderEvent) => {
    onViewerMenu?.(buildViewerDeepLink(target), event.nativeEvent);
  });
  if (!enabled || !onViewerMenu) return { trigger: {}, show: undefined };
  return { trigger: isWeb ? { onContextMenu } : { onLongPress }, show };
}
