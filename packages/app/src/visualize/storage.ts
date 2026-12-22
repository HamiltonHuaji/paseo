import AsyncStorage from "@react-native-async-storage/async-storage";
import { readValidatedJson, writeValidatedJson } from "@/storage/validated-storage";
import { SavedWidget, type WidgetState } from "./bridge";

// Guard remounts (including virtualization) against an older read racing a pending save.
const writes = new Map<string, Promise<void>>();
export async function readWidget(key: string) {
  await writes.get(key);
  return (await readValidatedJson(AsyncStorage, key, SavedWidget))?.state ?? null;
}

export function saveWidget(key: string, state: WidgetState) {
  const previous = writes.get(key);
  const save = async () =>
    writeValidatedJson(AsyncStorage, key, SavedWidget, { version: 1, state });
  const write = previous ? previous.then(save, save) : save();
  writes.set(key, write);
  const release = () => {
    if (writes.get(key) === write) writes.delete(key);
  };
  void write.then(release, release);
  return write;
}
