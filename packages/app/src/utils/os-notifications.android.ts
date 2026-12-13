import * as Notifications from "expo-notifications";
import { AppState } from "react-native";
import { isFdroidBuild, isForkBuild } from "@/constants/build-profile";
import type { OsNotificationPayload } from "./os-notifications.types";

export type { WebNotificationClickDetail } from "./os-notifications.types";

export const CONNECTED_NOTIFICATION_CHANNEL = "paseo-session-events";
let permissionRequest: Promise<boolean> | null = null;

async function prepareChannel(): Promise<void> {
  await Notifications.setNotificationChannelAsync(CONNECTED_NOTIFICATION_CHANNEL, {
    name: "Paseo",
    importance: Notifications.AndroidImportance.HIGH,
    sound: "default",
  });
}

async function requestPermission(): Promise<boolean> {
  await prepareChannel();
  const permission = await Notifications.getPermissionsAsync();
  if (permission.granted) return true;
  if (!permission.canAskAgain || AppState.currentState !== "active") return false;
  const requested = await Notifications.requestPermissionsAsync();
  return requested.granted;
}

export async function ensureOsNotificationPermission(): Promise<boolean> {
  if (!isForkBuild || isFdroidBuild) return false;
  if (permissionRequest) return permissionRequest;
  permissionRequest = requestPermission();
  try {
    return await permissionRequest;
  } finally {
    permissionRequest = null;
  }
}

export async function initializeConnectedNotifications(): Promise<void> {
  if (!isForkBuild || isFdroidBuild) return;
  await prepareChannel();
  const permission = await Notifications.getPermissionsAsync();
  if (permission.status === Notifications.PermissionStatus.UNDETERMINED) {
    await ensureOsNotificationPermission();
  }
}

export async function sendOsNotification(payload: OsNotificationPayload): Promise<boolean> {
  if (!isForkBuild || isFdroidBuild) return false;
  const permission = await Notifications.getPermissionsAsync();
  if (!permission.granted) return false;
  await prepareChannel();
  await Notifications.scheduleNotificationAsync({
    content: {
      title: payload.title,
      body: payload.body,
      sound: "default",
      data: { ...payload.data, paseoLocalNotification: true },
    },
    trigger: { channelId: CONNECTED_NOTIFICATION_CHANNEL },
  });
  return true;
}
