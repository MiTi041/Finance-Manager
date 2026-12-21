from __future__ import annotations

from typing import Any

from finance_server.core.database import get_connection


def _serialize_row(row: Any) -> dict[str, Any]:
    return {
        "id": row["id"],
        "counterpartyName": row["counterparty_name"],
        "amount": row["amount"],
        "displayName": row["display_name"],
        "zahlungspartnerId": row["f_zahlungspartner_id"],
        "dismissed": bool(row["dismissed"]),
        "ended": bool(row["ended"]),
        "manual": bool(row["manual"]),
        "frequency": row["frequency"],
        "anchorTransactionId": row["anchor_transaction_id"],
        "direction": row["direction"],
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


_IDENTITY_COLUMNS = (
    "id, counterparty_name, amount, display_name, f_zahlungspartner_id, "
    "dismissed, ended, manual, frequency, anchor_transaction_id, direction, "
    "created_at, updated_at"
)

ALLOWED_FREQUENCIES = {"MONTHLY", "SEMI_ANNUAL", "ANNUAL"}
ALLOWED_DIRECTIONS = {"expense", "income"}


def _validate_frequency(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or value not in ALLOWED_FREQUENCIES:
        raise ValueError("Ungültige Frequenz.")
    return value


def _validate_direction(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or value not in ALLOWED_DIRECTIONS:
        raise ValueError("Ungültige Richtung.")
    return value


def list_subscription_identities() -> list[dict[str, Any]]:
    with get_connection() as connection:
        rows = connection.execute(
            f"""
            SELECT {_IDENTITY_COLUMNS}
            FROM subscription_identities
            ORDER BY counterparty_name COLLATE NOCASE ASC, amount ASC
            """
        ).fetchall()

    return [_serialize_row(row) for row in rows]


def get_subscription_identity(identity_id: int) -> dict[str, Any] | None:
    with get_connection() as connection:
        row = connection.execute(
            f"""
            SELECT {_IDENTITY_COLUMNS}
            FROM subscription_identities
            WHERE id = ?
            """,
            (identity_id,),
        ).fetchone()

    if row is None:
        return None

    return _serialize_row(row)


def find_subscription_identity(
    counterparty_name: str, amount: float
) -> dict[str, Any] | None:
    with get_connection() as connection:
        row = connection.execute(
            f"""
            SELECT {_IDENTITY_COLUMNS}
            FROM subscription_identities
            WHERE counterparty_name = ? AND amount = ?
            """,
            (counterparty_name, amount),
        ).fetchone()

    if row is None:
        return None

    return _serialize_row(row)


def create_subscription_identity(payload: dict[str, Any]) -> dict[str, Any]:
    counterparty_name = (payload.get("counterpartyName") or "").strip()
    if not counterparty_name:
        raise ValueError("counterpartyName ist erforderlich.")

    amount = payload.get("amount")
    if amount is None:
        raise ValueError("amount ist erforderlich.")

    display_name_param = (payload.get("displayName") or "").strip() or None
    zahlungspartner_id = payload.get("zahlungspartnerId")
    dismissed = bool(payload.get("dismissed", False))
    ended = bool(payload.get("ended", False))
    manual = bool(payload.get("manual", False))
    frequency = _validate_frequency(payload.get("frequency"))
    anchor_transaction_id = payload.get("anchorTransactionId")
    direction = _validate_direction(payload.get("direction"))

    with get_connection() as connection:
        connection.execute(
            """
            INSERT INTO subscription_identities
                (counterparty_name, amount, display_name, f_zahlungspartner_id,
                 dismissed, ended, manual, frequency, anchor_transaction_id, direction)
            VALUES (?, ?, COALESCE(?, ?), ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(counterparty_name, amount) DO UPDATE SET
                display_name = COALESCE(?, subscription_identities.display_name),
                f_zahlungspartner_id = COALESCE(
                    excluded.f_zahlungspartner_id,
                    subscription_identities.f_zahlungspartner_id
                ),
                dismissed = excluded.dismissed,
                ended = excluded.ended,
                manual = CASE
                    WHEN subscription_identities.manual = 1 OR excluded.manual = 1 THEN 1
                    ELSE 0
                END,
                frequency = COALESCE(excluded.frequency, subscription_identities.frequency),
                anchor_transaction_id = COALESCE(
                    excluded.anchor_transaction_id,
                    subscription_identities.anchor_transaction_id
                ),
                direction = COALESCE(
                    excluded.direction,
                    subscription_identities.direction
                ),
                updated_at = CURRENT_TIMESTAMP
            """,
            (
                counterparty_name,
                amount,
                display_name_param,
                counterparty_name,
                zahlungspartner_id,
                1 if dismissed else 0,
                1 if ended else 0,
                1 if manual else 0,
                frequency,
                anchor_transaction_id,
                direction,
                display_name_param,
            ),
        )

    record = find_subscription_identity(counterparty_name, amount)
    if record is None:
        raise RuntimeError("Fehler beim Erstellen der Subscription-Identität.")

    return record


def update_subscription_identity(
    identity_id: int, payload: dict[str, Any]
) -> dict[str, Any] | None:
    current = get_subscription_identity(identity_id)
    if current is None:
        return None

    fields: list[str] = []
    params: list[Any] = []

    if "displayName" in payload:
        display_name = (payload.get("displayName") or "").strip() or current["counterpartyName"]
        fields.append("display_name = ?")
        params.append(display_name)

    if "zahlungspartnerId" in payload:
        fields.append("f_zahlungspartner_id = ?")
        params.append(payload["zahlungspartnerId"])

    if "dismissed" in payload:
        fields.append("dismissed = ?")
        params.append(1 if payload["dismissed"] else 0)

    if "ended" in payload:
        fields.append("ended = ?")
        params.append(1 if payload["ended"] else 0)

    if "manual" in payload:
        fields.append("manual = ?")
        params.append(1 if payload["manual"] else 0)

    if "frequency" in payload:
        frequency = _validate_frequency(payload["frequency"])
        fields.append("frequency = ?")
        params.append(frequency)

    if "anchorTransactionId" in payload:
        fields.append("anchor_transaction_id = ?")
        params.append(payload["anchorTransactionId"])

    if "direction" in payload:
        direction = _validate_direction(payload["direction"])
        fields.append("direction = ?")
        params.append(direction)

    if not fields:
        return current

    fields.append("updated_at = CURRENT_TIMESTAMP")
    params.append(identity_id)

    with get_connection() as connection:
        cursor = connection.execute(
            f"UPDATE subscription_identities SET {', '.join(fields)} WHERE id = ?",
            params,
        )
        if cursor.rowcount <= 0:
            return None

    return get_subscription_identity(identity_id)


def delete_subscription_identity(identity_id: int) -> bool:
    with get_connection() as connection:
        cursor = connection.execute(
            "DELETE FROM subscription_identities WHERE id = ?",
            (identity_id,),
        )

    return cursor.rowcount > 0
