import type { ClaudeUsageInsight } from './subscription-claude-parse';
import type { UsagePace } from './subscription-pace';

export const SUBSCRIPTION_PREFIX: string;

export interface DeviceLogin {
  url: string | null;
  code: string | null;
  expiresInMin: number | null;
  done: 'ok' | 'failed' | null;
  error: string | null;
}

export interface AuthProfile {
  id: string;
  type: string | null;
  email: string | null;
  expiresAt: string | null;
  plan?: string | null;
}

/** Safe reference metadata only; this neither selects an account nor grants automation authority. */
export interface SubscriptionProfileReference {
  id: string;
  email: string | null;
  plan: string | null;
  expiresAt: string | null;
}
export function subscriptionProfileReferences(profiles: unknown): SubscriptionProfileReference[];

export interface SubscriptionModel {
  key: string;
  name: string;
  contextWindow: number | null;
}

export type AgentModelRef = string | { primary?: string | null; fallbacks?: string[] } | null | undefined;

export interface ModelPair {
  primary: string | null;
  fallbacks: string[];
}

export function cleanTerminalText(text: string): string;
export function parseDeviceLogin(text: string): DeviceLogin;
export interface StatusProfile {
  id: string;
  type: string | null;
  provider: string | null;
  email: string | null;
  expiresAt: string | null;
  plan: string | null;
}

export interface StatusRead {
  /** The agent lacks node:sqlite, the state database or its config_machine_state table. */
  unsupported: boolean;
  profiles: StatusProfile[];
  model: ModelPair | null;
  /** Full agent list for disconnect planning only. */
  list?: unknown[];
  error: string | null;
}

export function statusFailureReason(message: unknown): string;
export function readWithRetry<T extends { status: string; reason?: string }>(read: () => Promise<T>, delaysMs: number[], sleep: (ms: number) => Promise<void>): Promise<T>;
export function formatPlan(plan: unknown): string | null;
export function parseStatusJson(input: unknown): StatusRead | null;
export function parseAuthLogout(input: unknown, profileIds: readonly string[]): { ok: true; removed: string[] } | { ok: false };
export function parseModelList(input: unknown): SubscriptionModel[] | null;
export function isSubscriptionModel(id: unknown, prefix?: string): boolean;
export function normalizeModel(model: AgentModelRef): ModelPair;
export function stopSubscriptionModel(model: AgentModelRef): AgentModelRef;
export function mapStoreProfile(id: string, x: unknown): StatusProfile;

/** Source text of mapStoreProfile, embedded in the in-container status script. */
export const MAP_STORE_PROFILE_SRC: string;
/** The in-container status read script (fixed text). */
export const STATUS_SCRIPT_SRC: string;
/** Stops the agent's Codex app-server processes (fixed text). */
export const STOP_CODEX_SCRIPT: string;

export interface UsageWindow {
  label: string;
  usedPercent: number;
  /** Internal, non-enumerable marker for a displayed value coerced from provider output. */
  unverifiedPercent?: true;
  /** Internal, non-enumerable label before display clipping or cleanup. */
  providerLabel?: string;
  /** ISO time the window resets; null when unknown. */
  resetAt: string | null;
  /** Present on the usage API response. Raw provider reads omit it. */
  pace?: UsagePace | null;
}

export interface UsageAccount {
  email: string | null;
  plan: string | null;
  windows: UsageWindow[];
  updatedAt: string | null;
  /** Present on the usage API response. Raw provider reads omit these fields. */
  readAt?: number;
  stale?: boolean;
  refreshing?: boolean;
  /** Internal server observation time when the provider did not supply updatedAt. */
  observedAt?: number;
  insights?: ClaudeUsageInsight[];
  /** Internal, not serialised: the provider reported another email; the reading has no usage history. */
  unverifiedAccount?: true;
  /** Internal, not serialised: the provider email was longer than 200 characters and was clipped. */
  emailClipped?: true;
}

export interface UsageReading extends UsageAccount {
  readAt: number;
  stale: boolean;
  refreshing: boolean;
}

export function parseUsageStatus(text: unknown): { accounts: UsageAccount[] };

/** Seconds after its start a login job that has not finished counts as expired. */
export const LOGIN_DEADLINE_S: number;
export function loginDeadlineAt(startedAt: number): number;
export function usageCacheAction(entry: { at: number } | null | undefined, now: number, refresh: boolean, ttlMs: number, maxAgeMs?: number): 'use' | 'stale' | 'read';
export interface SubscriptionRead<T> {
  started: number | null;
  background: boolean;
  promise: Promise<T>;
}
export function subscriptionReadOrder(): number;
export function subscriptionReadOnce<T>(inflight: Map<string, SubscriptionRead<T>>, key: string, read: (started: number) => Promise<T>, after?: number, background?: boolean): Promise<T>;
export function withSubscriptionGeneration<T>(generation: () => number, read: (gen: number) => Promise<T>): Promise<T>;
export function subscriptionChip(primary: string | null | undefined, fallbackCount: number): 'NO FALLBACK' | null;
export function revertSubscriptionModel(
  model: AgentModelRef,
  homePrimary?: string | null,
  prefix?: string,
): ModelPair & (
  | { stuck: true; changed: false; clear: true }
  | { stuck: false; changed: boolean; clear?: never }
);
export function keepStoredRef(id: string): string;
/** "2026.9.4" to "2026.9"; null when there are no two leading numbers. */
export function majorMinor(version: unknown): string | null;
/** Same major.minor line as one of the supported versions. */
export function isSupportedLine(version: unknown, supported: readonly string[]): boolean;

/** Run a config write, then decide by the read-back: 'ok' when the value is there, else 'exec-failed' or 'mismatch'. */
export function writeThenVerify(write: () => Promise<unknown>, readBack: () => Promise<boolean>): Promise<'ok' | 'exec-failed' | 'mismatch'>;
