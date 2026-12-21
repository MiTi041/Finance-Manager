from __future__ import annotations

from datetime import date, timedelta

import pytest

from finance_server.db.subscription_identities import (
    create_subscription_identity,
    get_subscription_identity,
    update_subscription_identity,
)
from finance_server.db.transactions import fetch_transaction_by_id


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
