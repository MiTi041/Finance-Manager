import { useEffect, useMemo, useRef, useState } from "react";
import {
  addDays,
  eachDayOfInterval,
  endOfWeek,
  format,
  startOfDay,
  startOfWeek,
  subDays,
} from "date-fns";
import { Flame } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import type { Transaction } from "@/types/transaction";
import { SectionHeading } from "./section-heading";

const DAY_LABELS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const RED = "#ff5c6c";

function localDateKey(date: Date) {
  return format(date, "yyyy-MM-dd");
}

function getDailyExpenses(transactions: Transaction[]) {
  const totals = new Map<string, number>();
  for (const transaction of transactions) {
    const date = transaction.daten.buchungsdatum;
    if (!date || transaction.betrag.wert >= 0) continue;
    const expense = Math.max(0, Math.abs(transaction.betrag.wert) - transaction.betrag.refundTotal);
    if (expense === 0) continue;
    const key = localDateKey(date);
    totals.set(key, (totals.get(key) ?? 0) + expense);
  }
  return totals;
}

function calculateStreaks(dailyExpenses: Map<string, number>, firstDate: Date, today: Date) {
  let current = 0;
  for (let day = today; day >= firstDate; day = subDays(day, 1)) {
    if ((dailyExpenses.get(localDateKey(day)) ?? 0) > 0) break;
    current++;
  }

  let longest = 0;
  let run = 0;
  for (const day of eachDayOfInterval({ start: firstDate, end: today })) {
    if ((dailyExpenses.get(localDateKey(day)) ?? 0) === 0) {
      run++;
      longest = Math.max(longest, run);
    } else {
      run = 0;
    }
  }
  return { current, longest };
}

function formatCurrency(value: number) {
  return new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(value);
}

export function DailySpendingHeatmap({ transactions }: { transactions: Transaction[] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [atStart, setAtStart] = useState(true);
  const [atEnd, setAtEnd] = useState(false);
  const [hoveredCell, setHoveredCell] = useState<{
    date: Date;
    amount: number;
    x: number;
    y: number;
  } | null>(null);

  const updateScrollEdges = () => {
    const element = scrollRef.current;
    if (!element) return;
    setAtStart(element.scrollLeft <= 1);
    setAtEnd(element.scrollLeft + element.clientWidth >= element.scrollWidth - 1);
  };

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      updateScrollEdges();
    });
    observer.observe(element);
    requestAnimationFrame(() => {
      element.scrollLeft = element.scrollWidth;
      updateScrollEdges();
    });
    return () => observer.disconnect();
  }, []);

  const { weeks, maxExpense, currentStreak, longestStreak, firstYear } = useMemo(() => {
    const today = startOfDay(new Date());
    const dailyExpenses = getDailyExpenses(transactions);
    const firstDate =
      transactions.reduce<Date | null>((earliest, transaction) => {
        const date = transaction.daten.buchungsdatum;
        if (!date) return earliest;
        const day = startOfDay(date);
        return !earliest || day < earliest ? day : earliest;
      }, null) ?? subDays(today, 364);
    const visibleStart = startOfWeek(firstDate, { weekStartsOn: 1 });
    const visibleEnd = endOfWeek(today, { weekStartsOn: 1 });
    const columns: Date[][] = [];
    for (let date = visibleStart; date <= visibleEnd; date = addDays(date, 7)) {
      columns.push(Array.from({ length: 7 }, (_, index) => addDays(date, index)));
    }
    const maxExpense = Math.max(0, ...Array.from(dailyExpenses.values()));
    const streaks = calculateStreaks(dailyExpenses, firstDate, today);
    return {
      weeks: columns.map((week) =>
        week.map((date) => ({ date, amount: dailyExpenses.get(localDateKey(date)) ?? 0 })),
      ),
      maxExpense,
      currentStreak: streaks.current,
      longestStreak: streaks.longest,
      firstYear: firstDate.getFullYear(),
    };
  }, [transactions]);

  return (
    <div ref={containerRef} className="relative min-w-0 rounded-panel border border-border bg-card p-[22px_22px_14px] outline-none transition-all duration-200 hover:-translate-y-0.5 hover:border-white/15">
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="[&_h3]:mb-0">
          <SectionHeading>Tägliche Ausgaben (seit {firstYear})</SectionHeading>
        </div>
        <div className="flex flex-wrap gap-2">
          <Badge variant="secondary" className="gap-1.5">
            <Flame className="size-3" />
            {currentStreak} Tage aktuell ohne Ausgabe
          </Badge>
          <Badge variant="secondary" className="gap-1.5">
            <Flame className="size-3" />
            {longestStreak} Tage längste Serie
          </Badge>
        </div>
      </div>

      <div className="flex items-end gap-2">
        <div className="flex shrink-0 flex-col gap-1 pr-1">
            {DAY_LABELS.map((day) => (
              <span key={day} className="h-4 text-right text-[10px] text-muted-foreground">
                {day}
              </span>
            ))}
        </div>
        <div className="relative min-w-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={() => {
              updateScrollEdges();
              setHoveredCell(null);
            }}
            onWheel={(event) => {
              if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                event.currentTarget.scrollLeft += event.deltaY;
              }
            }}
            aria-label="Heatmap der täglichen Ausgaben; horizontal scrollbar"
            className="flex w-full gap-1 overflow-x-auto overscroll-x-contain pb-1 no-scrollbar"
          >
            {weeks.map((week, weekIndex) => (
              <div className="flex shrink-0 flex-col gap-1" key={weekIndex}>
                {week.map(({ date, amount }) => {
                  const future = date > startOfDay(new Date());
                  const intensity =
                    amount > 0 && maxExpense > 0 ? 0.3 + 0.7 * Math.sqrt(amount / maxExpense) : 0;
                  return (
                    <div
                      key={localDateKey(date)}
                      aria-label={`${format(date, "dd.MM.yyyy")}: ${amount > 0 ? formatCurrency(amount) : "keine Ausgabe"}`}
                      className="size-4 rounded-[3px] bg-muted"
                      onMouseEnter={(event) => {
                        const cellRect = event.currentTarget.getBoundingClientRect();
                        const containerRect = containerRef.current?.getBoundingClientRect();
                        if (!containerRect) return;
                        setHoveredCell({
                          date,
                          amount,
                          x: Math.max(84, Math.min(containerRect.width - 84, cellRect.left - containerRect.left + cellRect.width / 2)),
                          y: cellRect.top - containerRect.top - 8,
                        });
                      }}
                      onMouseLeave={() => setHoveredCell(null)}
                      style={{
                        backgroundColor:
                          amount > 0
                            ? `color-mix(in srgb, ${RED} ${Math.round(intensity * 100)}%, transparent)`
                            : undefined,
                        opacity: future ? 0.2 : 1,
                      }}
                    />
                  );
                })}
              </div>
            ))}
          </div>
          {!atStart && (
            <div className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-card to-transparent" />
          )}
          {!atEnd && (
            <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-card to-transparent" />
          )}
        </div>
        <div className="ml-auto hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:flex">
            <span>Keine</span>
            <span className="size-3 rounded-sm bg-muted" />
            <span className="size-3 rounded-sm" style={{ backgroundColor: `${RED}80` }} />
            <span className="size-3 rounded-sm" style={{ backgroundColor: RED }} />
            <span>Mehr</span>
        </div>
      </div>
      {hoveredCell && (
        <div
          className="pointer-events-none absolute z-50 min-w-[150px] -translate-x-1/2 -translate-y-full rounded-xl border border-border bg-[#12122a] px-3.5 py-2.5 shadow-[0_16px_40px_rgba(0,0,0,0.5)]"
          style={{ left: hoveredCell.x, top: hoveredCell.y }}
        >
          <p className="m-0 text-xs text-muted-foreground">
            {format(hoveredCell.date, "d. MMMM yyyy")}
          </p>
          <p
            className="m-0 mt-1 font-mono text-base font-semibold tabular-nums"
            style={{ color: hoveredCell.amount > 0 ? RED : "#88889e" }}
          >
            {hoveredCell.amount > 0 ? formatCurrency(hoveredCell.amount) : "Keine Ausgabe"}
          </p>
        </div>
      )}
    </div>
  );
}
