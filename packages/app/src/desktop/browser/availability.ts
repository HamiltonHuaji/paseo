import { getIsElectron, isNative } from "@/constants/platform";

export function canUseWorkspaceBrowser(): boolean {
  return isNative || getIsElectron();
}
