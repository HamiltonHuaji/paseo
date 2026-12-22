import type { PersistentTurn } from "@getpaseo/protocol/messages";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSessionStore } from "@/stores/session-store";
import { formatDuration } from "@/utils/time";
import { ComposerTrackPill, ComposerTrackRow } from "./tracks";

export function PersistentTrack({ serverId, agentId }: { serverId: string; agentId: string }) {
  const turn = useSessionStore((state) => {
    const session = state.sessions[serverId];
    return (session?.agents.get(agentId) ?? session?.agentDetails.get(agentId))?.turn;
  });
  if (turn?.phase !== "open" || !turn.persistent) return null;
  return <TurnBudget key={turn.turnId} state={turn.persistent} startedAt={turn.startedAt} />;
}

function TurnBudget({ state, startedAt }: { state: PersistentTurn; startedAt: Date | null }) {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  const { budget, restingUntilMs } = state;
  const remaining =
    budget && Math.max(0, Math.min(budget.durationMs, budget.estimatedDeadlineAtMs - now));
  const left =
    remaining === undefined
      ? t("message.persistent.unknown")
      : t("message.persistent.remaining", { time: formatDuration(remaining) });
  let waiting: string | null = null;
  if (restingUntilMs !== undefined) {
    waiting =
      restingUntilMs > now
        ? t("message.persistent.resting", {
            time: formatDuration(Math.ceil((restingUntilMs - now) / 1000) * 1000),
          })
        : t("message.persistent.waking");
  }
  const title = t("message.persistent.title");
  const summary = waiting ? [waiting, left].join(" · ") : left;

  return (
    <ComposerTrackPill
      testID="persistent-turn"
      panelTitle={title}
      accessibilityLabel={title + " · " + summary}
      segments={[{ bucket: null, text: summary }]}
    >
      <ComposerTrackRow>
        <View style={styles.details}>
          <Text style={styles.heading}>{waiting ?? t("message.persistent.working")}</Text>
          {startedAt ? (
            <Text style={styles.fact}>
              {t("message.persistent.elapsed", { time: formatDuration(now - startedAt.getTime()) })}
            </Text>
          ) : null}
          {budget ? (
            <Text style={styles.fact}>
              {t("message.persistent.total", { time: formatDuration(budget.durationMs) })}
            </Text>
          ) : null}
          <Text style={styles.fact}>{left}</Text>
          {budget?.refreshIntervalMs ? (
            <Text style={styles.note}>
              {t("message.persistent.renewal", { time: formatDuration(budget.refreshIntervalMs) })}
            </Text>
          ) : null}
        </View>
      </ComposerTrackRow>
    </ComposerTrackPill>
  );
}

const styles = StyleSheet.create((theme) => ({
  details: { flex: 1, gap: theme.spacing[2], maxWidth: 360 },
  heading: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  fact: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  note: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
