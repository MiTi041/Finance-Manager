import { getApiBaseUrl, parseJsonResponse } from "./api";
import { emitReferenceChange } from "./events";
import type { LogoBackground } from "./zahlungspartner";

export type AllocationBucket = {
  id: number;
  bucket_type: "bafoeg" | "emergency" | "invest" | "donation" | "spending";
  percentage: number;
  recipient_account_id: number | null;
  recipient_iban?: string | null;
  sender_iban: string | null;
  is_active: boolean;
  sort_order: number;
  target_amount?: number | null;
  target_months?: number | null;
};

export type AllocationRunBucket = {
  id: number;
  run_id: number;
  bucket_id: number;
  bucket_type: string;
  target_amount: number;
  transferred: number;
  transferred_at: string | null;
  is_completed: boolean;
  spent?: number;
  available?: number;
  saved_total?: number;
  saved_einzahlungen?: number;
  saved_entnahmen?: number;
  saved_profit?: number;
  saved_tilgungen?: number;
  month_einzahlungen?: number;
  goal_amount?: number;
  months_left?: number;
  interest_rate?: number;
  payout_date?: string | null;
  required_monthly_rate?: number;
  income_events_left?: number;
  future_income_events?: number;
  future_income_dates?: string[];
};

export type SavingsPlan = {
  id: number;
  name: string;
  tag: string | null;
  created_at?: string;
  target_amount: number | null;
  target_date: string | null;
  target_recipient_name: string | null;
  target_recipient_iban: string | null;
  target_recipient_bic: string | null;
  sender_iban: string | null;
  is_visible: boolean;
  auto_hidden: boolean;
  is_completed: boolean;
  monthly_rate: number;
  saved_amount: number;
  this_month: number;
  required_monthly_rate: number | null;
  income_events_left: number | null;
  future_income_events?: number | null;
  future_income_dates?: string[] | null;
  recipient_logo_url?: string | null;
  recipient_logo_background?: LogoBackground;
  recipient_logo_padding?: boolean;
  effective_target: number;
  saved_einzahlungen: number;
  saved_verschuldung: number;
  saved_entnahmen: number;
  month_einzahlungen: number;
  month_verschuldung: number;
  month_entnahmen: number;
};

export type IncomeTransaction = {
  date: string;
  amount: number;
};

export type IncomeSource = {
  name: string;
  purpose: string;
  amount: number;
  count: number;
  transactions: IncomeTransaction[];
};

export type AllocationStatus = {
  month: string;
  net_income: number;
  income_is_manual?: boolean;
  income_sources?: IncomeSource[];
  total_allocated: number;
  remaining: number;
  status: string;
  buckets: AllocationRunBucket[];
  config: AllocationBucket[];
  savings_total: number;
  savings_plans: SavingsPlan[];
  auto_hidden_plan_ids: number[];
  available_for_savings: number;
  payout_days?: number[];
  holidays?: string[];
};

export async function fetchAllocationStatus(month?: string): Promise<AllocationStatus> {
  const params = month ? `?month=${month}` : "";
  const response = await fetch(`${getApiBaseUrl()}/allocation/status${params}`);
  return parseJsonResponse(response);
}

export async function fetchAllocationBuckets(): Promise<AllocationBucket[]> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/buckets`);
  const data = await parseJsonResponse(response);
  return data.buckets ?? [];
}

export async function updateAllocationBucket(
  bucketId: number,
  payload: Partial<Pick<AllocationBucket, "percentage" | "recipient_account_id" | "sender_iban" | "is_active" | "target_amount" | "target_months">>,
): Promise<AllocationBucket> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/buckets/${bucketId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await parseJsonResponse(response);
  await emitReferenceChange();
  return result;
}

export class TanRequiredError extends Error {
  challenge: string | null;
  decoupled: boolean;

  constructor(challenge: string | null, decoupled: boolean) {
    super(challenge || "TAN erforderlich");
    this.challenge = challenge;
    this.decoupled = decoupled;
  }
}

export type VopRequiredInfo = {
  vop_token: string;
  result?: string | null;
  recipient_iban?: string;
  recipient_name?: string;
  close_match_name?: string | null;
  other_identification?: string | null;
  notice?: string | null;
};

export class VopRequiredError extends Error {
  constructor(public readonly info: VopRequiredInfo) {
    super(
      "Die Bank konnte den Empfängernamen nicht mit der IBAN abgleichen. Bitte bestätige die Überweisung.",
    );
    this.name = "VopRequiredError";
  }
}

export function throwForTransfer409(detail: Record<string, unknown> | undefined): void {
  if (!detail) return;
  if (detail.code === "TAN_REQUIRED") {
    throw new TanRequiredError(
      typeof detail.challenge === "string" ? detail.challenge : null,
      Boolean(detail.decoupled),
    );
  }
  if (detail.code === "VOP_REQUIRED") {
    throw new VopRequiredError({
      vop_token: String(detail.vop_token ?? ""),
      result: detail.result ? String(detail.result) : null,
      recipient_iban: detail.recipient_iban ? String(detail.recipient_iban) : undefined,
      recipient_name: detail.recipient_name ? String(detail.recipient_name) : undefined,
      close_match_name: detail.close_match_name ? String(detail.close_match_name) : null,
      other_identification: detail.other_identification
        ? String(detail.other_identification)
        : null,
      notice: detail.notice ? String(detail.notice) : null,
    });
  }
}

export async function executeTransfer(
  runBucketId: number,
  tan?: string,
  amount?: number,
  instant?: boolean,
  tilgung?: boolean,
  vopToken?: string,
): Promise<{ status: string; transfer: unknown }> {
  const body: Record<string, unknown> = {};
  if (tan) body.tan = tan;
  if (amount != null) body.amount = amount;
  if (instant != null) body.instant = instant;
  if (tilgung != null) body.tilgung = tilgung;
  if (vopToken) body.vop_token = vopToken;
  const response = await fetch(`${getApiBaseUrl()}/allocation/transfer/${runBucketId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (response.status === 409) {
    const payload = await response.json().catch(() => ({}));
    throwForTransfer409(payload?.detail || {});
  }

  const result = await parseJsonResponse(response);
  await emitReferenceChange();
  return result;
}

export async function recalculateRun(month?: string, force?: boolean): Promise<AllocationStatus> {
  const params = new URLSearchParams();
  if (month) params.set("month", month);
  if (force) params.set("force", "true");
  const qs = params.toString();
  const response = await fetch(`${getApiBaseUrl()}/allocation/run${qs ? `?${qs}` : ""}`, {
    method: "POST",
  });
  return parseJsonResponse(response);
}

export async function fetchAllocationHistory(): Promise<{ id: number; month: string; net_income: number; status: string; buckets: AllocationRunBucket[] }[]> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/history`);
  const data = await parseJsonResponse(response);
  return data.history ?? [];
}

export type DonationAnalyticsAccount = {
  account_name: string;
  recipient_name: string;
  iban: string;
  total: number;
  count: number;
  logo_url: string | null;
  logo_background: LogoBackground;
  logo_padding: boolean;
};

export type DonationAnalytics = {
  accounts: DonationAnalyticsAccount[];
  others: { total: number; count: number } | null;
  total: number;
};

export type BafoegConfig = {
  id?: number;
  total_debt?: number;
  interest_rate?: number;
  current_balance?: number;
  anlagezinsen?: number;
  payout_date: string | null;
  zinsverlauf?: { datum: string; zinssatz: number }[];
};

export async function fetchBafoegConfig(): Promise<BafoegConfig> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/bafoeg-config`);
  return parseJsonResponse(response);
}

export async function updateBafoegConfig(payload: Partial<BafoegConfig>): Promise<BafoegConfig> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/bafoeg-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(response);
}

export type AllocationSettings = {
  bafoeg_enabled: boolean;
  holiday_state: string;
  holiday_states: { code: string; name: string }[];
  manual_net_income: number | null;
};

export async function fetchAllocationSettings(): Promise<AllocationSettings> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/settings`);
  return parseJsonResponse(response);
}

export async function updateAllocationSettings(payload: Partial<AllocationSettings>): Promise<AllocationSettings> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await parseJsonResponse(response);
  await emitReferenceChange();
  return result;
}

export async function fetchDonationAnalytics(): Promise<DonationAnalytics> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/donation-analytics`);
  return parseJsonResponse(response);
}

export async function fetchSavingsPlans(): Promise<SavingsPlan[]> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/savings-plans`);
  const data = await parseJsonResponse(response);
  return data.plans ?? [];
}

export async function createSavingsPlan(payload: {
  name: string;
  tag?: string | null;
  target_amount: number;
  target_date: string;
  target_recipient_name?: string | null;
  target_recipient_iban?: string | null;
  target_recipient_bic?: string | null;
  sender_iban?: string | null;
}): Promise<SavingsPlan> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/savings-plans`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(response);
}

export async function updateSavingsPlan(planId: number, payload: Partial<Pick<SavingsPlan, "name" | "tag" | "target_amount" | "target_date" | "target_recipient_name" | "target_recipient_iban" | "target_recipient_bic" | "sender_iban" | "is_visible" | "auto_hidden">>): Promise<SavingsPlan> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/savings-plans/${planId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse(response);
}

export async function deleteSavingsPlan(planId: number): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/allocation/savings-plans/${planId}`, {
    method: "DELETE",
  });
  await parseJsonResponse(response);
}

export async function executeSavingsPlanTransfer(
  planId: number,
  tan?: string,
  amount?: number,
  instant?: boolean,
  vopToken?: string,
): Promise<{ status: string; transfer: unknown }> {
  const body: Record<string, unknown> = {};
  if (tan) body.tan = tan;
  if (amount != null) body.amount = amount;
  if (instant != null) body.instant = instant;
  if (vopToken) body.vop_token = vopToken;
  const response = await fetch(`${getApiBaseUrl()}/allocation/savings-plans/${planId}/transfer`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (response.status === 409) {
    const payload = await response.json().catch(() => ({}));
    throwForTransfer409(payload?.detail || {});
  }

  const result = await parseJsonResponse(response);
  await emitReferenceChange();
  return result;
}
