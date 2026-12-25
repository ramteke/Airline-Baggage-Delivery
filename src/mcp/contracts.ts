import { z } from "zod/v4";

export const toolOutcomeSchema = z.enum([
  "SUCCESS",
  "BUSINESS_REJECTION",
  "TEMPORARY_FAILURE",
  "OUTCOME_UNKNOWN"
]);

export const toolEffectSchema = z.enum(["READ_ONLY", "MUTATION"]);
export const toolRetryPolicySchema = z.enum(["IMMEDIATE", "SAME_OPERATION", "RECONCILE", "NONE"]);

export const toolResultSchema = z.object({
  outcome: toolOutcomeSchema,
  operationId: z.string().min(1),
  effect: toolEffectSchema,
  retryPolicy: toolRetryPolicySchema,
  dataVersion: z.object({
    source: z.string().min(1),
    observedAt: z.iso.datetime(),
    version: z.string().optional()
  }).strict(),
  data: z.unknown().optional(),
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
    reconcileBeforeRetry: z.boolean()
  }).strict().optional()
}).strict();

export type ToolOutcome = z.infer<typeof toolOutcomeSchema>;
export type ToolEffect = z.infer<typeof toolEffectSchema>;
export type ToolRetryPolicy = z.infer<typeof toolRetryPolicySchema>;
export type ToolResult<T = unknown> = Omit<z.infer<typeof toolResultSchema>, "data"> & { data?: T };

export class McpToolContractError extends Error {
  constructor(readonly result: ToolResult) {
    super(result.error?.message ?? `MCP tool returned ${result.outcome}.`);
    this.name = "McpToolContractError";
  }
}
