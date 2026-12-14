import { PressHighlight } from "@/components/ui/press-highlight";
import { useHostFeature } from "@/runtime/host-features";
import { useAppVisible } from "@/hooks/use-app-visible";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { BackHandler, Platform, ScrollView, Text, View, type ViewStyle } from "react-native";
import { useWorkNavigation } from "@/stores/work-navigation-store";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useIsFocused } from "expo-router/react-navigation";
import { useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Grid2X2,
  List,
  RefreshCw,
  Undo2,
} from "lucide-react-native";
import Svg, { Circle } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type {
  ExperimentAttempt,
  ExperimentBoardPlacement,
  ExperimentDetail,
  ExperimentRecord,
  ProgressObservation,
  ResolvedViewerEntry,
} from "@getpaseo/protocol/experiments";
import { MenuHeader } from "@/components/headers/menu-header";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { StatusBadge } from "@/components/ui/status-badge";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron } from "@/constants/platform";
import {
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeSnapshot,
  useHosts,
} from "@/runtime/host-runtime";
import { useViewerMenuTrigger } from "@/viewers/link-menu";
import { canRouteViewerOnHost, openHostViewer } from "@/viewers/open-from-host";
import { canProxyViewers } from "@/viewers/proxy";
import { openExternalUrl } from "@/utils/open-external-url";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { useFetchQueries, useFetchQuery } from "@/data/query";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type { DirectTcpHostConnection, RelayHostConnection } from "@/types/host-connection";
import { ExperimentCanvas } from "@/screens/experiments/experiment-canvas";
import {
  arrangeLineageTrees,
  resolveBoardPlacements,
} from "@/screens/experiments/experiment-canvas-layout";
import { ExperimentProgressSchedule } from "@/screens/experiments/experiment-progress-schedule";
import { resolveAttemptExpanded } from "@/screens/experiments/experiment-attempt-expansion";
import {
  hasAttemptProgress,
  resolveAttemptProgressState,
} from "@/screens/experiments/experiment-progress-state";
import {
  updateCachedAttemptProgress,
  updateCachedAttemptProgressError,
  useExperimentProgressPolling,
  type ExperimentProgressTarget,
} from "@/screens/experiments/use-experiment-progress-polling";

const EMPTY_ATTEMPTS: ExperimentAttempt[] = [];
const EMPTY_EXPERIMENTS: ExperimentRecord[] = [];
type ViewerTunnelConnection = DirectTcpHostConnection | RelayHostConnection;
const EXPERIMENT_VIEW_STORAGE_KEY = "experiment-board-view-mode";
type ExperimentViewMode = "list" | "canvas";
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedExternalLink = withUnistyles(ExternalLink, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ATTEMPT_PROGRESS_RING_SIZE = 18;
const ATTEMPT_PROGRESS_RING_STROKE = 2.5;
const ATTEMPT_PROGRESS_RING_RADIUS =
  (ATTEMPT_PROGRESS_RING_SIZE - ATTEMPT_PROGRESS_RING_STROKE) / 2;
const ATTEMPT_PROGRESS_RING_CIRCUMFERENCE = 2 * Math.PI * ATTEMPT_PROGRESS_RING_RADIUS;

interface ExperimentsScreenProps {
  serverId: string;
  projectId: string;
  embedded?: boolean;
  active?: boolean;
}

interface UndoBoardArrangement {
  boardIdentity: string;
  placements: ExperimentBoardPlacement[];
}

export function ExperimentsScreen(props: ExperimentsScreenProps) {
  const supported = useHostFeature(props.serverId, "experiments");
  const visible = useAppVisible();
  const focused = useIsFocused();
  if (!supported)
    return (
      <View>
        <Text>Update this host to use Experiments.</Text>
      </View>
    );
  return (
    <ExperimentsBoard
      key={JSON.stringify([props.serverId, props.projectId])}
      {...props}
      active={props.active !== false && visible && focused}
    />
  );
}

function ExperimentsBoard({
  serverId,
  projectId,
  embedded = false,
  active = true,
}: ExperimentsScreenProps) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const queryClient = useQueryClient();
  const isFocused = useIsFocused();
  const isCompactLayout = useIsCompactFormFactor();
  const fetchEnabled = canFetchExperiments(active, Boolean(client), connected, Boolean(projectId));
  const listQuery = useFetchQuery({
    queryKey: ["experiments", serverId, projectId],
    queryFn: async () => {
      if (!client) throw new Error("Daemon is unavailable");
      return (await client.listExperiments({ projectId, includeClosed: true })).experiments;
    },
    enabled: fetchEnabled,
    retry: false,
    dataShape: "list",
    staleTimeMs: 5_000,
  });
  const {
    selected: selectedExperiment,
    select: setSelectedExperiment,
    expanded: attemptExpansionById,
    expand: setAttemptExpanded,
  } = useWorkNavigation(serverId, projectId, "experiments");
  const [refreshing, setRefreshing] = useState(false);
  const [arranging, setArranging] = useState(false);
  const [arrangeError, setArrangeError] = useState<string | null>(null);
  const [undoArrangement, setUndoArrangement] = useState<UndoBoardArrangement | null>(null);
  const [canvasLayoutVersion, setCanvasLayoutVersion] = useState(0);
  const [viewMode, setViewMode] = useState<ExperimentViewMode>("list");
  const canvasMode = viewMode === "canvas";
  const independentCanvasScroll = canvasMode && !isCompactLayout;
  const experiments = listQuery.data ?? EMPTY_EXPERIMENTS;
  const boardIdentity = useMemo(() => {
    const experimentIds = experiments.map((experiment) => experiment.id).sort();
    return JSON.stringify([serverId, projectId, experimentIds]);
  }, [experiments, projectId, serverId]);
  const undoLayout =
    undoArrangement?.boardIdentity === boardIdentity ? undoArrangement.placements : null;
  const arrangementLabel = arrangementActionLabel(Boolean(undoLayout));
  const detailQueries = useFetchQueries<ExperimentDetail>(
    experiments.map((experiment) => ({
      queryKey: ["experiment", serverId, projectId, experiment.id],
      queryFn: async () => {
        if (!client) throw new Error("Daemon is unavailable");
        return (await client.getExperiment({ projectId, experiment: experiment.id })).detail;
      },
      enabled: fetchEnabled,
      retry: false,
      dataShape: "value",
      staleTimeMs: 5_000,
    })),
  );
  const detailByExperiment = useMemo(
    () =>
      new Map(
        experiments.flatMap((experiment, index) => {
          const detail = detailQueries[index]?.data;
          return detail ? ([[experiment.id, detail]] as const) : [];
        }),
      ),
    [detailQueries, experiments],
  );
  const progressTargets = useMemo(
    () => collectProgressTargets(detailByExperiment),
    [detailByExperiment],
  );
  useExperimentProgressPolling({
    client,
    queryClient,
    serverId,
    projectId,
    targets: progressTargets,
    enabled: fetchEnabled && isFocused,
  });
  const experimentById = useMemo(
    () => new Map(experiments.map((experiment) => [experiment.id, experiment])),
    [experiments],
  );

  useEffect(() => {
    if (
      listQuery.isSuccess &&
      !listQuery.isPlaceholderData &&
      selectedExperiment &&
      !experiments.some((item) => item.id === selectedExperiment)
    ) {
      setSelectedExperiment(null);
    }
  }, [
    experiments,
    listQuery.isSuccess,
    listQuery.isPlaceholderData,
    selectedExperiment,
    setSelectedExperiment,
  ]);

  const groups = useMemo(() => groupExperiments(experiments), [experiments]);
  const boardLayoutQuery = useFetchQuery({
    queryKey: ["experiment-board-layout", serverId, projectId],
    queryFn: async () => {
      if (!client) throw new Error("Daemon is unavailable");
      return (await client.getExperimentBoardLayout({ projectId })).placements;
    },
    enabled: canFetchExperimentCanvas(fetchEnabled, viewMode),
    retry: false,
    dataShape: "list",
    staleTimeMs: 5_000,
  });
  useEffect(() => {
    void AsyncStorage.getItem(`${EXPERIMENT_VIEW_STORAGE_KEY}:${serverId}:${projectId}`)
      .then((stored) => {
        if (stored === "list" || stored === "canvas") setViewMode(stored);
        return undefined;
      })
      .catch(() => undefined);
  }, [projectId, serverId]);
  const changeViewMode = useCallback(
    (next: ExperimentViewMode) => {
      setViewMode(next);
      void AsyncStorage.setItem(
        `${EXPERIMENT_VIEW_STORAGE_KEY}:${serverId}:${projectId}`,
        next,
      ).catch(() => undefined);
    },
    [projectId, serverId],
  );
  const persistPlacement = useCallback(
    (placement: ExperimentBoardPlacement) => {
      if (!client) return;
      setUndoArrangement(null);
      void client
        .updateExperimentBoardLayout({ projectId, placements: [placement] })
        .then(() =>
          queryClient.setQueryData<ExperimentBoardPlacement[]>(
            ["experiment-board-layout", serverId, projectId],
            (current) => mergePlacements(current ?? [], [placement]),
          ),
        )
        .catch(() => undefined);
    },
    [client, projectId, queryClient, serverId],
  );
  const arrangeBoard = useCallback(async () => {
    const stored = boardLayoutQuery.data;
    if (!client || !stored || arranging) return;
    setArranging(true);
    setArrangeError(null);
    try {
      const previousByExperiment = new Map(
        stored.map((placement) => [placement.experiment, placement]),
      );
      const previous = experiments.map(
        (experiment) =>
          previousByExperiment.get(experiment.id) ?? {
            experiment: experiment.id,
            column: null,
            row: null,
            width: null,
            height: null,
          },
      );
      const next =
        undoLayout ??
        arrangeLineageTrees(
          experiments,
          resolveBoardPlacements(experiments, detailByExperiment, stored),
        );
      await client.updateExperimentBoardLayout({ projectId, placements: next });
      queryClient.setQueryData<ExperimentBoardPlacement[]>(
        ["experiment-board-layout", serverId, projectId],
        (current) => mergePlacements(current ?? [], next),
      );
      setCanvasLayoutVersion((version) => version + 1);
      setUndoArrangement(undoLayout ? null : { boardIdentity, placements: previous });
    } catch (error) {
      setArrangeError(errorMessage(error));
    } finally {
      setArranging(false);
    }
  }, [
    arranging,
    boardIdentity,
    boardLayoutQuery.data,
    client,
    detailByExperiment,
    experiments,
    projectId,
    queryClient,
    serverId,
    undoLayout,
  ]);
  const handleArrangeBoard = useCallback(() => void arrangeBoard(), [arrangeBoard]);
  const refetchList = listQuery.refetch;
  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        refetchList(),
        queryClient.refetchQueries({ queryKey: ["experiment", serverId, projectId] }),
        queryClient.refetchQueries({ queryKey: ["experiment-viewers", serverId, projectId] }),
        queryClient.refetchQueries({
          queryKey: ["experiment-board-layout", serverId, projectId],
        }),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [projectId, queryClient, refetchList, serverId]);
  const handleRefresh = useCallback(() => void refreshAll(), [refreshAll]);
  const clearSelection = useCallback(() => setSelectedExperiment(null), [setSelectedExperiment]);
  useEffect(() => {
    if (Platform.OS !== "android" || !embedded || !active) return;
    const handler = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!selectedExperiment) return false;
      clearSelection();
      return true;
    });
    return () => handler.remove();
  }, [active, clearSelection, embedded, selectedExperiment]);
  const viewOptions = useMemo<SegmentedControlOption<ExperimentViewMode>[]>(
    () => [
      { value: "list", label: "List", icon: (iconProps) => <List {...iconProps} /> },
      { value: "canvas", label: "Canvas", icon: (iconProps) => <Grid2X2 {...iconProps} /> },
    ],
    [],
  );
  const headerAction = useMemo(
    () => (
      <View style={styles.headerActions}>
        <SegmentedControl
          options={viewOptions}
          value={viewMode}
          onValueChange={changeViewMode}
          size="sm"
        />
        {canvasMode ? (
          <Button
            variant="ghost"
            size="sm"
            leftIcon={undoLayout ? Undo2 : GitBranch}
            onPress={handleArrangeBoard}
            loading={arranging}
            disabled={!connected || boardLayoutQuery.data === undefined || experiments.length === 0}
            accessibilityLabel={arrangementLabel}
          >
            {compactActionLabel(isCompactLayout, arrangementLabel)}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          leftIcon={RefreshCw}
          onPress={handleRefresh}
          loading={refreshing}
          accessibilityLabel="Refresh experiments"
        >
          {compactActionLabel(isCompactLayout && canvasMode, "Refresh")}
        </Button>
      </View>
    ),
    [
      arranging,
      arrangementLabel,
      boardLayoutQuery.data,
      canvasMode,
      changeViewMode,
      connected,
      experiments.length,
      handleArrangeBoard,
      handleRefresh,
      isCompactLayout,
      refreshing,
      undoLayout,
      viewMode,
      viewOptions,
    ],
  );
  const content = (
    <>
      <EmbeddedExperimentsActions embedded={embedded} actions={headerAction} />
      {!connected ? <Message text="Host is offline." /> : null}
      {listQuery.isLoading ? <ThemedLoadingSpinner /> : null}
      {listQuery.error ? <Message text={errorMessage(listQuery.error)} error /> : null}
      {groups.length === 0 && !listQuery.isLoading && !listQuery.error ? (
        <Message text="No experiments in this project." />
      ) : null}
      <View style={[styles.board, optionalStyle(independentCanvasScroll, styles.boardFill)]}>
        {viewMode === "list" ? (
          <View style={styles.listColumn}>
            {groups.map(([goal, goalExperiments]) => (
              <View key={goal} style={styles.goalGroup}>
                <Text style={styles.goalTitle}>{goal}</Text>
                <View style={styles.card}>
                  {goalExperiments.map((experiment, index) => (
                    <ExperimentRow
                      key={experiment.id}
                      experiment={experiment}
                      detail={detailByExperiment.get(experiment.id) ?? null}
                      basedOn={
                        experiment.basedOn ? (experimentById.get(experiment.basedOn) ?? null) : null
                      }
                      selected={experiment.id === selectedExperiment}
                      bordered={index > 0}
                      onSelect={setSelectedExperiment}
                    />
                  ))}
                </View>
              </View>
            ))}
          </View>
        ) : (
          <View
            style={[
              styles.canvasColumn,
              optionalStyle(independentCanvasScroll, styles.canvasColumnFill),
            ]}
          >
            {boardLayoutQuery.error ? (
              <Message text={errorMessage(boardLayoutQuery.error)} error />
            ) : null}
            {arrangeError ? <Message text={arrangeError} error /> : null}
            <ExperimentCanvas
              key={`${serverId}:${projectId}`}
              active={active}
              layoutRevision={canvasLayoutVersion}
              experiments={experiments}
              detailByExperiment={detailByExperiment}
              storedPlacements={boardLayoutQuery.data ?? []}
              selectedExperiment={selectedExperiment}
              onSelectExperiment={setSelectedExperiment}
              onClearSelection={clearSelection}
              onPersistPlacement={persistPlacement}
            />
          </View>
        )}
        {selectedExperiment && client ? (
          <ExperimentDetailPanel
            serverId={serverId}
            projectId={projectId}
            experiment={selectedExperiment}
            experimentById={experimentById}
            onSelectExperiment={setSelectedExperiment}
            attemptExpansionById={attemptExpansionById}
            onAttemptExpandedChange={setAttemptExpanded}
            active={active}
            independentScroll={independentCanvasScroll}
          />
        ) : null}
      </View>
    </>
  );

  return (
    <View style={styles.container}>
      <ExperimentsHeader embedded={embedded} actions={headerAction} />
      <ExperimentsContentFrame fixed={independentCanvasScroll} content={content} />
    </View>
  );
}

function ExperimentsContentFrame({ fixed, content }: { fixed: boolean; content: ReactNode }) {
  if (fixed) return <View style={[styles.content, styles.fixedContent]}>{content}</View>;
  return (
    <ScrollView style={styles.outerScroll} contentContainerStyle={styles.content}>
      {content}
    </ScrollView>
  );
}

function ExperimentsHeader({ embedded, actions }: { embedded: boolean; actions: ReactNode }) {
  if (embedded) return null;
  return <MenuHeader title="Experiments" rightContent={actions} />;
}

function EmbeddedExperimentsActions({
  embedded,
  actions,
}: {
  embedded: boolean;
  actions: ReactNode;
}) {
  if (!embedded) return null;
  return <View style={styles.embeddedActions}>{actions}</View>;
}

function ExperimentRow({
  experiment,
  detail,
  basedOn,
  selected,
  bordered,
  onSelect,
}: {
  experiment: ExperimentRecord;
  detail: ExperimentDetail | null;
  basedOn: ExperimentRecord | null;
  selected: boolean;
  bordered: boolean;
  onSelect: (experiment: string) => void;
}) {
  const onPress = useCallback(() => onSelect(experiment.id), [experiment.id, onSelect]);
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  const attempts = detail?.attempts ?? null;
  const progressAttempt = attempts ? findLatestProgressAttempt(attempts) : null;
  const updatedAt = latestMeaningfulUpdateAt(experiment, attempts ?? []);
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      onPress={onPress}
      style={[styles.experimentRow, bordered && styles.rowBorder, selected && styles.selectedRow]}
    >
      <Text style={styles.rowTitle}>{experiment.shortDescription}</Text>
      <Text style={styles.rowHint} numberOfLines={2}>
        {experiment.description}
      </Text>
      <View style={styles.metaRow}>
        {attempts ? (
          <StatusBadge label={formatAttemptCount(attempts.length)} variant="muted" />
        ) : null}
        {progressAttempt?.progress ? (
          <StatusBadge
            label={`${formatProgress(progressAttempt.progress)}${progressAttempt.progress.ended ? " · ended" : ""}`}
            variant={progressAttempt.progress.ended ? "success" : "warning"}
          />
        ) : null}
        {experiment.conclusion ? <StatusBadge label="concluded" variant="success" /> : null}
      </View>
      <View style={styles.metaRow}>
        {experiment.basedOn ? (
          <Text style={styles.meta} numberOfLines={1}>
            based on {basedOn?.shortDescription ?? experiment.basedOn}
          </Text>
        ) : null}
        <Text style={styles.meta}>updated {formatTimestamp(updatedAt)}</Text>
      </View>
    </PressHighlight>
  );
}

function ExperimentDetailPanel({
  serverId,
  projectId,
  experiment,
  experimentById,
  onSelectExperiment,
  attemptExpansionById,
  onAttemptExpandedChange,
  active,
  independentScroll,
}: {
  serverId: string;
  projectId: string;
  experiment: string;
  experimentById: Map<string, ExperimentRecord>;
  onSelectExperiment: (experiment: string) => void;
  attemptExpansionById: Record<string, boolean>;
  onAttemptExpandedChange: (attemptId: string, expanded: boolean) => void;
  active: boolean;
  independentScroll: boolean;
}) {
  const client = useHostRuntimeClient(serverId);
  const proxySupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.viewerHttpProxy === true,
  );
  const detailQuery = useFetchQuery({
    queryKey: ["experiment", serverId, projectId, experiment],
    queryFn: async () => {
      if (!client) throw new Error("Daemon is unavailable");
      return (await client.getExperiment({ projectId, experiment })).detail;
    },
    enabled: canFetchExperimentDetail(active, Boolean(client)),
    retry: false,
    dataShape: "value",
    staleTimeMs: 5_000,
  });
  const attempts = useMemo(
    () => [...(detailQuery.data?.attempts ?? EMPTY_ATTEMPTS)].sort(compareAttempts),
    [detailQuery.data?.attempts],
  );
  const latestAttemptId = attempts.at(-1)?.id ?? null;
  const agents = useSessionStore((state) => state.sessions[serverId]?.agents);
  const involvedAgents = useMemo(
    () =>
      agents
        ? [...agents.values()]
            .map((agent) => ({
              agent,
              touch: agent.experimentTouches?.find((touch) => touch.experiment === experiment),
            }))
            .filter((entry) => entry.touch !== undefined)
            .sort((left, right) =>
              (right.touch?.lastTouchedAt ?? "").localeCompare(left.touch?.lastTouchedAt ?? ""),
            )
        : [],
    [agents, experiment],
  );

  const basedOnId = detailQuery.data?.experiment.basedOn ?? null;
  const selectBasedOn = useCallback(() => {
    if (basedOnId) onSelectExperiment(basedOnId);
  }, [basedOnId, onSelectExperiment]);

  if (detailQuery.isLoading) return <ThemedLoadingSpinner />;
  if (detailQuery.error) return <Message text={errorMessage(detailQuery.error)} error />;
  if (!detailQuery.data) return null;
  const experimentRecord = detailQuery.data.experiment;
  const basedOn = experimentRecord.basedOn
    ? (experimentById.get(experimentRecord.basedOn) ?? null)
    : null;

  const content = (
    <>
      <View style={styles.detailHeader}>
        <Text style={styles.detailTitle}>{experimentRecord.shortDescription}</Text>
        <View style={styles.metaRow}>
          {experimentRecord.goal ? <StatusBadge label={experimentRecord.goal} /> : null}
          {experimentRecord.conclusion ? <StatusBadge label="concluded" variant="success" /> : null}
        </View>
      </View>
      <Text style={styles.description}>{experimentRecord.description}</Text>
      {experimentRecord.basedOn ? (
        <Button variant="ghost" size="sm" leftIcon={GitBranch} onPress={selectBasedOn}>
          Based on {basedOn?.shortDescription ?? experimentRecord.basedOn}
        </Button>
      ) : null}
      {experimentRecord.conclusion ? (
        <View style={styles.summaryBlock}>
          <Text style={styles.sectionTitle}>Conclusion</Text>
          <Text style={styles.summaryText}>{experimentRecord.conclusion}</Text>
        </View>
      ) : null}
      <View style={styles.compactFields}>
        <LabeledValue label="Storage" value={formatBlobPath(experimentRecord.blobRelpath)} />
        <LabeledValue label="Created" value={formatTimestamp(experimentRecord.createdAt)} />
        <LabeledValue label="Updated" value={formatTimestamp(experimentRecord.updatedAt)} />
      </View>
      {involvedAgents.length > 0 ? (
        <View style={styles.involvedAgents}>
          <Text style={styles.sectionTitle}>Agents</Text>
          <View style={styles.attemptTabs}>
            {involvedAgents.map(({ agent, touch }) => (
              <InvolvedAgentButton
                key={agent.id}
                serverId={serverId}
                agent={agent}
                attempt={touch?.attempt ?? null}
              />
            ))}
          </View>
        </View>
      ) : null}
      {attempts.length === 0 ? <Message text="No attempts yet." /> : null}
      {attempts.length > 0 ? (
        <View style={styles.attemptSection}>
          <View style={styles.attemptSectionHeader}>
            <Text style={styles.sectionTitle}>Attempts</Text>
            <Text style={styles.meta}>{formatAttemptCount(attempts.length)} · oldest first</Text>
          </View>
          <View style={styles.attemptList}>
            {attempts.map((attempt, index) => (
              <AttemptPanel
                proxySupported={proxySupported}
                key={attempt.id}
                serverId={serverId}
                projectId={projectId}
                attempt={attempt}
                position={index + 1}
                bordered={index > 0}
                expanded={resolveAttemptExpanded(attempt.id, latestAttemptId, attemptExpansionById)}
                onExpandedChange={onAttemptExpandedChange}
                screenActive={active}
              />
            ))}
          </View>
        </View>
      ) : null}
    </>
  );
  return (
    <ExperimentDetailContainer independentScroll={independentScroll}>
      {content}
    </ExperimentDetailContainer>
  );
}

function ExperimentDetailContainer({
  independentScroll,
  children,
}: {
  independentScroll: boolean;
  children: ReactNode;
}) {
  if (!independentScroll) {
    return <View style={[styles.detailColumn, styles.detailColumnContent]}>{children}</View>;
  }
  return (
    <ScrollView
      style={[styles.detailColumn, styles.detailColumnScroll]}
      contentContainerStyle={styles.detailColumnContent}
    >
      {children}
    </ScrollView>
  );
}

function InvolvedAgentButton({
  serverId,
  agent,
  attempt,
}: {
  serverId: string;
  agent: Agent;
  attempt: string | null;
}) {
  const onPress = useCallback(() => {
    router.push(buildHostAgentDetailRoute(serverId, agent.id, agent.workspaceId));
  }, [agent.id, agent.workspaceId, serverId]);
  return (
    <Button size="sm" variant="ghost" onPress={onPress}>
      {agent.title ?? agent.id.slice(0, 8)} · {agent.status}
      {attempt ? ` · ${attempt}` : ""}
    </Button>
  );
}

function AttemptPanel({
  proxySupported,
  serverId,
  projectId,
  attempt,
  position,
  bordered,
  expanded,
  onExpandedChange,
  screenActive,
}: {
  proxySupported: boolean;
  serverId: string;
  projectId: string;
  attempt: ExperimentAttempt;
  position: number;
  bordered: boolean;
  expanded: boolean;
  onExpandedChange: (attemptId: string, expanded: boolean) => void;
  screenActive: boolean;
}) {
  const client = useHostRuntimeClient(serverId);
  const queryClient = useQueryClient();
  const hosts = useHosts();
  const runtime = useHostRuntimeSnapshot(serverId);
  const host = hosts.find((candidate) => candidate.serverId === serverId);
  const activeConnection = host?.connections.find(
    (connection) => connection.id === runtime?.activeConnectionId,
  );
  const [refreshing, setRefreshing] = useState(false);
  const collapsed = !expanded;
  const observation = attempt.progress;
  const progressError = attempt.progressError;

  const refresh = useCallback(async () => {
    if (!client || !attempt.progressSource) return null;
    setRefreshing(true);
    try {
      const result = await client.refreshExperimentProgress({ projectId, attempt: attempt.id });
      updateCachedAttemptProgress(
        queryClient,
        serverId,
        projectId,
        { experiment: attempt.experiment, attempt: attempt.id },
        result,
      );
      return result;
    } catch (error) {
      updateCachedAttemptProgressError(
        queryClient,
        serverId,
        projectId,
        { experiment: attempt.experiment, attempt: attempt.id },
        errorMessage(error),
      );
      return null;
    } finally {
      setRefreshing(false);
    }
  }, [
    attempt.experiment,
    attempt.id,
    attempt.progressSource,
    client,
    projectId,
    queryClient,
    serverId,
  ]);
  const handleRefresh = useCallback(() => void refresh(), [refresh]);

  const viewerQuery = useFetchQuery({
    queryKey: ["experiment-viewers", serverId, projectId, attempt.id],
    queryFn: async () => {
      if (!client) throw new Error("Daemon is unavailable");
      return (await client.resolveExperimentViewers({ projectId, target: { attempt: attempt.id } }))
        .entries;
    },
    enabled: Boolean(client && screenActive && !collapsed),
    retry: false,
    dataShape: "list",
    staleTimeMs: 5_000,
  });
  const progressState = resolveAttemptProgressState(attempt, observation);
  const progressFillStyle = useMemo(
    () => [
      styles.progressFill,
      observation?.ended ? styles.progressFillEnded : null,
      inlineUnistylesStyle<ViewStyle>({
        width: `${Math.round((progressState.ratio ?? 0) * 100)}%`,
      }),
    ],
    [observation?.ended, progressState.ratio],
  );
  const toggleCollapsed = useCallback(
    () => onExpandedChange(attempt.id, !expanded),
    [attempt.id, expanded, onExpandedChange],
  );
  const resolveDirectUrl = useCallback(
    (url: string) => {
      const viewer = client?.getLastServerInfoMessage()?.experimentViewer;
      if (!viewer) return null;
      if (viewer.scope === "loopback") {
        if (!getIsElectron() || client?.getLastServerInfoMessage()?.desktopManaged !== true)
          return null;
        return `http://${viewer.host}:${viewer.port}${url}`;
      }
      if (activeConnection?.type !== "directTcp") return null;
      const daemonUrl = client?.resolveDirectHttpUrl("/");
      if (!daemonUrl) return null;
      const origin = new URL(daemonUrl);
      origin.port = String(viewer.port);
      origin.pathname = url;
      origin.search = "";
      origin.hash = "";
      return origin.toString();
    },
    [activeConnection?.type, client],
  );
  let progressContent = null;
  if (attempt.progressPlans) {
    progressContent = (
      <ExperimentProgressSchedule plan={attempt.progressPlans} observation={observation} />
    );
  } else if (observation) {
    progressContent = (
      <View style={styles.progressBlock}>
        <View style={styles.progressTrack}>
          {progressState.ratio !== null ? (
            <View style={progressFillStyle} />
          ) : (
            <View style={styles.progressFillIndeterminate} />
          )}
        </View>
        <Text style={styles.meta}>
          {formatProgress(observation)}
          {observation.ended ? " · ended" : ""}
          {` · refreshed ${new Date(observation.refreshedAt).toLocaleString()}`}
        </Text>
        {observation.message ? <Text style={styles.description}>{observation.message}</Text> : null}
      </View>
    );
  } else if (attempt.progressSource) {
    progressContent = <Text style={styles.meta}>Waiting for the first progress observation.</Text>;
  }

  return (
    <View style={[styles.attemptPanel, bordered && styles.attemptPanelBorder]}>
      <View style={styles.attemptPositionRow}>
        <Text style={styles.attemptPosition}>
          Attempt {position} · {formatTimestamp(attempt.createdAt)}
        </Text>
        <AttemptCollapseActions
          attempt={attempt}
          observation={observation}
          collapsed={collapsed}
          ratio={progressState.ratio}
          progressError={progressError}
          onToggle={toggleCollapsed}
        />
      </View>
      <View style={styles.attemptHeader}>
        <View style={styles.flexOne}>
          <Text style={styles.attemptTitle}>{attempt.shortDescription}</Text>
          <Text style={styles.description}>{attempt.purpose}</Text>
        </View>
        {!collapsed && attempt.progressSource ? (
          <Button variant="ghost" size="sm" onPress={handleRefresh} loading={refreshing}>
            Refresh progress
          </Button>
        ) : null}
      </View>
      <AttemptExpandedContent
        proxySupported={proxySupported}
        hidden={collapsed}
        attempt={attempt}
        progressContent={progressContent}
        progressError={progressError}
        viewerLoading={viewerQuery.isLoading}
        viewerError={viewerQuery.error}
        viewerEntries={viewerQuery.data}
        resolveDirectUrl={resolveDirectUrl}
        serverId={serverId}
        tunnelConnection={
          activeConnection?.type === "relay" || activeConnection?.type === "directTcp"
            ? activeConnection
            : null
        }
      />
    </View>
  );
}

function AttemptCollapseActions({
  attempt,
  observation,
  collapsed,
  ratio,
  progressError,
  onToggle,
}: {
  attempt: ExperimentAttempt;
  observation: ProgressObservation | null;
  collapsed: boolean;
  ratio: number | null;
  progressError: string | null;
  onToggle: () => void;
}) {
  return (
    <View style={styles.attemptCollapseActions}>
      {collapsed && hasAttemptProgress(attempt) ? (
        <ThemedAttemptProgressRing
          ratio={ratio}
          ended={observation?.ended ?? false}
          known={observation !== null}
          error={progressError !== null}
          uniProps={attemptProgressRingPaletteMapping}
        />
      ) : null}
      {collapsed && !observation && hasAttemptProgress(attempt) ? (
        <Text style={progressError ? styles.progressUnknownError : styles.progressUnknown}>
          {progressError ? "error" : "unknown"}
        </Text>
      ) : null}
      <Button
        variant="ghost"
        size="sm"
        leftIcon={collapsed ? ChevronRight : ChevronDown}
        onPress={onToggle}
      >
        {collapsed ? "Expand" : "Collapse"}
      </Button>
    </View>
  );
}

function AttemptExpandedContent({
  proxySupported,
  hidden,
  attempt,
  progressContent,
  progressError,
  viewerLoading,
  viewerError,
  viewerEntries,
  resolveDirectUrl,
  serverId,
  tunnelConnection,
}: {
  proxySupported: boolean;
  hidden: boolean;
  attempt: ExperimentAttempt;
  progressContent: ReactNode;
  progressError: string | null;
  viewerLoading: boolean;
  viewerError: unknown;
  viewerEntries: ResolvedViewerEntry[] | undefined;
  resolveDirectUrl: (url: string) => string | null;
  serverId: string;
  tunnelConnection: ViewerTunnelConnection | null;
}) {
  if (hidden) return null;
  return (
    <>
      {progressContent}
      {progressError ? <Text style={styles.errorText}>{progressError}</Text> : null}
      {attempt.resultSummary ? (
        <View style={styles.summaryBlock}>
          <Text style={styles.sectionTitle}>Result</Text>
          <Text style={styles.summaryText}>{attempt.resultSummary}</Text>
        </View>
      ) : null}
      <AttemptFields attempt={attempt} />
      {viewerLoading ? <Text style={styles.meta}>Loading viewers…</Text> : null}
      {viewerError ? <Text style={styles.errorText}>{errorMessage(viewerError)}</Text> : null}
      {viewerEntries?.length ? (
        <View style={styles.viewerBlock}>
          <Text style={styles.sectionTitle}>Viewers</Text>
          {viewerEntries.map((entry) => (
            <ViewerEntry
              proxySupported={proxySupported}
              key={entry.name}
              entry={entry}
              directUrl={resolveDirectUrl(entry.url)}
              serverId={serverId}
              tunnelConnection={tunnelConnection}
            />
          ))}
        </View>
      ) : null}
    </>
  );
}

type ViewerOpenState =
  | { status: "idle" }
  | { status: "opening" }
  | { status: "error"; message: string };

function ViewerEntry({
  proxySupported,
  entry,
  directUrl,
  serverId,
  tunnelConnection,
}: {
  proxySupported: boolean;
  entry: ResolvedViewerEntry;
  directUrl: string | null;
  serverId: string;
  tunnelConnection: ViewerTunnelConnection | null;
}) {
  const [openState, setOpenState] = useState<ViewerOpenState>({ status: "idle" });
  const opening = openState.status === "opening";
  const proxyAvailable = canProxyViewers() && tunnelConnection !== null;
  const canProxy = proxyAvailable && proxySupported;
  const menu = useViewerMenuTrigger({ serverId, path: entry.url }, entry.available && !opening);
  const external = directUrl !== null || canProxy;
  const browserOnly = !external && !!menu.show && canRouteViewerOnHost(serverId);
  const hasDestination = external || browserOnly;
  const usable = entry.available && hasDestination;
  const onPress = useCallback(() => {
    void (async () => {
      setOpenState({ status: "opening" });
      try {
        if (canProxy && tunnelConnection) {
          await openHostViewer(serverId, entry.url);
          setOpenState({ status: "idle" });
          return;
        }
        if (directUrl) {
          await openExternalUrl(directUrl);
          setOpenState({ status: "idle" });
          return;
        }
      } catch (cause) {
        setOpenState({ status: "error", message: errorMessage(cause) });
      }
    })();
  }, [canProxy, directUrl, entry.url, serverId, tunnelConnection]);
  return (
    <PressHighlight
      {...menu.trigger}
      disabled={!usable || opening}
      onPress={browserOnly ? menu.show : onPress}
      style={styles.viewerRow}
    >
      <ThemedExternalLink size={14} />
      <Text style={usable ? styles.viewerName : styles.meta}>{entry.name}</Text>
      {opening ? <Text style={styles.meta}>Opening…</Text> : null}
      {!entry.available && entry.unavailableReason ? (
        <Text style={styles.meta}>{entry.unavailableReason}</Text>
      ) : null}
      {!hasDestination ? (
        <Text style={styles.meta}>
          {proxyAvailable
            ? "Update the host to open viewers"
            : "open from desktop or connect directly"}
        </Text>
      ) : null}
      {openState.status === "error" ? (
        <Text style={styles.errorText}>{openState.message}</Text>
      ) : null}
    </PressHighlight>
  );
}

function AttemptFields({ attempt }: { attempt: ExperimentAttempt }) {
  const fields = [
    ["W&B", attempt.wandbId],
    ["Job", attempt.jobId],
    ["Output", attempt.outputDir],
    ["Storage", formatBlobPath(attempt.blobRelpath)],
    ["Started", attempt.startedAt ? formatTimestamp(attempt.startedAt) : null],
    ["Ended", attempt.endedAt ? formatTimestamp(attempt.endedAt) : null],
  ].filter((field): field is [string, string] => Boolean(field[1]));
  if (fields.length === 0) return null;
  return (
    <View style={styles.fields}>
      {fields.map(([label, value]) => (
        <View key={label} style={styles.fieldRow}>
          <Text style={styles.fieldLabel}>{label}</Text>
          <Text style={styles.fieldValue} selectable>
            {value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function LabeledValue({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.fieldRow}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue} selectable>
        {value}
      </Text>
    </View>
  );
}

function Message({ text, error = false }: { text: string; error?: boolean }) {
  return <Text style={error ? styles.errorText : styles.emptyText}>{text}</Text>;
}

function groupExperiments(experiments: ExperimentRecord[]): Array<[string, ExperimentRecord[]]> {
  const groups = new Map<string, ExperimentRecord[]>();
  for (const experiment of experiments) {
    const goal = experiment.goal ?? "Ungrouped";
    const group = groups.get(goal) ?? [];
    group.push(experiment);
    groups.set(goal, group);
  }
  return [...groups.entries()];
}

function canFetchExperiments(
  active: boolean,
  hasClient: boolean,
  connected: boolean,
  hasProject: boolean,
): boolean {
  return active && hasClient && connected && hasProject;
}

function canFetchExperimentCanvas(fetchEnabled: boolean, viewMode: ExperimentViewMode): boolean {
  return fetchEnabled && viewMode === "canvas";
}

function canFetchExperimentDetail(active: boolean, hasClient: boolean): boolean {
  return active && hasClient;
}

function collectProgressTargets(
  detailByExperiment: Map<string, ExperimentDetail>,
): ExperimentProgressTarget[] {
  return [...detailByExperiment.entries()].flatMap(([experiment, detail]) =>
    detail.attempts.flatMap((attempt) =>
      attempt.progressSource && !attempt.progress?.ended
        ? [{ experiment, attempt: attempt.id }]
        : [],
    ),
  );
}

function findLatestProgressAttempt(attempts: ExperimentAttempt[]): ExperimentAttempt | null {
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const attempt = attempts[index];
    if (attempt?.progress || attempt?.progressSource || attempt?.progressPlans) return attempt;
  }
  return null;
}

function compareAttempts(left: ExperimentAttempt, right: ExperimentAttempt): number {
  return left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id);
}

function latestMeaningfulUpdateAt(
  experiment: ExperimentRecord,
  attempts: ExperimentAttempt[],
): string {
  return attempts.reduce(
    (latest, attempt) => (attempt.updatedAt > latest ? attempt.updatedAt : latest),
    experiment.updatedAt,
  );
}

function formatAttemptCount(count: number): string {
  return `${count} ${count === 1 ? "attempt" : "attempts"}`;
}

function formatTimestamp(value: string): string {
  return new Date(value).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function formatBlobPath(blobRelpath: string): string {
  return `.paseo/v1/${blobRelpath}`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat().format(value);
}

function AttemptProgressRing({
  ratio,
  ended,
  known,
  error,
  trackColor,
  progressColor,
  errorColor,
}: {
  ratio: number | null;
  ended: boolean;
  known: boolean;
  error: boolean;
  trackColor: string;
  progressColor: string;
  errorColor: string;
}) {
  const dashOffset = ATTEMPT_PROGRESS_RING_CIRCUMFERENCE * (1 - (ratio ?? 0));
  const center = ATTEMPT_PROGRESS_RING_SIZE / 2;
  const accessibilityLabel = attemptProgressAccessibilityLabel({ ended, known, error, ratio });
  let progressArc = null;
  if (!ended && ratio !== null && ratio > 0) {
    progressArc = (
      <Circle
        cx={center}
        cy={center}
        r={ATTEMPT_PROGRESS_RING_RADIUS}
        fill="none"
        stroke={progressColor}
        strokeWidth={ATTEMPT_PROGRESS_RING_STROKE}
        strokeLinecap="round"
        strokeDasharray={ATTEMPT_PROGRESS_RING_CIRCUMFERENCE}
        strokeDashoffset={dashOffset}
        rotation={-90}
        origin={`${center}, ${center}`}
      />
    );
  } else if (!ended && known && ratio === null) {
    progressArc = (
      <Circle
        cx={center}
        cy={center}
        r={ATTEMPT_PROGRESS_RING_RADIUS}
        fill="none"
        stroke={progressColor}
        strokeWidth={ATTEMPT_PROGRESS_RING_STROKE}
        strokeLinecap="round"
        strokeDasharray="2 3"
      />
    );
  }
  return (
    <Svg
      width={ATTEMPT_PROGRESS_RING_SIZE}
      height={ATTEMPT_PROGRESS_RING_SIZE}
      viewBox={`0 0 ${ATTEMPT_PROGRESS_RING_SIZE} ${ATTEMPT_PROGRESS_RING_SIZE}`}
      accessibilityLabel={accessibilityLabel}
    >
      <Circle
        cx={center}
        cy={center}
        r={ATTEMPT_PROGRESS_RING_RADIUS}
        fill={ended ? progressColor : "none"}
        stroke={!known && error ? errorColor : trackColor}
        strokeWidth={ATTEMPT_PROGRESS_RING_STROKE}
      />
      {progressArc}
    </Svg>
  );
}

function attemptProgressAccessibilityLabel({
  ended,
  known,
  error,
  ratio,
}: {
  ended: boolean;
  known: boolean;
  error: boolean;
  ratio: number | null;
}): string {
  if (ended) return "Progress complete";
  if (!known) return error ? "Progress unavailable" : "Progress unknown";
  if (ratio === null) return "Progress total unknown";
  return `Progress ${Math.round(ratio * 100)}%`;
}

const ThemedAttemptProgressRing = withUnistyles(AttemptProgressRing);
const attemptProgressRingPaletteMapping = (theme: {
  colors: { surface3: string; statusSuccess: string; statusDanger: string };
}) => ({
  trackColor: theme.colors.surface3,
  progressColor: theme.colors.statusSuccess,
  errorColor: theme.colors.statusDanger,
});

function formatProgress(observation: ProgressObservation): string {
  return observation.total === null
    ? formatNumber(observation.current)
    : `${formatNumber(observation.current)} / ${formatNumber(observation.total)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function optionalStyle(enabled: boolean, style: ViewStyle): ViewStyle | null {
  return enabled ? style : null;
}

function compactActionLabel(compact: boolean, label: string): string | null {
  return compact ? null : label;
}

function arrangementActionLabel(undoAvailable: boolean): string {
  return undoAvailable ? "Undo arrange" : "Arrange trees";
}

function mergePlacements(
  placements: ExperimentBoardPlacement[],
  updates: ExperimentBoardPlacement[],
): ExperimentBoardPlacement[] {
  const updatedByExperiment = new Map(
    updates.map((placement) => [placement.experiment, placement]),
  );
  return [
    ...placements.filter((placement) => !updatedByExperiment.has(placement.experiment)),
    ...updates,
  ];
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.background },
  outerScroll: { flex: 1 },
  content: {
    padding: { xs: theme.spacing[3], md: theme.spacing[6] },
    gap: theme.spacing[4],
  },
  fixedContent: { flex: 1, minHeight: 0, overflow: "hidden" },
  headerActions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  embeddedActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  board: { flexDirection: { xs: "column", lg: "row" }, gap: theme.spacing[6] },
  boardFill: { flex: 1, minHeight: 0 },
  listColumn: { flex: 1, minWidth: 0, gap: theme.spacing[6] },
  canvasColumn: { flex: 3, minWidth: 0, gap: theme.spacing[2] },
  canvasColumnFill: { minHeight: 0 },
  detailColumn: {
    flex: 2,
    minWidth: 0,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    alignSelf: "flex-start",
  },
  detailColumnScroll: { minHeight: 0, alignSelf: "stretch" },
  detailColumnContent: { gap: theme.spacing[3], padding: theme.spacing[4] },
  detailHeader: { gap: theme.spacing[2] },
  goalGroup: { gap: theme.spacing[2] },
  goalTitle: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  card: {
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
  },
  experimentRow: { padding: theme.spacing[4], gap: theme.spacing[1] },
  selectedRow: { backgroundColor: theme.colors.surface2 },
  rowBorder: { borderTopWidth: 1, borderTopColor: theme.colors.border },
  rowTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  rowHint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  metaRow: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  meta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  detailTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.medium,
  },
  description: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  attemptTabs: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  involvedAgents: { gap: theme.spacing[2] },
  attemptSection: { gap: theme.spacing[2] },
  attemptSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  attemptList: {
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
  },
  attemptPanel: { gap: theme.spacing[4], padding: theme.spacing[4] },
  attemptPanelBorder: { borderTopWidth: 1, borderTopColor: theme.colors.border },
  attemptPositionRow: {
    minHeight: 24,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  attemptPosition: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  attemptCollapseActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  attemptHeader: { flexDirection: "row", alignItems: "flex-start", gap: theme.spacing[3] },
  attemptTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  flexOne: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  progressBlock: { gap: theme.spacing[2] },
  progressTrack: {
    height: 6,
    backgroundColor: theme.colors.surface3,
    borderRadius: theme.borderRadius.full,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  progressFillEnded: { backgroundColor: theme.colors.statusSuccess },
  progressFillIndeterminate: {
    width: "24%",
    height: "100%",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    opacity: theme.opacity[50],
  },
  progressUnknown: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  progressUnknownError: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  fields: { gap: theme.spacing[2] },
  compactFields: { gap: theme.spacing[1] },
  fieldRow: { flexDirection: "row", gap: theme.spacing[3] },
  fieldLabel: { width: 64, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  fieldValue: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  summaryBlock: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface2,
  },
  summaryText: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  viewerBlock: { gap: theme.spacing[2] },
  sectionTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  viewerRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  viewerName: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  emptyText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  errorText: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
