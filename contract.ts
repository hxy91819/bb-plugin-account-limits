import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const quotaSourceIdSchema = z.enum(["cliproxy", "account-pool", "bb-providers"]);
export type QuotaSourceId = z.infer<typeof quotaSourceIdSchema>;

const providerIdsSchema = z.array(z.string().min(1)).min(1).max(64);

const quotaWindowSchema = z.object({
  accountLabel: z.string().min(1).nullable(),
  label: z.string().min(1),
  usedPercent: z.number().finite().min(0).max(100),
  resetsAt: z.string().datetime().nullable(),
}).strict();

const quotaUsageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), planLabel: z.string().nullable(), windows: z.array(quotaWindowSchema) }).strict(),
  z.object({ status: z.literal("unauthenticated") }).strict(),
  z.object({ status: z.literal("expired") }).strict(),
  z.object({ status: z.literal("not_installed") }).strict(),
  z.object({ status: z.literal("error"), message: z.string().min(1) }).strict(),
]);

const accountQuotaWindowSchema = z.object({
  sourceWindowId: z.union([z.string().min(1), z.number().finite()]).optional(),
  // 外部来源提供的窗口身份，避免同名模型窗口在池聚合时混合。
  id: z.string().min(1).optional(),
  label: z.string().min(1),
  usedPercent: z.number().finite().min(0).max(100),
  resetsAt: z.string().datetime().nullable(),
}).strict();

const accountQuotaUsageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), planLabel: z.string().nullable(), windows: z.array(accountQuotaWindowSchema) }).strict(),
  z.object({ status: z.literal("unauthenticated") }).strict(),
  z.object({ status: z.literal("expired") }).strict(),
  z.object({ status: z.literal("not_installed") }).strict(),
  z.object({ status: z.literal("error"), message: z.string().min(1) }).strict(),
]);

// key 是 authIndex 的 sha256 前 16 位（host 侧计算），稳定且不含凭据；weight 供池聚合加权。
const cliproxyAccountUsageSchema = z.object({
  key: z.string().min(1),
  accountKey: z.string().min(1).optional(),
  label: z.string().min(1),
  weight: z.number().finite().positive(),
  updatedAt: z.string().datetime().nullable().optional(),
  usage: accountQuotaUsageSchema,
  exclusionReason: z.enum(["login-expired", "no-subscription"]).optional(),
  lastKnown: z.object({
    updatedAt: z.string().datetime(),
    usage: accountQuotaUsageSchema.options[0],
  }).strict().optional(),
  /** Pool projection only: the current read failed with this message, so `usage` is the `lastKnown` observation. */
  staleError: z.string().min(1).optional(),
}).strict();

export type QuotaAccount = z.infer<typeof cliproxyAccountUsageSchema>;

export const cliproxyUsageSnapshotSchema = z.object({
  providers: z.array(z.object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    usage: quotaUsageSchema,
    accounts: z.array(cliproxyAccountUsageSchema),
  }).strict()),
}).strict();

export type ProviderSnapshot = z.infer<typeof cliproxyUsageSnapshotSchema>;

export const accountLimitsHostContract = defineRpcContract({
  cliproxyStatus: { input: z.object({}).strict(), output: z.object({ configured: z.boolean() }).strict() },
  readCliproxyUsage: {
    input: z.object({ providerIds: providerIdsSchema.optional() }).strict(),
    output: cliproxyUsageSnapshotSchema,
  },
});

const recoveryStepSchema = z.object({
  resetsAt: z.string().datetime(),
  gainPercent: z.number().positive().max(100),
  remainingPercent: z.number().min(0).max(100).nullable(),
  contributions: z.array(z.object({ label: z.string().min(1), gainPercent: z.number().positive().max(100) }).strict()).min(1),
}).strict();

export type PoolRecoveryStep = z.infer<typeof recoveryStepSchema>;

const fableWeeklySchema = z.object({
  recovery: z.object({
    steps: z.array(recoveryStepSchema).min(1),
    unknownPercent: z.number().min(0).max(100),
  }).strict().optional(),
  remainingPercent: z.number().min(0).max(100),
  accountsWithRemaining: z.number().int().nonnegative(),
  reportingAccounts: z.number().int().positive(),
  totalAccounts: z.number().int().positive(),
  validUntil: z.string().datetime(),
}).strict();

export type FableWeekly = z.infer<typeof fableWeeklySchema>;

const panelProviderSchema = z.object({
  fableWeekly: fableWeeklySchema.optional(),
  id: z.string().min(1),
  displayName: z.string().min(1),
  usage: quotaUsageSchema,
  accounts: z.array(cliproxyAccountUsageSchema),
  updatedAt: z.string().datetime().nullable(),
}).strict();

export const accountLimitsPanelSnapshotSchema = z.object({
  machines: z.array(z.object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    source: quotaSourceIdSchema.optional(),
    status: z.enum(["connected", "disconnected", "error"]),
    providers: z.array(panelProviderSchema),
    error: z.string().min(1).nullable(),
  }).strict()),
}).strict();

export type AccountLimitsPanelSnapshot = z.infer<typeof accountLimitsPanelSnapshotSchema>;

export const accountLimitsPanelReadInputSchema = z.object({
  providerIds: providerIdsSchema.optional(),
  force: z.boolean().optional(),
}).strict();

export type AccountLimitsPanelReadInput = z.infer<typeof accountLimitsPanelReadInputSchema>;

export const accountLimitsReadInputSchema = accountLimitsPanelReadInputSchema.extend({
  source: quotaSourceIdSchema.optional(),
  poolCodexProfiles: z.boolean().optional(),
  hostId: z.string().min(1).optional(),
}).refine(input => !input.hostId || input.source === "bb-providers", "hostId scopes only BB native providers");
export type AccountLimitsReadInput = z.infer<typeof accountLimitsReadInputSchema>;

export const accountLimitsPanelRpcContract = defineRpcContract({
  readAccountLimits: {
    input: accountLimitsReadInputSchema,
    output: accountLimitsPanelSnapshotSchema,
  },
  readCliproxyUsage: {
    input: accountLimitsPanelReadInputSchema,
    output: accountLimitsPanelSnapshotSchema,
  },
});
