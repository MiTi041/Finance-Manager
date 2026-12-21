# Manuelle Einnahmen-Abos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Einzelne Einnahmen-Transaktionen (z. B. Gehalt) lassen sich als Abo markieren und erscheinen mit denselben Prüfungen (Betrag, Rhythmus, Überfälligkeit) wie Ausgaben in der Abo-Übersicht.

**Architecture:** `subscription_identities` bekommt eine Spalte `direction` (`expense`/`income`). `create_manual_subscription` leitet die Richtung aus dem Vorzeichen ab und akzeptiert auch Einnahmen (0 bleibt 400). Die manuelle Einspeisung in `get_subscriptions` filtert Kandidaten und Dedupe nach derselben Richtung. Frontend gibt den Markieren-Button für alle Buchungen mit Betrag ≠ 0 frei.

**Tech Stack:** Python 3.11, FastAPI, SQLite, React + TypeScript + Vite.

**Spec:** `docs/superpowers/specs/2026-12-21-manuelle-einnahmen-abos-design.md` (ergänzt `docs/superpowers/specs/2026-12-21-manuelle-abos-design.md`)

## Global Constraints

- Keine neuen Abhängigkeiten.
- UI-Texte auf Deutsch; Python-Zeilen max. 100 Zeichen.
- Manuelle Abos nur für Buchungen mit Betrag ≠ 0; `amount == 0` → 400 mit „Buchungen ohne Betrag können nicht als Abo markiert werden.".
- Richtung: `"income" if amount > 0 else "expense"`; `amount` der Identität bleibt `abs(amount)`.
- Betragstoleranz ±10 %, Kulanz-Tage: `MONTHLY` 10, `SEMI_ANNUAL` 30, `ANNUAL` 60.
- Status-Priorität: `OVERDUE` > `AMOUNT_CHANGED` > `IRREGULAR` > `OK`.
- Bestehende Tests müssen grün bleiben: `cd backend && python -m pytest tests/`.
- Migration idempotent über `_ensure_table_columns`.
- API-Feldnamen in camelCase, DB-Spalten in snake_case.
- Unverwandte uncommittete Allocation-Änderungen im Arbeitsbaum nicht anfassen.

## Review Focus

- Einnahme markieren → Button sichtbar, API akzeptiert, Abo erscheint mit `direction: "income"`, Betrag positiv in „Monatliche Einnahmen".
- Betrag 0 markieren → 400, keine Identität.
- Gleichnamige Ausgabe mit gleichem Betrag → wird von einem manuellen Einnahmen-Abo weder beansprucht noch entfernt.
- Automatisch erkanntes Einnahmen-Abo + manuelle Markierung derselben Buchungen → genau ein Abo, `manual: true`.
- Bestehende manuelle Ausgaben-Identitäten (Altbestand ohne `direction`) → weiter als `expense` behandelt.
- Künftige Gehaltsbuchung mit >10 % Abweichung → nicht eingesammelt, Status `AMOUNT_CHANGED`.

---

### Task 1: Schema-Spalte `direction` + Identitäts-DB

**Files:**
- Modify: `backend/finance_server/core/schema.py` (`create_subscription_identities_table`, `migrate_subscription_identities`)
- Modify: `backend/finance_server/db/subscription_identities.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- `create_subscription_identity(payload)` / `update_subscription_identity(id, payload)` akzeptieren `direction: "expense" | "income" | None`; ungültig → `ValueError("Ungültige Richtung.")`.
- Serialisierte Identität enthält `direction: "expense" | "income" | None`.

- [ ] **Step 1: Failing Tests anhängen**

In `backend/tests/test_manual_subscriptions.py`:

```python
def test_manual_identity_direction_roundtrip(monkeypatch, test_db):
    _patch_identity_db(monkeypatch, test_db)
    created = create_subscription_identity(
        {
            "counterpartyName": "Arbeitgeber",
            "amount": 2500.0,
            "manual": True,
            "frequency": "MONTHLY",
            "anchorTransactionId": 7,
            "direction": "income",
        }
    )
    assert created["direction"] == "income"

    updated = update_subscription_identity(created["id"], {"direction": "expense"})
    assert updated["direction"] == "expense"

    with pytest.raises(ValueError):
        update_subscription_identity(created["id"], {"direction": "both"})
    with pytest.raises(ValueError):
        create_subscription_identity(
            {"counterpartyName": "X", "amount": 1.0, "direction": "both"}
        )


def test_upsert_preserves_direction_when_omitted(monkeypatch, test_db):
    _patch_identity_db(monkeypatch, test_db)
    created = create_subscription_identity(
        {
            "counterpartyName": "Arbeitgeber",
            "amount": 2500.0,
            "manual": True,
            "direction": "income",
        }
    )
    create_subscription_identity(
        {"counterpartyName": "Arbeitgeber", "amount": 2500.0, "dismissed": True}
    )
    row = get_subscription_identity(created["id"])
    assert row["direction"] == "income"
    assert row["dismissed"] is True
```

- [ ] **Step 2: Tests rot laufen lassen**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k "direction" -v`
Expected: FAIL (`KeyError: 'direction'` / Spalte fehlt).

- [ ] **Step 3: Implementieren**

`core/schema.py`:
- In `create_subscription_identities_table` nach `anchor_transaction_id`:
  `direction TEXT`.
- In `migrate_subscription_identities`: Dict um `"direction": "TEXT"` ergänzen; danach:
  ```python
  connection.execute(
      "UPDATE subscription_identities SET direction = 'expense' "
      "WHERE manual = 1 AND direction IS NULL"
  )
  ```

`db/subscription_identities.py`:
- `_IDENTITY_COLUMNS` um `direction` erweitern.
- `_serialize_row` um `"direction": row["direction"]`.
- `ALLOWED_DIRECTIONS = {"expense", "income"}` und:
  ```python
  def _validate_direction(value: Any) -> str | None:
      if value is None:
          return None
      if not isinstance(value, str) or value not in ALLOWED_DIRECTIONS:
          raise ValueError("Ungültige Richtung.")
      return value
  ```
- `create_subscription_identity`: `direction = _validate_direction(payload.get("direction"))`; INSERT-Spalten und VALUES um `direction` erweitern; `ON CONFLICT ... direction = COALESCE(excluded.direction, subscription_identities.direction)`.
- `update_subscription_identity`: wenn `"direction"` im Payload, validieren und `direction = ?` setzen.

- [ ] **Step 4: Tests grün**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py tests/test_subscription_service.py -q`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/core/schema.py backend/finance_server/db/subscription_identities.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: add direction to subscription identities"
```

---

### Task 2: Manuelle Einnahmen anlegen (Service + API-Tests)

**Files:**
- Modify: `backend/finance_server/services/subscription_service.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- `SubscriptionService.create_manual_subscription(transaction_id, frequency=None, display_name=None)` akzeptiert `amount > 0` und `amount < 0`; `amount == 0` → `ValueError("Buchungen ohne Betrag können nicht als Abo markiert werden.")`.
- Identität enthält `direction` passend zum Vorzeichen; bestehende aktive manuelle Identität wird nur bei gleicher Richtung (NULL zählt als `"expense"`) wiederverwendet.

- [ ] **Step 1: Tests anpassen/ergänzen**

In `backend/tests/test_manual_subscriptions.py` `test_create_manual_subscription_rejects_income` durch Folgendes ersetzen:

```python
def test_create_manual_subscription_allows_income(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gehalt", amount=2500.0)
    identity = SubscriptionService().create_manual_subscription(tx_id)
    assert identity["manual"] is True
    assert identity["direction"] == "income"
    assert identity["amount"] == 2500.0
    assert identity["frequency"] == "MONTHLY"
    assert identity["anchorTransactionId"] == tx_id


def test_create_manual_subscription_rejects_zero_amount(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    zero = _insert_tx(test_db, name="Null", amount=0.0)
    with pytest.raises(ValueError):
        SubscriptionService().create_manual_subscription(zero)
```

In `test_create_manual_subscription_from_expense` zusätzlich `assert identity["direction"] == "expense"` ergänzen.

In `test_api_create_manual_subscription_errors`: `income = _insert_tx(..., amount=100.0)` durch `zero = _insert_tx(..., amount=0.0)` ersetzen und den 400-Aufruf auf `zero` umstellen. In `test_api_create_manual_subscription` optional prüfen, dass eine Einnahme angelegt wird:

```python
def test_api_create_manual_subscription_accepts_income(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gehalt", amount=2500.0)
    result = create_manual_subscription(
        {"transactionId": tx_id, "frequency": "MONTHLY"}, service=SubscriptionService()
    )
    assert result["direction"] == "income"
    assert result["amount"] == 2500.0
```

- [ ] **Step 2: Tests rot**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k "create_manual_subscription or api_create" -v`
Expected: FAIL (Einnahme wird abgelehnt / `direction` fehlt).

- [ ] **Step 3: Implementieren**

In `SubscriptionService.create_manual_subscription`:
- Statt `if amount >= 0:`:
  ```python
  if amount == 0:
      raise ValueError("Buchungen ohne Betrag können nicht als Abo markiert werden.")
  direction = "income" if amount > 0 else "expense"
  ```
- Bei der Suche nach `existing`: zusätzlich
  `and (identity.get("direction") or "expense") == direction`.
- `update_payload` und Create-Payload um `"direction": direction` ergänzen.

- [ ] **Step 4: Tests grün**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py tests/test_subscription_service.py -q`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/services/subscription_service.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: allow manual subscriptions for income transactions"
```

---

### Task 3: Manuelle Einnahmen-Abos in `get_subscriptions`

**Files:**
- Modify: `backend/finance_server/services/subscription_service.py`
- Test: `backend/tests/test_manual_subscriptions.py`

**Interfaces:**
- Manuelles Abo-Ergebnis hat `direction` = Richtung der Identität; Kandidaten werden nach `_direction` gefiltert.
- Auto-Dedupe prüft dieselbe Richtung; Überlappung bei gleichem Namen + betragsnah **oder** gemeinsamen Transaktions-IDs.

- [ ] **Step 1: Failing Tests anhängen**

```python
def test_manual_income_subscription_appears(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Arbeitgeber", amount=2500.0)
    service = SubscriptionService()
    service.create_manual_subscription(tx_id)
    subs = service.get_subscriptions()
    assert len(subs) == 1
    sub = subs[0]
    assert sub["manual"] is True
    assert sub["direction"] == "income"
    assert sub["amount"] == 2500.0
    assert sub["transactionIds"] == [tx_id]
    assert sub["validationStatus"] == "OK"


def test_manual_income_subscription_collects_and_ignores_expenses(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    first = _insert_tx(test_db, name="Arbeitgeber", amount=2500.0, days_ago=30)
    second = _insert_tx(test_db, name="Arbeitgeber", amount=2500.0)
    _insert_tx(test_db, name="Arbeitgeber", amount=-2500.0)
    service = SubscriptionService()
    service.create_manual_subscription(first)
    sub = next(s for s in service.get_subscriptions() if s.get("manual"))
    assert sub["direction"] == "income"
    assert sorted(sub["transactionIds"]) == sorted([first, second])


def test_manual_income_subscription_flags_amount_change(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    first = _insert_tx(test_db, name="Arbeitgeber", amount=2500.0, days_ago=30)
    _insert_tx(test_db, name="Arbeitgeber", amount=3000.0)
    service = SubscriptionService()
    service.create_manual_subscription(first)
    sub = service.get_subscriptions()[0]
    assert sub["transactionCount"] == 1
    assert sub["validationStatus"] == "AMOUNT_CHANGED"


def test_manual_income_subscription_dedupes_automatic(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    ids = [
        _insert_tx(test_db, name="Arbeitgeber", amount=2500.0, days_ago=d)
        for d in (90, 60, 30, 0)
    ]
    service = SubscriptionService()
    auto = [s for s in service.get_subscriptions() if s["direction"] == "income"]
    assert len(auto) == 1
    service.create_manual_subscription(ids[0])
    subs = [s for s in service.get_subscriptions() if s["direction"] == "income"]
    assert len(subs) == 1
    assert subs[0]["manual"] is True
    assert subs[0]["transactionCount"] == 4
```

- [ ] **Step 2: Tests rot**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py -k "manual_income" -v`
Expected: FAIL (Einnahme wird nicht eingespeist / falsche Richtung).

- [ ] **Step 3: Implementieren**

Im manuellen Block von `get_subscriptions`:
- SQL-Query um `direction` erweitern; `direction` aus `identity["direction"]` lesen, falls nicht `"income"`/`"expense"` → `"expense"`.
- `candidates`-Filter: `t["_direction"] == direction`.
- `overlapping_auto`:
  ```python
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
  ```
- Im Ergebnis `"direction": direction` statt `"expense"`.

- [ ] **Step 4: Tests grün + bestehende Suite**

Run: `cd backend && python -m pytest tests/test_manual_subscriptions.py tests/test_subscription_service.py -q`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/finance_server/services/subscription_service.py backend/tests/test_manual_subscriptions.py
git commit -m "feat: surface manual income subscriptions with direction-aware matching"
```

---

### Task 4: Frontend — Markieren-Button auch bei Einnahmen

**Files:**
- Modify: `frontend/src/pages/transactions/components/transaction-row.tsx`
- Modify: `frontend/src/pages/subscriptions/hooks/use-subscriptions.ts`

**Interfaces:**
- `TransactionRow` zeigt „Als Abo markieren" für `!isSubscriptionTransaction && transaction.betrag.wert !== 0`.
- `SubscriptionIdentity` zusätzlich `direction?: "income" | "expense" | null`.

- [ ] **Step 1: Implementieren**

`transaction-row.tsx`: Bedingung von
`!isSubscriptionTransaction && transaction.betrag.wert < 0`
auf
`!isSubscriptionTransaction && transaction.betrag.wert !== 0`
ändern.

`use-subscriptions.ts`: im Interface `SubscriptionIdentity` ergänzen:
```ts
direction?: "income" | "expense" | null;
```

- [ ] **Step 2: Typprüfung + Build**

Run:
```bash
cd frontend && npx tsc --noEmit
cd frontend && npm run build
```
Expected: `tsc` meldet nur die bekannten vorbestehenden Fehler in unberührten Dateien (`hashtag-input.tsx`, `csv-import-dialog.tsx`); `vite build` erfolgreich.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/pages/transactions/components/transaction-row.tsx frontend/src/pages/subscriptions/hooks/use-subscriptions.ts
git commit -m "feat: show mark-as-subscription action for income transactions"
```

---

### Task 5: Gesamtverifikation

- [ ] **Step 1: Backend-Suite**

Run: `cd backend && python -m pytest tests/ -q`
Expected: alle Tests grün.

- [ ] **Step 2: Frontend**

Run: `cd frontend && npm run build`
Expected: erfolgreich.

- [ ] **Step 3: Smoke-Test (notieren)**
- Einnahme (z. B. Gehalt) aufklappen → „Als Abo markieren" sichtbar → speichern → Abo erscheint unter `/subscriptions`, zählt in „Monatliche Einnahmen".
- Gleichnamige Ausgabe taucht nicht im Einnahmen-Abo auf.
- Zweite Gehaltsbuchung erscheint automatisch im Abo.

- [ ] **Step 4: Commit eventueller Fixes**

```bash
git add -A
git commit -m "fix: finalize manual income subscriptions"
```
