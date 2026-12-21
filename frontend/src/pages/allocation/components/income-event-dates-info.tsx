import { Info } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

type Props = {
  dates: string[] | null | undefined;
  className?: string;
  align?: "start" | "center" | "end";
};

function formatIsoDate(iso: string) {
  const date = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("de-DE");
}

function formatWeekday(iso: string) {
  const date = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("de-DE", { weekday: "short" });
}

export function IncomeEventDatesInfo({ dates, className, align = "start" }: Props) {
  const list = dates ?? [];
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Erwartete Einkommensdaten anzeigen"
          title="Erwartete Einkommensdaten anzeigen"
          className={cn(
            "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <Info className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-60 space-y-2 p-3 text-xs">
        <p className="font-medium text-foreground">Erwartete Einkommen</p>
        {list.length === 0 ? (
          <p className="text-muted-foreground">Keine erwarteten Einkommen bis zum Zieldatum.</p>
        ) : (
          <>
            <p className="text-muted-foreground">
              An diesen Tagen wird mit einem Einkommen gerechnet:
            </p>
            <ul className="space-y-1">
              {list.map((iso) => (
                <li key={iso} className="flex items-baseline justify-between gap-2">
                  <span className="text-muted-foreground">{formatWeekday(iso)}</span>
                  <span className="font-mono tabular-nums">{formatIsoDate(iso)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
