import { z } from "zod";

export const BACKGROUND_MINUTES = [0, 15, 30, 60] as const;
export const BackgroundMinutesSchema = z.union([
  z.literal(0),
  z.literal(15),
  z.literal(30),
  z.literal(60),
]);
export type BackgroundMinutes = z.infer<typeof BackgroundMinutesSchema>;
export const DEFAULT_BACKGROUND_MINUTES: BackgroundMinutes = 60;
