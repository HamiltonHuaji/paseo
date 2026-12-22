import { z } from "zod";
import { getUtf8ByteLength } from "@/components/assistant-message-render-limit.shared";
import { isHttpUrl } from "@/utils/http-url";

export const MAX_STATE_BYTES = 16 * 1024;
const Widget = z.object({
  modelContent: z.json().default(null),
  privateContent: z.json().default(null),
});
export type WidgetState = z.infer<typeof Widget>;
export const SavedWidget = z.object({ version: z.literal(1), state: Widget });
const requestId = z.number().int().positive();
const Event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("height"), height: z.number().positive() }),
  z.object({ type: z.literal("state"), id: requestId, state: Widget, interactive: z.boolean() }),
  z.object({
    type: z.literal("follow"),
    id: requestId,
    prompt: z.string().trim().min(1).max(8192),
    title: z.string().max(250).optional(),
  }),
  z.object({ type: z.literal("external"), href: z.string().max(4096).refine(isHttpUrl) }),
  z.object({ type: z.literal("error") }),
  z.object({ type: z.literal("network") }),
  z.object({ type: z.literal("close") }),
]);
export type WidgetEvent = z.infer<typeof Event>;

export function parseWidgetEvent(input: unknown, token: string): WidgetEvent | null {
  if (typeof input !== "string" || input.length > MAX_STATE_BYTES * 2) return null;
  try {
    const envelope: unknown = JSON.parse(input);
    if (
      !envelope ||
      typeof envelope !== "object" ||
      !("token" in envelope) ||
      envelope.token !== token
    )
      return null;
    const event = Event.parse(envelope);
    if (event.type === "state" && getUtf8ByteLength(JSON.stringify(event.state)) > MAX_STATE_BYTES)
      return null;
    return event;
  } catch {
    return null;
  }
}

export interface FrameProps {
  html: string;
  title: string;
  onMessage: (input: unknown, reply: (id: number, ok: boolean) => void) => void;
}
