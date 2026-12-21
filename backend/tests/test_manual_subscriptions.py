from __future__ import annotations

from datetime import date, timedelta

import pytest
from fastapi import HTTPException

from finance_server.api.subscription_identities import (
    delete_identity as delete_identity_endpoint,
    patch_identity,
)
from finance_server.api.subscriptions import create_manual_subscription
from finance_server.db.subscription_identities import (
    create_subscription_identity,
    get_subscription_identity,
    update_subscription_identity,
)
from finance_server.core.schema import migrate_subscription_identities
from finance_server.db.transactions import fetch_transaction_by_id
from finance_server.services.subscription_identity_service import SubscriptionIdentityService
from finance_server.services.subscription_service import SubscriptionService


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


def _patch_service(monkeypatch, test_db):
    monkeypatch.setattr(
        "finance_server.services.subscription_service.get_connection", lambda: test_db
    )
    monkeypatch.setattr("finance_server.db.transactions.get_connection", lambda: test_db)
    monkeypatch.setattr("finance_server.db.subscription_identities.get_connection", lambda: test_db)
    monkeypatch.setattr(
        "finance_server.services.allocation_service.get_connection", lambda: test_db
    )
    monkeypatch.setattr("finance_server.api.subscriptions.get_connection", lambda: test_db)


def test_create_manual_subscription_from_expense(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    identity = SubscriptionService().create_manual_subscription(tx_id)
    assert identity["manual"] is True
    assert identity["direction"] == "expense"
    assert identity["counterpartyName"] == "Gym"
    assert identity["amount"] == 25.0
    assert identity["frequency"] == "MONTHLY"
    assert identity["anchorTransactionId"] == tx_id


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
    with pytest.raises(
        ValueError,
        match="Buchungen ohne Betrag können nicht als Abo markiert werden\\.",
    ):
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


def test_manual_subscription_uses_display_name_over_resolved_partner(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    test_db.execute("INSERT INTO zahlungspartner (name) VALUES ('Gym')")
    test_db.commit()
    tx_id = _insert_tx(test_db, name="Gym", amount=-25.0)
    service = SubscriptionService()
    service.create_manual_subscription(tx_id, display_name="Fitnessstudio")
    sub = service.get_subscriptions()[0]
    assert sub["name"] == "Fitnessstudio"
    assert sub["_counterpartyName"] == "Gym"
    assert sub["datenbankName"] == ""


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


def test_api_create_manual_subscription_accepts_income(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Gehalt", amount=2500.0)
    result = create_manual_subscription(
        {"transactionId": tx_id, "frequency": "MONTHLY"}, service=SubscriptionService()
    )
    assert result["direction"] == "income"
    assert result["amount"] == 2500.0


def test_api_create_manual_subscription_errors(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    zero = _insert_tx(test_db, name="Null", amount=0.0)
    expense = _insert_tx(test_db, name="Gym", amount=-25.0)
    with pytest.raises(HTTPException) as err:
        create_manual_subscription({"transactionId": zero}, service=SubscriptionService())
    assert err.value.status_code == 400
    assert err.value.detail == "Buchungen ohne Betrag können nicht als Abo markiert werden."
    with pytest.raises(HTTPException) as err:
        create_manual_subscription({"transactionId": 999_999}, service=SubscriptionService())
    assert err.value.status_code == 404
    with pytest.raises(HTTPException) as err:
        create_manual_subscription(
            {"transactionId": expense, "frequency": "DAILY"}, service=SubscriptionService()
        )
    assert err.value.status_code == 400
    with pytest.raises(HTTPException) as err:
        create_manual_subscription(
            {"transactionId": expense, "frequency": ["MONTHLY"]}, service=SubscriptionService()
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


def test_manual_subscription_rejects_opposite_direction_same_amount(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    income_tx = _insert_tx(test_db, name="Bank", amount=50.0)
    expense_tx = _insert_tx(test_db, name="Bank", amount=-50.0)
    service = SubscriptionService()
    income_identity = service.create_manual_subscription(income_tx)
    assert income_identity["direction"] == "income"

    with pytest.raises(
        ValueError,
        match=(
            "Für diesen Zahlungspartner existiert bereits ein Abo mit "
            "gleichem Betrag in der anderen Richtung\\."
        ),
    ):
        service.create_manual_subscription(expense_tx)

    unchanged = get_subscription_identity(income_identity["id"])
    assert unchanged["direction"] == "income"
    assert unchanged["manual"] is True
    assert unchanged["anchorTransactionId"] == income_tx


def test_dismissed_manual_income_subscription_keeps_direction(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Arbeitgeber", amount=2500.0)
    service = SubscriptionService()
    identity = service.create_manual_subscription(tx_id)
    update_subscription_identity(identity["id"], {"dismissed": True})

    subs = service.get_subscriptions(include_dismissed=True)
    assert len(subs) == 1
    stub = subs[0]
    assert stub["direction"] == "income"
    assert stub["dismissed"] is True
    assert stub["subscriptionIdentityId"] == identity["id"]


def test_ended_manual_income_subscription_keeps_direction(monkeypatch, test_db):
    _patch_service(monkeypatch, test_db)
    tx_id = _insert_tx(test_db, name="Arbeitgeber", amount=2500.0)
    service = SubscriptionService()
    identity = service.create_manual_subscription(tx_id)
    update_subscription_identity(identity["id"], {"ended": True})

    subs = service.get_subscriptions(include_dismissed=True)
    assert len(subs) == 1
    stub = subs[0]
    assert stub["direction"] == "income"
    assert stub["ended"] is True
    assert stub["subscriptionIdentityId"] == identity["id"]


def test_manual_income_subscription_keeps_automatic_expense_subscription(
    monkeypatch, test_db
):
    _patch_service(monkeypatch, test_db)
    expense_ids = [
        _insert_tx(test_db, name="Bank", amount=-50.0, days_ago=days)
        for days in (60, 30, 0)
    ]
    income_id = _insert_tx(test_db, name="Bank", amount=50.0)
    service = SubscriptionService()
    service.create_manual_subscription(income_id)

    subs = service.get_subscriptions()
    income_subs = [s for s in subs if s["direction"] == "income"]
    expense_subs = [s for s in subs if s["direction"] == "expense"]
    assert len(income_subs) == 1
    assert len(expense_subs) == 1
    assert income_subs[0]["manual"] is True
    assert income_subs[0]["transactionIds"] == [income_id]
    assert expense_subs[0]["manual"] is False
    assert sorted(expense_subs[0]["transactionIds"]) == sorted(expense_ids)


def test_migrate_legacy_subscription_identities_sets_manual_direction(test_db):
    test_db.execute("DROP TABLE subscription_identities")
    test_db.execute(
        """
        CREATE TABLE subscription_identities (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            counterparty_name TEXT NOT NULL,
            amount REAL NOT NULL,
            display_name TEXT,
            f_zahlungspartner_id INTEGER,
            dismissed INTEGER NOT NULL DEFAULT 0,
            ended INTEGER NOT NULL DEFAULT 0,
            manual INTEGER NOT NULL DEFAULT 0,
            frequency TEXT,
            anchor_transaction_id INTEGER,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(counterparty_name, amount)
        )
        """
    )
    test_db.execute(
        "INSERT INTO subscription_identities "
        "(counterparty_name, amount, manual) VALUES ('Gym', 25.0, 1)"
    )
    test_db.execute(
        "INSERT INTO subscription_identities "
        "(counterparty_name, amount, manual) VALUES ('Netflix', 12.0, 0)"
    )
    test_db.commit()

    migrate_subscription_identities(test_db)
    migrate_subscription_identities(test_db)

    rows = test_db.execute(
        "SELECT counterparty_name, direction FROM subscription_identities"
    ).fetchall()
    by_name = {row["counterparty_name"]: row["direction"] for row in rows}
    assert by_name == {"Gym": "expense", "Netflix": None}
