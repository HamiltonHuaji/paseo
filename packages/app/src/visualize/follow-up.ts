import { dispatchComposerAgentMessage } from "@/composer/actions";
import { removeSentContextAttachments } from "@/composer/attachments/workspace-cleanup";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import type { visualizationAttachment } from "./selection";

// A confirmed drill-down is its own message. Never submit or clear the editor's draft.
export async function sendFollowUp(input: {
  serverId: string;
  agentId: string;
  prompt: string;
  selection: ReturnType<typeof visualizationAttachment>;
}) {
  const { serverId, agentId, prompt, selection } = input;
  const session = useSessionStore.getState().sessions[serverId];
  const client = session?.client;
  if (!client) throw new Error("Host disconnected");
  await dispatchComposerAgentMessage({
    client,
    agentId,
    text: prompt,
    attachments: [selection],
    encodeImages: async () => [],
    submission: createMessageSubmissionWriter(serverId),
    activeTurnBehavior: "steer",
    activeTurnId: selectAgentTurnPresentation(session, agentId).turnId ?? undefined,
  });
  removeSentContextAttachments([selection]);
}
