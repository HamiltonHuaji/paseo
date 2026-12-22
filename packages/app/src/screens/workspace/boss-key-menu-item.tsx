import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { MenuItem, useMenuContext } from "@/components/ui/menu";
import { Shortcut } from "@/components/ui/shortcut";
import { useToast } from "@/contexts/toast-context";
import { useAppSettings } from "@/hooks/use-settings";
import type { BossKeyTarget } from "@/hooks/use-settings/storage";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";

export function BossKeyMenuItem({ target, testID }: { target: BossKeyTarget; testID: string }) {
  const { t } = useTranslation();
  const { settings, updateSettings, isLoading } = useAppSettings();
  const { setOpen } = useMenuContext("BossKeyMenuItem");
  const toast = useToast();
  const chord = useShortcutKeys("boss-key");
  const saved = settings.bossKeyTarget;
  const marked = saved?.serverId === target.serverId && saved.agentId === target.agentId;
  const { mutate, isPending, isError } = useMutation({
    networkMode: "always",
    mutationFn: (next: BossKeyTarget | null) => updateSettings({ bossKeyTarget: next }),
    onSuccess: (_, next) => {
      setOpen(false);
      const message = next
        ? t("workspace.tabs.toasts.bossKeySet")
        : t("workspace.tabs.toasts.bossKeyCleared");
      toast.show(message, { variant: "success" });
    },
  });
  const onSelect = useCallback(() => mutate(marked ? null : target), [marked, mutate, target]);
  const shortcut = useMemo(() => (chord ? <Shortcut chord={chord} /> : null), [chord]);
  return (
    <MenuItem
      testID={testID}
      disabled={isLoading}
      status={isPending ? "pending" : "idle"}
      description={isError ? t("common.errors.unableToSave") : undefined}
      trailing={shortcut}
      closeOnSelect={false}
      onSelect={onSelect}
    >
      {marked ? t("workspace.tabs.menu.clearBossKey") : t("workspace.tabs.menu.setBossKey")}
    </MenuItem>
  );
}
