import { memo, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ExternalLink, Globe, Maximize2, Paperclip, RotateCw, X } from "lucide-react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { markdownCopyDataSet } from "@/assistant-selection-copy/markup";
import { useAssistantFileLinkActions } from "@/assistant-file-links";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { isNative } from "@/constants/platform";
import { useFetchQuery } from "@/data/query";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { Theme } from "@/styles/theme";
import { confirmDialog } from "@/utils/confirm-dialog";
import { openExternalUrl } from "@/utils/open-external-url";
import { WindowSafeArea } from "@/window-layout";
import { parseWidgetEvent, type WidgetState, type WidgetEvent } from "./bridge";
import { visualizationDocument } from "./document";
import { sendFollowUp } from "./follow-up";
import { VisualizationFrame } from "./frame";
import type { VisualizationReference } from "./reference";
import {
  type SelectionTarget,
  stageSelection,
  visualizationAttachment,
  visualizationScope,
} from "./selection";
import { loadFragment, loadKit, type Kit } from "./source";
import { readWidget, saveWidget } from "./storage";

interface WidgetProps {
  reference: VisualizationReference;
  client?: DaemonClient | null;
  serverId: string;
  agentId: string;
  messageId: string;
  workspaceRoot?: string;
  readOnly: boolean;
}

function Widget({
  reference,
  client,
  serverId,
  agentId,
  messageId,
  workspaceRoot,
  readOnly,
  colorScheme = "light",
}: WidgetProps & { colorScheme?: "light" | "dark" }) {
  const { t } = useTranslation();
  const files = useAssistantFileLinkActions();
  const active = useRetainedPanelActive();
  const scope = visualizationScope(serverId, agentId);
  const { path, index } = reference;
  const title = reference.title?.trim() || path.split(/[\\/]/).pop() || "Visualize";
  const id = JSON.stringify([scope, messageId, index, path]);
  const source = useFetchQuery({
    queryKey: ["visualize", id],
    enabled: !!client && active,
    queryFn: () => loadFragment(client!, path, workspaceRoot),
    dataShape: "value",
    immutableWhen: () => true,
    retry: false,
    refetchOnReconnect: true,
  });
  const kit = useFetchQuery({
    queryKey: ["visualize-kit", serverId],
    enabled: !!client && active,
    queryFn: () => loadKit(client!),
    dataShape: "value",
    immutableWhen: () => true,
    retry: false,
  });
  const openFile = useStableEvent(() =>
    files.open({ href: path, sourceType: "inline-code" }, "preferred"),
  );
  const retry = useStableEvent(() => void source.refetch());
  const target = useMemo(() => ({ scope, id, path, title }), [scope, id, path, title]);
  if (!source.data || kit.isPending) {
    return (
      <View style={styles.toolbar}>
        <Text numberOfLines={2} style={styles.caption}>
          {source.isError ? t("message.visualize.failed", { title }) : t("common.loading")}
        </Text>
        {source.isError ? (
          <Button size="sm" onPress={retry}>
            {t("common.actions.retry")}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          leftIcon={ExternalLink}
          onPress={openFile}
          accessibilityLabel={t("message.actions.openFile")}
        />
      </View>
    );
  }
  const storageKey = JSON.stringify(["visualize-state", id, source.data.revision]);
  return (
    <LoadedWidget
      key={storageKey}
      storageKey={storageKey}
      target={target}
      serverId={serverId}
      agentId={agentId}
      readOnly={readOnly}
      wide={reference.wide}
      active={active}
      theme={colorScheme}
      openFile={openFile}
      fragment={source.data.html}
      kit={kit.data ?? null}
    />
  );
}

const ThemedWidget = withUnistyles(Widget);
const mapTheme = (theme: Theme) => ({ colorScheme: theme.colorScheme });
export const Visualization = memo(function Visualization(props: WidgetProps) {
  return <ThemedWidget {...props} uniProps={mapTheme} />;
});

interface LoadedProps {
  target: SelectionTarget;
  storageKey: string;
  serverId: string;
  agentId: string;
  theme: "light" | "dark";
  readOnly: boolean;
  active: boolean;
  wide: boolean;
  openFile: () => void;
  fragment: string;
  kit: Kit | null;
}

function LoadedWidget({
  target,
  storageKey,
  serverId,
  agentId,
  theme,
  readOnly,
  active,
  wide,
  openFile,
  fragment,
  kit,
}: LoadedProps) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const saved = useFetchQuery({
    queryKey: ["visualize-state", storageKey],
    queryFn: () => readWidget(storageKey),
    dataShape: "value",
    immutableWhen: () => true,
    retry: false,
  });
  const [height, setHeight] = useState(240);
  const [fullscreen, setFullscreen] = useState(false);
  const [online, setOnline] = useState(false);
  const [networkBlocked, setNetworkBlocked] = useState(false);
  const [failure, setFailure] = useState<"render" | "save" | "send" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const asking = useRef(false);
  const current = useRef<WidgetState | null>(null);
  const latest = () => current.current ?? saved.data ?? null;
  const persist = async (state: WidgetState) => {
    try {
      await saveWidget(storageKey, state);
      cache.setQueryData(["visualize-state", storageKey], state);
      setFailure((reason) => (reason === "save" ? null : reason));
      return true;
    } catch {
      setFailure("save");
      return false;
    }
  };
  const close = useStableEvent(() => setFullscreen(false));
  const confirmAction = async (event: Extract<WidgetEvent, { type: "follow" | "external" }>) => {
    if (asking.current || (readOnly && event.type === "follow")) return false;
    asking.current = true;
    try {
      const follow = event.type === "follow";
      const selection = visualizationAttachment(target, latest());
      const ok = await confirmDialog({
        title: t(follow ? "message.visualize.send" : "message.visualize.openLink"),
        message: follow
          ? [event.title, event.prompt, selection.attachment.text].filter(Boolean).join("\n\n")
          : event.href,
        confirmLabel: t(follow ? "composer.input.send" : "message.visualize.openLink"),
        cancelLabel: t("common.actions.cancel"),
      });
      if (!ok) return false;
      if (follow) await sendFollowUp({ serverId, agentId, prompt: event.prompt, selection });
      else await openExternalUrl(event.href);
      return true;
    } catch {
      setFailure("send");
      return false;
    } finally {
      asking.current = false;
    }
  };
  const onEvent = useStableEvent(async (event: WidgetEvent): Promise<boolean> => {
    if (!active) return false;
    switch (event.type) {
      case "height":
        if (!fullscreen) setHeight(Math.max(64, Math.min(720, Math.ceil(event.height))));
        return true;
      case "close":
        close();
        return true;
      case "error":
        setFailure("render");
        return false;
      case "network":
        setNetworkBlocked(true);
        return false;
      case "state": {
        current.current = event.state;
        if (event.interactive && !readOnly) stageSelection(target, event.state);
        if (saved.isError) return false;
        return persist(event.state);
      }
      case "follow":
      case "external": {
        return confirmAction(event);
      }
    }
  });

  const toggle = useStableEvent(() => setFullscreen((value) => !value));
  const showFile = useStableEvent(() => {
    close();
    openFile();
  });
  const attach = useStableEvent(() => {
    const state = latest();
    if (state) stageSelection(target, state);
  });
  const frameStyle = useMemo(() => ({ height }), [height]);
  const placeholder = useMemo(() => ({ height: height + 40 }), [height]);
  const reload = useStableEvent(() => {
    if (saved.isError) {
      void saved.refetch();
      return;
    }
    if (failure === "save" && current.current) {
      void persist(current.current);
      return;
    }
    if (networkBlocked && !online) setOnline(true);
    setFailure(null);
    setAttempt((n) => n + 1);
  });
  let message = t("message.visualize.failed", { title: target.title });
  if (saved.isError || failure === "save") message = t("message.visualize.saveFailed");
  else if (failure === "send") message = t("composer.errors.failedToSend");
  let notice = null;
  if (networkBlocked && !online)
    notice = (
      <Button size="sm" leftIcon={Globe} onPress={reload}>
        {t("message.visualize.online")}
      </Button>
    );
  else if (failure || saved.isError)
    notice = (
      <View style={styles.toolbar}>
        <Text style={styles.caption}>{message}</Text>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={RotateCw}
          accessibilityLabel={t("common.actions.retry")}
          onPress={reload}
        />
      </View>
    );
  const toolbar = (
    <View style={styles.toolbar}>
      <Text style={styles.caption} numberOfLines={1}>
        {target.title}
      </Text>
      {!readOnly && saved.data?.modelContent != null ? (
        <Button
          size="sm"
          variant="ghost"
          leftIcon={Paperclip}
          accessibilityLabel={t("message.visualize.attach")}
          onPress={attach}
        />
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        leftIcon={ExternalLink}
        accessibilityLabel={t("message.actions.openFile")}
        onPress={showFile}
      />
      <Button
        size="sm"
        variant="ghost"
        leftIcon={fullscreen ? X : Maximize2}
        testID="visualization-fullscreen"
        accessibilityLabel={t(fullscreen ? "common.actions.close" : "message.diagram.fullscreen")}
        onPress={toggle}
      />
    </View>
  );
  const widget = (
    <View style={fullscreen ? styles.full : styles.inline}>
      {toolbar}
      {notice}
      <View style={fullscreen ? styles.frame : frameStyle}>
        {saved.isPending || !active ? null : (
          <Runtime
            key={JSON.stringify([theme, attempt])}
            fragment={fragment}
            title={target.title}
            kit={kit}
            initial={latest()}
            theme={theme}
            online={online}
            onEvent={onEvent}
          />
        )}
      </View>
    </View>
  );
  if (!fullscreen)
    return (
      <View style={wide ? styles.wide : styles.regular} dataSet={markdownCopyDataSet.ignore}>
        {widget}
      </View>
    );
  return (
    <View style={placeholder}>
      <Modal visible statusBarTranslucent onRequestClose={close}>
        <WindowSafeArea>
          <SafeAreaView style={styles.full}>{widget}</SafeAreaView>
        </WindowSafeArea>
      </Modal>
    </View>
  );
}

function Runtime({
  title,
  onEvent,
  ...document
}: {
  title: string;
  onEvent: (event: WidgetEvent) => Promise<boolean>;
} & Omit<Parameters<typeof visualizationDocument>[0], "native" | "token">) {
  // Snapshot only on mount. A state write or height report must never reload the frame.
  const [token] = useState(() => crypto.randomUUID());
  const [html] = useState(() => visualizationDocument({ ...document, token, native: isNative }));
  const onMessage = useStableEvent(
    async (input: unknown, reply: (id: number, ok: boolean) => void) => {
      const event = parseWidgetEvent(input, token);
      if (!event) return;
      const ok = await onEvent(event);
      if ("id" in event) reply(event.id, ok);
    },
  );
  return <VisualizationFrame html={html} onMessage={onMessage} title={title} />;
}

const styles = StyleSheet.create((theme) => ({
  regular: { width: "100%", maxWidth: 736, alignSelf: "center" },
  wide: { width: "100%", maxWidth: 1024, alignSelf: "center" },
  inline: { gap: theme.spacing[1], minWidth: 0 },
  full: { flex: 1, backgroundColor: theme.colors.surface0, paddingHorizontal: theme.spacing[3] },
  frame: { flex: 1, minHeight: 0 },
  toolbar: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  caption: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.ui,
  },
}));
