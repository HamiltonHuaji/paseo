import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import type { ToastApi } from "@/components/toast-host";
import type { ViewerDeepLinkTarget } from "@getpaseo/protocol/viewer-deep-link";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openHostViewer, type ViewerBrowserDestination } from "./open-from-host";

interface ViewerRequest extends ViewerDeepLinkTarget {
  openInApp?: ViewerBrowserDestination;
}

export function useOpenViewer(toast?: ToastApi | null) {
  const { t } = useTranslation();
  const mutation = useMutation({
    mutationFn: ({ serverId, path, openInApp }: ViewerRequest) =>
      openHostViewer(serverId, path, openInApp),
    onMutate: () => {
      toast?.show(t("workspace.browser.openingViewer"), {
        durationMs: null,
        testID: "viewer-link-opening",
      });
    },
    onSuccess: () => {
      toast?.show(t("workspace.browser.viewerOpened"), { variant: "success" });
    },
    onError: (error) => {
      toast?.show(t("workspace.browser.viewerError", { message: error.message }), {
        variant: "error",
        durationMs: null,
        testID: "viewer-link-error",
      });
    },
  });
  return useStableEvent((target: ViewerRequest) => {
    if (!mutation.isPending) mutation.mutate(target);
  });
}
