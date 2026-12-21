import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CircleX, Plus, TriangleAlert, Upload } from "lucide-react";
import { toast } from "sonner";

import DateFilter from "@/components/date-filter";
import { EmptyState } from "@/components/empty-state";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { VirtualizedList, type VirtualizedListRef } from "@/components/virtualized-list";

import { useGlobalDateFilter } from "@/hooks/use-global-date-filter";
import { useFinanceData } from "@/hooks/use-finance-data";
import { useRefresh } from "@/hooks/use-refresh";

import { fetchCategories } from "@/lib/categories/api";
import { triggerAutoCategorize } from "@/lib/categories/auto-categorize";
import { updateTransactionCategory } from "@/lib/categories/category-transactions";
import { type FinanceCategory } from "@/lib/categories/types";
import {
  createZahlungspartner,
  fetchZahlungspartnerReferenceData,
  type LogoBackground,
  type ZahlungspartnerRecord,
} from "@/lib/zahlungspartner";
import {
  fetchRecipientAccountsReferenceData,
  type RecipientAccountRecord,
} from "@/lib/recipient-accounts";
import {
  deleteTransaction,
  updateTransactionNote,
  updateTransactionPurpose,
  updateTransactionSplits,
} from "@/lib/transactions";
import { updateIbanZahlungspartnerMapping } from "@/lib/reference-data";
import { fetchAppSettings, updateAppSettings } from "@/lib/settings";

import { type Transaction } from "@/types/transaction";
import { getApiBaseUrl } from "@/lib/api";
import {
  createManualSubscription,
  deleteSubscriptionIdentity,
  type Subscription,
  type SubscriptionFrequency,
} from "@/pages/subscriptions/hooks/use-subscriptions";

type SubscriptionOverride = {
  name: string;
  logoUrl?: string;
  datenbankName?: string;
  logoBackground?: LogoBackground;
  logoPadding?: boolean;
  isCompany?: boolean;
};

import { TransactionRow } from "./components/transaction-row";
import { PendingRow } from "./components/pending-row";
import { TransactionsFilterBar } from "./components/transactions-filter-bar";
import { BatchActionsBar } from "./components/batch-actions-bar";
import { ManualTransactionSheet } from "./components/manual-transaction-sheet";
import { MarkSubscriptionDialog } from "./components/mark-subscription-dialog";
import { CsvImportDialog } from "./components/csv-import-dialog";
import { useSelection } from "./hooks/use-selection";
import { useBatchActions } from "./hooks/use-batch-actions";
import { buildCategoryOptions, type TransactionCategoryOption } from "@/lib/utils/categories";
import { isTransactionUnassigned } from "@/lib/utils/assignment";
import { buildAccountOptions, buildLinkedAccountLookup } from "@/lib/utils/accounts";
import { formatDate, formatAmount } from "@/lib/utils/format";
import { isUnknownIban, normalizeIban } from "@/lib/iban";

export default function TransactionsPage() {
  const { dateFilter, setDateFilter } = useGlobalDateFilter();
  const { refreshVersion } = useRefresh();

  const {
    loading,
    error,
    transactions = [],
    pendingTransactions = [],
    reload,
    linkedAccounts = [],
    linkedBanks = [],
    selectedBank = null,
    accountBalances = [],
  } = useFinanceData(dateFilter, { deletedBankTransactionsIncluded: true });

  const [ibanToZahlungspartner, setIbanToZahlungspartner] = useState<Map<string, number>>(
    new Map(),
  );
  const [zahlungspartner, setZahlungspartner] = useState<ZahlungspartnerRecord[]>([]);
  const [recipientAccounts, setRecipientAccounts] = useState<RecipientAccountRecord[]>([]);
  const [categories, setCategories] = useState<FinanceCategory[]>([]);
  const [predictionsMap, setPredictionsMap] = useState<
    Map<number, { categoryId: number; similarity: number }>
  >(new Map());
  const [expandedTransactionId, setExpandedTransactionId] = useState<number | null>(null);
  const expandedNoteDraft = useRef<string>("");
  const [pendingToggleId, setPendingToggleId] = useState<number | null>(null);
  const [toggleConfirmOpen, setToggleConfirmOpen] = useState(false);
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);
  const [onlyUnknownIban, setOnlyUnknownIban] = useState(false);
  const [showDeletedBanks, setShowDeletedBanks] = useState(false);
  const [hideMigrated, setHideMigrated] = useState(false);
  const [hidePending, setHidePending] = useState(false);
  const [amountFilter, setAmountFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [visibleTransactions, setVisibleTransactions] = useState<Transaction[]>([]);
  const [pendingCategoryFocusId, setPendingCategoryFocusId] = useState<number | null>(null);
  const [transactionToDelete, setTransactionToDelete] = useState<Transaction | null>(null);
  const [deletingTransaction, setDeletingTransaction] = useState(false);
  const [manualSheetOpen, setManualSheetOpen] = useState(false);
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null);
  const [subscriptionTransactionIds, setSubscriptionTransactionIds] = useState<Set<number>>(
    new Set(),
  );
  const [subscriptionOverrideMap, setSubscriptionOverrideMap] = useState<
    Map<number, SubscriptionOverride>
  >(new Map());
  const [subscriptionLinkMap, setSubscriptionLinkMap] = useState<
    Map<number, { counterpartyName: string; amount: number }>
  >(new Map());
  const [manualSubscriptionIds, setManualSubscriptionIds] = useState<Set<number>>(new Set());
  const [manualIdentityByTransaction, setManualIdentityByTransaction] = useState<Map<number, number>>(
    new Map(),
  );
  const [markSubscriptionTx, setMarkSubscriptionTx] = useState<Transaction | null>(null);
  const categoryTriggerRefs = useRef(new Map<number, HTMLButtonElement | null>());
  const virtualListRef = useRef<VirtualizedListRef>(null);
  const pendingRefundScrollRef = useRef<number | null>(null);
  const recipientAccountOptions = useMemo(
    () => buildAccountOptions(linkedBanks, { includeArchived: true }),
    [linkedBanks],
  );

  const loadZahlungspartnerData = useCallback(async (options?: { forceRefresh?: boolean }) => {
    try {
      const data = await fetchZahlungspartnerReferenceData(options);

      const nameById = new Map<number, string>();
      data.zahlungspartner.forEach((owner) => {
        nameById.set(owner.id, owner.name);
      });

      const lookup = new Map<string, number>();
      data.iban_mappings.forEach((mapping) => {
        const iban = normalizeIban(mapping.iban);
        if (iban) {
          lookup.set(iban, mapping.f_zahlungspartner_id);
        }
      });

      setZahlungspartner(data.zahlungspartner);
      setIbanToZahlungspartner(lookup);
    } catch {
      setZahlungspartner([]);
      setIbanToZahlungspartner(new Map());
    }
  }, []);

  useEffect(() => {
    void loadZahlungspartnerData();
  }, [loadZahlungspartnerData]);

  useEffect(() => {
    let active = true;

    void fetchRecipientAccountsReferenceData()
      .then((data) => {
        if (active) setRecipientAccounts(data.recipient_accounts);
      })
      .catch(() => {
        if (active) setRecipientAccounts([]);
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;

    void fetchCategories()
      .then((next) => {
        if (active) setCategories(next);
      })
      .catch(() => {
        if (active) setCategories([]);
      });

    void triggerAutoCategorize()
      .then((result) => {
        if (!active) return;
        const map = new Map<number, { categoryId: number; similarity: number }>();
        for (const p of result.predictions) {
          map.set(p.transaction_id, {
            categoryId: p.predicted_category_id,
            similarity: p.similarity,
          });
        }
        setPredictionsMap(map);
      })
      .catch(() => {
        if (active) setPredictionsMap(new Map());
      });

    return () => {
      active = false;
    };
  }, [refreshVersion]);

  useEffect(() => {
    let active = true;
    void fetchAppSettings()
      .then((settings) => {
        if (active) setHidePending(settings.hide_pending_transactions);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  const loadSubscriptionData = useCallback(async () => {
    try {
      const res = await fetch(`${getApiBaseUrl()}/db/subscriptions?days=36500`);
      const data = (await res.json()) as { subscriptions: Subscription[] };
      const ids = new Set<number>();
      const overrides = new Map<number, SubscriptionOverride>();
      const links = new Map<number, { counterpartyName: string; amount: number }>();
      const manualIds = new Set<number>();
      const manualIdentityByTx = new Map<number, number>();
      for (const sub of data.subscriptions ?? []) {
        const counterpartyName = sub._counterpartyName || sub.name;
        for (const tid of sub.transactionIds) {
          ids.add(tid);
          links.set(tid, { counterpartyName, amount: sub.amount });
          if (sub.manual) {
            manualIds.add(tid);
            if (sub.subscriptionIdentityId != null) {
              manualIdentityByTx.set(tid, sub.subscriptionIdentityId);
            }
          }
        }
        const hasOverride =
          sub._counterpartyName !== undefined && sub._counterpartyName !== sub.name;
        if (hasOverride && sub.transactionIds) {
          for (const tid of sub.transactionIds) {
            overrides.set(tid, {
              name: sub.datenbankName || sub.name,
              logoUrl: sub.recipientLogo,
              datenbankName: sub.datenbankName,
              logoBackground: sub.logoBackground,
              logoPadding: sub.logoPadding,
              isCompany: sub.isCompany,
            });
          }
        }
      }
      setSubscriptionTransactionIds(ids);
      setSubscriptionOverrideMap(overrides);
      setSubscriptionLinkMap(links);
      setManualSubscriptionIds(manualIds);
      setManualIdentityByTransaction(manualIdentityByTx);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadSubscriptionData();
  }, [loadSubscriptionData]);

  const handleMarkSubscription = useCallback(
    async (frequency: SubscriptionFrequency, displayName: string) => {
      if (!markSubscriptionTx) return;
      try {
        await createManualSubscription({
          transactionId: markSubscriptionTx.id,
          frequency,
          displayName: displayName.trim() || null,
        });
        await loadSubscriptionData();
        setMarkSubscriptionTx(null);
        toast.success("Als Abo markiert");
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Abo konnte nicht markiert werden",
        );
        throw err;
      }
    },
    [markSubscriptionTx, loadSubscriptionData],
  );

  const handleRemoveSubscriptionMark = useCallback(
    async (identityId: number) => {
      try {
        await deleteSubscriptionIdentity(identityId);
        await loadSubscriptionData();
        toast.success("Abo-Markierung entfernt");
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Abo-Markierung konnte nicht entfernt werden",
        );
      }
    },
    [loadSubscriptionData],
  );

  const linkedAccountByIban = useMemo(() => buildLinkedAccountLookup(linkedBanks), [linkedBanks]);

  const knownPartnerIbans = useMemo(() => {
    const known = new Set(ibanToZahlungspartner.keys());
    linkedAccountByIban.forEach((_account, iban) => known.add(iban));
    return known;
  }, [ibanToZahlungspartner, linkedAccountByIban]);

  const categoryOptions = useMemo(() => buildCategoryOptions(categories), [categories]);

  const categoryFilterOptions = useMemo<TransactionCategoryOption[]>(
    () => [
      { value: "all", label: "Alle Kategorien", icon: null, depth: 0, typ: "" },
      ...categoryOptions,
    ],
    [categoryOptions],
  );

  const filterCounts = useMemo(() => {
    let unassigned = 0;
    let unknownIban = 0;
    let deletedBank = 0;
    let migrated = 0;

    for (const transaction of transactions) {
      const kategorieId = transaction.technisch.kategorieId;
      const isUnassigned = isTransactionUnassigned(transaction);
      const isIncome = transaction.betrag.wert >= 0;
      const partnerIban = normalizeIban(transaction.zahlungspartner.iban);
      const hasUnknownIban = isUnknownIban(partnerIban, knownPartnerIbans);
      const isBankDeleted = transaction.technisch.bankDeleted;
      const isMigrated = transaction.herkunft != null;

      if (amountFilter === "income" && !isIncome) continue;
      if (amountFilter === "expense" && isIncome) continue;
      if (categoryFilter !== "all" && String(kategorieId ?? "") !== categoryFilter) {
        continue;
      }

      {
        let passes = true;
        if (showDeletedBanks && !isBankDeleted) passes = false;
        if (onlyUnknownIban && !hasUnknownIban) passes = false;
        if (hideMigrated && isMigrated) passes = false;
        if (passes && isUnassigned) unassigned++;
      }

      {
        let passes = true;
        if (showDeletedBanks && !isBankDeleted) passes = false;
        if (onlyUnassigned && !isUnassigned) passes = false;
        if (hideMigrated && isMigrated) passes = false;
        if (passes && hasUnknownIban) unknownIban++;
      }

      {
        let passes = true;
        if (onlyUnassigned && !isUnassigned) passes = false;
        if (onlyUnknownIban && !hasUnknownIban) passes = false;
        if (hideMigrated && isMigrated) passes = false;
        if (passes && isBankDeleted) deletedBank++;
      }

      {
        let passes = true;
        if (showDeletedBanks && !isBankDeleted) passes = false;
        if (onlyUnassigned && !isUnassigned) passes = false;
        if (onlyUnknownIban && !hasUnknownIban) passes = false;
        if (passes && isMigrated) migrated++;
      }
    }

    return { unassigned, unknownIban, deletedBank, migrated };
  }, [
    transactions,
    knownPartnerIbans,
    amountFilter,
    categoryFilter,
    onlyUnassigned,
    onlyUnknownIban,
    showDeletedBanks,
    hideMigrated,
  ]);

  const transactionSortItems = useMemo(
    () => [
      {
        label: "Datum",
        value: "date",
        compareFn: (a: Transaction, b: Transaction) => {
          const timeA = a.daten.buchungsdatum ? new Date(a.daten.buchungsdatum).getTime() : 0;
          const timeB = b.daten.buchungsdatum ? new Date(b.daten.buchungsdatum).getTime() : 0;
          return timeA - timeB;
        },
      },
      {
        label: "Betrag",
        value: "amount",
        compareFn: (a: Transaction, b: Transaction) => a.betrag.wert - b.betrag.wert,
      },
      {
        label: "Empfänger",
        value: "name",
        compareFn: (a: Transaction, b: Transaction) =>
          a.zahlungspartner.name.localeCompare(b.zahlungspartner.name),
      },
    ],
    [],
  );

  useEffect(() => {
    if (pendingCategoryFocusId === null) return;

    const trigger = categoryTriggerRefs.current.get(pendingCategoryFocusId);
    if (!trigger) return;

    trigger.focus();
    trigger.scrollIntoView({ block: "center" });
    setPendingCategoryFocusId(null);
  }, [pendingCategoryFocusId, visibleTransactions, expandedTransactionId]);

  const saveTransactionCategory = async (id: number, categoryId: number | null) => {
    try {
      await updateTransactionCategory(id, categoryId);
      await reload();
      toast.success("Kategorie gespeichert");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Kategorie konnte nicht gespeichert werden");
    }
  };

  const saveTransactionNote = async (id: number, note: string | null) => {
    try {
      await updateTransactionNote(id, note);
      await reload();
      toast.success("Anmerkung gespeichert");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Anmerkung konnte nicht gespeichert werden");
      throw err;
    }
  };

  const saveTransactionPurpose = async (id: number, purposeEdit: string | null) => {
    try {
      await updateTransactionPurpose(id, purposeEdit);
      await reload();
      toast.success("Verwendungszweck gespeichert");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Verwendungszweck konnte nicht gespeichert werden",
      );
      throw err;
    }
  };

  const saveTransactionSplits = async (
    id: number,
    splits: { betrag: number; kategorieId: number | null }[] | null,
  ) => {
    try {
      await updateTransactionSplits(id, splits);
      await reload();
      toast.success("Splits gespeichert");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Splits konnten nicht gespeichert werden");
    }
  };

  const linkIbanToZahlungspartner = async (iban: string, zahlungspartnerId: number) => {
    try {
      await updateIbanZahlungspartnerMapping(iban, zahlungspartnerId);
      await loadZahlungspartnerData({ forceRefresh: true });
      toast.success("IBAN verknüpft");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "IBAN konnte nicht verknüpft werden");
      throw err;
    }
  };

  const createZahlungspartnerForIban = async (iban: string, name: string) => {
    try {
      const owner = await createZahlungspartner({
        name: name.trim(),
        website: null,
        logo_url: null,
        logo_background: "dark",
        logo_padding: false,
        is_company: true,
      });
      await updateIbanZahlungspartnerMapping(iban, owner.id);
      await loadZahlungspartnerData({ forceRefresh: true });
      toast.success("Zahlungspartner erstellt und IBAN verknüpft");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Zahlungspartner konnte nicht erstellt werden",
      );
      throw err;
    }
  };

  const toggleHidePending = () => {
    const next = !hidePending;
    setHidePending(next);
    void updateAppSettings({ hide_pending_transactions: next }).catch(() => {
      setHidePending(!next);
      toast.error("Einstellung konnte nicht gespeichert werden");
    });
  };

  const toggleRow = (id: number) => {
    if (
      expandedTransactionId !== null &&
      expandedTransactionId !== id &&
      visibleTransactions.length > 0
    ) {
      const currentTransaction = visibleTransactions.find((t) => t.id === expandedTransactionId);
      if (currentTransaction && expandedNoteDraft.current !== currentTransaction.texte.anmerkung) {
        setPendingToggleId(id);
        setToggleConfirmOpen(true);
        return;
      }
    }
    setExpandedTransactionId((current) => (current === id ? null : id));
  };

  const scrollToRefundSection = useCallback((id: number) => {
    requestAnimationFrame(() => {
      document.getElementById(`refund-section-${id}`)?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    });
  }, []);

  const openRefundSection = (id: number) => {
    if (expandedTransactionId === id) {
      scrollToRefundSection(id);
      return;
    }
    pendingRefundScrollRef.current = id;
    toggleRow(id);
  };

  useEffect(() => {
    const pendingId = pendingRefundScrollRef.current;
    if (pendingId === null) return;
    if (expandedTransactionId !== pendingId) return;
    pendingRefundScrollRef.current = null;
    scrollToRefundSection(pendingId);
  }, [expandedTransactionId, scrollToRefundSection]);

  const handleToggleConfirmSave = async () => {
    if (expandedTransactionId !== null) {
      try {
        await saveTransactionNote(expandedTransactionId, expandedNoteDraft.current || null);
      } catch {
        return;
      }
    }
    setToggleConfirmOpen(false);
    if (pendingToggleId !== null) {
      setExpandedTransactionId(pendingToggleId);
      setPendingToggleId(null);
    }
  };

  const handleToggleConfirmDiscard = () => {
    expandedNoteDraft.current =
      visibleTransactions.find((t) => t.id === expandedTransactionId)?.texte.anmerkung ?? "";
    setToggleConfirmOpen(false);
    if (pendingToggleId !== null) {
      setExpandedTransactionId(pendingToggleId);
      setPendingToggleId(null);
    }
  };

  const openDeleteTransactionDialog = (transaction: Transaction) => {
    setTransactionToDelete(transaction);
  };

  const moveCategoryFocus = (currentId: number, direction: 1 | -1) => {
    const currentIndex = visibleTransactions.findIndex(
      (transaction) => transaction.id === currentId,
    );
    if (currentIndex < 0) return;

    const step = direction;
    let i = currentIndex + step;
    while (i >= 0 && i < visibleTransactions.length) {
      const t = visibleTransactions[i];
      if (t.technisch.kategorieId == null) {
        setExpandedTransactionId(t.id);
        virtualListRef.current?.scrollToItem(t.id);
        requestAnimationFrame(() => {
          const trigger = categoryTriggerRefs.current.get(t.id);
          if (trigger) {
            trigger.focus();
          }
        });
        setPendingCategoryFocusId(null);
        return;
      }
      i += step;
    }
  };

  const handleRowKeyDown = (event: KeyboardEvent<Element>, currentId: number) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

    event.preventDefault();
    event.stopPropagation();

    moveCategoryFocus(currentId, event.key === "ArrowDown" ? 1 : -1);
  };

  const confirmDeleteTransaction = async () => {
    if (!transactionToDelete) return;

    setDeletingTransaction(true);

    try {
      await deleteTransaction(transactionToDelete.id);
      if (expandedTransactionId === transactionToDelete.id) {
        setExpandedTransactionId(null);
      }
      await reload();
      setTransactionToDelete(null);
      toast.success("Transaktion gelöscht");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Transaktion konnte nicht gelöscht werden");
    } finally {
      setDeletingTransaction(false);
    }
  };

  const filteredTransactions = useMemo(() => {
    return transactions.filter((transaction) => {
      const currentCategoryId = transaction.technisch.kategorieId;
      const isUnassigned = isTransactionUnassigned(transaction);
      const isIncome = transaction.betrag.wert >= 0;
      const partnerIban = normalizeIban(transaction.zahlungspartner.iban);
      const unknownIban = isUnknownIban(partnerIban, knownPartnerIbans);

      if (showDeletedBanks && !transaction.technisch.bankDeleted) return false;
      if (hideMigrated && transaction.herkunft) return false;
      if (onlyUnassigned && !isUnassigned) return false;
      if (onlyUnknownIban && !unknownIban) return false;
      if (amountFilter === "income" && !isIncome) return false;
      if (amountFilter === "expense" && isIncome) return false;
      if (categoryFilter !== "all" && String(currentCategoryId ?? "") !== categoryFilter) {
        return false;
      }

      return true;
    });
  }, [
    amountFilter,
    categoryFilter,
    knownPartnerIbans,
    onlyUnassigned,
    onlyUnknownIban,
    showDeletedBanks,
    hideMigrated,
    transactions,
  ]);

  const selectableTransactions = useMemo(
    () => visibleTransactions.filter((transaction) => !transaction.technisch.isPending),
    [visibleTransactions],
  );

  const {
    selectedTransactionIds,
    selectedCount,
    handleSelectChange,
    isAllVisibleSelected,
    handleSelectAllVisible,
    clearSelection,
  } = useSelection(selectableTransactions);

  const selectedManualTransactions = useMemo(
    () => transactions.filter((t) => selectedTransactionIds.has(t.id) && t.technisch.isManual),
    [transactions, selectedTransactionIds],
  );

  const listItems = useMemo(
    () =>
      hidePending ? filteredTransactions : [...pendingTransactions, ...filteredTransactions],
    [pendingTransactions, filteredTransactions, hidePending],
  );

  const pendingOverrunAccounts = useMemo(() => {
    if (dateFilter.timeSpan || dateFilter.timeRange) return [];

    const overrun: Array<{ iban: string; name: string; balance: number; shortfall: number }> = [];
    for (const account of accountBalances) {
      const iban = normalizeIban(account.accountIban);
      const pending = account.balancePending ?? 0;
      if (!iban || pending >= 0) continue;
      const shortfall = account.balance + pending;
      if (shortfall < 0) {
        overrun.push({
          iban,
          name: account.accountName || account.bankName || iban,
          balance: account.balance,
          shortfall,
        });
      }
    }
    return overrun;
  }, [accountBalances, dateFilter.timeSpan, dateFilter.timeRange]);

  const {
    batchDeleteOpen,
    setBatchDeleteOpen,
    deletingBatch,
    handleBatchDelete,
    batchCategoryId,
    setBatchCategoryId,
    applyingBatchCategory,
    handleBatchCategorize,
    handleBatchDuplicate,
    duplicatingBatch,
  } = useBatchActions({
    selectedTransactionIds,
    selectedManualTransactions,
    clearSelection,
    reload,
    expandedTransactionId,
    setExpandedTransactionId,
  });

  const handleFilterTransaction = useCallback((transaction: Transaction, query: string) => {
    const searchable = [
      transaction.zahlungspartner.name,
      transaction.zahlungspartner.datenbankName,
      transaction.texte.verwendungszweck,
      transaction.texte.zusatzVerwendungszweck,
      transaction.texte.buchungstext,
      transaction.texte.anmerkung,
      transaction.zahlungspartner.iban,
      formatDate(transaction.daten.buchungsdatum),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return searchable.includes(query.toLowerCase());
  }, []);

  if (error) {
    return (
      <EmptyState
        title="Fehler beim Laden der Transaktionen"
        text={`Fehler: ${error}`}
        illustration={<CircleX />}
      />
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 py-6">
      <DateFilter value={dateFilter} onChange={setDateFilter} />

      {pendingOverrunAccounts.length > 0 ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          <div className="flex items-center gap-2 font-medium">
            <TriangleAlert className="size-4 shrink-0" />
            <span>Vorgemerkte Umsätze überschreiten das Kontoguthaben</span>
          </div>
          <ul className="mt-1.5 space-y-1 pl-6 text-xs text-destructive/90">
            {pendingOverrunAccounts.map((account) => (
              <li key={account.iban}>
                {account.name}:{" "}
                <span className="font-mono">{formatAmount(Math.abs(account.shortfall), "EUR")}</span>{" "}
                über dem Guthaben von{" "}
                <span className="font-mono">{formatAmount(account.balance, "EUR")}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <VirtualizedList
        ref={virtualListRef}
        items={listItems}
        loading={loading}
        csvExport={true}
        searchPlaceholder="Transaktionen suchen..."
        onVisibleItemsChange={setVisibleTransactions}
        sortItems={transactionSortItems}
        selectAllNode={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleSelectAllVisible}
            height={8}
            className="text-xs"
          >
            Alle auswählen
          </Button>
        }
        toolbarActions={
          selectedBank?.manual
            ? [
                <Button
                  key="add-manual-transaction"
                  type="button"
                  variant="outline"
                  onClick={() => setManualSheetOpen(true)}
                >
                  <Plus className="size-4" />
                  <span>Transaktion hinzufügen</span>
                </Button>,
                <Button
                  key="import-manual-csv"
                  type="button"
                  variant="outline"
                  onClick={() => setCsvImportOpen(true)}
                >
                  <Upload className="size-4" />
                  <span>CSV importieren</span>
                </Button>,
              ]
            : undefined
        }
        footerActions={
          selectedCount > 0
            ? [
                <BatchActionsBar
                  key="batch-actions"
                  selectedCount={selectedCount}
                  isAllVisibleSelected={isAllVisibleSelected}
                  onSelectAll={handleSelectAllVisible}
                  batchCategoryId={batchCategoryId}
                  onBatchCategoryChange={setBatchCategoryId}
                  categoryOptions={categoryOptions}
                  onBatchCategorize={handleBatchCategorize}
                  applyingBatchCategory={applyingBatchCategory}
                  onBatchDelete={() => setBatchDeleteOpen(true)}
                  onBatchDuplicate={handleBatchDuplicate}
                  duplicatingBatch={duplicatingBatch}
                  manualSelectedCount={selectedManualTransactions.length}
                  onClearSelection={clearSelection}
                />,
              ]
            : undefined
        }
        filterItems={[
          <TransactionsFilterBar
            key="transactions-filters"
            onlyUnassigned={onlyUnassigned}
            onlyUnknownIban={onlyUnknownIban}
            showDeletedBanks={showDeletedBanks}
            hideMigrated={hideMigrated}
            hidePending={hidePending}
            unassignedCount={filterCounts.unassigned}
            unknownIbanCount={filterCounts.unknownIban}
            deletedBankCount={filterCounts.deletedBank}
            migratedCount={filterCounts.migrated}
            pendingCount={pendingTransactions.length}
            amountFilter={amountFilter}
            categoryFilter={categoryFilter}
            categoryOptions={categoryFilterOptions}
            onToggleOnlyUnassigned={() => setOnlyUnassigned((current) => !current)}
            onToggleOnlyUnknownIban={() => setOnlyUnknownIban((current) => !current)}
            onToggleShowDeletedBanks={() => setShowDeletedBanks((current) => !current)}
            onToggleHideMigrated={() => setHideMigrated((current) => !current)}
            onToggleHidePending={toggleHidePending}
            onAmountFilterChange={setAmountFilter}
            onCategoryFilterChange={setCategoryFilter}
          />,
        ]}
        filterItem={handleFilterTransaction}
        getItemKey={(transaction) =>
          `${transaction.technisch.isPending ? "pending" : "booked"}:${transaction.id}`
        }
        getItemHeight={(transaction) => {
          if (transaction.technisch.isPending) return 88;
          if (expandedTransactionId !== transaction.id) return 88;
          const splitHeight = transaction.technisch.splits
            ? transaction.technisch.splits.length * 52 + 80
            : 0;
          const baseHeight = isUnknownIban(
            transaction.zahlungspartner.iban,
            knownPartnerIbans,
          )
            ? 604
            : 468;
          return baseHeight + splitHeight;
        }}
        renderItem={(transaction) => {
          if (transaction.technisch.isPending) {
            return (
              <PendingRow
                transaction={transaction}
                accountBank={linkedAccountByIban.get(normalizeIban(transaction.konto.iban)) ?? null}
              />
            );
          }
          const accountBank = linkedAccountByIban.get(normalizeIban(transaction.konto.iban));
          const partnerBank = linkedAccountByIban.get(
            normalizeIban(transaction.zahlungspartner.iban),
          );
          const currentCategoryId = transaction.technisch.kategorieId;
          const prediction = predictionsMap.get(transaction.id) ?? null;
          const predictedCategoryId = prediction?.categoryId ?? null;
          const predictedSimilarity = prediction?.similarity ?? null;
          const partnerIban = normalizeIban(transaction.zahlungspartner.iban);
          const hasUnknownIban = isUnknownIban(partnerIban, knownPartnerIbans);
          const ownerId = ibanToZahlungspartner.get(partnerIban);

          return (
            <TransactionRow
              transaction={transaction}
              isExpanded={expandedTransactionId === transaction.id}
              isSubscriptionTransaction={subscriptionTransactionIds.has(transaction.id)}
              isManualSubscription={manualSubscriptionIds.has(transaction.id)}
              manualSubscriptionIdentityId={
                manualIdentityByTransaction.get(transaction.id) ?? null
              }
              subscriptionOverride={subscriptionOverrideMap.get(transaction.id) ?? null}
              subscriptionLink={subscriptionLinkMap.get(transaction.id) ?? null}
              onMarkAsSubscription={setMarkSubscriptionTx}
              onRemoveSubscriptionMark={handleRemoveSubscriptionMark}
              isUnassigned={isTransactionUnassigned(transaction)}
              isSelected={selectedTransactionIds.has(transaction.id)}
              predictedCategoryId={predictedCategoryId}
              predictedSimilarity={predictedSimilarity}
              accountBank={accountBank ?? null}
              partnerBank={partnerBank ?? null}
              linkedAccountByIban={linkedAccountByIban}
              selectedBank={selectedBank}
              categoryOptions={categoryOptions}
              zahlungspartnerOptions={zahlungspartner}
              currentCategoryId={currentCategoryId}
              unknownIban={hasUnknownIban ? partnerIban : null}
              ownerId={ownerId}
              onToggleRow={toggleRow}
              onOpenRefundSection={openRefundSection}
              onRowKeyDown={handleRowKeyDown}
              onSelectChange={handleSelectChange}
              onSaveCategory={(transactionId, categoryId) => {
                void saveTransactionCategory(transactionId, categoryId);
              }}
              onSaveNote={saveTransactionNote}
              onSavePurpose={saveTransactionPurpose}
              onSaveSplits={saveTransactionSplits}
              onNoteDraftChange={(draft) => {
                if (expandedTransactionId === transaction.id) {
                  expandedNoteDraft.current = draft;
                }
              }}
              onLinkIbanToZahlungspartner={linkIbanToZahlungspartner}
              onCreateZahlungspartnerForIban={createZahlungspartnerForIban}
              onDelete={openDeleteTransactionDialog}
              onEdit={(transaction) => {
                setEditingTransaction(transaction);
                setManualSheetOpen(true);
              }}
              categoryTriggerRef={(node) => {
                categoryTriggerRefs.current.set(transaction.id, node);
              }}
              allTransactions={transactions}
              onRefundLinkChange={() => {
                void reload();
              }}
            />
          );
        }}
      />

      <ConfirmDialog
        open={Boolean(transactionToDelete)}
        title="Transaktion löschen"
        description={`Transaktion vom ${transactionToDelete ? formatDate(transactionToDelete.daten.buchungsdatum) : ""} wirklich löschen? Diese Aktion kann nicht rückgängig gemacht werden.`}
        confirmLabel="Löschen"
        loading={deletingTransaction}
        onOpenChange={(open) => {
          if (!open) setTransactionToDelete(null);
        }}
        onConfirm={confirmDeleteTransaction}
      />

      <ConfirmDialog
        open={batchDeleteOpen}
        title={`${selectedCount} Transaktionen löschen`}
        description={`${selectedCount} ausgewählte Transaktionen wirklich löschen? Diese Aktion kann nicht rückgängig gemacht werden.`}
        confirmLabel={`${selectedCount > 1 ? "Alle löschen " : "Löschen"}`}
        loading={deletingBatch}
        onOpenChange={(open) => {
          if (!open) setBatchDeleteOpen(false);
        }}
        onConfirm={handleBatchDelete}
      />

      <ConfirmDialog
        open={toggleConfirmOpen}
        title="Ungespeicherte Änderungen"
        description="Die Anmerkung wurde noch nicht gespeichert. Was möchtest du tun?"
        confirmLabel="Verwerfen"
        saveLabel="Speichern"
        cancelLabel="Abbrechen"
        destructive={false}
        onSave={() => void handleToggleConfirmSave()}
        onConfirm={handleToggleConfirmDiscard}
        onOpenChange={(open) => {
          if (open) return;
          setToggleConfirmOpen(false);
          setPendingToggleId(null);
          pendingRefundScrollRef.current = null;
        }}
      />

      {selectedBank?.manual || editingTransaction ? (
        <ManualTransactionSheet
          open={manualSheetOpen}
          onOpenChange={(open) => {
            setManualSheetOpen(open);
            if (!open) setEditingTransaction(null);
          }}
          accountIban={editingTransaction?.konto.iban ?? selectedBank?.accountIban ?? ""}
          accountName={selectedBank?.accountName ?? ""}
          categoryOptions={categoryOptions}
          ownAccounts={recipientAccountOptions}
          recipientAccounts={recipientAccounts}
          zahlungspartner={zahlungspartner}
          transaction={editingTransaction}
          onCreated={reload}
        />
      ) : null}

      {selectedBank?.manual ? (
        <CsvImportDialog
          open={csvImportOpen}
          onOpenChange={setCsvImportOpen}
          accountIban={selectedBank?.accountIban ?? ""}
          bankKey={selectedBank?.bankKey}
          onImported={reload}
        />
      ) : null}

      <MarkSubscriptionDialog
        open={markSubscriptionTx !== null}
        onOpenChange={(open) => {
          if (!open) setMarkSubscriptionTx(null);
        }}
        transaction={markSubscriptionTx}
        onSubmit={handleMarkSubscription}
      />
    </div>
  );
}
