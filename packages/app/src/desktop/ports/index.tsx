import { useFetchQuery } from "@/data/query";
import { useCallback, useMemo, useEffect, useState, useSyncExternalStore } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Copy, ExternalLink, Play, Plus, Square, Trash2, Check, Pencil } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PortForwardState, PortForward } from "@getpaseo/client/internal/port-forwarding";
import { getDesktopHost } from "@/desktop/host";
import { getIsElectron } from "@/constants/platform";
import { prepareHostBrowserPartition } from "@/desktop/browser/proxy";
import { SettingsSection } from "@/components/settings";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Button } from "@/components/ui/button";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { StatusBadge } from "@/components/ui/status-badge";
import { copyToClipboard } from "@/utils/copy-to-clipboard";
import { openExternalUrl } from "@/utils/open-external-url";
import { openPortForm } from "./form";

const Icons = {
  Edit: withUnistyles(Pencil),
  Copy: withUnistyles(Copy),
  Open: withUnistyles(ExternalLink),
  Start: withUnistyles(Play),
  Stop: withUnistyles(Square),
  Remove: withUnistyles(Trash2),
  Check: withUnistyles(Check),
};
function bridge() {
  const ports = getDesktopHost()?.ports;
  if (!ports) throw new Error("Port forwarding requires Paseo Desktop");
  return ports;
}
async function prepare(serverId: string) {
  const result = await prepareHostBrowserPartition(serverId);
  if (!result.ok) throw new Error(result.message);
  if (!result.isRemoteHost) throw new Error("Select a remote Host to forward ports");
}

function PortForm({
  record,
  serverId,
  onClose,
  onSaved,
}: {
  record?: PortForward;
  serverId: string;
  onClose(): void;
  onSaved(): void;
}) {
  const { t } = useTranslation();
  const [model] = useState(() => openPortForm(serverId, record));
  const state = useSyncExternalStore(model.subscribe, model.getState);
  useEffect(() => () => model.close(), [model]);
  const submit = useCallback(() => {
    void model
      .submit(async (input) => {
        await prepare(serverId);
        await bridge().add(input);
      }, t("ports.invalid"))
      .then((saved) => {
        if (saved) onSaved();
        return undefined;
      });
  }, [model, serverId, t, onSaved]);
  const setTarget = useCallback((value: string) => model.set("target", value), [model]);
  const setLocalPort = useCallback((value: string) => model.set("localPort", value), [model]);
  const setName = useCallback((value: string) => model.set("name", value), [model]);
  return (
    <View style={styles.form} testID="ports-form">
      <Field label={t("ports.target")}>
        <FormTextInput
          size="sm"
          autoFocus
          placeholder="3000 / 10.1.98.195:43214"
          initialValue={state.target}
          onChangeText={setTarget}
          onSubmitEditing={submit}
          editable={!state.pending}
        />
      </Field>
      <View style={styles.fields}>
        <View style={styles.cell}>
          <Field label={t("ports.localPort")}>
            <FormTextInput
              size="sm"
              placeholder={t("ports.automatic")}
              initialValue={state.localPort}
              onChangeText={setLocalPort}
              onSubmitEditing={submit}
              editable={!state.pending}
            />
          </Field>
        </View>
        <View style={styles.cell}>
          <Field label={t("ports.name")}>
            <FormTextInput
              size="sm"
              initialValue={state.name}
              onChangeText={setName}
              onSubmitEditing={submit}
              editable={!state.pending}
            />
          </Field>
        </View>
      </View>
      {state.error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {state.error}
        </Text>
      )}
      <View style={styles.actions}>
        <Button variant="ghost" size="sm" onPress={onClose} disabled={state.pending}>
          {t("ports.cancel")}
        </Button>
        <Button size="sm" onPress={submit} loading={state.pending} disabled={!state.target.trim()}>
          {record ? t("ports.save") : t("ports.add")}
        </Button>
      </View>
    </View>
  );
}

const iconProps = (theme: { iconSize: { sm: number }; colors: { foregroundMuted: string } }) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foregroundMuted,
});

function PortRow({
  entry,
  refresh,
  onEdit,
}: {
  entry: PortForwardState;
  refresh(): void;
  onEdit(record: PortForward): void;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const mutation = useMutation({
    mutationFn: async (action: "start" | "stop" | "remove" | "copy" | "open") => {
      if (action === "copy" && entry.origin) {
        await copyToClipboard(entry.origin);
        setCopied(true);
        return;
      }
      if (action === "open" && entry.origin) {
        await openExternalUrl(entry.origin);
        return;
      }
      if (action === "start") await prepare(entry.record.serverId);
      if (action === "start" || action === "stop" || action === "remove")
        await bridge().change({ id: entry.record.id, action });
    },
    onSettled: refresh,
  });
  let status = t("ports.stopped");
  if (entry.record.enabled) status = t("ports.waiting");
  if (entry.origin) status = t("ports.listening");
  if (entry.error) status = t("ports.failed");
  const error = mutation.error?.message ?? entry.error;
  const CopyIcon = copied ? Icons.Check : Icons.Copy;
  const ToggleIcon = entry.record.enabled ? Icons.Stop : Icons.Start;
  const toggle = entry.record.enabled ? "stop" : "start";
  const edit = useCallback(() => onEdit(entry.record), [onEdit, entry.record]);
  const copy = useCallback(() => mutation.mutate("copy"), [mutation]);
  const open = useCallback(() => mutation.mutate("open"), [mutation]);
  const togglePort = useCallback(() => mutation.mutate(toggle), [mutation, toggle]);
  const remove = useCallback(() => mutation.mutate("remove"), [mutation]);
  return (
    <View style={styles.rowGroup}>
      <View style={styles.row}>
        <View style={styles.cell}>
          <Text selectable style={styles.text}>
            {entry.record.name || `${entry.record.host}:${entry.record.port}`}
          </Text>
          {entry.record.name ? (
            <Text selectable style={styles.muted}>
              {entry.record.host}:{entry.record.port}
            </Text>
          ) : null}
        </View>
        <View style={styles.cell}>
          <Text selectable style={styles.address}>
            {entry.origin ?? (entry.record.localPort ? `127.0.0.1:${entry.record.localPort}` : "—")}
          </Text>
        </View>
        <View style={styles.status}>
          <StatusBadge size="xs" label={status} variant={entry.error ? "error" : "muted"} />
        </View>
        <View style={styles.rowActions}>
          <ToolbarButton label={t("ports.edit")} disabled={mutation.isPending} onPress={edit}>
            <Icons.Edit uniProps={iconProps} />
          </ToolbarButton>
          <ToolbarButton
            label={copied ? t("ports.copied") : t("ports.copy")}
            disabled={!entry.origin || mutation.isPending}
            onPress={copy}
          >
            <CopyIcon uniProps={iconProps} />
          </ToolbarButton>
          <ToolbarButton
            label={t("ports.open")}
            disabled={!entry.origin || mutation.isPending}
            onPress={open}
          >
            <Icons.Open uniProps={iconProps} />
          </ToolbarButton>
          <ToolbarButton
            label={t(`ports.${toggle}`)}
            disabled={mutation.isPending}
            onPress={togglePort}
          >
            <ToggleIcon uniProps={iconProps} />
          </ToolbarButton>
          <ToolbarButton label={t("ports.remove")} disabled={mutation.isPending} onPress={remove}>
            <Icons.Remove uniProps={iconProps} />
          </ToolbarButton>
        </View>
      </View>
      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </View>
  );
}

function Ports({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<PortForward | undefined>();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => ["desktop-ports", serverId], [serverId]);
  const query = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    queryKey,
    queryFn: () => bridge().list(serverId),
    refetchInterval: 2000,
  });
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey });
  }, [queryClient, queryKey]);
  const add = useCallback(() => {
    setEditing(undefined);
    setAdding(true);
  }, []);
  const edit = useCallback((record: PortForward) => {
    setEditing(record);
    setAdding(true);
  }, []);
  const close = useCallback(() => setAdding(false), []);
  const saved = useCallback(() => {
    setAdding(false);
    refresh();
  }, [refresh]);
  const addButton = useMemo(
    () => (
      <Button size="sm" variant="ghost" leftIcon={Plus} onPress={add} disabled={adding}>
        {t("ports.add")}
      </Button>
    ),
    [add, adding, t],
  );
  return (
    <SettingsSection title={t("ports.title")} info={t("ports.info")} trailing={addButton}>
      <View style={styles.card} testID="port-forwarding">
        {adding && (
          <PortForm
            key={editing?.id ?? "new"}
            record={editing}
            serverId={serverId}
            onClose={close}
            onSaved={saved}
          />
        )}
        {query.isPending && <Text style={styles.empty}>{t("ports.loading")}</Text>}
        {query.error && <Text style={styles.error}>{query.error.message}</Text>}
        {query.data?.length === 0 && !adding && (
          <View style={styles.emptyState}>
            <Text style={styles.text}>{t("ports.empty")}</Text>
            <Button size="sm" variant="outline" leftIcon={Plus} onPress={add}>
              {t("ports.add")}
            </Button>
          </View>
        )}
        {!!query.data?.length && (
          <ScrollView horizontal contentContainerStyle={styles.tableContainer}>
            <View style={styles.table}>
              <View style={styles.row}>
                <Text style={[styles.muted, styles.cell]}>{t("ports.target")}</Text>
                <Text style={[styles.muted, styles.cell]}>{t("ports.address")}</Text>
                <Text style={[styles.muted, styles.status]}>{t("ports.status")}</Text>
                <View style={styles.actionHeader} />
              </View>
              {query.data.map((entry) => (
                <PortRow key={entry.record.id} entry={entry} refresh={refresh} onEdit={edit} />
              ))}
            </View>
          </ScrollView>
        )}
      </View>
    </SettingsSection>
  );
}
export function PortForwardingSection({ serverId }: { serverId: string }) {
  return getIsElectron() ? <Ports key={serverId} serverId={serverId} /> : null;
}
const styles = StyleSheet.create((theme) => ({
  card: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    overflow: "hidden",
  },
  form: {
    padding: theme.spacing[4],
    gap: theme.spacing[3],
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  fields: { flexDirection: "row", gap: theme.spacing[3] },
  tableContainer: { flexGrow: 1 },
  table: { minWidth: 640, flex: 1 },
  rowActions: {
    width: 160,
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  rowGroup: { borderTopWidth: 1, borderColor: theme.colors.border },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    padding: theme.spacing[3],
  },
  cell: { flex: 1, minWidth: 160 },
  status: { width: 100, alignItems: "flex-start" },
  actionHeader: { width: 160 },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  address: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
  },
  error: {
    color: theme.colors.destructive,
    padding: theme.spacing[3],
    fontSize: theme.fontSize.sm,
  },
  empty: { padding: theme.spacing[4], color: theme.colors.foregroundMuted },
  emptyState: { padding: theme.spacing[6], gap: theme.spacing[3], alignItems: "center" },
}));
