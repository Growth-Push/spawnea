export type SubscriptionUsageProviderId = 'codex' | 'claude' | 'agy' | 'hermes';

export interface SubscriptionQuotaWindow {
  scope: string;
  window: string;
  remainingPercent: number;
  usedPercent: number;
  resetsAt: string | null;
  resetsDisplay: string;
}

export interface SubscriptionProviderUsage {
  provider: SubscriptionUsageProviderId;
  ok: boolean;
  error?: string;
  quotas: SubscriptionQuotaWindow[];
  plan?: string;
  resetCredits?: number;
}

export interface SubscriptionProviderUsageResult extends SubscriptionProviderUsage {
  checkedAt: string;
  fromCache: boolean;
}
