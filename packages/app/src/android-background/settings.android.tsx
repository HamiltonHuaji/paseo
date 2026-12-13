import { useCallback, useEffect, useState } from "react";
import { AppState, Linking, View } from "react-native";
import { useTranslation } from "react-i18next";
import * as Notifications from "expo-notifications";
import { AppearanceText as Text } from "@/appearance/text";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { settingsStyles } from "@/styles/settings";
import { useAppSettings } from "@/hooks/use-settings";
import { isForkBuild, isFdroidBuild } from "@/constants/build-profile";
import {
  CONNECTED_NOTIFICATION_CHANNEL,
  ensureOsNotificationPermission,
  sendOsNotification,
} from "@/utils/os-notifications.android";
import { BACKGROUND_MINUTES, type BackgroundMinutes } from "./preferences";
import { backgroundSession, type BackgroundSessionStatus } from "./native.android";

interface NotificationStatus {
  permission: boolean;
  channelEnabled: boolean;
  background: BackgroundSessionStatus;
}

const selectedState = { selected: true };
const unselectedState = { selected: false };

function DurationOption({
  minutes,
  selected,
  disabled,
  onSelect,
}: {
  minutes: BackgroundMinutes;
  selected: boolean;
  disabled: boolean;
  onSelect: (minutes: BackgroundMinutes) => void;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onSelect(minutes), [onSelect, minutes]);
  return (
    <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
      <Button
        disabled={disabled}
        variant={selected ? "default" : "outline"}
        accessibilityState={selected ? selectedState : unselectedState}
        onPress={handlePress}
      >
        {minutes === 0
          ? t("settings.notifications.android.disabled")
          : t("settings.notifications.android.minutes", { count: minutes })}
      </Button>
    </View>
  );
}

export function AndroidBackgroundSettings() {
  const { t } = useTranslation();
  const { settings, isLoading, updateSettings } = useAppSettings();
  const [status, setStatus] = useState<NotificationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [permission, channel, background] = await Promise.all([
      Notifications.getPermissionsAsync(),
      Notifications.getNotificationChannelAsync(CONNECTED_NOTIFICATION_CHANNEL),
      backgroundSession.getStatus(),
    ]);
    setStatus({
      permission: permission.granted,
      channelEnabled: channel?.importance !== Notifications.AndroidImportance.NONE,
      background,
    });
  }, []);

  useEffect(() => {
    if (!isForkBuild || isFdroidBuild) return;
    function reload() {
      if (AppState.currentState !== "active") return;
      void refresh().catch((cause) => setError(String(cause)));
    }
    reload();
    const listener = AppState.addEventListener("change", reload);
    return () => listener.remove();
  }, [refresh]);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      setMessage(null);
      try {
        await action();
        await refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  const selectDuration = useCallback(
    (minutes: BackgroundMinutes) => {
      void run(async () => {
        await updateSettings({ androidBackgroundMinutes: minutes });
        setMessage(t("settings.notifications.android.saved"));
      });
    },
    [run, updateSettings, t],
  );
  const allowNotifications = useCallback(() => {
    void run(async () => {
      const granted = await ensureOsNotificationPermission();
      const channel = await Notifications.getNotificationChannelAsync(
        CONNECTED_NOTIFICATION_CHANNEL,
      );
      setMessage(
        t(
          granted && channel?.importance !== Notifications.AndroidImportance.NONE
            ? "settings.notifications.android.granted"
            : "settings.notifications.android.permission",
        ),
      );
    });
  }, [run, t]);
  const testNotification = useCallback(() => {
    void run(async () => {
      const sent = await sendOsNotification({
        title: "Paseo",
        body: t("settings.notifications.android.testBody"),
      });
      setMessage(
        t(
          sent
            ? "settings.notifications.android.testSent"
            : "settings.notifications.android.permission",
        ),
      );
    });
  }, [run, t]);
  const openAppSettings = useCallback(() => {
    void run(() => Linking.openSettings());
  }, [run]);
  const openBatterySettings = useCallback(() => {
    void run(() => backgroundSession.openBatterySettings());
  }, [run]);

  if (!isForkBuild || isFdroidBuild) return null;
  const blocked = isLoading || busy;
  const allowed = status?.permission && status.channelEnabled;

  return (
    <SettingsSection title={t("settings.notifications.android.title")}>
      <View style={settingsStyles.card}>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {t("settings.notifications.android.duration")}
            </Text>
            <Text style={settingsStyles.rowHint}>
              {t("settings.notifications.android.description")}
            </Text>
          </View>
        </View>
        {BACKGROUND_MINUTES.map((minutes) => (
          <DurationOption
            key={minutes}
            minutes={minutes}
            disabled={blocked}
            selected={settings.androidBackgroundMinutes === minutes}
            onSelect={selectDuration}
          />
        ))}
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>
              {allowed
                ? t("settings.notifications.android.granted")
                : t("settings.notifications.android.permission")}
            </Text>
            <Text style={settingsStyles.rowHint}>
              {t("settings.notifications.android.notificationHint")}
            </Text>
          </View>
          <Button disabled={blocked} onPress={allowNotifications}>
            {t("settings.notifications.android.allow")}
          </Button>
        </View>
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <Button disabled={blocked || !allowed} onPress={testNotification}>
            {t("settings.notifications.android.test")}
          </Button>
        </View>
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowHint}>
              {t("settings.notifications.android.oemHint")}
            </Text>
            {status ? (
              <Text style={settingsStyles.rowHint}>
                {t(
                  status.background.batteryUnrestricted
                    ? "settings.notifications.android.batteryUnrestricted"
                    : "settings.notifications.android.batteryOptimized",
                )}
              </Text>
            ) : null}
          </View>
        </View>
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <Button disabled={blocked} onPress={openAppSettings}>
            {t("settings.notifications.android.appSettings")}
          </Button>
        </View>
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <Button disabled={blocked} onPress={openBatterySettings}>
            {t("settings.notifications.android.batterySettings")}
          </Button>
        </View>
      </View>
      {message ? <Alert variant="info" title={message} /> : null}
      {error || status?.background.error ? (
        <Alert variant="error" title={error ?? status?.background.error ?? ""} />
      ) : null}
    </SettingsSection>
  );
}
