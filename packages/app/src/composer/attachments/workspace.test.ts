import { stageSelection, visualizationScope, visualizationAttachment } from "@/visualize/selection";
import { splitComposerAttachmentsForSubmit } from "./submit";
import { describe, expect, it } from "vitest";
import type { WorkspaceComposerAttachment } from "@/attachments/types";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  resetWorkspaceAttachmentsStore,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { removeSentContextAttachments } from "./workspace-cleanup";

function chatHistoryAttachment(): WorkspaceComposerAttachment {
  return {
    kind: "chat_history",
    id: "chat_history:draft-1",
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text: "Previous chat.",
    },
    source: {
      serverId: "local",
      agentId: "agent-1",
    },
  };
}

function pullRequestContextAttachment(): WorkspaceComposerAttachment {
  return {
    kind: "github.pull_request_comment",
    id: "comment-1",
    title: "Comment",
    text: "Please check this.",
  };
}

function browserElementAttachment(): WorkspaceComposerAttachment {
  return {
    kind: "browser_element",
    attachment: {
      url: "https://example.com",
      selector: "button.primary",
      tag: "button",
      text: "Click me",
      outerHTML: '<button class="primary">Click me</button>',
      computedStyles: {},
      boundingRect: { x: 0, y: 0, width: 100, height: 40 },
      reactSource: null,
      parentChain: [],
      children: [],
      formatted: "button.primary\nClick me",
    },
  };
}

describe("workspace composer attachment cleanup", () => {
  it("clears sent scoped context attachments from their stores", () => {
    resetWorkspaceAttachmentsStore();
    const scopeKey = buildDraftWorkspaceAttachmentScopeKey("draft-1");
    const chatHistory = chatHistoryAttachment();
    const pullRequestContext = pullRequestContextAttachment();
    const browserElement = browserElementAttachment();
    useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
      scopeKey,
      attachments: [chatHistory, pullRequestContext, browserElement],
    });

    removeSentContextAttachments([chatHistory, pullRequestContext, browserElement]);

    expect(useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey]).toBeUndefined();
  });
});

it("attaches only the current public selection to its chat and retains edits made during a send", () => {
  resetWorkspaceAttachmentsStore();
  const scope = visualizationScope("server", "agent");
  const target = { scope, id: "demo", path: "/demo.html", title: "Demo" };
  const selected = () => useWorkspaceAttachmentsStore.getState().attachmentsByScope[scope] ?? [];
  stageSelection(target, { modelContent: { x: 1 }, privateContent: "secret" });
  const first = selected();
  expect(first).toHaveLength(1);
  stageSelection(target, { modelContent: { x: 2 }, privateContent: "secret" });
  removeSentContextAttachments(first);
  expect(selected()).toHaveLength(1);
  const wire = splitComposerAttachmentsForSubmit([...selected()]);
  expect(wire.attachments[0]).toMatchObject({
    type: "text",
    text: expect.stringContaining('"x":2'),
  });
  expect(JSON.stringify(wire)).not.toContain("secret");
  stageSelection(
    { ...target, scope: visualizationScope("server", "other") },
    { modelContent: false, privateContent: null },
  );
  stageSelection(
    { ...target, scope: visualizationScope("other", "agent") },
    { modelContent: 0, privateContent: null },
  );
  stageSelection(target, { modelContent: null, privateContent: "keep local" });
  expect(selected()).toEqual([]);
  expect(Object.keys(useWorkspaceAttachmentsStore.getState().attachmentsByScope)).toHaveLength(2);
  expect(visualizationAttachment(target, null).attachment.text).toContain("/demo.html");
  resetWorkspaceAttachmentsStore();
});
