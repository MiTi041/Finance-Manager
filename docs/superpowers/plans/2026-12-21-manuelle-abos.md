# Manuelle Abos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eine einzelne Ausgaben-Transaktion als Abo markierbar machen; das Abo erscheint sofort in der Abo-Liste und künftige Buchungen werden auf Betrag/Rhythmus geprüft.

**Architecture:** `subscription_identities` bekommt `manual`, `frequency`, `anchor_transaction_id`. Der `SubscriptionService` speist aktive manuelle Identitäten nach der automatischen Erkennung in die Ergebnisliste ein, matcht Buchungen nach angereichertem Zahlungspartner + Betrag (±10 %), prüft die Zukunft (Betrag, Rhythmus, Überfälligkeit) und entdoppelt gegen automatische Abos. Frontend: Aktion in der Transaktionszeile + Status/Badges/Frequenz in der Abo-Liste.

**Tech Stack:** Python 3.11, FastAPI, SQLite, React + TypeScript + Vite (Radix UI, sonner, Tailwind).

**Spec:** `docs/superpowers/specs/2026-12-21-manuelle-abos-design.md`

## Global Constraints

- Keine neuen Abhängigkeiten.
- UI-Texte auf Deutsch; Python-Zeilen max. 100 Zeichen.
- Manuelle Abos nur für **Ausgaben** (`amount < 0`); Einnahmen → 400.
- Betragstoleranz ±10 % (`tolerance = 0.10`), Kulanz-Tage: `MONTHLY` 10, `SEMI_ANNUAL` 30, `ANNUAL` 60.
- Bestehende Tests müssen grün bleiben: `cd backend && python -m pytest tests/`.
- Frontend-Typprüfung: `cd frontend && npx tsc --noEmit`.
- Migration idempotent über `_ensure_table_columns`.
- API-Feldnamen in camelCase, DB-Spalten in snake_case.

## Review Focus

- Einnahme- oder Nullbetrag-Transaktion markieren → API lehnt mit 400 ab, es entsteht keine Identität.
- Zuvor ausgeblendete/beendete Identität erneut markieren → wird reaktiviert und behält `displayName`/`zahlungspartnerId`.
- Preisänderung >10 % → Buchung wird nicht eingesammelt, `AMOUNT_CHANGED` erscheint, Summen unverändert.
- `iban`/`from_date`/`to_date`/`days`-Filter ohne passende Buchung → Abo fehlt in der gefilterten Ansicht, Identität bleibt.
- Zwei manuelle Abos desselben Zahlungspartners mit überlappendem Betrag → keine Transaktion zählt doppelt.
- Anker gelöscht/ausgeschlossen → Abo matcht über Name+Betrag weiter bzw. verschwindet, wenn keine passende Buchung bleibt.

---

### Task 1: Schema + Identitäts-DB-Felder

**Files:**
- Modify: `backend/finance_server/core/schema.py` (`create_subscription_identities_table`, `migrate_subscription_identities`)
- Modify: `backend/finance_server/db/subscription_identities.py`
- Test: `backend/tests/test_manual_subscriptions.py` (neu)

**Interfaces:**
- Produces: `create_subscription_identity(payload)` akzeptiert `manual: bool`, `frequency: str | None`, `anchorTransactionId: int | None`; `update_subscription_identity(identity_id, payload)` akzeptiert `manual`, `frequency`, `anchorTransactionId`; serialisierte Identität enthält `manual: bool`, `frequency: str | None`, `anchorTransactionId: int | None`.
- Erlaubte Frequenzen: `{"MONTHLY", "SEMI_ANNUAL", "ANNUAL"}`; ungültig → `ValueError("Ungültige Frequenz.")`.

- [ ] **Step 1: Failing Tests schreiben**

In `backend/tests/test_manual_subscriptions.py`:

```python
from __future__ import annotations

import pytest

from finance_server.db.subscription_identities import (
    create_subscription_identity,
    get_subscription_identity,
    update_subscription_identity,
)


def _patch_identity_db(monkeypatch, test_db):
    monkeypatch.setattr(
        "finance_server.db.subscription_identities.get_connection", lambda: test_db
    )


def test_manual_identity_roundtrip(monkeypatch, test_db):
    _patch_identity_db(monkeypatch, test_db)
    created = create_subscription_identity(
        {
            "counterpartyName": "Gym",
            "amount": 25.0,
            "displayName": "Fitnessstudio",
            "manual": True,
            "frequency": "MONTHLY",
            "anchorTransactionId": 42,
        }
    )
    assert created["manual"] is True
    assert created["frequency"] == "MONTHLY"
    assert created["anchorTransactionId"] == 42
    assert created["displayName"] == "Fitnessstudio"

    updated = update_subscription_identity(created["id"], {"frequency": "ANNUAL"})
    assert updated["frequency"] == "ANNUAL"

    with pytest.raises(ValueError):
        update_subscription_identity(created["id"], {"frequency": "DAILY"})
    with pytest.raises(ValueError):
        create_subscription_identity(
            {"counterpartyName": "X", "amount": 1.0, "frequency": "DAILY"}
        )


def test_upsert_preserves_overrides_and_manual_flag(monkeypatch, test_db):
    _patch_identity_db(monkeypatch, test_db)
    created = create_subscription_identity(
        {
            "counterpartyName": "Gym",
            "amount": 25.0,
            "displayName": "Fitness",
            "manual": True,
            "frequency": "MONTHLY",
            "anchorTransactionId": 1,
        }
    )
    create_subscription_identity(
        {"counterpartyName": "Gym", "amount": 25.0, "dismissed": True}
    )
    row = get_subscription_identity(created["id"])
    assert row["dismissed"] is True
    assert row["manual"] is True
    assert row["frequency"] == "MONTHLY"
    assert row["anchorTransactionId"] == 1
    assert row["displayName"] == "Fitness"
```

- [ ] **Step 2: Tests laufen lassen (rot)**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -v`
Expected: FAIL (`KeyError: 'manual'` / Spalte fehlt).

- [ ] **Step 3: Implementieren**

`schema.py`:
- `create_subscription_identities_table`: nach `ended` einfügen:
  `manual INTEGER NOT NULL DEFAULT 0`, `frequency TEXT`, `anchor_transaction_id INTEGER`.
- `migrate_subscription_identities`: Dict erweitern um
  `"manual": "INTEGER NOT NULL DEFAULT 0"`, `"frequency": "TEXT"`, `"anchor_transaction_id": "INTEGER"`.

`db/subscription_identities.py`:
- `_IDENTITY_COLUMNS` um `manual, frequency, anchor_transaction_id` ergänzen.
- `_serialize_row` um `"manual": bool(row["manual"])`, `"frequency": row["frequency"]`, `"anchorTransactionId": row["anchor_transaction_id"]`.
- Konstante `ALLOWED_FREQUENCIES = {"MONTHLY", "SEMI_ANNUAL", "ANNUAL"}` und Helfer `_validate_frequency(value)`.
- `create_subscription_identity`: `display_name_param = (payload.get("displayName") or "").strip() or None`; `manual = bool(payload.get("manual", False))`; `frequency = payload.get("frequency")` (validieren, falls nicht None); `anchor = payload.get("anchorTransactionId")`. SQL:
  ```sql
  INSERT INTO subscription_identities
      (counterparty_name, amount, display_name, f_zahlungspartner_id,
       dismissed, ended, manual, frequency, anchor_transaction_id)
  VALUES (?, ?, COALESCE(?, ?), ?, ?, ?, ?, ?, ?)
  ON CONFLICT(counterparty_name, amount) DO UPDATE SET
      display_name = COALESCE(?, subscription_identities.display_name),
      f_zahlungspartner_id = COALESCE(excluded.f_zahlungspartner_id, subscription_identities.f_zahlungspartner_id),
      dismissed = excluded.dismissed,
      ended = excluded.ended,
      manual = CASE WHEN subscription_identities.manual = 1 OR excluded.manual = 1 THEN 1 ELSE 0 END,
      frequency = COALESCE(excluded.frequency, subscription_identities.frequency),
      anchor_transaction_id = COALESCE(excluded.anchor_transaction_id, subscription_identities.anchor_transaction_id),
      updated_at = CURRENT_TIMESTAMP
  ```
  Parameterreihenfolge: `(cp, amount, display_name_param, cp, zp_id, dismissed, ended, manual, frequency, anchor, display_name_param)`.
- `update_subscription_identity`: `frequency` (None erlaubt, sonst validieren), `manual`, `anchorTransactionId` als updatebare Felder ergänzen.

- [ ] **Step 4: Tests grün**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/core/schema.py backend/finance_server/db/subscription_identities.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: extend subscription identities for manual subscriptions"
```

---

### Task 2: `fetch_transaction_by_id`

**Files:**
- Modify: `backend/finance_server/db/transactions.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- Produces: `fetch_transaction_by_id(transaction_id: int) -> dict[str, Any] | None` — gleiche Query/Join wie `fetch_transactions`, inkl. `bank_deleted` und `refund_links`; `None` wenn unbekannt.

- [ ] **Step 1: Failing Test anhängen**

```python
from datetime import date, timedelta

from finance_server.db.transactions import fetch_transaction_by_id


def _insert_tx(conn, *, name: str, amount: float, days_ago: int = 0, tx_hash: str | None = None):
    d = (date.today() - timedelta(days=days_ago)).isoformat()
    cur = conn.execute(
        "INSERT INTO umsaetze (account_iban, amount, purpose, date, entry_date, "
        "applicant_name, recipient_name, transaction_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (
            "iban",
            amount,
            "SEPA Lastschrift",
            d,
            d,
            name,
            "Zahlempfaenger",
            tx_hash or f"{name}-{amount}-{d}-{days_ago}",
        ),
    )
    conn.commit()
    return cur.lastrowid


def test_fetch_transaction_by_id(monkeypatch, test_db):
    monkeypatch.setattr("finance_server.db.transactions.get_connection", lambda: test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    tx = fetch_transaction_by_id(tx_id)
    assert tx is not None
    assert tx["id"] == tx_id
    assert tx["amount"] == -25.0
    assert fetch_transaction_by_id(999_999) is None
```

- [ ] **Step 2: Test rot**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py::test_fetch_transaction_by_id -v`
Expected: FAIL (`ImportError`).

- [ ] **Step 3: Implementieren**

In `db/transactions.py`:

```python
def fetch_transaction_by_id(transaction_id: int) -> dict[str, Any] | None:
    with get_connection() as connection:
        row = connection.execute(
            "SELECT u.*, CASE WHEN ba.iban IS NULL THEN 1 ELSE 0 END as bank_deleted "
            "FROM umsaetze u "
            "LEFT JOIN (SELECT DISTINCT iban FROM bank_accounts) ba ON u.account_iban = ba.iban "
            "WHERE u.id = ?",
            (transaction_id,),
        ).fetchone()
        if row is None:
            return None
        links = _refund_links_map(connection).get(transaction_id)
    return row_to_dict(row, links)
```

- [ ] **Step 4: Test grün**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/db/transactions.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: add fetch_transaction_by_id helper"
```

---

### Task 3: Anreicherungs-Helfer + `create_manual_subscription`

**Files:**
- Modify: `backend/finance_server/services/subscription_service.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- Produces:
  - `_load_enrichment_data() -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]` (IBAN-Map, Zahlungspartner-Liste).
  - `_enrich_transaction(t, iban_to_zahlungspartner, all_zahlungspartner) -> tuple[str, dict[str, Any] | None]`.
  - `_amounts_close(a: float, b: float, tolerance: float = 0.10) -> bool` — beide > 0 und `abs(a - b) <= tolerance * max(a, b)`.
  - `SubscriptionService.create_manual_subscription(transaction_id: int, frequency: str | None = None, display_name: str | None = None) -> dict[str, Any] | None`.
    - `None`, wenn Transaktion fehlt.
    - `ValueError("Nur Ausgaben können als Abo markiert werden.")` bei `amount >= 0`.
    - `ValueError("Ungültige Frequenz.")` bei unbekannter Frequenz.
    - `ValueError("Zahlungspartner der Transaktion konnte nicht ermittelt werden.")` bei leerem Namen.
    - Frequenz-Standard `MONTHLY`.
    - Aktive manuelle Identität mit gleichem `counterpartyName` und (`_amounts_close(identity.amount, amount)` oder gleicher `anchorTransactionId`) wird aktualisiert statt neu angelegt; `dismissed`/`ended` werden auf `False` gesetzt, Overrides bleiben, sofern `display_name` nicht übergeben wurde.

- [ ] **Step 1: Failing Tests anhängen**

```python
from finance_server.services.subscription_service import SubscriptionService


def _patch_service(monkeypatch, test_db):
    monkeypatch.setattr("finance_server.services.subscription_service.get_connection", lambda: test_db)
    monkeypatch.setattr("finance_server.db.transactions.get_connection", lambda: test_db)
    monkeypatch.setattr("finance_server.db.subscription_identities.get_connection", lambda: test_db)
    monkeypatch.setattr("finance_server.services.allocation_service.get_connection", lambda: test_db)
    monkeypatch.setattr("finance_server.api.subscriptions.get_connection", lambda: test_db)


def test_create_manual_subscription_from_expense(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    identity = SubscriptionService().create_manual_subscription(tx_id)
    assert identity["manual"] is True
    assert identity["counterpartyName"] == "Gym"
    assert identity["amount"] == 25.0
    assert identity["frequency"] == "MONTHLY"
    assert identity["anchorTransactionId"] == tx_id


def test_create_manual_subscription_rejects_income(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    income = _insert_tx(test_db, name="Gehalt", amount=2500.0)
    zero = _insert_tx(test_db, name="Null", amount=0.0)
    with pytest.raises(ValueError):
        SubscriptionService().create_manual_subscription(income)
    with pytest.raises(ValueError):
        SubscriptionService().create_manual_subscription(zero)


def test_create_manual_subscription_rejects_invalid_frequency(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    with pytest.raises(ValueError):
        SubscriptionService().create_manual_subscription(tx_id, frequency="DAILY")


def test_create_manual_subscription_missing_transaction(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    assert SubscriptionService().create_manual_subscription(999_999) is None


def test_create_manual_subscription_reactivates_and_preserves(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    create_subscription_identity(
        {
            "counterpartyName": "Gym",
            "amount": 25.0,
            "displayName": "Fitness",
            "dismissed": True,
        }
    )
    identity = SubscriptionService().create_manual_subscription(tx_id, frequency="ANNUAL")
    assert identity["manual"] is True
    assert identity["dismissed"] is False
    assert identity["ended"] is False
    assert identity["frequency"] == "ANNUAL"
    assert identity["displayName"] == "Fitness"


def test_create_manual_subscription_reuses_close_manual_identity(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    first = _insert_tx(test_db, name="Gym", amount=-25.0, days_ago=30)
    second = _insert_tx(test_db, name="Gym", amount=-26.0)
    service = SubscriptionService()
    a = service.create_manual_subscription(first)
    b = service.create_manual_subscription(second, frequency="ANNUAL")
    assert b["id"] == a["id"]
    assert b["frequency"] == "ANNUAL"
    assert b["anchorTransactionId"] == second
```

- [ ] **Step 2: Tests rot**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k create_manual_subscription -v`
Expected: FAIL (`AttributeError: 'SubscriptionService' object has no attribute 'create_manual_subscription'`).

- [ ] **Step 3: Implementieren**

- `_load_enrichment_data()` aus den bestehenden Query-Blöcken in `get_subscriptions` extrahieren (IBAN→Zahlungspartner-Map + `all_zahlungspartner`-Liste) und dort aufrufen.
- `_enrich_transaction` aus dem bestehenden Loop extrahieren (Zeilen ~236–273): `raw_name = t.get("applicant_name") or t.get("recipient_name") or ""`; wenn leer → `("", None)`; sonst IBAN-Lookup, Namens-Fallback (längster Treffer), `_normalize_name`; Rückgabe `(enriched_name, zahlungspartner)`. Der Loop setzt weiterhin `_zahlungspartner`, `_enriched_name`, `_direction` und überspringt leere Namen.
- `_amounts_close` wie in den Interfaces.
- `create_manual_subscription` wie in den Interfaces. Für das Finden aktiver manueller Identitäten `list_subscription_identities` nutzen; für das Aktualisieren `update_subscription_identity` (Task 1), für das Anlegen `create_subscription_identity`.

- [ ] **Step 4: Tests grün**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/services/subscription_service.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: add manual subscription creation service"
```

---

### Task 4: Manuelle Abos in `get_subscriptions` einspeisen

**Files:**
- Modify: `backend/finance_server/services/subscription_service.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- Produces:
  - `_next_occurrence(last_date: date, typical_day: int, frequency: str) -> date` — aus der bestehenden `if frequency == ...`-Logik extrahiert; bestehende Aufrufer nutzen sie mit ihrem `typical_day`.
  - `MANUAL_GRACE_DAYS = {FREQUENCY_MONTHLY: 10, FREQUENCY_SEMI_ANNUAL: 30, FREQUENCY_ANNUAL: 60}`.
  - Ergebnisfelder zusätzlich: `manual: bool`, `anchorTransactionId: int | None`, `validationStatus: str | None`, `confirmed: bool`, `subscriptionIdentityId: int | None` (bei manuellen Abos gesetzt).
  - Statuswerte: `"OK" | "AMOUNT_CHANGED" | "IRREGULAR" | "OVERDUE"`; Priorität `OVERDUE` > `AMOUNT_CHANGED` > `IRREGULAR` > `OK`.

- [ ] **Step 1: Failing Tests anhängen**

```python
def test_manual_subscription_single_transaction_appears(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    service = SubscriptionService()
    service.create_manual_subscription(tx_id)
    subs = service.get_subscriptions()
    assert len(subs) == 1
    sub = subs[0]
    assert sub["manual"] is True
    assert sub["transactionCount"] == 1
    assert sub["transactionIds"] == [tx_id]
    assert sub["frequency"] == "MONTHLY"
    assert sub["validationStatus"] == "OK"
    assert sub["confirmed"] is False
    assert sub["subscriptionIdentityId"] is not None


def test_manual_subscription_collects_matching_future_charge(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    first = _insert_tx(test_db, name="Gym", amount=-25.0, days_ago=30)
    second = _insert_tx(test_db, name="Gym", amount=-26.0)
    service = SubscriptionService()
    service.create_manual_subscription(first)
    sub = service.get_subscriptions()[0]
    assert sub["transactionCount"] == 2
    assert sorted(sub["transactionIds"]) == sorted([first, second])


def test_manual_subscription_flags_amount_change_without_collecting(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    first = _insert_tx(test_db, name="Gym", amount=-25.0, days_ago=30)
    _insert_tx(test_db, name="Gym", amount=-50.0)
    service = SubscriptionService()
    service.create_manual_subscription(first)
    sub = service.get_subscriptions()[0]
    assert sub["transactionCount"] == 1
    assert sub["validationStatus"] == "AMOUNT_CHANGED"


def test_manual_subscription_overdue_stays_visible(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0, days_ago=60)
    service = SubscriptionService()
    service.create_manual_subscription(tx_id)
    subs = service.get_subscriptions()
    assert len(subs) == 1
    assert subs[0]["validationStatus"] == "OVERDUE"


def test_manual_subscription_respects_account_filter(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    service = SubscriptionService()
    service.create_manual_subscription(tx_id)
    assert service.get_subscriptions(iban="anderes-iban") == []
    assert len(service.get_subscriptions(iban="iban")) == 1


def test_manual_subscription_confirmed_after_three_matching(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    ids = [_insert_tx(test_db, name="Gym", amount=-25.0, days_ago=d) for d in (60, 30, 0)]
    service = SubscriptionService()
    service.create_manual_subscription(ids[2])
    sub = service.get_subscriptions()[0]
    assert sub["transactionCount"] == 3
    assert sub["confirmed"] is True
    assert sub["validationStatus"] == "OK"


def test_manual_subscription_dedupes_automatic_detection(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    ids = [_insert_tx(test_db, name="Spotify", amount=-9.99, days_ago=d) for d in (90, 60, 30, 0)]
    service = SubscriptionService()
    auto = [s for s in service.get_subscriptions() if not s.get("manual")]
    assert len(auto) == 1
    service.create_manual_subscription(ids[0])
    subs = service.get_subscriptions()
    assert len(subs) == 1
    assert subs[0]["manual"] is True
    assert subs[0]["transactionCount"] == 4


def test_manual_subscription_survives_anchor_deletion(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    anchor = _insert_tx(test_db, name="Gym", amount=-25.0, days_ago=30)
    other = _insert_tx(test_db, name="Gym", amount=-25.0)
    service = SubscriptionService()
    service.create_manual_subscription(anchor)
    test_db.execute("DELETE FROM umsaetze WHERE id = ?", (anchor,))
    test_db.commit()
    sub = service.get_subscriptions()[0]
    assert sub["transactionIds"] == [other]


def test_manual_subscription_omitted_when_only_anchor_excluded(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    anchor = _insert_tx(test_db, name="Gym", amount=-25.0)
    service = SubscriptionService()
    identity = service.create_manual_subscription(anchor)
    from finance_server.api.subscriptions import exclude_subscription_transaction

    exclude_subscription_transaction(anchor)
    assert service.get_subscriptions() == []
    assert get_subscription_identity(identity["id"]) is not None


def test_manual_subscriptions_do_not_double_count(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx = _insert_tx(test_db, name="Gym", amount=-25.0)
    create_subscription_identity(
        {"counterpartyName": "Gym", "amount": 25.0, "manual": True,
         "frequency": "MONTHLY", "anchorTransactionId": tx}
    )
    create_subscription_identity(
        {"counterpartyName": "Gym", "amount": 26.0, "manual": True,
         "frequency": "MONTHLY", "anchorTransactionId": tx}
    )
    subs = SubscriptionService().get_subscriptions()
    all_ids = [tid for sub in subs for tid in sub["transactionIds"]]
    assert all_ids.count(tx) == 1
```

Note: `exclude_subscription_transaction` uses `core.database.get_connection`; patch it in `_patch_service` gemeinsam mit `finance_server.api.subscriptions.get_connection` → `lambda: test_db` (also `monkeypatch.setattr("finance_server.api.subscriptions.get_connection", lambda: test_db)` ergänzen).

- [ ] **Step 2: Tests rot**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k manual_subscription -v`
Expected: FAIL (manuelle Abos tauchen nicht auf / Felder fehlen).

- [ ] **Step 3: Implementieren**

In `SubscriptionService.get_subscriptions`, nach Step 3b (Income-Abos), vor Step 4 (Refunds):

1. Aktive manuelle Identitäten laden:
   ```sql
   SELECT id, counterparty_name, amount, display_name, f_zahlungspartner_id,
          frequency, anchor_transaction_id
   FROM subscription_identities
   WHERE manual = 1 AND dismissed = 0 AND ended = 0
   ORDER BY id ASC
   ```
2. `claimed: set[int]` anlegen. Für jede Identität:
   - `candidates = [t for t in enriched_bookings if t["_direction"] == "expense" and t["_enriched_name"] == cp and t["id"] not in claimed]`.
   - Falls leer → weiter (kein Stub).
   - `overlapping_auto = [r for r in results if r["_counterpartyName"] == cp and r["direction"] == "expense" and (r.get("manual") is not True) and (_amounts_close(r["amount"], identity_amount) or set(r["transactionIds"]) & {t["id"] for t in candidates})]`.
   - `auto_tx_ids = {tid for r in overlapping_auto for tid in r["transactionIds"]}`; `results = [r for r in results if r not in overlapping_auto]`.
   - `matched = [t for t in candidates if t["id"] == anchor_id or t["id"] in auto_tx_ids or _amounts_close(abs(t["amount"]), identity_amount)]` (Dedupe per id).
   - Falls `matched` leer → weiter.
   - `latest_candidate = max(candidates, key=lambda t: _to_date(t.get("entry_date") or t.get("date")) or date.min)`.
   - Frequenz: `identity["frequency"]` oder aus `matched`-Daten via `_mean_interval` + `_classify_frequency` abgeleitet, sonst `FREQUENCY_MONTHLY` (nur erlaubte Werte).
   - Datumsbasis: `matched_dates` sortiert; `first_date`, `last_date`; `activity_date = _to_date(latest_candidate...)`; `next_date = _next_occurrence(activity_date, activity_date.day, freq)`.
   - Status:
     - `overdue = today > next_date + timedelta(days=MANUAL_GRACE_DAYS[freq])`
     - `amount_changed = abs(abs(latest_candidate["amount"]) - identity_amount) > 0.10 * identity_amount`
     - `intervals = _mean_interval(matched_dates)`; `confirmed = len(matched_dates) >= 3 and intervals is not None and _classify_frequency(*intervals) == freq`
     - `irregular = len(matched_dates) >= 3 and not confirmed`
     - Status = `"OVERDUE"` bei overdue, sonst `"AMOUNT_CHANGED"` bei amount_changed, sonst `"IRREGULAR"` bei irregular, sonst `"OK"`.
   - Ergebnisobjekt bauen wie beim Auto-Pfad:
     - `transactions` = `matched` sortiert nach Datum absteigend, Format wie Auto (`id, amount, date, purpose, applicantName, recipientName, note`).
     - `amount = abs(matched_sorted[0]["amount"])`, `transactionIds`, `transactionCount`, `firstDate`, `lastDate`, `nextDate`, `direction: "expense"`, `frequency`, `frequencyLabel`, `_counterpartyName: cp`.
     - Kategorie: Modalwert von `t.get("kategorie")` über `matched`, `categoryName`/`categoryTopName` wie Auto.
     - Zahlungspartner: zuerst per `f_zahlungspartner_id` aus `all_zahlungspartner` suchen, sonst `matched_sorted[0].get("_zahlungspartner")`. Name: `zp["name"]` falls vorhanden, sonst `display_name`, sonst `cp`; Logo/Auflösung wie im Auto-Pfad (`resolve_zahlungspartner_logo`), `datenbankName = zp["name"]` oder `""`, `recipientId = zp["id"]`, Hintergrund/Padding/`isCompany` aus `zp` oder Defaults (`"dark"`, `True`, `True`).
     - `manual: True`, `anchorTransactionId`, `validationStatus`, `confirmed`, `subscriptionIdentityId: identity["id"]`, `sequenztyp: ""`.
   - `claimed.update(sub["transactionIds"])`; Ergebnis an `results` anhängen.
3. Step 5: `_is_active`-Filter umgehen: `if r.get("manual") or include_inactive or _is_active(r)`. `active` setzen als `key not in dismissed_keys and key not in ended_keys and (r.get("manual") or _is_active(r))`.
4. Auto-Ergebnisse, die nicht manuell sind, bekommen `manual: False`, `anchorTransactionId: None`, `validationStatus: None`, `confirmed: False` (vor dem Return, z. B. in der finalen `for r in selected`-Schleife).

Hinweise:
- `_next_occurrence` aus der bestehenden Datumsberechnung extrahieren und im Auto-Pfad weiterverwenden (Verhalten unverändert).
- Refund-Berechnung (Step 4) läuft für manuelle Ergebnisse automatisch mit.

- [ ] **Step 4: Tests grün + bestehende Suite**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py tests/test_subscription_service.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/services/subscription_service.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: surface manual subscriptions with validation and dedupe"
```

---

### Task 5: API-Endpunkt `POST /db/subscriptions/manual`

**Files:**
- Modify: `backend/finance_server/api/subscriptions.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- Produces: `POST /api/db/subscriptions/manual` mit Body `{ transactionId: int, frequency?: "MONTHLY"|"SEMI_ANNUAL"|"ANNUAL", displayName?: string|null }` → Identität (wie `GET /db/subscriptions/identities`).
  - 400 bei fehlender/ungültiger `transactionId`, ungültiger Frequenz, Einnahme.
  - 404 bei unbekannter Transaktion.

- [ ] **Step 1: Failing Tests anhängen**

```python
from fastapi import HTTPException

from finance_server.api.subscription_identities import (
    delete_identity as delete_identity_endpoint,
    patch_identity,
)
from finance_server.api.subscriptions import create_manual_subscription
from finance_server.services.subscription_identity_service import SubscriptionIdentityService


def test_api_create_manual_subscription(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    result = create_manual_subscription(
        {"transactionId": tx_id, "frequency": "ANNUAL", "displayName": "Studio"},
        service=SubscriptionService(),
    )
    assert result["manual"] is True
    assert result["frequency"] == "ANNUAL"
    assert result["displayName"] == "Studio"


def test_api_create_manual_subscription_errors(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    income = _insert_tx(test_db, name="Gehalt", amount=100.0)
    expense = _insert_tx(test_db, name="Gym", amount=-25.0)
    with pytest.raises(HTTPException) as err:
        create_manual_subscription({"transactionId": income}, service=SubscriptionService())
    assert err.value.status_code == 400
    with pytest.raises(HTTPException) as err:
        create_manual_subscription({"transactionId": 999_999}, service=SubscriptionService())
    assert err.value.status_code == 404
    with pytest.raises(HTTPException) as err:
        create_manual_subscription(
            {"transactionId": expense, "frequency": "DAILY"}, service=SubscriptionService()
        )
    assert err.value.status_code == 400


def test_api_patch_frequency(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    created = SubscriptionService().create_manual_subscription(tx_id)
    updated = patch_identity(
        created["id"], {"frequency": "SEMI_ANNUAL"}, service=SubscriptionIdentityService()
    )
    assert updated["frequency"] == "SEMI_ANNUAL"


def test_api_delete_manual_mark(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    created = SubscriptionService().create_manual_subscription(tx_id)
    deleted = delete_identity_endpoint(created["id"], service=SubscriptionIdentityService())
    assert deleted == {"deleted": True}
    assert get_subscription_identity(created["id"]) is None
    assert SubscriptionService().get_subscriptions() == []
```

- [ ] **Step 2: Test rot**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k api_ -v`
Expected: FAIL (`ImportError`).

- [ ] **Step 3: Implementieren**

In `api/subscriptions.py` `Body` und `HTTPException` importieren und ergänzen:

```python
@router.post("/db/subscriptions/manual")
def create_manual_subscription(
    payload: dict[str, Any] = Body(...),
    service: SubscriptionService = Depends(get_subscription_service),
) -> dict[str, Any]:
    transaction_id = payload.get("transactionId")
    if not isinstance(transaction_id, int) or isinstance(transaction_id, bool) or transaction_id < 1:
        raise HTTPException(status_code=400, detail="transactionId ist erforderlich.")
    try:
        record = service.create_manual_subscription(
            transaction_id,
            frequency=payload.get("frequency"),
            display_name=payload.get("displayName"),
        )
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err
    if record is None:
        raise HTTPException(status_code=404, detail="Transaktion nicht gefunden")
    return record
```

- [ ] **Step 4: Tests grün**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k api -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/api/subscriptions.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: add manual subscription API endpoint"
```

---

### Task 6: Frontend-Typen, API-Client, Status-Helfer

**Files:**
- Modify: `frontend/src/pages/subscriptions/hooks/use-subscriptions.ts`
- Create: `frontend/src/lib/subscription-status.ts`

**Interfaces:**
- Produces:
  - `SubscriptionValidationStatus = "OK" | "AMOUNT_CHANGED" | "IRREGULAR" | "OVERDUE"`.
  - `Subscription` zusätzlich: `manual?: boolean`, `anchorTransactionId?: number | null`, `validationStatus?: SubscriptionValidationStatus | null`, `confirmed?: boolean`.
  - `SubscriptionIdentity` zusätzlich: `manual: boolean`, `frequency: SubscriptionFrequency | null`, `anchorTransactionId: number | null`.
  - `createManualSubscription(payload: { transactionId: number; frequency?: SubscriptionFrequency; displayName?: string | null }): Promise<SubscriptionIdentity>`.
  - `updateSubscriptionIdentity` akzeptiert zusätzlich `frequency?: SubscriptionFrequency | null`.
  - `subscriptionStatusLabel(status?: SubscriptionValidationStatus | null): string | null` → `"Überfällig"` / `"Betrag weicht ab"` / `"Rhythmus weicht ab"` / `null`.

- [ ] **Step 1: Implementieren**

`use-subscriptions.ts`:
- Typen/Felder wie oben.
- neue Funktion:
  ```ts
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
  ```
- `updateSubscriptionIdentity`-Payload-Typ um `frequency?: SubscriptionFrequency | null` erweitern.

`lib/subscription-status.ts`: `subscriptionStatusLabel` mit `switch`.

- [ ] **Step 2: Typprüfung**

Run: `cd frontend && npx tsc --noEmit`
Expected: PASS (keine Fehler).

- [ ] **Step 3: Commit**

```bash
git add frontend/src/pages/subscriptions/hooks/use-subscriptions.ts frontend/src/lib/subscription-status.ts
git commit -m "feat: add manual subscription frontend types and helpers"
```

---

### Task 7: Transaktionsseite — Als Abo markieren / Markierung entfernen

**Files:**
- Create: `frontend/src/pages/transactions/components/mark-subscription-dialog.tsx`
- Modify: `frontend/src/pages/transactions/transactions-page.tsx`
- Modify: `frontend/src/pages/transactions/components/transaction-row.tsx`
- Modify: `frontend/src/pages/transactions/components/collapsed-row.tsx`

**Interfaces:**
- Produces:
  - `MarkSubscriptionDialog` mit Props `{ open: boolean; onOpenChange: (open: boolean) => void; transaction: Transaction | null; onSubmit: (frequency: SubscriptionFrequency, displayName: string) => Promise<void> }`.
  - `TransactionRow` neue Props: `isManualSubscription: boolean`, `manualSubscriptionIdentityId: number | null`, `onMarkAsSubscription: (transaction: Transaction) => void`, `onRemoveSubscriptionMark: (identityId: number) => Promise<void>`.
  - `CollapsedRow` neue Prop `isManualSubscription: boolean`.

- [ ] **Step 1: Dialog bauen**

`mark-subscription-dialog.tsx`: Radix-`Dialog`-Komponenten, `Select` (Frequenzen `MONTHLY`/`SEMI_ANNUAL`/`ANNUAL`, Labels „Monatlich“/„Halbjährlich“/„Jährlich“, Default `MONTHLY`), optionales `Input` für Anzeigename (Default: `transaction?.zahlungspartner.name ?? ""`), Beschreibung mit Name + Betrag (`formatAmount(transaction.betrag.wert, transaction.betrag.waehrung)`). Beim Öffnen State zurücksetzen; Speichern-Button disabled während `saving`; `onSubmit` awaiten und Dialog schließen.

- [ ] **Step 2: Transaktionsseite verdrahten**

In `transactions-page.tsx`:
- Import `createManualSubscription`, `deleteSubscriptionIdentity`, `type SubscriptionFrequency` aus `use-subscriptions`; `toast` aus `sonner` (falls noch nicht importiert).
- Den bestehenden `/db/subscriptions?days=36500`-Effekt in `const loadSubscriptionData = useCallback(async () => { ... }, [])` extrahieren und in `useEffect(() => { void loadSubscriptionData(); }, [loadSubscriptionData])` aufrufen.
- Innerhalb der Zuordnung zusätzlich:
  - `const manualIds = new Set<number>();`
  - `const manualIdentityByTx = new Map<number, number>();`
  - Für Sub mit `sub.manual === true`: alle `sub.transactionIds` in `manualIds` und (wenn `sub.subscriptionIdentityId != null`) in `manualIdentityByTx` mit der Identitäts-ID eintragen.
  - States `manualSubscriptionIds` / `manualIdentityByTransaction` setzen.
- States `const [markSubscriptionTx, setMarkSubscriptionTx] = useState<Transaction | null>(null);`.
- Handler:
  ```ts
  const handleMarkSubscription = useCallback(
    async (frequency: SubscriptionFrequency, displayName: string) => {
      if (!markSubscriptionTx) return;
      await createManualSubscription({
        transactionId: markSubscriptionTx.id,
        frequency,
        displayName: displayName.trim() || null,
      });
      await loadSubscriptionData();
      setMarkSubscriptionTx(null);
      toast.success("Als Abo markiert");
    },
    [markSubscriptionTx, loadSubscriptionData],
  );

  const handleRemoveSubscriptionMark = useCallback(
    async (identityId: number) => {
      await deleteSubscriptionIdentity(identityId);
      await loadSubscriptionData();
      toast.success("Abo-Markierung entfernt");
    },
    [loadSubscriptionData],
  );
  ```
  Fehler mit `try/catch` + `toast.error` abfangen (Meldung aus `err instanceof Error ? err.message : ...`).
- An `TransactionRow` übergeben: `isManualSubscription={manualSubscriptionIds.has(transaction.id)}`, `manualSubscriptionIdentityId={manualIdentityByTransaction.get(transaction.id) ?? null}`, `onMarkAsSubscription={() => setMarkSubscriptionTx(transaction)}`, `onRemoveSubscriptionMark={handleRemoveSubscriptionMark}`, `isManualSubscription` auch an `CollapsedRow` durchreichen.
- `MarkSubscriptionDialog` am Seitenende rendern (`open={markSubscriptionTx !== null}`, `onOpenChange={(open) => { if (!open) setMarkSubscriptionTx(null); }}`).

- [ ] **Step 3: Zeilen-UI**

`transaction-row.tsx`:
- Props entgegennehmen und an `CollapsedRow` weitergeben.
- Im Aktions-Footer (Zeile ~285, neben „Bearbeiten“/„Löschen“):
  - Wenn `!isSubscriptionTransaction && transaction.betrag.wert < 0`:
    `<Button type="button" variant="ghost" size="sm" onClick={() => onMarkAsSubscription(transaction)}><Repeat className="size-3.5" /> Als Abo markieren</Button>`
  - Wenn `manualSubscriptionIdentityId !== null`:
    `<Button type="button" variant="ghost" size="sm" onClick={() => void onRemoveSubscriptionMark(manualSubscriptionIdentityId)}><Repeat className="size-3.5" /> Abo-Markierung entfernen</Button>`
  - `Repeat` aus `lucide-react` importieren.

`collapsed-row.tsx`:
- Prop `isManualSubscription: boolean` ergänzen; im Abonnement-Bereich (bei `isSubscriptionTransaction`) zusätzlich einen kleinen Chip `Manuell` rendern, wenn `isManualSubscription`.

- [ ] **Step 4: Typprüfung**

Run: `cd frontend && npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/pages/transactions/
git commit -m "feat: mark transactions as manual subscriptions in UI"
```

---

### Task 8: Abo-Seite — Badges, Status, Frequenz, Entfernen

**Files:**
- Modify: `frontend/src/pages/subscriptions/components/subscription-row.tsx`
- Modify: `frontend/src/pages/subscriptions/subscriptions-page.tsx`

**Interfaces:**
- Consumes: `subscriptionStatusLabel`, `createManualSubscription`-Typen, `SubscriptionValidationStatus`.
- Produces: `SubscriptionRow` Props zusätzlich `onUpdateFrequency?: (identityId: number, frequency: SubscriptionFrequency) => Promise<void>`, `onRemoveManualMark?: (identityId: number) => Promise<void>`.

- [ ] **Step 1: SubscriptionRow erweitern**

- Imports: `SubscriptionFrequency` aus `use-subscriptions`, `subscriptionStatusLabel` aus `@/lib/subscription-status`, `Select`-Komponenten aus `@/components/ui/select`, `TriangleAlert` aus `lucide-react`.
- Props ergänzen und destrukturieren.
- Titelzeile: direkt nach dem Frequenz-`Badge` (wenn `subscription.manual && !isHidden`):
  ```tsx
  <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px] leading-4">
    {subscription.confirmed ? "Bestätigt" : "Manuell"}
  </Badge>
  ```
- Statuszeile: wenn `!isHidden && subscription.manual && subscription.validationStatus && subscription.validationStatus !== "OK"`:
  ```tsx
  <Tooltip>
    <TooltipTrigger asChild>
      <span className={cn(chip, "bg-amber-500/10 text-amber-600 dark:text-amber-400")}>
        <TriangleAlert className="size-3" />
        {subscriptionStatusLabel(subscription.validationStatus)}
      </span>
    </TooltipTrigger>
    <TooltipContent side="top">
      {subscription.validationStatus === "OVERDUE"
        ? "Die nächste erwartete Buchung ist ausgeblieben."
        : subscription.validationStatus === "AMOUNT_CHANGED"
          ? "Die jüngste Buchung weicht betragsmäßig vom Abo ab."
          : "Der Rhythmus der Buchungen passt nicht zur gewählten Frequenz."}
    </TooltipContent>
  </Tooltip>
  ```
  (`TriangleAlert` aus `lucide-react` importieren, falls nicht vorhanden.)
- Aufgeklappte Aktionsleiste (bei `!isHidden && isExpanded`):
  - Für `subscription.manual && subscription.subscriptionIdentityId != null`:
    - `Select` mit den drei Frequenzen; Wert = `subscription.frequency`; `onValueChange={(v) => void onUpdateFrequency?.(subscription.subscriptionIdentityId!, v as SubscriptionFrequency)}`.
    - Button „Markierung entfernen“ (Trash/Repeat-Icon) → `await onRemoveManualMark?.(subscription.subscriptionIdentityId)`.
  - Disabled bei `saving`.

- [ ] **Step 2: SubscriptionsPage verdrahten**

- Imports `updateSubscriptionIdentity`, `deleteSubscriptionIdentity`, `type SubscriptionFrequency` aus `use-subscriptions`.
- Handler:
  ```ts
  const handleUpdateFrequency = useCallback(
    async (identityId: number, frequency: SubscriptionFrequency) => {
      try {
        await updateSubscriptionIdentity(identityId, { frequency });
        await reload();
        refreshChart();
        toast.success("Frequenz aktualisiert");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Frequenz konnte nicht geändert werden");
      }
    },
    [reload, refreshChart],
  );

  const handleRemoveManualMark = useCallback(
    async (identityId: number) => {
      try {
        await deleteSubscriptionIdentity(identityId);
        await reload();
        refreshChart();
        toast.success("Abo-Markierung entfernt");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Markierung konnte nicht entfernt werden");
      }
    },
    [reload, refreshChart],
  );
  ```
- An `SubscriptionRow` übergeben: `onUpdateFrequency={handleUpdateFrequency}`, `onRemoveManualMark={handleRemoveManualMark}`.

- [ ] **Step 3: Typprüfung + Build**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/pages/subscriptions/
git commit -m "feat: show manual subscription status and controls"
```

---

### Task 9: Gesamtverifikation

- [ ] **Step 1: Backend-Suite**

Run: `cd backend && python -m pytest tests/ -q`
Expected: alle Tests grün.

- [ ] **Step 2: Frontend**

Run: `cd frontend && npx tsc --noEmit && npm run build`
Expected: PASS.

- [ ] **Step 3: Manueller Smoke-Test (notieren, falls App nicht startbar)**

- Transaktionsseite: Ausgabe aufklappen → „Als Abo markieren“ → Frequenz monatlich → Abo erscheint unter `/subscriptions` mit Badge „Manuell“.
- Zweite passende Buchung anlegen/syncen → taucht im Abo auf; drei passende monatliche Buchungen → „Bestätigt“.
- Frequenz im Abo ändern und Markierung entfernen → Abo verschwindet (Identität gelöscht).

- [ ] **Step 4: Commit eventueller Fixes**

```bash
git add -A
git commit -m "fix: finalize manual subscriptions"
```
