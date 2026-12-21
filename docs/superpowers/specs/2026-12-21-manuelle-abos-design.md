# Manuelle Abos — Design

Datum: 2026-12-21

## Ziel

Die Abo-Erkennung arbeitet heute rein automatisch: Sie gruppiert Buchungen nach
Zahlungspartner + Betrag und braucht mindestens zwei Buchungen mit erkennbarem
Rhythmus. Frische Abos mit nur einer oder zwei Buchungen fallen dadurch durchs
Raster.

Dieses Feature erlaubt es, eine einzelne Transaktion **manuell als Abo zu
markieren**. Das Abo erscheint sofort in der Abo-Liste, in den Monatssummen und
im Diagramm. Künftige Buchungen werden weiterhin gegen das Abo geprüft: Passen
Betrag und Rhythmus, wird das Abo bestätigt; passt etwas nicht, wird es
angezeigt, aber nie stillschweigend entfernt.

## Warum

„Eigenes Wissen einbringen": Der Nutzer weiß, dass eine frische Buchung ein Abo
ist, das System noch nicht. Die Markierung überbrückt die Lücke, bis genug
Buchungen für die Automatik da sind.

## Ziele

- Eine Transaktion per Aktion in der Transaktionszeile als Abo markieren.
- Frequenz wählbar (Standard: monatlich).
- Manuelles Abo erscheint in Liste, Monatssummen, Kalender und Diagramm.
- Künftige passende Buchungen werden automatisch Teil des Abos.
- Status pro manuellem Abo: passt, Betrag weicht ab, Rhythmus weicht ab,
  überfällig.
- Ab drei passenden Buchungen im Rhythmus gilt das Abo als **bestätigt**
  (die Automatik hätte es dann auch erkannt).
- Markierung jederzeit entfernbar und Frequenz änderbar.

## Nicht im Scope

- Kein manuelles Abo ohne Anker-Transaktion.
- Kein Zusammenfassen beliebiger Transaktionen verschiedener Zahlungspartner.
- Kein automatisches Löschen oder Deaktivieren manueller Abos.
- Keine Änderungen an Cloud-Sync (im Backend nicht vorhanden).
- Keine manuellen **Einnahmen**-Abos: markieren geht nur bei Ausgaben
  (`amount < 0`); Einnahmen werden mit 400 abgelehnt.

## Anti-Ziele

- Das manuelle Abo darf keine unpassenden Buchungen desselben Händlers
  einsammeln (z. B. einzelne Amazon-Käufe).
- Eine manuelle Markierung darf nie ohne Nutzeraktion verschwinden.

## Ansätze

### Variante 1 — `subscription_identities` erweitern (gewählt)

Drei neue Spalten: `manual`, `frequency`, `anchor_transaction_id`. Der Schlüssel
`(counterparty_name, amount)` bleibt. Der Service hängt manuelle Abos nach der
automatischen Gruppierung an und verschmilzt sie mit einem automatisch erkannten
Abo gleichen Schlüssels.

- Vorteil: Umbenennen, Logo-Verknüpfung, Ausblenden, Beenden werden geerbt;
  wenig neuer Code.
- Nachteil: Übergang manuell → automatisch muss sauber entdoppelt werden.

### Variante 2 — eigene Tabelle `manual_subscriptions`

Sauber getrennt, beliebig viele manuelle Abos pro Zahlungspartner.

- Nachteil: Identitäts-Logik wird doppelt gebaut, Entdopplung mit der Automatik
  bleibt trotzdem.

### Variante 3 — Flag auf der Transaktion

Nur „ist Abo" an der Buchung, die Abo-Liste gruppiert markierte Buchungen.

- Nachteil: Frequenz, nächster Termin und Zusammenfassen müssten trotzdem
  gebaut werden; löst das Problem nicht wirklich.

**Entscheidung:** Variante 1.

## Datenmodell

`subscription_identities` bekommt drei Spalten (idempotent über
`_ensure_table_columns` in `migrate_subscription_identities`):

| Spalte                 | Typ                          | Bedeutung                                   |
|------------------------|------------------------------|---------------------------------------------|
| `manual`               | INTEGER NOT NULL DEFAULT 0   | 1 = vom Nutzer markiert                     |
| `frequency`            | TEXT NULL                    | `MONTHLY` / `SEMI_ANNUAL` / `ANNUAL`        |
| `anchor_transaction_id`| INTEGER NULL                 | Transaktion, mit der das Abo markiert wurde |

`counterparty_name` speichert den **angereicherten** Namen (derselbe
`_counterpartyName` wie in den automatischen Ergebnissen), nicht den rohen
Banknamen. Nur so findet das Matching die übrigen Buchungen.

`anchor_transaction_id` ist eine weiche Referenz: Wird die Anker-Transaktion
gelöscht, bleibt das Abo bestehen und matcht weiter über Name + Betrag.

### Anlegen/Aktualisieren (Upsert-Regeln)

- Schlüssel bleibt `(counterparty_name, amount)`.
- Existiert bereits eine Identität für denselben Schlüssel, wird sie
  wiederverwendet und auf `manual = 1`, `dismissed = 0`, `ended = 0` gesetzt;
  `frequency` und `anchor_transaction_id` werden gesetzt. Eine zuvor
  ausgeblendete/beendete Identität wird dadurch reaktiviert.
- Vorhandene `display_name`- und `f_zahlungspartner_id`-Overrides bleiben
  erhalten, außer der Request liefert explizit einen `displayName`.
- Existiert bereits eine aktive manuelle Identität für denselben
  Zahlungspartner mit Betrag innerhalb ±10 % (oder mit dieser Transaktion als
  Anker), wird **diese** aktualisiert statt eine zweite anzulegen.

## Backend

### Anreicherung teilen

Die Namens-Anreicherung (IBAN → Zahlungspartner, sonst Namens-Fallback,
Normalisierung) liegt heute inline in `get_subscriptions`. Sie wird in eine
Hilfsfunktion gezogen, die auch das manuelle Anlegen nutzt:

```
_enrich_transaction(tx, iban_to_zahlungspartner, all_zahlungspartner)
    -> (enriched_name, zahlungspartner)
```

### Neuer Endpunkt

`POST /api/db/subscriptions/manual`

```json
{ "transactionId": 123, "frequency": "MONTHLY", "displayName": null }
```

- Lädt die Transaktion (neuer DB-Helfer `fetch_transaction_by_id` in
  `db/transactions.py`, gleiche Join-/`row_to_dict`-Logik wie
  `fetch_transactions`).
- Nur Ausgaben (`amount < 0`), sonst 400 „Nur Ausgaben können als Abo markiert
  werden.".
- Reichert sie an, nimmt `abs(amount)` als Betrag.
- Legt bzw. aktualisiert die Identität nach den Upsert-Regeln oben.
- Gibt die Identität zurück (404, wenn die Transaktion fehlt; 400 bei
  ungültiger Frequenz).

Frequenz ändern: vorhandenes `PATCH /db/subscriptions/identities/{id}` um
`frequency` erweitern (erlaubte Werte `MONTHLY`/`SEMI_ANNUAL`/`ANNUAL`, sonst
400; `null` löscht die explizite Frequenz).
Markierung entfernen: vorhandenes `DELETE /db/subscriptions/identities/{id}`.

### Service: manuelle Abos einspeisen

In `SubscriptionService.get_subscriptions`, nach den automatischen Ergebnissen:

1. Manuelle Identitäten laden (`manual = 1`, nicht `dismissed`, nicht `ended`).
2. Für jede:
   - Kandidaten = angereicherte **Ausgaben**-Buchungen mit gleichem
     `_enriched_name` (nach den Filtern der Anfrage: `days`, `iban`,
     `from_date`, `to_date`, und ohne ausgeschlossene Transaktionen).
   - Passend = Anker-Transaktion **oder** `abs(Betrag)` innerhalb ±10 % des
     Identitätsbetrags.
   - `latest_booking` = jüngste Kandidat-Buchung (auch wenn der Betrag abweicht).
   - Frequenz = `identity.frequency`, sonst aus den passenden Daten abgeleitet,
     sonst `MONTHLY`.
   - `firstDate` / `lastDate` / `transactions` / `amount` / `transactionCount`
     nur aus den passenden Buchungen.
   - `nextDate` = nächster Termin, berechnet aus dem Datum von
     `latest_booking` (nicht aus `lastDate`), damit ein Betrags-Ausreißer keinen
     falschen „überfällig"-Status erzeugt. Es gibt **kein** separates
     `expectedNextDate`.
   - Ergebnisobjekt wie ein automatisches Abo bauen, zusätzlich:
     `manual: true`, `anchorTransactionId`, `validationStatus`, `confirmed`.
3. **Entdopplung:** Ein automatisches Ergebnis desselben Zahlungspartners,
   dessen Betrag innerhalb ±10 % liegt oder das mindestens eine Transaktion mit
   dem manuellen Abo teilt, wird entfernt. Seine Transaktionen werden in die
   passenden Buchungen des manuellen Abos aufgenommen (Vereinigung), und das
   manuelle Abo übernimmt die vom Nutzer gewählte Frequenz.
4. **Überschneidung manueller Abos:** Manuelle Identitäten werden nach `id`
   aufsteigend verarbeitet; bereits von einem früheren manuellen Abo
   beanspruchte Transaktionen stehen späteren nicht mehr zur Verfügung. So
   zählt keine Buchung doppelt.
5. **Sichtbarkeit:** Manuelle Abos umgehen den Inaktivitätsfilter
   (`FREQUENCY_MAX_AGE_DAYS`). Sie bleiben sichtbar, solange sie nicht
   ausgeblendet oder beendet sind — Überfälligkeit wird als Status gezeigt,
   nicht als Ausblenden.
6. **Keine passenden Buchungen** (z. B. Anker gelöscht, alle gefiltert oder
   ausgeschlossen): Das manuelle Abo wird in dieser Ansicht nicht ausgegeben;
   die Identität bleibt in der DB und erscheint wieder, sobald passende
   Buchungen vorliegen. Es gibt keinen Stub mit erfundenen Daten.

### Prüf-Logik (Status)

Nur berechnet, nicht gespeichert:

| Status            | Bedingung                                                              |
|-------------------|------------------------------------------------------------------------|
| `OVERDUE`         | heute > `nextDate` + Kulanz (10 / 30 / 60 Tage)                         |
| `AMOUNT_CHANGED`  | jüngste Kandidat-Buchung weicht > 10 % vom Identitätsbetrag ab          |
| `IRREGULAR`       | ≥ 3 passende Buchungen und Rhythmus passt nicht zur gewählten Frequenz |
| `OK`              | sonst                                                                  |

Priorität: `OVERDUE` > `AMOUNT_CHANGED` > `IRREGULAR` > `OK`.

- `confirmed = true`, wenn ≥ 3 passende Buchungen vorliegen und
  `_classify_frequency` dieselbe Frequenz liefert. Das Flag ändert nichts an der
  Datenhaltung; es signalisiert nur „die Automatik würde das Abo jetzt auch
  erkennen".
- Eine Betragsabweichung wird **nicht** in die Transaktionsliste und die
  Monatssummen aufgenommen (Schutz vor unpassenden Buchungen desselben
  Händlers). Der Nutzer sieht den Hinweis „Betrag weicht ab" und kann die
  Markierung entfernen und die neue Buchung markieren, um den Betrag zu
  aktualisieren.

### API-Antworten

`GET /db/subscriptions` ergänzt pro Eintrag:
`manual`, `anchorTransactionId`, `validationStatus`, `confirmed`,
`subscriptionIdentityId` (auch für manuelle Abos).

`GET /db/subscriptions/identities` ergänzt:
`manual`, `frequency`, `anchorTransactionId`.

## Frontend

### Transaktionsseite

- Neuer Zustand: Menge der Transaktions-IDs, die zu einem manuellen Abo gehören,
  plus Zuordnung Transaktion → `subscriptionIdentityId`.
- Aufbauend auf dem vorhandenen `/db/subscriptions`-Fetch: Einträge mit
  `manual = true` markieren ihre `transactionIds`.
- In der aufgeklappten Zeile, neben „Bearbeiten"/„Löschen":
  - **„Als Abo markieren"** (Repeat-Icon), wenn die Transaktion zu keinem Abo
    gehört **und eine Ausgabe ist** (`amount < 0`). Öffnet einen kleinen Dialog:
    Frequenz-Auswahl (Standard monatlich), optionaler Anzeigename. Absenden →
    `POST /db/subscriptions/manual`.
  - **„Abo-Markierung entfernen"**, wenn sie zu einem manuellen Abo gehört →
    `DELETE /db/subscriptions/identities/{id}`.
- Nach Erfolg: Toast, Abo-Daten neu laden.
- Der vorhandene „Abonnement"-Badge bleibt; bei manuellen Abos zusätzlich
  „Manuell" als kleiner Hinweis.

### Abo-Seite

- Zeile: Badge „Manuell" bei `manual = true`; bei `confirmed` stattdessen
  „Bestätigt".
- Status-Chip bei `validationStatus != OK` mit Tooltip:
  „Betrag weicht ab", „Rhythmus weicht ab", „Überfällig".
- Aufgeklappte Zeile: Frequenz-Auswahl für manuelle Abos (PATCH) und
  „Markierung entfernen" (DELETE).
- Aktionen für manuelle Abos nutzen `subscriptionIdentityId`, nicht den
  Name+Betrag-Schlüssel (der Betrag kann sich durch Preisänderungen verschoben
  haben).
- Keine Sonderbehandlung bei Summen, Kalender oder Diagramm: Das manuelle Abo
  ist ein normales Element der Liste.

### Typen

`Subscription` und `SubscriptionIdentity` in
`pages/subscriptions/hooks/use-subscriptions.ts` um die neuen Felder erweitern;
`createManualSubscription` und `frequency` in `updateSubscriptionIdentity`
ergänzen.

## Tests

Backend (`backend/tests/test_manual_subscriptions.py`):

1. Eine Transaktion markieren → Abo mit einer Buchung, Frequenz monatlich,
   sinnvoller `nextDate`.
2. Zweite passende Buchung → beide im Abo.
3. Buchung mit > 10 % Betragsabweichung → nicht im Abo, `AMOUNT_CHANGED`.
4. Letzte Buchung zu alt → `OVERDUE`, Abo bleibt sichtbar.
5. Drei passende Monatsbuchungen → `confirmed = true`.
6. Vier Monatsbuchungen, die auch die Automatik findet → genau ein Abo,
   `manual = true`.
7. Anker-Transaktion gelöscht → Abo matcht weiter über Name + Betrag.
8. API: `POST /db/subscriptions/manual` legt Identität mit angereichertem Namen
   an; ungültige Frequenz → 400; unbekannte Transaktion → 404; Einnahme → 400;
   erneutes Markieren einer ausgeblendeten/beendeten Identität reaktiviert sie
   und erhält `displayName`/`zahlungspartnerId`.
9. `PATCH` Frequenz, `DELETE` entfernt die Markierung.
10. Filter: `iban`/`from_date`/`to_date`/`days` schließen das manuelle Abo aus,
    wenn keine passende Buchung im Filter liegt; Identität bleibt erhalten.
11. Zwei manuelle Abos desselben Zahlungspartners mit überlappendem Betrag
    beanspruchen keine Transaktion doppelt.
12. Ausgeschlossene Anker-Transaktion: Abo verschwindet, sobald keine passende
    Buchung mehr übrig ist; Identität bleibt.

Hinweis: Alle manuellen Abos sind Ausgaben; die Einnahmen-Erkennung bleibt
unberührt.

Frontend: keine neuen Unit-Tests nötig; die Status-Labels werden als reine
Hilfsfunktion umgesetzt, falls sie testbar extrahiert werden.

## Betroffene Dateien

Backend:

- `core/schema.py` — Spalten + Migration.
- `db/transactions.py` — `fetch_transaction_by_id`.
- `db/subscription_identities.py` — Serialisierung, Create/Update.
- `services/subscription_service.py` — Anreicherungs-Helfer, manuelle Abos,
  Prüf-Logik, Entdopplung.
- `api/subscriptions.py` — `POST /db/subscriptions/manual`.
- `api/subscription_identities.py` — unverändert (PATCH reicht).

Frontend:

- `pages/subscriptions/hooks/use-subscriptions.ts` — Typen + API-Aufrufe.
- `pages/subscriptions/components/subscription-row.tsx` — Badges, Status,
  Frequenz, Entfernen.
- `pages/subscriptions/subscriptions-page.tsx` — Handler.
- `pages/transactions/transactions-page.tsx` — manuelle Zuordnung, Markieren.
- `pages/transactions/components/transaction-row.tsx` — Aktionen.
- `pages/transactions/components/mark-subscription-dialog.tsx` — neuer Dialog.

## Offene Punkte für den Builder

- Genaue Wortwahl der Status-Chips und Tooltips.
- Ob der Anzeigename im Markier-Dialog angeboten wird oder erst später in der
  Abo-Liste geändert wird (Design lässt beides zu).
- Kulanz-Tage feinjustieren, falls sich in der Praxis etwas anderes bewährt.
