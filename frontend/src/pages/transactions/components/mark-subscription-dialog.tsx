import { useEffect, useState } from "react";
import { Loader2, Repeat } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatAmount } from "@/lib/utils/format";
import { type SubscriptionFrequency } from "@/pages/subscriptions/hooks/use-subscriptions";
import { type Transaction } from "@/types/transaction";

const FREQUENCY_OPTIONS: { value: SubscriptionFrequency; label: string }[] = [
  { value: "MONTHLY", label: "Monatlich" },
  { value: "SEMI_ANNUAL", label: "Halbjährlich" },
  { value: "ANNUAL", label: "Jährlich" },
];

type MarkSubscriptionDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  transaction: Transaction | null;
  onSubmit: (frequency: SubscriptionFrequency, displayName: string) => Promise<void>;
};

export function MarkSubscriptionDialog({
  open,
  onOpenChange,
  transaction,
  onSubmit,
}: MarkSubscriptionDialogProps) {
  const [frequency, setFrequency] = useState<SubscriptionFrequency>("MONTHLY");
  const [displayName, setDisplayName] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFrequency("MONTHLY");
    setDisplayName(transaction?.zahlungspartner.name ?? "");
  }, [open, transaction]);

  const handleSubmit = async () => {
    if (!transaction || saving) return;
    setSaving(true);
    try {
      await onSubmit(frequency, displayName);
      onOpenChange(false);
    } catch {
      // Fehler wird im aufrufenden Handler gemeldet; Dialog bleibt offen.
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Als Abo markieren</DialogTitle>
          <DialogDescription>
            {transaction
              ? `${transaction.zahlungspartner.name} · ${formatAmount(
                  transaction.betrag.wert,
                  transaction.betrag.waehrung,
                )}`
              : "Diese Transaktion als Abo markieren."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="mark-subscription-frequency">Frequenz</Label>
            <Select
              value={frequency}
              onValueChange={(value) => setFrequency(value as SubscriptionFrequency)}
            >
              <SelectTrigger id="mark-subscription-frequency" className="w-full">
                <SelectValue placeholder="Frequenz" />
              </SelectTrigger>
              <SelectContent>
                {FREQUENCY_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="mark-subscription-name">Anzeigename (optional)</Label>
            <Input
              id="mark-subscription-name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="Anzeigename"
            />
          </div>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Abbrechen
          </Button>
          <Button type="button" onClick={() => void handleSubmit()} disabled={saving}>
            {saving ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Repeat className="size-4" />
            )}
            {saving ? "Speichern ..." : "Markieren"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
