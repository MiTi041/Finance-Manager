import { useCallback, useEffect, useMemo, useState } from "react";
import { getApiBaseUrl, parseJsonResponse } from "@/lib/api";
import type { LogoBackground } from "@/lib/zahlungspartner";

export type SubscriptionFrequency = "MONTHLY" | "SEMI_ANNUAL" | "ANNUAL";

export type SubscriptionValidationStatus =
  | "OK"
  | "AMOUNT_CHANGED"
  | "IRREGULAR"
  | "OVERDUE";

export interface SubscriptionTransaction {
  id: number;
  amount: number;
  date: string;
  purpose: string;
  applicantName: string;
  recipientName: string;
  note: string | null;
}

export interface Subscription {
  name: string;
  _counterpartyName?: string;
  recipientLogo?: string;
  recipientName: string;
  recipientId: number;
  datenbankName?: string;
  logoBackground?: LogoBackground;
  logoPadding?: boolean;
  isCompany?: boolean;
  categoryId?: number | null;
  categoryName?: string | null;
  categoryTopName?: string | null;
  amount: number;
  direction: "income" | "expense";
  refundAmount: number;
  lastRefundAmount: number;
  effectiveAmount: number;
  frequency: SubscriptionFrequency;
  frequencyLabel: string;
  firstDate: string;
  lastDate: string;
  nextDate: string;
  transactionCount: number;
  transactionIds: number[];
  transactions: SubscriptionTransaction[];
  sequenztyp: string;
  dismissed?: boolean;
  ended?: boolean;
  active?: boolean;
  subscriptionIdentityId?: number;
  manual?: boolean;
  anchorTransactionId?: number | null;
  validationStatus?: SubscriptionValidationStatus | null;
  confirmed?: boolean;
}

export interface SubscriptionIdentity {
  id: number;
  counterpartyName: string;
  amount: number;
  displayName: string | null;
  zahlungspartnerId: number | null;
  dismissed: boolean;
  ended: boolean;
  manual: boolean;
  frequency: SubscriptionFrequency | null;
  direction?: "income" | "expense" | null;
  anchorTransactionId: number | null;
  createdAt?: string;
  updatedAt?: string;
}

export async function createSubscriptionIdentity(payload: {
  counterpartyName: string;
  amount: number;
  displayName?: string | null;
  zahlungspartnerId?: number | null;
  dismissed?: boolean;
  ended?: boolean;
}): Promise<SubscriptionIdentity> {
  const response = await fetch(`${getApiBaseUrl()}/db/subscriptions/identities`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(response);
}

export async function createManualSubscription(payload: {
  transactionId: number;
  frequency?: SubscriptionFrequency;
  displayName?: string | null;
}): Promise<SubscriptionIdentity> {
  const response = await fetch(`${getApiBaseUrl()}/db/subscriptions/manual`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(response);
}

export async function updateSubscriptionIdentity(
  identityId: number,
  payload: Partial<{
    displayName: string;
    zahlungspartnerId: number | null;
    dismissed: boolean;
    ended: boolean;
    frequency: SubscriptionFrequency | null;
  }>,
): Promise<SubscriptionIdentity> {
  const response = await fetch(`${getApiBaseUrl()}/db/subscriptions/identities/${identityId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(response);
}

export async function deleteSubscriptionIdentity(identityId: number): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/db/subscriptions/identities/${identityId}`, {
    method: "DELETE",
  });
  await parseJsonResponse(response);
}

export async function excludeSubscriptionTransaction(transactionId: number): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/db/subscriptions/transactions/${transactionId}`, {
    method: "DELETE",
  });
  await parseJsonResponse(response);
}

export async function listSubscriptionIdentities(): Promise<{
  count: number;
  identities: SubscriptionIdentity[];
}> {
  const response = await fetch(`${getApiBaseUrl()}/db/subscriptions/identities`);
  return parseJsonResponse(response);
}

export async function fetchChartSubscriptions(): Promise<Subscription[]> {
  const url = `${getApiBaseUrl()}/db/subscriptions?include_inactive=true`;
  const response = await fetch(url);
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload?.detail ?? "Abonnements konnten nicht geladen werden");
  }
  return payload.subscriptions ?? [];
}

export function useSubscriptions() {
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [includeDismissed, setIncludeDismissed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const url = includeDismissed
        ? `${getApiBaseUrl()}/db/subscriptions?include_dismissed=true`
        : `${getApiBaseUrl()}/db/subscriptions`;
      const response = await fetch(url);

      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload?.detail ?? "Abonnements konnten nicht geladen werden");
      }
      setSubscriptions(payload.subscriptions ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unbekannter Fehler");
    } finally {
      setLoading(false);
    }
  }, [includeDismissed]);

  useEffect(() => {
    void load();
  }, [load]);

  const grouped = useMemo(() => {
    const groups: Record<SubscriptionFrequency, Subscription[]> = {
      MONTHLY: [],
      SEMI_ANNUAL: [],
      ANNUAL: [],
    };
    for (const sub of subscriptions) {
      groups[sub.frequency].push(sub);
    }
    return groups;
  }, [subscriptions]);

  const removeSubscription = useCallback(
    (counterpartyName: string, amount: number) => {
      setSubscriptions((prev) =>
        prev.filter(
          (s) => s._counterpartyName !== counterpartyName || s.amount !== amount,
        ),
      );
    },
    [],
  );

  return {
    loading,
    error,
    subscriptions,
    grouped,
    reload: load,
    removeSubscription,
    includeDismissed,
    setIncludeDismissed,
  };
}
