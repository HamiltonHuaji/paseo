import { z } from "zod";
import type { AgentPermissionRequest, AgentPermissionResponse } from "../../agent-sdk-types.js";
import { JsonObject, type NativeStep } from "./native-schema.js";

const Question = z.object({
  question: z.string(),
  isMultiSelect: z.boolean().optional(),
  options: z.array(z.object({ id: z.string(), text: z.string() })).default([]),
});
const Questions = z.object({ questions: z.array(Question) });
const Permission = z.object({
  resource: z.object({ action: z.string(), target: z.string() }).optional(),
  reason: z.string().optional(),
  actionDescription: z.string().optional(),
});
export interface PendingInteraction {
  request: AgentPermissionRequest;
  conversationId: string;
  trajectoryId: string;
  index: number;
  count: number;
  native: Record<string, unknown>;
}

export function pendingInteraction(
  conversationId: string,
  trajectoryId: string,
  index: number,
  step: NativeStep,
): PendingInteraction | null {
  if (step.status !== "CORTEX_STEP_STATUS_WAITING" || !step.requestedInteraction) return null;
  const native = step.requestedInteraction;
  const count = step.completedInteractions?.length ?? 0;
  const id = [conversationId, trajectoryId, index, count].join(":");
  const common = {
    id,
    provider: "antigravity",
    name: step.metadata?.toolCall?.name ?? "Antigravity",
  };
  let request: AgentPermissionRequest;
  if (native.askQuestion) {
    const questions = Questions.parse(native.askQuestion).questions;
    request = {
      ...common,
      kind: "question",
      title: "Antigravity has a question",
      input: {
        questions: questions.map((question, offset) => ({
          id: String(offset),
          header: String(offset + 1),
          question: question.question,
          multiSelect: question.isMultiSelect ?? false,
          options: question.options.map((option) => ({ label: option.text, description: "" })),
        })),
      },
    };
  } else if (native.permission) {
    const permission = Permission.parse(native.permission);
    request = {
      ...common,
      kind: "tool",
      title: permission.actionDescription ?? permission.resource?.action ?? "Permission required",
      description: permission.reason ?? permission.resource?.target,
      input: permission,
    };
  } else {
    request = {
      ...common,
      kind: native.elicitation ? "question" : "tool",
      title: "Antigravity approval",
      input: native,
    };
  }
  return { request, native, conversationId, trajectoryId, index, count };
}

export function interactionResponse(
  pending: PendingInteraction,
  response: AgentPermissionResponse,
): Record<string, unknown> {
  const allowed = response.behavior === "allow";
  const { native } = pending;
  const common = { trajectoryId: pending.trajectoryId, stepIndex: pending.index };
  if (native.permission)
    return {
      ...common,
      permission: {
        allow: allowed,
        scope: "PERMISSION_SCOPE_ONCE",
        ...(!allowed ? { userDenyInstruction: response.message ?? "" } : {}),
      },
    };
  if (native.askQuestion)
    return { ...common, askQuestion: questionResponse(native.askQuestion, response) };
  if (native.elicitation)
    return {
      ...common,
      elicitation: {
        action: allowed ? "accept" : "decline",
        ...(allowed ? { contentJson: JSON.stringify(response.updatedInput ?? {}) } : {}),
      },
    };
  if (native.filePermission) {
    const file = z.object({ absolutePathUri: z.string() }).parse(native.filePermission);
    return {
      ...common,
      filePermission: { ...file, allow: allowed, scope: "PERMISSION_SCOPE_ONCE" },
    };
  }
  const confirmation = [
    "runCommand",
    "openBrowserUrl",
    "readUrlContent",
    "mcp",
    "sendCommandInput",
    "approvalInteraction",
  ].find((name) => native[name] !== undefined);
  if (confirmation) return { ...common, [confirmation]: { confirm: allowed } };
  throw new Error("Unsupported native Antigravity interaction: " + Object.keys(native).join(", "));
}

function questionResponse(
  value: unknown,
  response: AgentPermissionResponse,
): Record<string, unknown> {
  if (response.behavior === "deny") return { cancelled: true };
  const answers = JsonObject.parse(response.updatedInput?.answers ?? {});
  const questions = Questions.parse(value).questions;
  return {
    responses: questions.map((question, index) => {
      const answer = z
        .string()
        .parse(answers[String(index + 1)])
        .trim();
      if (!answer) throw new Error("Answer every Antigravity question before submitting");
      const values = question.isMultiSelect
        ? answer.split(",").map((part) => part.trim())
        : [answer];
      const selected = question.options.filter((option) => values.includes(option.text));
      const writeIn = values
        .filter((part) => !selected.some((option) => option.text === part))
        .join(", ");
      return {
        question: question.question,
        options: question.options,
        isMultiSelect: question.isMultiSelect,
        selectedOptionIds: selected.map((option) => option.id),
        writeInResponse: writeIn,
      };
    }),
  };
}
