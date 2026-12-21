# Manuelle Einnahmen-Abos — Design-Ergänzung

**Datum:** 2026-12-21
**Status:** vom Nutzer freigegeben (Variante A)
**Ergänzt:** `docs/superpowers/specs/2026-12-21-manuelle-abos-design.md`

## Ziel

Auch einzelne **Einnahmen**-Transaktionen (z. B. ein Gehalt) sollen wie Ausgaben
als Abo markierbar sein. Das manuelle Einnahmen-Abo erscheint sofort in der
Abo-Liste, zählt in „Monatliche Einnahmen", Kalender und Diagramm und wird wie
ein Ausgaben-Abo auf Betrag, Rhythmus und Überfälligkeit geprüft.

## Datenmodell

`subscription_identities` bekommt eine weitere Spalte (idempotent über
`_ensure_table_columns` in `migrate_subscription_identities`):

| Spalte      | Typ        | Bedeutung                               |
|-------------|------------|-----------------------------------------|
| `direction` | TEXT NULL  | `expense` / `income`; NULL = Altbestand |

- Bestehende manuelle Identitäten (`manual = 1`, `direction IS NULL`) werden
  bei der Migration auf `expense` gesetzt (manuelle Abos waren bisher nur
  Ausgaben).
- Der Unique-Key `(counterparty_name, amount)` bleibt unverändert.
- Neue manuelle Identitäten setzen `direction` explizit. Fehlt `direction` in
  bestehenden Aufrufern (Link/Override), bleibt sie NULL bzw. erhalten.
- Serialisiert wird `direction` als `"expense" | "income" | null` (camelCase).

## API / Service

- `POST /api/db/subscriptions/manual` akzeptiert Einnahmen (`amount > 0`) und
  Ausgaben (`amount < 0`). Nur `amount == 0` wird mit 400 abgelehnt:
  `"Buchungen ohne Betrag können nicht als Abo markiert werden."`.
- `direction = "income" if amount > 0 else "expense"` wird an der Identität
  gespeichert; `amount` bleibt `abs(amount)`.
- Bei der Suche nach einer bestehenden aktiven manuellen Identität muss auch
  `direction` passen (NULL zählt als `expense`); beim Update wird `direction`
  gesetzt.
- Anzeigename-Vorrang bleibt wie bei Ausgaben: verknüpfter Zahlungspartner >
  `displayName` > aufgelöster Partner.

## Matching und Prüfung

- Kandidaten für ein manuelles Abo sind Buchungen mit derselben
  `_direction` wie die Identität (Einnahmen und Ausgaben werden nie
  vermischt), gleichem angereichertem Namen, ohne bereits beanspruchte
  Transaktionen.
- Passend = Anker-Transaktion **oder** `abs(Betrag)` innerhalb ±10 % des
  Identitätsbetrags **oder** Auto-Cluster-Transaktionen desselben Abos.
- Deduplizierung gegen automatische Abos derselben Richtung: gleicher Name +
  betragsnah **oder** gemeinsame Transaktions-IDs. Automatisch erkannte
  Einnahmen-Abos (Allocation-Einnahmenquellen) werden dadurch durch das
  manuelle Abo ersetzt statt doppelt angezeigt.
- Validierung identisch zu Ausgaben: `OVERDUE` > `AMOUNT_CHANGED` >
  `IRREGULAR` > `OK`; `confirmed` ab 3 passenden Buchungen in gewähltem
  Rhythmus; `nextDate` aus jüngster Kandidat-Buchung; Kulanz 10/30/60 Tage.
- Ergebnis enthält `"direction": "income" | "expense"`; manuelle Abos bleiben
  vom Inaktivitätsfilter befreit. Refund-Berechnung (Schritt 4) ist für
  Einnahmen unschädlich (keine Refund-Links).

## Frontend

- „Als Abo markieren" wird in der Transaktionszeile für alle Buchungen mit
  `betrag.wert !== 0` angezeigt (bisher nur `< 0`).
- Der bestehende Markier-Dialog bleibt unverändert nutzbar; die Frequenz wird
  wie gewählt gespeichert.
- `SubscriptionIdentity`-Typ erhält `direction?: "income" | "expense" | null`.
- Abo-Liste, Badges, Status-Chips, Frequenzwechsel und Entfernen funktionieren
  wegen der bereits vorhandenen `direction`-Unterstützung unverändert.

## Tests

1. Identitäts-DB: `direction` Roundtrip, Validierung, Preserve beim Konflikt.
2. Service: Einnahme markieren erlaubt, Betrag 0 abgelehnt, Richtung gesetzt;
   API liefert 200 für Einnahme, 400 für 0.
3. `get_subscriptions`: manuelles Einnahmen-Abo erscheint mit Richtung income,
   sammelt künftige Einnahmen, beansprucht keine gleichnamige Ausgabe,
   Statusprüfung, Dedupe gegen automatisch erkanntes Einnahmen-Abo.
4. Frontend: Button-Bedingung, `tsc --noEmit` (nur vorbestehende Fehler),
   `vite build`.
