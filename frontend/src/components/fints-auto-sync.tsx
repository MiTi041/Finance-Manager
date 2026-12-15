"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  FINTS_SYNC_REQUEST_EVENT,
  FINTS_SYNC_STATUS_EVENT,
  type FintsSyncRequestDetail,
  type FintsSyncSource,
  type FintsSyncStatusDetail,
} from "@/lib/sync-events";
import { fetchLatestDbTransaction } from "@/lib/transactions";
import { fetchBankCredentials } from "@/lib/bank/credentials";
import { readActiveAccountIban } from "@/lib/bank/active-storage";
import { normalizeIban } from "@/lib/iban";
import { importFromFintsServer, LoginFailedError, RateLimitError, TanCancelledError } from "@/lib/upload-helper";
import { getErrorMessage } from "@/lib/utils/error";
import { dispatchRefresh } from "@/lib/refresh-store";
import {
  readFintsSyncCache,
  readSyncCooldown,
  rememberSyncRun,
  setSyncCooldown,
} from "@/lib/sync-cache";

const FALLBACK_SYNC_DAYS = Number(import.meta.env.VITE_FINTS_DAYS ?? "730");
const MAX_SYNC_DAYS = Number(import.meta.env.VITE_FINTS_MAX_DAYS ?? "36500");
const AUTO_SYNC_INTERVAL_MS = Number(
  import.meta.env.VITE_FINTS_AUTO_SYNC_MS ?? 30 * 60 * 1000,
);
// Nach einem Login-Fehler (z. B. ING 9942) nicht weiter anklopfen: jeder
// Versuch zählt bei der Bank als Fehlversuch und kann den Zugang sperren.
const LOGIN_FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const ERROR_TOAST_THROTTLE_MS = 30 * 60 * 1000;

const lastErrorToastAt = new Map<string, number>();

function toastErrorThrottled(scope: string, message: string) {
  const now = Date.now();
  if (now - (lastErrorToastAt.get(scope) ?? 0) < ERROR_TOAST_THROTTLE_MS) return;
  lastErrorToastAt.set(scope, now);
  toast.error(message);
}

declare global {
  interface Window {
    __fintsSyncInProgress?: boolean;
  }
}

export default function FintsAutoSync() {
  const [tanChallenge, setTanChallenge] = useState<string | null>(null);
  const [tanValue, setTanValue] = useState("");
  const [tanDigits, setTanDigits] = useState<string[]>(Array(9).fill(""));
  const [tanBankName, setTanBankName] = useState("deiner Bank");
  const tanResolver = useRef<((value: string) => void) | null>(null);
  const tanInputs = useRef<Array<HTMLInputElement | null>>([]);
  const isConsorsTan = tanBankName.toLowerCase().includes("consorsbank");
  const requestTan = (challenge: string | null, bankName: string) => new Promise<string>((resolve) => {
    setTanValue("");
    setTanDigits(Array(9).fill(""));
    setTanBankName(bankName);
    setTanChallenge(challenge || "Bitte generiere eine TAN mit deiner Banking-App oder deinem TAN-Generator.");
    tanResolver.current = resolve;
  });
  const submitTan = () => {
    const resolve = tanResolver.current;
    const value = isConsorsTan ? tanDigits.join("") : tanValue.trim();
    if (!resolve || !value || (isConsorsTan && value.length !== 9)) return;
    tanResolver.current = null;
    setTanChallenge(null);
    resolve(value);
  };
  const cancelTan = () => {
    const resolve = tanResolver.current;
    if (!resolve) return;
    tanResolver.current = null;
    setTanChallenge(null);
    resolve("");
  };

  useEffect(() => {
    const runSync = async (source: FintsSyncSource, scope?: string) => {
      if (window.__fintsSyncInProgress) return;

      window.__fintsSyncInProgress = true;
      emitSyncStatus(source, true);

      try {
        const allBanks = await fetchBankCredentials().catch(() => []);
        const banksToSync = scope
          ? allBanks.filter((bank) => bank.scope === scope)
          : allBanks;

        if (banksToSync.length === 0) {
          if (scope) {
            toast.error("Bank nicht gefunden oder nicht synchronisierbar");
            return;
          }

          const daysToSync = await getDaysToSync();
          await importFromFintsServer(
            (percent) => {
              emitSyncStatus(source, true, {
                message: `Synchronisiere Daten... ${percent}%`,
              });
            },
            daysToSync,
            (visible) => {
              if (visible) {
                emitSyncStatus(source, true, {
                  message: "Warte auf TAN-Freigabe...",
                });
                return;
              }
            },
            undefined,
            requestTan,
          );
          rememberSyncRun(daysToSync);
        } else {
          const eligibleBanks = (
            source === "auto" ? banksToSync.filter((bank) => bank.auto_sync !== false) : banksToSync
          ).filter(
            (bank) =>
              bank.manual !== true &&
              bank.bank_key !== "manual" &&
              (bank.accounts ?? []).some(
                (account) => account.archived !== true && Boolean(account.iban),
              ),
          );
          // ponytail: gewähltes Konto zuerst syncen; bei "all" ist die Reihenfolge egal
          const activeIban = normalizeIban(readActiveAccountIban());
          if (activeIban) {
            const selectedIndex = eligibleBanks.findIndex(
              (bank) =>
                normalizeIban(bank.account_iban) === activeIban ||
                (bank.accounts ?? []).some((account) => normalizeIban(account.iban) === activeIban),
            );
            if (selectedIndex > 0) {
              eligibleBanks.unshift(...eligibleBanks.splice(selectedIndex, 1));
            }
          }
          for (const bank of eligibleBanks) {
            const bankLabel =
              bank.bank_name || bank.account_name || bank.username || bank.scope;
            if (source === "auto" && readSyncCooldown(bank.scope) > 0) {
              continue;
            }
            try {
              const accountIbans =
                bank.accounts
                  ?.map((account) => account.iban)
                  .filter((iban): iban is string => Boolean(iban)) ?? [];
              const fallbackIban = bank.account_iban ? [bank.account_iban] : [];
              const daysToSync = await getDaysToSync(
                accountIbans.length > 0 ? accountIbans : fallbackIban,
              );
              emitSyncStatus(source, true, {
                message: `Synchronisiere ${bank.bank_name || bank.account_name || bank.username || bank.scope}`,
                scope: bank.scope,
              });

              await importFromFintsServer(
                (percent) => {
                  emitSyncStatus(source, true, {
                    message: `Synchronisiere ${bank.bank_name || bank.account_name || bank.username || bank.scope}... ${percent}%`,
                    scope: bank.scope,
                  });
                },
                daysToSync,
                (visible) => {
                  if (visible) {
                    emitSyncStatus(source, true, {
                      message: `Warte auf TAN für ${bank.bank_name || bank.account_name || bank.username || bank.scope}...`,
                      scope: bank.scope,
                    });
                    return;
                  }
                },
                {
                  scope: bank.scope,
                  bankName:
                    bank.bank_key === "consorsbank"
                      ? "Consorsbank"
                      : bank.bank_name || bank.account_name || bank.scope,
                },
                requestTan,
              );
              rememberSyncRun(daysToSync, bank.scope);
            } catch (error) {
              if (error instanceof TanCancelledError) break;
              console.error(`Sync fehlgeschlagen für ${bankLabel}`, error);
              if (error instanceof RateLimitError) {
                toast.error(error.message);
              } else if (error instanceof LoginFailedError) {
                setSyncCooldown(bank.scope, LOGIN_FAILURE_COOLDOWN_MS);
                toast.error(`Sync fehlgeschlagen für ${bankLabel}: ${error.message}`);
              } else {
                toastErrorThrottled(bank.scope, `Sync fehlgeschlagen für ${bankLabel}`);
              }
            }
          }
        }

        dispatchRefresh();
      } catch (error) {
        if (error instanceof TanCancelledError) {
          // Der manuelle Sync wurde im TAN-Dialog abgebrochen.
        } else if (error instanceof RateLimitError) {
          toast.error(error.message);
        } else {
          toast.error(`Sync fehlgeschlagen: ${getErrorMessage(error)}`);
        }
        console.error(error);
      } finally {
        window.__fintsSyncInProgress = false;
        emitSyncStatus(source, false);
      }
    };

    const isAutoSyncDue = () => {
      const cache = readFintsSyncCache();
      if (!cache) return true;
      return Date.now() - cache.syncedAt >= AUTO_SYNC_INTERVAL_MS;
    };

    const onManualSyncRequest = (event: Event) => {
      const scope = (event as CustomEvent<FintsSyncRequestDetail>).detail?.scope;
      void runSync("manual", scope);
    };

    window.addEventListener(FINTS_SYNC_REQUEST_EVENT, onManualSyncRequest);

    const autoSyncIfNeeded = () => {
      if (!isAutoSyncDue()) {
        return;
      }

      void runSync("auto");
    };

    autoSyncIfNeeded();
    const interval = window.setInterval(autoSyncIfNeeded, AUTO_SYNC_INTERVAL_MS);

    return () => {
      window.removeEventListener(FINTS_SYNC_REQUEST_EVENT, onManualSyncRequest);
      window.clearInterval(interval);
    };
  }, []);

  return (
    <Dialog open={tanChallenge !== null} onOpenChange={(open) => !open && cancelTan()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{tanBankName}: TAN erforderlich</DialogTitle>
          <DialogDescription>
            {isConsorsTan
              ? `Gib die 9-stellige TAN für ${tanBankName} ein.`
              : `Gib die TAN für ${tanBankName} ein.`}
            {tanChallenge && ` ${tanChallenge}`}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(event) => { event.preventDefault(); submitTan(); }} className="space-y-4">
          {isConsorsTan ? (
            <div className="flex justify-center gap-2" aria-label="Neunstellige Consorsbank-TAN">
              {Array.from({ length: 9 }, (_, index) => (
                <Input
                  key={index}
                  ref={(element) => { tanInputs.current[index] = element; }}
                  value={tanDigits[index]}
                  onChange={(event) => {
                    const digits = event.target.value.replace(/\D/g, "");
                    if (!digits) return;
                    const next = [...tanDigits];
                    [...digits].slice(0, 9 - index).forEach((digit, offset) => {
                      next[index + offset] = digit;
                    });
                    setTanDigits(next);
                    tanInputs.current[Math.min(index + digits.length, 8)]?.focus();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Backspace") {
                      if (tanDigits[index]) {
                        const next = [...tanDigits];
                        next[index] = "";
                        setTanDigits(next);
                      } else if (index > 0) {
                        tanInputs.current[index - 1]?.focus();
                      }
                    } else if (event.key === "ArrowLeft" && index > 0) {
                      tanInputs.current[index - 1]?.focus();
                    } else if (event.key === "ArrowRight" && index < 8) {
                      tanInputs.current[index + 1]?.focus();
                    }
                  }}
                  onPaste={(event) => {
                    const digits = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 9);
                    if (!digits) return;
                    event.preventDefault();
                    const next = Array(9).fill("");
                    [...digits].forEach((digit, offset) => { next[offset] = digit; });
                    setTanDigits(next);
                    tanInputs.current[Math.min(digits.length, 8)]?.focus();
                  }}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={9}
                  autoComplete={index === 0 ? "one-time-code" : "off"}
                  aria-label={`TAN-Ziffer ${index + 1}`}
                  className="size-10 px-0 text-center text-lg font-semibold tabular-nums sm:size-11"
                  autoFocus={index === 0}
                />
              ))}
            </div>
          ) : (
            <Input
              value={tanValue}
              onChange={(event) => setTanValue(event.target.value)}
              placeholder="TAN eingeben"
              autoComplete="one-time-code"
              autoFocus
            />
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={cancelTan}>Abbrechen</Button>
            <Button type="submit" disabled={isConsorsTan ? tanDigits.some((digit) => !digit) : !tanValue.trim()}>TAN senden</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function emitSyncStatus(
  source: FintsSyncSource,
  running: boolean,
  extra?: Partial<FintsSyncStatusDetail>,
) {
  window.dispatchEvent(
    new CustomEvent<FintsSyncStatusDetail>(FINTS_SYNC_STATUS_EVENT, {
      detail: { running, source, ...extra },
    }),
  );
}

function parseFlexibleDate(value: unknown): Date | null {
  if (!value) return null;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value !== "string") return null;

  if (value.includes("T") || value.includes("-")) {
    const iso = new Date(value);
    return Number.isNaN(iso.getTime()) ? null : iso;
  }

  const [day, month, year] = value.split(".");
  if (!day || !month || !year) return null;
  const parsed = new Date(Number(year), Number(month) - 1, Number(day));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

async function getDaysToSync(accountIbans?: string[]): Promise<number> {
  const fallback = Number.isFinite(FALLBACK_SYNC_DAYS) ? FALLBACK_SYNC_DAYS : 730;
  const cap = Number.isFinite(MAX_SYNC_DAYS) ? MAX_SYNC_DAYS : 36500;
  const minimumDays = Math.max(1, Math.min(cap, fallback));

  const cleanedIbans = (accountIbans ?? [])
    .map((iban) => iban?.trim())
    .filter((iban): iban is string => Boolean(iban));
  if (cleanedIbans.length === 0) {
    return minimumDays;
  }

  const latestDates = await Promise.all(
    cleanedIbans.map((iban) => fetchLatestDbTransaction(iban).catch(() => null)),
  );

  const parsedDates = latestDates
    .map((latest) => {
      if (!latest) return null;

      return (
        parseFlexibleDate((latest as { entry_date?: unknown }).entry_date) ??
        parseFlexibleDate((latest as { date?: unknown }).date) ??
        parseFlexibleDate((latest as { created_at?: unknown }).created_at)
      );
    })
    .filter(Boolean) as Date[];

  if (parsedDates.length === 0) {
    return minimumDays;
  }

  const oldestRelevantDate = parsedDates.reduce((oldest, current) =>
    current.getTime() < oldest.getTime() ? current : oldest,
  );

  const today = new Date();
  const start = new Date(
    oldestRelevantDate.getFullYear(),
    oldestRelevantDate.getMonth(),
    oldestRelevantDate.getDate(),
  );
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const diffMs = end.getTime() - start.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;

  return Math.max(1, Math.min(cap, diffDays));
}
