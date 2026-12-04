import { z } from "zod";

export const PortForwardSchema = z
  .object({
    id: z.string().min(1),
    serverId: z.string().min(1),
    name: z.string().max(100),
    host: z
      .string()
      .trim()
      .min(1)
      .refine((host) => !/[\s/?#@]/.test(host), "Enter a hostname or IP address"),
    port: z.number().int().min(1).max(65535),
    localPort: z.number().int().min(0).max(65535),
    enabled: z.boolean(),
    scheme: z.enum(["http", "https"]).default("http"),
  })
  .passthrough();
export type PortForward = z.infer<typeof PortForwardSchema>;
export interface PortForwardState {
  record: PortForward;
  origin: string | null;
  error: string | null;
  activeConnections: number;
}
