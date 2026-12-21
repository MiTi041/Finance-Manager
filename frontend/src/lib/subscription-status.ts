import type { SubscriptionValidationStatus } from "@/pages/subscriptions/hooks/use-subscriptions";

export function subscriptionStatusLabel(
  status?: SubscriptionValidationStatus | null,
): string | null {
  switch (status) {
    case "OVERDUE":
      return "Überfällig";
    case "AMOUNT_CHANGED":
      return "Betrag weicht ab";
    case "IRREGULAR":
      return "Rhythmus weicht ab";
    default:
      return null;
  }
}
