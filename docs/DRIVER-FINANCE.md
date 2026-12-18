# DROP driver finance

This change is for integration testing. Do not route real customer funds through the simulator. Use a separate database, Redis namespace, file volume, hostname and credentials for every environment.

## Local walkthrough

Use Node 22 or 24 and an empty data directory. From the project root run

```sh
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build
DATA_DIR="$(mktemp -d)" DEMO_MODE=true PAYMENTOLOGY_MODE=sandbox npm --prefix backend start
```

Open http://localhost:4000 and choose Explore the demo dashboards. Select Driver for Thabo’s wallet, Finance for the ledger, EFT file and card simulator, or Super Admin to review a proposed fee return. The demo uses synthetic data. Changes persist in this local directory. Never expose this server publicly. For a new simulated application report the existing sandbox card lost and apply again. No real document, card or account details are needed. There is no physical shipment.

## Money model

All posting amounts are integer ZAR cents. The driver API displays rand values except for stored control limits and review amounts, which are cents. All periods use Africa/Johannesburg and Monday starts the week. Net earnings include cash collected directly. Cash moves only the platform fee out of the wallet. A paid card trip releases escrow. Business trips credit the wallet against an invoice receivable at completion, so DROP must fund the float and approve credit exposure before enabling business trips. Active estimates, completed trips awaiting settlement, funds reserved for EFT and paid EFTs are separate.

The trip state change, ledger entry and in-app notification share a conditional PostgreSQL statement. The unique settlement key is tied to the booking. The initial charge uses a stable provider reference and an encrypted checkout URL. A late charge leaves a cancelled trip cancelled. Reconciliation initiates a refund. Only a matching processed refund releases escrow. Review historical pending refunds without references manually against the Paystack statement. Never resubmit under a different key after a timeout. Reconcile partial plan and travel refunds separately, especially pre-upgrade attempts.

The leader evaluates daily and Monday schedules every 15 minutes from 06:00 SAST. A schedule requests the available balance less the configured fee, subject to minimum, verification, change hold and outstanding request checks. It creates no bank payment. A bank destination change resets the schedule. Finance can pause scheduled requests. The export requires step-up. Use bank-side dual authorisation, reconcile each EFT with an actual bank receipt and only then mark paid. Rejecting a request returns principal and fee. There is no live instant payout or inter-wallet transfer rail.

## API

Prefix paths with /api. Use a bearer session. For protected actions enable an authenticator under Profile and POST /auth/step-up with a code. Proof is tied to the current access token for five minutes. Use an Idempotency-Key per booking, checkout, join and withdrawal action and reuse that key on network retry. Do not reuse a deposit key for a balance payment.

| Method and path | Access and behaviour |
| --- | --- |
| GET /wallet | Driver’s ledger-backed wallet, balances, earnings, SAST series, bank mask, products, card, declines and payouts. The wallet is implicit in the driver ID. |
| GET /wallet/statement?month=2026-12 | Authenticated driver’s monthly entries including archived records. Filter, inspect and export in the web Wallet tab. |
| PUT /wallet/bank-account | Existing bank fields and currentPassword. Account number encrypted on the server. |
| PUT /wallet/schedule | frequency is manual, daily or weekly. |
| POST /wallet/withdrawals | amount in rand. A request reserves funds. GET /wallet shows progress. |
| POST /wallet/card | Verified driver, product such as Visa-virtual or Mastercard-physical, terms equal to the returned version, consent true. Local simulation only. |
| POST /wallet/card/activate | Activate an inactive local test card. |
| POST /wallet/card/controls | limit in rand and booleans atm, online and international. Sandbox channels only. |
| POST /wallet/card/freeze or /unfreeze | Suspend or resume the driver’s current card through the configured adapter. |
| POST /wallet/card/report | reason is lost, stolen or fraud. Retire permanently and reapply for a replacement. |
| POST /wallet/disputes | entryId and reason. One review per own statement entry. |
| GET /finance/overview and /finance/review | Finance or admin. Totals, exceptions, last activity, pending reviews and recent audit history. Activity is not a live connectivity probe. |
| POST /finance/review/:id | Document reason and action. Close without movement or propose return of a posted trip fee. A different administrator must approve. The server sets the amount and destination. Other disputes need the provider’s resolution. |
| POST /finance/schedule | paused boolean and reason. Controls future scheduled requests only. |
| GET /finance/withdrawals.csv and POST /finance/withdrawals/:id/:action | Audited payment export, paid with bankReference, or reject with reason. |
| POST /finance/simulate-card | Sandbox finance users supply cardId, amount, merchant and channel. Test POS, Online, International, ATM, Contactless and Recurring. |
| POST /paymentology/remote | Signed XML-RPC. Validate the contracted method schema, checksum and IP range in partner UAT. |
| POST /payments/paystack/webhook | Raw signed charge events. Unmatched charges go to financial review. |

## Provider integration limits

[Paymentology Remote](https://developer.paymentology.com/sprint-developer-portal/reference/companion-api-remote) is the existing processor interface. Confirm the exact Local and Remote API versions, source IPs, checksum fixtures, channel data, identifiers and reversal rules with the partner. [Paystack refunds](https://paystack.com/docs/payments/refunds/) documents unique references and duplicate lookups.

The catalogue in backend/src/money/issuer.js is available only with sandbox mode and no Local API URL. It models one current prepaid card per driver. All products, stages and channel labels are test fixtures. No network marks, PIN, CVV, full PAN or card-reveal feature are provided. The existing local identity and address records check platform eligibility only. The issuing institution must supply a product catalogue, actual fees, terms, hosted KYC and secure card components, signed asynchronous approval and fulfilment events, token lifecycle, activation and replacement specifications. Implement those mappings and partner contract tests before offering live products. Setting live mode alone does not issue cards. Do not treat test capture modes as production channel data.

Only ZAR is enabled. Before a second currency, partition every ledger account and balance by currency and define minor units, FX posting rules and new settlement sources. Assess the issuer, acquiring, safeguarding, AML, POPIA, retention, data residency and PCI scope with qualified South African advisers and providers. DROP makes no assertion of banking status or certification.

## Tests

Run npm --prefix backend test, npm --prefix frontend run build, npm --prefix mobile ci, npm --prefix mobile run typecheck and npm --prefix mobile test -- --runInBand. The money test creates temporary verified drivers and passengers and uses a loopback gateway. It exercises duplicate checkout and completion, delayed success, pending refund polling, channel restrictions, partial reversal, theft and replacement, scheduled requests, rejected payouts and two-person fee correction. Never point test scripts at a shared or live database.

For isolated PostgreSQL and Redis set SCALE_DATABASE_URL and SCALE_REDIS_URL, then run node --test backend/test/scale/concurrency.test.js. It drops test tables. Run feed, history, ledger-window and money test files independently with DATABASE_URL pointing at a fresh disposable database per suite and STAFF_MFA=off for fixtures only. The scale fixture uses test mode. Test production startup independently.

## Migration and release gates

- [ ] Freeze writers and take database and encrypted file backups at a consistent point. Verify the decryption keys in an isolated restore. Compare all wallet balances, open holds, processor totals, ledger history and document access. Record recovery time and data loss.
- [ ] Check drop_docs for duplicate non-retired cards by userId, duplicate processor keys and duplicate withdrawal cycles. Investigate before migration. Do not delete financial history. Test schema locks and runtime on a restored copy.
- [ ] The startup schema in backend/src/db.js adds collections checkoutSessions and financeCases, unique indexes for open cards, processor keys and payout cycles, and an append-only trigger for ledger and audit updates and deletes. Schedule a maintenance window. Use a restricted runtime role and separate migration permissions where possible. Archive signed checkpoints independently. Database owners can bypass local triggers.
- [ ] Deploy the API and web app together behind HTTPS with same-origin /api proxying. Upgrade both mobile clients before enforcing quoted fares. Configure NODE_ENV=production, PUBLIC_URL with HTTPS, DATABASE_URL, REDIS_URL, DATA_DIR on persistent storage, distinct JWT_SECRET and FILE_ENCRYPTION_KEY of at least 32 characters, DEMO_MODE=false, STAFF_MFA=required and explicit PASSENGER_VERIFICATION. Select verified unless a reviewed policy allows submitted. Preserve old encryption keys for migration.
- [ ] Configure GOOGLE_MAPS_SERVER_KEY for geocoding and driving routes. Verify addresses, service areas and approved tariffs. Set DRIVER_SERVICE_FEE_RATE between 0 and 1, BANK_CHANGE_HOLD_HOURS at least 24, WITHDRAWAL_MIN and WITHDRAWAL_FEE. Rehearse the 15-minute dispatch window and 45-minute plan window. Validate pricing for plans separately.
- [ ] Leave card issuing and acquiring disabled until approved. Use separate approved gateway credentials, partner-backed identity checks and confirmed bank beneficiaries. Test webhook retries, simultaneous charges and withdrawals, declined bank files, refund delays, chargebacks and provider statement reconciliation. Review device risk and recovery controls. Keep production off until these pass.
- [ ] Require protected main, reviewed changes, green CI, readiness at /api/ready, alerting, store signing keys and real-device tests. For the store workflow set EAS_ENABLED and EXPO_TOKEN, configure both projects and choose store. Store builds wait for Expo and do not submit automatically. Rehearse Android and iOS releases and background reconnects.
- [ ] Roll back only to a compatible release on the same database with writers paused. Never fall back to stale JSON. Reconcile any intervening bank and provider movements before reopening.

