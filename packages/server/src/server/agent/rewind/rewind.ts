import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentPersistenceHandle, AgentSession } from "../agent-sdk-types.js";

export type RewindMode = "conversation" | "files" | "both";

export function reserveRewindTarget(
  handle: AgentPersistenceHandle | null | undefined,
  mode: RewindMode,
  messageId: string,
): { nativeTargetId?: string; reuseNativeTarget?: boolean } {
  if (handle?.provider !== "antigravity" || mode !== "conversation") return {};
  const pending = z
    .object({ messageId: z.string(), nativeTargetId: z.string().uuid() })
    .safeParse(handle.metadata?.rewindPending);
  if (pending.success && pending.data.messageId === messageId)
    return { nativeTargetId: pending.data.nativeTargetId, reuseNativeTarget: true };
  return { nativeTargetId: randomUUID(), reuseNativeTarget: false };
}

export class RewindCapabilityError extends Error {
  constructor(mode: RewindMode) {
    super(`Provider does not support rewinding ${mode}`);
    this.name = "RewindCapabilityError";
  }
}

export async function invokeRewindCapability(
  session: AgentSession,
  input: {
    messageId: string;
    mode: RewindMode;
    nativeTargetId?: string;
    reuseNativeTarget?: boolean;
    onPhase?: (phase: "creating_branch" | "confirming_branch" | "switching_branch") => void;
  },
): Promise<void | { rollback: () => Promise<void> }> {
  switch (input.mode) {
    case "conversation":
      if (!session.capabilities.supportsRewindConversation || !session.revertConversation) {
        throw new RewindCapabilityError(input.mode);
      }
      return session.revertConversation({
        messageId: input.messageId,
        ...(input.nativeTargetId && { nativeTargetId: input.nativeTargetId }),
        ...(input.reuseNativeTarget !== undefined && {
          reuseNativeTarget: input.reuseNativeTarget,
        }),
        ...(input.onPhase && { onPhase: input.onPhase }),
      });
    case "files":
      if (!session.capabilities.supportsRewindFiles || !session.revertFiles) {
        throw new RewindCapabilityError(input.mode);
      }
      await session.revertFiles({ messageId: input.messageId });
      return;
    case "both":
      if (!session.capabilities.supportsRewindBoth || !session.revertBoth) {
        throw new RewindCapabilityError(input.mode);
      }
      await session.revertBoth({ messageId: input.messageId });
      return;
  }
}
