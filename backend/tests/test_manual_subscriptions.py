from __future__ import annotations

from datetime import date, timedelta

import pytest

from finance_server.db.subscription_identities import (
    create_subscription_identity,
    get_subscription_identity,
    update_subscription_identity,
)
from finance_server.db.transactions import fetch_transaction_by_id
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
