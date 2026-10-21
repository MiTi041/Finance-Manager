from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query, Path as ApiPath

from finance_server.core.database import get_connection

from finance_server.services.subscription_service import SubscriptionService
from finance_server.api.deps import get_subscription_service

router = APIRouter()


@router.delete("/db/subscriptions/transactions/{transaction_id}")
def exclude_subscription_transaction(
    transaction_id: int = ApiPath(..., ge=1),
) -> dict[str, int]:
    with get_connection() as connection:
        exists = connection.execute(
            "SELECT 1 FROM umsaetze WHERE id = ?", (transaction_id,)
        ).fetchone()
        if not exists:
            from fastapi import HTTPException
            raise HTTPException(status_code=404, detail="Transaktion nicht gefunden")
        connection.execute(
            "INSERT OR IGNORE INTO subscription_transaction_exclusions (transaction_id) VALUES (?)",
            (transaction_id,),
        )
    return {"excluded": transaction_id}


@router.get("/db/subscriptions")
def get_subscriptions(
    days: int = Query(default=36500, ge=1),
    from_date: str | None = Query(default=None),
    to_date: str | None = Query(default=None),
    iban: str | None = None,
    include_dismissed: bool = Query(default=False),
    include_inactive: bool = Query(default=False),
    service: SubscriptionService = Depends(get_subscription_service),
) -> dict[str, Any]:
    subscriptions = service.get_subscriptions(
        days=days,
        iban=iban,
        from_date=from_date,
        to_date=to_date,
        include_dismissed=include_dismissed,
        include_inactive=include_inactive,
    )
    return {
        "count": len(subscriptions),
        "subscriptions": subscriptions,
    }
