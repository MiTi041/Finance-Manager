from __future__ import annotations

import calendar
import re
from collections import defaultdict
from datetime import date, datetime, timedelta
from statistics import mean, stdev
from typing import Any

from finance_server.core.database import get_connection
from finance_server.db.references import resolve_zahlungspartner_logo
from finance_server.db.subscription_identities import (
    create_subscription_identity,
    find_subscription_identity,
    list_subscription_identities,
    update_subscription_identity,
)
from finance_server.db.transactions import fetch_transaction_by_id, fetch_transactions


FREQUENCY_MONTHLY = "MONTHLY"
FREQUENCY_SEMI_ANNUAL = "SEMI_ANNUAL"
FREQUENCY_ANNUAL = "ANNUAL"

INTERVAL_LOOKBACK_DAYS = 365

FREQUENCY_LABELS = {
    FREQUENCY_MONTHLY: "Monatlich",
    FREQUENCY_SEMI_ANNUAL: "Halbjährlich",
    FREQUENCY_ANNUAL: "Jährlich",
}

MANUAL_GRACE_DAYS = {
    FREQUENCY_MONTHLY: 10,
    FREQUENCY_SEMI_ANNUAL: 30,
    FREQUENCY_ANNUAL: 60,
}

MERCHANT_PREFIXES = [
    r"^PAYPAL\s+\*?\s*",
    r"^ONLINE[:\s]+",
    r"^LASTSCHRIFT\s+",
    r"^SEPA\s+",
    r"^GIROPAY\s+",
]


def _to_date(val: str | None) -> date | None:
    if not val:
        return None
    for fmt in ("%Y-%m-%d", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(val, fmt).date()
        except ValueError:
            continue
    return None


def _normalize_name(name: str) -> str:
    if not name:
        return name
    result = name.strip()
    for prefix in MERCHANT_PREFIXES:
        result = re.sub(prefix, "", result, flags=re.IGNORECASE).strip()
    return result if result else name


def _mean_interval(dates: list[date]) -> tuple[float, float] | None:
    if len(dates) < 2:
        return None
    intervals = [(dates[i] - dates[i - 1]).days for i in range(1, len(dates))]
    avg = mean(intervals)
    if len(intervals) >= 2:
        dev = stdev(intervals)
    else:
        dev = 0.0
    return avg, dev


def _classify_frequency(avg_days: float, dev_days: float) -> str | None:
    interval_tolerance = 0.15
    for freq, expected, dev_tolerance in [
        (FREQUENCY_MONTHLY, 30, 0.45),
        (FREQUENCY_SEMI_ANNUAL, 182.5, 0.3),
        (FREQUENCY_ANNUAL, 365, 0.3),
    ]:
        if abs(avg_days - expected) / expected <= interval_tolerance:
            if dev_days / avg_days <= dev_tolerance:
                return freq
    return None


def _next_occurrence(last_date: date, typical_day: int, frequency: str) -> date:
    if frequency == FREQUENCY_MONTHLY:
        next_month = last_date.month % 12 + 1
        next_year = last_date.year + (last_date.month // 12)
        next_day = min(typical_day, calendar.monthrange(next_year, next_month)[1])
        return date(next_year, next_month, next_day)
    if frequency == FREQUENCY_SEMI_ANNUAL:
        months = last_date.month - 1 + 6
        next_year = last_date.year + months // 12
        next_month = months % 12 + 1
        next_day = min(typical_day, calendar.monthrange(next_year, next_month)[1])
        return date(next_year, next_month, next_day)
    if frequency == FREQUENCY_ANNUAL:
        next_day = min(typical_day, calendar.monthrange(last_date.year + 1, last_date.month)[1])
        return date(last_date.year + 1, last_date.month, next_day)
    return last_date + timedelta(days=30)


def _clean_cluster_by_day(
    transactions: list[dict[str, Any]], max_deviation: int = 5
) -> list[dict[str, Any]]:
    if len(transactions) < 5:
        return transactions

    dated: list[tuple[dict[str, Any], date | None]] = []
    for t in transactions:
        d = _to_date(t.get("entry_date") or t.get("date"))
        if d:
            dated.append((t, d))

    if len(dated) < 4:
        return transactions

    day_counts: dict[int, int] = {}
    for _, d in dated:
        day_counts[d.day] = day_counts.get(d.day, 0) + 1 # type: ignore

    common_day = max(day_counts, key=day_counts.get) # type: ignore

    cleaned = [
        t for t, d in dated if abs(d.day - common_day) <= max_deviation # type: ignore
    ]

    return cleaned if len(cleaned) >= 2 else transactions


def _load_enrichment_data() -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    # ── Preload IBAN → zahlungspartner map ──
    iban_to_zahlungspartner: dict[str, dict[str, Any]] = {}
    with get_connection() as connection:
        rows = connection.execute(
            """
            SELECT i.iban, k.id, k.name, k.website, k.logo_url, k.local_logo_path,
                   k.logo_background, k.logo_padding, k.is_company
            FROM ibans i
            INNER JOIN zahlungspartner k ON k.id = i.f_zahlungspartner_id
            """
        ).fetchall()
        for row in rows:
            iban_to_zahlungspartner[row["iban"]] = {
                "id": row["id"],
                "name": row["name"],
                "website": row["website"],
                "logo_url": row["logo_url"],
                "local_logo_path": row["local_logo_path"],
                "logo_background": row["logo_background"] or "dark",
                "logo_padding": bool(row["logo_padding"]),
                "is_company": bool(row["is_company"]),
            }

    # ── Preload all zahlungspartner for name-based fallback ──
    with get_connection() as connection:
        all_zahlungspartner_rows = connection.execute(
            """
            SELECT id, name, website, logo_url, local_logo_path,
                   logo_background, logo_padding, is_company
            FROM zahlungspartner
            ORDER BY LENGTH(name) DESC
            """
        ).fetchall()
    all_zahlungspartner = [
        {
            "id": row["id"],
            "name": row["name"],
            "website": row["website"],
            "logo_url": row["logo_url"],
            "local_logo_path": row["local_logo_path"],
            "logo_background": row["logo_background"] or "dark",
            "logo_padding": bool(row["logo_padding"]),
            "is_company": bool(row["is_company"]),
        }
        for row in all_zahlungspartner_rows
    ]
    return iban_to_zahlungspartner, all_zahlungspartner


def _enrich_transaction(
    t: dict[str, Any],
    iban_to_zahlungspartner: dict[str, dict[str, Any]],
    all_zahlungspartner: list[dict[str, Any]],
) -> tuple[str, dict[str, Any] | None]:
    raw_name = t.get("applicant_name") or t.get("recipient_name") or ""
    if not raw_name:
        return "", None

    iban = t.get("applicant_iban") or ""
    normalized = _normalize_name(raw_name)

    zahlungspartner = None

    # IBAN-based zahlungspartner lookup
    if iban and iban in iban_to_zahlungspartner:
        zahlungspartner = iban_to_zahlungspartner[iban]

    # Name-based fallback (on normalized name)
    if zahlungspartner is None and normalized:
        nl = normalized.lower()
        best = None
        best_len = 0
        for k in all_zahlungspartner:
            kn = (k.get("name") or "").lower()
            if kn and kn in nl and len(kn) > best_len:
                best = k
                best_len = len(kn)
        zahlungspartner = best

    # The enriched name becomes the grouping key
    if zahlungspartner and zahlungspartner["name"]:
        enriched_name = zahlungspartner["name"]
    else:
        enriched_name = normalized or raw_name

    return enriched_name, zahlungspartner


def _amounts_close(a: float, b: float, tolerance: float = 0.10) -> bool:
    if a <= 0 or b <= 0:
        return False
    return abs(a - b) <= tolerance * max(a, b)


class SubscriptionService:
    def get_subscriptions(
        self,
        days: int = 36500,
        iban: str | None = None,
        from_date: str | None = None,
        to_date: str | None = None,
        include_dismissed: bool = False,
        include_inactive: bool = False,
    ) -> list[dict[str, Any]]:
        transactions = fetch_transactions(
            days=days,
            account_iban=iban,
            from_date=from_date,
            to_date=to_date,
        )

        with get_connection() as connection:
            excluded_ids = {
                row["transaction_id"]
                for row in connection.execute(
                    "SELECT transaction_id FROM subscription_transaction_exclusions"
                ).fetchall()
            }
        transactions = [t for t in transactions if t["id"] not in excluded_ids]

        # ponytail: income and expenses both cluster; kept apart by sign in the grouping key
        bookings = [t for t in transactions if t.get("amount", 0) != 0]

        iban_to_zahlungspartner, all_zahlungspartner = _load_enrichment_data()

        # ── Preload category names ──
        with get_connection() as connection:
            category_rows = connection.execute(
                "SELECT id, name, parent_id FROM kategorien"
            ).fetchall()
        category_names = {row["id"]: row["name"] for row in category_rows}
        category_parents = {row["id"]: row["parent_id"] for row in category_rows}

        def top_category_name(cat_id: int | None) -> str | None:
            seen: set[int] = set()
            while cat_id is not None and cat_id not in seen:
                seen.add(cat_id)
                parent_id = category_parents.get(cat_id)
                if parent_id is None:
                    return category_names.get(cat_id)
                cat_id = parent_id
            return category_names.get(cat_id) if cat_id is not None else None

        # ── Preload subscription identity overrides ──
        identity_overrides: dict[tuple[str, float], dict[str, Any]] = {}
        dismissed_keys: set[tuple[str, float]] = set()
        dismissed_ids: dict[tuple[str, float], int] = {}
        dismissed_info: dict[tuple[str, float], dict[str, Any]] = {}
        ended_keys: set[tuple[str, float]] = set()
        ended_ids: dict[tuple[str, float], int] = {}
        ended_info: dict[tuple[str, float], dict[str, Any]] = {}
        with get_connection() as connection:
            override_rows = connection.execute(
                """
                SELECT id, counterparty_name, amount, display_name,
                       f_zahlungspartner_id, dismissed, ended, direction
                FROM subscription_identities
                """
            ).fetchall()
        for row in override_rows:
            key = (row["counterparty_name"], row["amount"])
            row_direction = "income" if row["direction"] == "income" else "expense"
            if row["dismissed"]:
                dismissed_keys.add(key)
                dismissed_ids[key] = row["id"]
                dismissed_info[key] = {**dict(row), "direction": row_direction}
            elif row["ended"]:
                ended_keys.add(key)
                ended_ids[key] = row["id"]
                ended_info[key] = {**dict(row), "direction": row_direction}
            elif row_direction == "expense":
                identity_overrides[key] = {
                    "display_name": row["display_name"],
                    "zahlungspartner_id": row["f_zahlungspartner_id"],
                }

        # ── Step 1: Enrich every transaction with zahlungspartner + normalized name ──
        enriched_bookings: list[dict[str, Any]] = []
        for t in bookings:
            enriched_name, zahlungspartner = _enrich_transaction(
                t, iban_to_zahlungspartner, all_zahlungspartner
            )
            if not enriched_name:
                continue

            t["_zahlungspartner"] = zahlungspartner
            t["_enriched_name"] = enriched_name
            t["_direction"] = "income" if t.get("amount", 0) > 0 else "expense"
            enriched_bookings.append(t)

        # ── Step 2: Group by enriched name + sign (income/expense never mix) ──
        name_groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for t in enriched_bookings:
            name_groups[(t["_enriched_name"], t["_direction"])].append(t)

        # ── Step 3: Within each name group, cluster by amount tolerance ──
        AMOUNT_TOLERANCE = 0.10
        results: list[dict[str, Any]] = []

        for (enriched_name, direction), txs in name_groups.items():
            sorted_by_amount = sorted(txs, key=lambda t: abs(t["amount"]))

            clusters: list[list[dict[str, Any]]] = []
            current = [sorted_by_amount[0]]
            for t in sorted_by_amount[1:]:
                cluster_avg = sum(abs(x["amount"]) for x in current) / len(current)
                if abs(abs(t["amount"]) - cluster_avg) / cluster_avg <= AMOUNT_TOLERANCE:
                    current.append(t)
                else:
                    clusters.append(current)
                    current = [t]
            if current:
                clusters.append(current)

            for txs_in_cluster in clusters:
                if len(txs_in_cluster) < 2:
                    continue

                dates_sorted = sorted(
                    [
                        d
                        for d in (
                            _to_date(t.get("entry_date") or t.get("date"))
                            for t in txs_in_cluster
                        )
                        if d
                    ]
                )
                if len(dates_sorted) < 2:
                    continue

                recent_dates = [
                    d for d in dates_sorted
                    if d >= dates_sorted[-1] - timedelta(days=INTERVAL_LOOKBACK_DAYS)
                ]
                if len(recent_dates) < 2:
                    recent_dates = dates_sorted

                interval_result = _mean_interval(recent_dates)
                if interval_result is None:
                    continue

                avg_days, dev_days = interval_result

                frequency = _classify_frequency(avg_days, dev_days)
                if frequency is None and len(txs_in_cluster) >= 5:
                    cleaned = _clean_cluster_by_day(txs_in_cluster)
                    if len(cleaned) != len(txs_in_cluster):
                        cleaned_dates = sorted(
                            [
                                d
                                for d in (
                                    _to_date(
                                        t.get("entry_date") or t.get("date")
                                    )
                                    for t in cleaned
                                )
                                if d
                            ]
                        )
                        if len(cleaned_dates) >= 2:
                            recent_cleaned = [
                                d for d in cleaned_dates
                                if d >= cleaned_dates[-1] - timedelta(days=INTERVAL_LOOKBACK_DAYS)
                            ]
                            ci = _mean_interval(recent_cleaned if len(recent_cleaned) >= 2 else cleaned_dates)
                            if ci:
                                avg_days, dev_days = ci
                                frequency = _classify_frequency(
                                    avg_days, dev_days
                                )
                                if frequency:
                                    txs_in_cluster = cleaned
                                    dates_sorted = cleaned_dates

                if frequency is None:
                    continue

                last_date = max(dates_sorted)

                last_3 = dates_sorted[-3:]
                day_counts: dict[int, int] = {}
                for d in last_3:
                    day_counts[d.day] = day_counts.get(d.day, 0) + 1
                typical_day = max(day_counts, key=day_counts.get)

                next_date = _next_occurrence(last_date, typical_day, frequency)
                if frequency not in FREQUENCY_LABELS:
                    next_date = last_date + timedelta(days=round(avg_days))

                # Use zahlungspartner from first transaction (all should share it)
                zahlungspartner = txs_in_cluster[0].get("_zahlungspartner")

                resolved_logo = None
                datenbank_name = ""
                logo_background = "dark"
                logo_padding = True
                is_company = True
                if zahlungspartner:
                    resolved_logo = resolve_zahlungspartner_logo(
                        zahlungspartner["id"],
                        zahlungspartner["website"],
                        zahlungspartner["logo_url"],
                        zahlungspartner["local_logo_path"],
                    )
                    if zahlungspartner["name"]:
                        datenbank_name = zahlungspartner["name"]
                    logo_background = zahlungspartner["logo_background"]
                    logo_padding = zahlungspartner["logo_padding"]
                    is_company = zahlungspartner["is_company"]

                # Sort by date descending for display
                transactions_sorted = sorted(
                    txs_in_cluster,
                    key=lambda t: t.get("entry_date") or t.get("date") or "",
                    reverse=True,
                )

                sub_amount = abs(transactions_sorted[0]["amount"])
                sub_identity = identity_overrides.get((enriched_name, sub_amount))
                override_zahlungspartner = None
                if sub_identity:
                    sub_identity_name = sub_identity["display_name"]
                    if sub_identity["zahlungspartner_id"] is not None:
                        with get_connection() as connection:
                            k_row = connection.execute(
                                """
                                SELECT id, name, website, logo_url, local_logo_path,
                                       logo_background, logo_padding, is_company
                                FROM zahlungspartner
                                WHERE id = ?
                                """,
                                (sub_identity["zahlungspartner_id"],),
                            ).fetchone()
                        if k_row:
                            override_zahlungspartner = {
                                "id": k_row["id"],
                                "name": k_row["name"],
                                "website": k_row["website"],
                                "logo_url": k_row["logo_url"],
                                "local_logo_path": k_row["local_logo_path"],
                                "logo_background": k_row["logo_background"] or "dark",
                                "logo_padding": bool(k_row["logo_padding"]),
                                "is_company": bool(k_row["is_company"]),
                            }
                else:
                    sub_identity_name = None

                if override_zahlungspartner:
                    override_resolved_logo = resolve_zahlungspartner_logo(
                        override_zahlungspartner["id"],
                        override_zahlungspartner["website"],
                        override_zahlungspartner["logo_url"],
                        override_zahlungspartner["local_logo_path"],
                    )
                    sub_name = override_zahlungspartner["name"]
                    sub_logo = override_resolved_logo
                    sub_datenbank = override_zahlungspartner["name"]
                    sub_logo_background = override_zahlungspartner["logo_background"]
                    sub_logo_padding = override_zahlungspartner["logo_padding"]
                    sub_is_company = override_zahlungspartner["is_company"]
                elif sub_identity_name:
                    sub_name = sub_identity_name
                    sub_logo = None
                    sub_datenbank = ""
                    sub_logo_background = "dark"
                    sub_logo_padding = True
                    sub_is_company = True
                else:
                    sub_name = enriched_name
                    sub_logo = resolved_logo
                    sub_datenbank = datenbank_name
                    sub_logo_background = logo_background
                    sub_logo_padding = logo_padding
                    sub_is_company = is_company

                sub_recipient_id = (
                    override_zahlungspartner["id"]
                    if override_zahlungspartner
                    else (zahlungspartner["id"] if zahlungspartner else None)
                )

                # ponytail: derive category from the modal umsaetze.kategorie of the
                # cluster; splits are ignored, add if category-per-split grouping needed.
                category_counts: dict[int, int] = {}
                for t in txs_in_cluster:
                    cat = t.get("kategorie")
                    if cat is not None:
                        category_counts[cat] = category_counts.get(cat, 0) + 1
                category_id = (
                    max(category_counts, key=category_counts.get) if category_counts else None
                )
                category_name = category_names.get(category_id) if category_id is not None else None

                results.append(
                    {
                        "name": sub_name,
                        "_counterpartyName": enriched_name,
                        "recipientLogo": sub_logo,
                        "recipientName": txs_in_cluster[0].get("recipient_name") or "",
                        "recipientId": sub_recipient_id,
                        "datenbankName": sub_datenbank,
                        "logoBackground": sub_logo_background,
                        "logoPadding": sub_logo_padding,
                        "isCompany": sub_is_company,
                        "categoryId": category_id,
                        "categoryName": category_name,
                        "categoryTopName": top_category_name(category_id),
                        "amount": sub_amount,
                        "direction": direction,
                        "frequency": frequency,
                        "frequencyLabel": FREQUENCY_LABELS[frequency],
                        "firstDate": dates_sorted[0].isoformat(),
                        "lastDate": last_date.isoformat(),
                        "nextDate": next_date.isoformat(),
                        "transactionCount": len(txs_in_cluster),
                        "transactionIds": sorted([t["id"] for t in txs_in_cluster]),
                        "sequenztyp": "",
                        "transactions": [
                            {
                                "id": t["id"],
                                "amount": t["amount"],
                                "date": t.get("entry_date") or t.get("date") or "",
                                "purpose": t.get("purpose") or "",
                                "applicantName": t.get("applicant_name") or "",
                                "recipientName": t.get("recipient_name") or "",
                                "note": t.get("note"),
                            }
                            for t in transactions_sorted
                        ],
                    }
                )

        # ── Step 3b: Income subscriptions reuse the allocation income detection ──
        # ponytail: expenses keep amount clustering (fixed prices); income uses the
        # Netto-Berechnung logic (purpose grouping, latest amount). Duplicating that
        # algorithm here would let the two views drift apart again.
        results = [r for r in results if r["direction"] != "income"]
        results.extend(
            self._income_subscriptions(
                bookings,
                iban_to_zahlungspartner=iban_to_zahlungspartner,
                all_zahlungspartner=all_zahlungspartner,
                category_names=category_names,
                top_category_name=top_category_name,
            )
        )

        # ── Step 3c: Manual subscriptions ──
        today = date.today()
        with get_connection() as connection:
            manual_rows = connection.execute(
                """
                SELECT id, counterparty_name, amount, display_name, f_zahlungspartner_id,
                       frequency, anchor_transaction_id, direction
                FROM subscription_identities
                WHERE manual = 1 AND dismissed = 0 AND ended = 0
                ORDER BY id ASC
                """
            ).fetchall()

        claimed: set[int] = set()
        for row in manual_rows:
            identity = dict(row)
            cp = identity["counterparty_name"]
            identity_amount = float(identity["amount"])
            anchor_id = identity["anchor_transaction_id"]
            direction = identity.get("direction")
            if direction not in ("income", "expense"):
                direction = "expense"

            candidates = [
                t
                for t in enriched_bookings
                if t["_direction"] == direction
                and t["_enriched_name"] == cp
                and t["id"] not in claimed
            ]
            if not candidates:
                continue

            candidate_ids = {t["id"] for t in candidates}
            overlapping_auto = [
                r
                for r in results
                if r.get("direction") == direction
                and r.get("manual") is not True
                and (
                    (
                        r.get("_counterpartyName") == cp
                        and _amounts_close(r["amount"], identity_amount)
                    )
                    or bool(set(r["transactionIds"]) & candidate_ids)
                )
            ]
            auto_tx_ids = {tid for r in overlapping_auto for tid in r["transactionIds"]}
            overlapping_ids = {id(r) for r in overlapping_auto}
            results = [r for r in results if id(r) not in overlapping_ids]

            matched: list[dict[str, Any]] = []
            matched_ids: set[int] = set()
            for t in candidates:
                if t["id"] in matched_ids:
                    continue
                if (
                    t["id"] == anchor_id
                    or t["id"] in auto_tx_ids
                    or _amounts_close(abs(t["amount"]), identity_amount)
                ):
                    matched_ids.add(t["id"])
                    matched.append(t)
            if not matched:
                continue

            latest_candidate = max(
                candidates,
                key=lambda t: _to_date(t.get("entry_date") or t.get("date")) or date.min,
            )

            matched_dates = sorted(
                d
                for d in (
                    _to_date(t.get("entry_date") or t.get("date")) for t in matched
                )
                if d
            )
            if not matched_dates:
                continue

            intervals = _mean_interval(matched_dates)
            stored_frequency = identity.get("frequency")
            freq = stored_frequency if stored_frequency in FREQUENCY_LABELS else None
            if freq is None and intervals is not None:
                freq = _classify_frequency(*intervals)
            if freq is None:
                freq = FREQUENCY_MONTHLY

            first_date = matched_dates[0]
            last_date = matched_dates[-1]
            activity_date = (
                _to_date(latest_candidate.get("entry_date") or latest_candidate.get("date"))
                or last_date
            )
            next_date = _next_occurrence(activity_date, activity_date.day, freq)

            overdue = today > next_date + timedelta(days=MANUAL_GRACE_DAYS[freq])
            amount_changed = (
                abs(abs(latest_candidate["amount"]) - identity_amount)
                > 0.10 * identity_amount
            )
            confirmed = (
                len(matched_dates) >= 3
                and intervals is not None
                and _classify_frequency(*intervals) == freq
            )
            irregular = len(matched_dates) >= 3 and not confirmed
            if overdue:
                validation_status = "OVERDUE"
            elif amount_changed:
                validation_status = "AMOUNT_CHANGED"
            elif irregular:
                validation_status = "IRREGULAR"
            else:
                validation_status = "OK"

            matched_sorted = sorted(
                matched,
                key=lambda t: t.get("entry_date") or t.get("date") or "",
                reverse=True,
            )

            category_counts: dict[int, int] = {}
            for t in matched:
                cat = t.get("kategorie")
                if cat is not None:
                    category_counts[cat] = category_counts.get(cat, 0) + 1
            category_id = (
                max(category_counts, key=category_counts.get) if category_counts else None
            )
            category_name = (
                category_names.get(category_id) if category_id is not None else None
            )

            identity_zp_id = identity["f_zahlungspartner_id"]
            zp = None
            if identity_zp_id is not None:
                zp = next(
                    (k for k in all_zahlungspartner if k["id"] == identity_zp_id),
                    None,
                )
            transaction_zp = matched_sorted[0].get("_zahlungspartner")

            sub_logo = None
            sub_datenbank = ""
            sub_logo_background = "dark"
            sub_logo_padding = True
            sub_is_company = True
            sub_recipient_id = None

            if zp is not None:
                sub_name = zp["name"]
                sub_logo = resolve_zahlungspartner_logo(
                    zp["id"],
                    zp["website"],
                    zp["logo_url"],
                    zp["local_logo_path"],
                )
                sub_datenbank = zp["name"] or ""
                sub_logo_background = zp["logo_background"]
                sub_logo_padding = zp["logo_padding"]
                sub_is_company = zp["is_company"]
                sub_recipient_id = zp["id"]
            elif identity["display_name"]:
                sub_name = identity["display_name"]
                sub_recipient_id = transaction_zp["id"] if transaction_zp else None
            elif transaction_zp and transaction_zp.get("name"):
                sub_name = transaction_zp["name"]
                sub_logo = resolve_zahlungspartner_logo(
                    transaction_zp["id"],
                    transaction_zp["website"],
                    transaction_zp["logo_url"],
                    transaction_zp["local_logo_path"],
                )
                sub_datenbank = transaction_zp["name"] or ""
                sub_logo_background = transaction_zp["logo_background"]
                sub_logo_padding = transaction_zp["logo_padding"]
                sub_is_company = transaction_zp["is_company"]
                sub_recipient_id = transaction_zp["id"]
            else:
                sub_name = cp

            manual_sub: dict[str, Any] = {
                "name": sub_name,
                "_counterpartyName": cp,
                "recipientLogo": sub_logo,
                "recipientName": matched_sorted[0].get("recipient_name") or "",
                "recipientId": sub_recipient_id,
                "datenbankName": sub_datenbank,
                "logoBackground": sub_logo_background,
                "logoPadding": sub_logo_padding,
                "isCompany": sub_is_company,
                "categoryId": category_id,
                "categoryName": category_name,
                "categoryTopName": top_category_name(category_id),
                "amount": abs(matched_sorted[0]["amount"]),
                "direction": direction,
                "frequency": freq,
                "frequencyLabel": FREQUENCY_LABELS[freq],
                "firstDate": first_date.isoformat(),
                "lastDate": last_date.isoformat(),
                "nextDate": next_date.isoformat(),
                "transactionCount": len(matched),
                "transactionIds": sorted([t["id"] for t in matched]),
                "sequenztyp": "",
                "transactions": [
                    {
                        "id": t["id"],
                        "amount": t["amount"],
                        "date": t.get("entry_date") or t.get("date") or "",
                        "purpose": t.get("purpose") or "",
                        "applicantName": t.get("applicant_name") or "",
                        "recipientName": t.get("recipient_name") or "",
                        "note": t.get("note"),
                    }
                    for t in matched_sorted
                ],
                "manual": True,
                "anchorTransactionId": anchor_id,
                "validationStatus": validation_status,
                "confirmed": confirmed,
                "subscriptionIdentityId": identity["id"],
            }
            claimed.update(manual_sub["transactionIds"])
            results.append(manual_sub)

        # ── Step 4: Add refund info ──
        all_tx_ids = [tid for r in results for tid in r["transactionIds"]]
        if all_tx_ids:
            placeholders = ",".join("?" for _ in all_tx_ids)
            with get_connection() as connection:
                refund_rows = connection.execute(
                    f"""
                    SELECT rl.expense_transaction_id AS expense_id, SUM(rl.amount) AS refund_total
                    FROM refund_links rl
                    WHERE rl.expense_transaction_id IN ({placeholders})
                    GROUP BY rl.expense_transaction_id
                    """,
                    all_tx_ids,
                ).fetchall()
            refund_map = {row["expense_id"]: float(row["refund_total"]) for row in refund_rows}
        else:
            refund_map = {}

        for r in results:
            refund_total = 0
            latest_refund = 0
            for tx in r["transactions"]:  # sorted newest-first
                tx_refund = refund_map.get(tx["id"], 0)
                refund_total += tx_refund
                if latest_refund == 0 and tx_refund > 0:
                    latest_refund = tx_refund
            r["refundAmount"] = refund_total
            r["lastRefundAmount"] = latest_refund
            # ponytail: newest charge minus most recent refund, not average
            if r["transactions"]:
                newest_gross = abs(r["transactions"][0]["amount"])
                r["effectiveAmount"] = round(max(0, newest_gross - latest_refund), 2)
            else:
                r["effectiveAmount"] = r["amount"]

        # ── Step 5: Filter out inactive / hidden subscriptions ──
        FREQUENCY_MAX_AGE_DAYS = {
            FREQUENCY_MONTHLY: 45,
            FREQUENCY_SEMI_ANNUAL: 212,
            FREQUENCY_ANNUAL: 395,
        }

        def _is_active(sub: dict[str, Any]) -> bool:
            freq = sub.get("frequency", "")
            max_age = FREQUENCY_MAX_AGE_DAYS.get(freq)
            if max_age is None:
                return True
            last = _to_date(sub.get("lastDate"))
            if last is None:
                return True
            return (today - last).days <= max_age

        hidden_keys: set[tuple[str, float]] = dismissed_keys | ended_keys
        selected: list[dict[str, Any]] = []

        if include_dismissed:
            matched_keys: set[tuple[str, float]] = set()
            for r in results:
                key = (r.get("_counterpartyName"), r.get("amount"))
                if r.get("manual"):
                    selected.append(r)
                elif key in hidden_keys:
                    selected.append(r)
                    matched_keys.add(key)
                elif include_inactive or _is_active(r):
                    selected.append(r)
            # Build stubs for hidden identities not detected by clustering
            for key, info in {**dismissed_info, **ended_info}.items():
                if key in matched_keys:
                    continue
                cpn, amt = key
                selected.append({
                    "name": info["display_name"] or cpn,
                    "_counterpartyName": cpn,
                    "recipientLogo": None,
                    "recipientName": "",
                    "recipientId": None,
                    "datenbankName": "",
                    "logoBackground": "dark",
                    "logoPadding": True,
                    "isCompany": True,
                    "amount": amt,
                    "direction": info["direction"],
                    "frequency": "MONTHLY",
                    "frequencyLabel": "Monatlich",
                    "firstDate": date.today().isoformat(),
                    "lastDate": date.today().isoformat(),
                    "nextDate": date.today().isoformat(),
                    "transactionCount": 0,
                    "transactionIds": [],
                    "sequenztyp": "",
                    "transactions": [],
                    "refundAmount": 0,
                    "lastRefundAmount": 0,
                    "effectiveAmount": amt,
                    "dismissed": key in dismissed_keys,
                    "ended": key in ended_keys and key not in dismissed_keys,
                    "active": False,
                    "subscriptionIdentityId": info["id"],
                })
        else:
            for r in results:
                key = (r.get("_counterpartyName"), r.get("amount"))
                if not r.get("manual"):
                    if key in dismissed_keys:
                        continue
                    if key in ended_keys and not include_inactive:
                        continue
                if r.get("manual") or include_inactive or _is_active(r):
                    selected.append(r)

        for r in selected:
            key = (r.get("_counterpartyName"), r.get("amount"))
            if r.get("manual"):
                r["dismissed"] = False
                r["ended"] = False
            elif key in dismissed_keys:
                r["dismissed"] = True
                r["ended"] = False
                r["subscriptionIdentityId"] = dismissed_ids[key]
            elif key in ended_keys:
                r["dismissed"] = False
                r["ended"] = True
                r["subscriptionIdentityId"] = ended_ids[key]
            else:
                r["dismissed"] = False
                r["ended"] = False
                r.pop("subscriptionIdentityId", None)
            if not r.get("manual"):
                r["manual"] = False
                r["anchorTransactionId"] = None
                r["validationStatus"] = None
                r["confirmed"] = False
            r["active"] = bool(
                key not in dismissed_keys
                and key not in ended_keys
                and (r.get("manual") or _is_active(r))
            )

        results = selected
        results.sort(key=lambda r: r["nextDate"])
        return results

    def create_manual_subscription(
        self,
        transaction_id: int,
        frequency: str | None = None,
        display_name: str | None = None,
    ) -> dict[str, Any] | None:
        transaction = fetch_transaction_by_id(transaction_id)
        if transaction is None:
            return None

        amount = transaction.get("amount", 0)
        if amount == 0:
            raise ValueError("Buchungen ohne Betrag können nicht als Abo markiert werden.")
        direction = "income" if amount > 0 else "expense"

        resolved_frequency = FREQUENCY_MONTHLY if frequency is None else frequency
        if not isinstance(resolved_frequency, str) or resolved_frequency not in FREQUENCY_LABELS:
            raise ValueError("Ungültige Frequenz.")

        iban_to_zahlungspartner, all_zahlungspartner = _load_enrichment_data()
        enriched_name, zahlungspartner = _enrich_transaction(
            transaction, iban_to_zahlungspartner, all_zahlungspartner
        )
        if not enriched_name.strip():
            raise ValueError("Zahlungspartner der Transaktion konnte nicht ermittelt werden.")

        amount_abs = abs(amount)
        existing = next(
            (
                identity
                for identity in list_subscription_identities()
                if identity["manual"]
                and not identity["dismissed"]
                and not identity["ended"]
                and identity["counterpartyName"] == enriched_name
                and (identity.get("direction") or "expense") == direction
                and (
                    _amounts_close(float(identity["amount"]), amount_abs)
                    or identity["anchorTransactionId"] == transaction_id
                )
            ),
            None,
        )

        if existing is not None:
            update_payload: dict[str, Any] = {
                "dismissed": False,
                "ended": False,
                "manual": True,
                "frequency": resolved_frequency,
                "anchorTransactionId": transaction_id,
                "direction": direction,
            }
            if display_name is not None:
                update_payload["displayName"] = display_name
                update_payload["zahlungspartnerId"] = None
            return update_subscription_identity(existing["id"], update_payload)

        exact_match = find_subscription_identity(enriched_name, amount_abs)
        if exact_match is not None:
            existing_direction = exact_match.get("direction") or "expense"
            if existing_direction != direction:
                raise ValueError(
                    "Für diesen Zahlungspartner existiert bereits ein Abo mit "
                    "gleichem Betrag in der anderen Richtung."
                )

        return create_subscription_identity(
            {
                "counterpartyName": enriched_name,
                "amount": amount_abs,
                "displayName": display_name,
                "zahlungspartnerId": None,
                "dismissed": False,
                "ended": False,
                "manual": True,
                "frequency": resolved_frequency,
                "anchorTransactionId": transaction_id,
                "direction": direction,
            }
        )

    def _income_subscriptions(
        self,
        transactions: list[dict[str, Any]],
        *,
        iban_to_zahlungspartner: dict[str, dict[str, Any]],
        all_zahlungspartner: list[dict[str, Any]],
        category_names: dict[int, str],
        top_category_name: Any,
    ) -> list[dict[str, Any]]:
        months = [str(t.get("date") or "")[:7] for t in transactions if t.get("date")]
        if not months:
            return []

        kategorie_by_id = {t["id"]: t.get("kategorie") for t in transactions}

        from finance_server.services.allocation_service import AllocationService

        sources = AllocationService().get_income_breakdown(max(months))["sources"]
        subs: list[dict[str, Any]] = []
        for source in sources:
            txs = source.get("transactions") or []
            if not txs:
                continue
            last = _to_date(txs[-1]["date"])
            first = _to_date(txs[0]["date"])
            if last is None:
                continue

            # Same enrichment as the expense path: IBAN lookup, then name fallback.
            iban = (source.get("applicant_iban") or "").strip()
            zahlungspartner = iban_to_zahlungspartner.get(iban) if iban else None
            if zahlungspartner is None:
                nl = (source["name"] or "").lower()
                best = None
                best_len = 0
                for k in all_zahlungspartner:
                    kn = (k.get("name") or "").lower()
                    if kn and kn in nl and len(kn) > best_len:
                        best = k
                        best_len = len(kn)
                zahlungspartner = best

            sub_name = source["name"]
            sub_logo = None
            sub_datenbank = ""
            sub_logo_background = "dark"
            sub_logo_padding = True
            sub_is_company = True
            sub_recipient_id = None
            if zahlungspartner:
                sub_logo = resolve_zahlungspartner_logo(
                    zahlungspartner["id"],
                    zahlungspartner["website"],
                    zahlungspartner["logo_url"],
                    zahlungspartner["local_logo_path"],
                )
                sub_datenbank = zahlungspartner["name"] or ""
                sub_logo_background = zahlungspartner["logo_background"]
                sub_logo_padding = zahlungspartner["logo_padding"]
                sub_is_company = zahlungspartner["is_company"]
                sub_recipient_id = zahlungspartner["id"]
                sub_name = zahlungspartner["name"] or sub_name

            category_counts: dict[int, int] = {}
            for t in txs:
                cat = kategorie_by_id.get(t["id"])
                if cat is not None:
                    category_counts[cat] = category_counts.get(cat, 0) + 1
            category_id = (
                max(category_counts, key=category_counts.get) if category_counts else None
            )

            next_month = last.month % 12 + 1
            next_year = last.year + (last.month // 12)
            next_day = min(last.day, calendar.monthrange(next_year, next_month)[1])
            next_date = date(next_year, next_month, next_day)

            subs.append(
                {
                    "name": sub_name,
                    "_counterpartyName": source["name"],
                    "recipientLogo": sub_logo,
                    "recipientName": source["name"],
                    "recipientId": sub_recipient_id,
                    "datenbankName": sub_datenbank,
                    "logoBackground": sub_logo_background,
                    "logoPadding": sub_logo_padding,
                    "isCompany": sub_is_company,
                    "categoryId": category_id,
                    "categoryName": (
                        category_names.get(category_id) if category_id is not None else None
                    ),
                    "categoryTopName": (
                        top_category_name(category_id) if category_id is not None else None
                    ),
                    "amount": float(source["amount"]),
                    "direction": "income",
                    "frequency": FREQUENCY_MONTHLY,
                    "frequencyLabel": FREQUENCY_LABELS[FREQUENCY_MONTHLY],
                    "firstDate": (first or last).isoformat(),
                    "lastDate": last.isoformat(),
                    "nextDate": next_date.isoformat(),
                    "transactionCount": len(txs),
                    "transactionIds": [t["id"] for t in txs],
                    "sequenztyp": "",
                    # ponytail: match the expense path's newest-first convention.
                    "transactions": [
                        {
                            "id": t["id"],
                            "amount": t["amount"],
                            "date": t["date"],
                            "purpose": source.get("purpose") or "",
                            "applicantName": source["name"],
                            "recipientName": "",
                            "note": None,
                        }
                        for t in reversed(txs)
                    ],
                }
            )
        return subs
