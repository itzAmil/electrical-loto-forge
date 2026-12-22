# Design: Electrical LOTO Control

## 1. Architecture

```
Jira Cloud
 ├─ jira:projectPage       -> Custom UI (static/dashboard/dist)  ─┐
 ├─ jira:issuePanel        -> Custom UI (static/issue-panel/dist) ┼─> resolver (src/resolvers)
 ├─ jira:workflowValidator -> function (src/validators)            │
 └─ rovo:agent / rovo:mcp  -> GET actions (src/rovo)               │
                                                                   v
                                    engine (src/engine)  <- store injected
                                                                   │
                                    storageAdapter.createForgeStore() -> @forge/kvs Custom Entity Store
```

- `src/engine/` holds all domain logic. Every engine function takes `store` as its first argument (dependency injection).
- Adapters read the actor from the Forge context (`{ accountId: context.accountId, type: 'HUMAN' }`), validate input, call the engine and shape the response. Rovo/MCP adapters call read-only helpers only.
- Custom UI is bundled with esbuild into `static/*/dist`. This is a deliberate exception to the UI Kit default in `AGENTS.md`.

## 2. Engine modules

| Module | Responsibility |
| --- | --- |
| `storageAdapter.js` | Entity names, key builders, `cond` helpers, `assertValidTransaction` / `guardedTransact` (25 ops, unique keys), `createForgeStore()` wrapping `kvs.entity`, `kvs.transact`, `Filter`. |
| `actor.js` | `assertHumanActor`, `assertIssueKey`, `engineError`. |
| `dependencyGraph.js` | Static Apex DAG; `getTopology`, `getAsset`, `getUpstreamAssets`, `getDownstreamAssets`, `getImpactSet`. |
| `auditLedger.js` | `buildAuditEventOp`, `appendAuditEvent`, `listAuditEvents`. No update/delete. |
| `seedService.js` | `seedApexDataCenter`, `resetDemo`, status and switchgear constants. |
| `reservationEngine.js` | `reserveIsolation`, `releaseIsolation`, collision detection. |
| `safetyEngine.js` | Binding, padlocks, Live-Dead-Live, sign-offs, tamper simulator and clearance, `evaluateTransitionReadiness`, read-only helpers. |

### Store interface

```
get(entityName, key)            -> value | undefined
query(entityName, { index, partition, where, sort, limit, cursor }) -> { results: [{ key, value }], nextCursor }
transact(ops)                   -> all-or-nothing
op = { type: 'set' | 'delete' | 'check', entityName, key, value?, conditions? }
condition = { property, condition: 'EQUAL_TO' | ..., values: [...] }   // same shape as FilterConditions
```

Key prefixes (`reservation:`, `ticket:`, `audit:`) keep keys unique across entities within one transaction.

## 3. Topology

```
MAIN-FEED (isolation point) -> BUS-A -> BKR-402 (isolation point) -> PANEL-1 -> CH-01
                                                                          └-> P-04
```

`getImpactSet(asset)` walks upstream from the asset's parents and stops each path at the first isolation point. Impacted assets are everything downstream of those points, plus the target.

| Target | Isolation points | Locked assets |
| --- | --- | --- |
| CH-01 | BKR-402 | BKR-402, PANEL-1, CH-01, P-04 |
| P-04 | BKR-402 | BKR-402, PANEL-1, CH-01, P-04 |
| BKR-402 | MAIN-FEED | all six assets |

## 4. Data model (Custom Entity Store)

| Entity | Key | Attributes | Indexes |
| --- | --- | --- | --- |
| `reservations` | `reservation:<ASSET_ID>` | assetId, status (`AVAILABLE`/`RESERVED`/`TAMPER_HOLD`), activeTicketId (`NONE` when free), version, switchgearState, updatedAt | `by-status`, `by-ticket` |
| `ticket_safety` | `ticket:<ISSUE_KEY>` | issueKey, assetId, status (`BOUND`/`RESERVED`/`RELEASED`), version, isolationPoints, lockedAssets, padlocks, liveDeadLive, technicianSignoff, supervisorSignoff, updatedAt | `by-status`, `by-asset` |
| `audit_events` | `audit:<timestamp>:<uuid>` | timestamp, ticketId, assetId, actorAccountId, eventType, previousState, newState, details | `by-time`, `by-ticket` (partition ticketId, range timestamp), `by-asset` (partition assetId, range timestamp) |

KVS strings cannot be empty, so "no ticket" is stored as `NONE` and optional checklist fields are omitted rather than blank. Named indexes have exactly one range attribute.

Switchgear states: `CLOSED / ENERGIZED` (seed), `OPEN / LOCKED` (padlock recorded), `CLOSED / 480V` (tamper simulated), `N/A` for non-switchgear assets. These are recorded digital states, not live readings.

## 5. Transactions and concurrency

- Every write goes through `guardedTransact`, which rejects empty lists, more than 25 operations, duplicate keys and malformed operations before calling the store.
- Reservation row writes carry conditions on `version`, `status` and `activeTicketId`; ticket writes carry a `version` condition. A concurrent change makes the whole transaction fail.
- Reserve = N row sets + ticket set + `LOCK_RESERVED` (6 ops max for Apex). Release is the same shape with `LOCK_RELEASED`.
- `LOCK_REQUESTED` and `CONFLICT_DETECTED` are separate single-op writes, so a conflict is logged even though the reservation aborted.
- Audit timestamps are strictly increasing within an invocation so the timestamp indexes keep write order.

## 6. Checklist and readiness

Order: bind -> reserve -> padlock per isolation point -> Live-Dead-Live -> technician -> supervisor. The engine rejects a same-person supervisor unless the caller passes `allowSingleUserDemo: true` (the resolver does, for solo judges); such a sign-off carries `singleUserDemoSignOff: true`.

`evaluateTransitionReadiness(store, issueKey)` reports `missingChecks` from `TICKET_BOUND`, `ISOLATION_RESERVED`, `PADLOCK_SERIAL`, `LIVE_DEAD_LIVE_0V`, `TECHNICIAN_SIGNOFF`, `SUPERVISOR_SIGNOFF`, plus `conflicts` and `tamperHolds`. Any thrown error returns `allowed: false` with a message (fail closed).

## 6a. Adapters

| Adapter | File | Notes |
| --- | --- | --- |
| Resolvers | `src/resolvers/index.js` | `makeResolver` handlers. Actor from `req.context.accountId` only (`AUTH_REQUIRED` otherwise). Envelope `{ ok, data }` / `{ ok: false, error: { code, message } }`. Issue key from `context.extension.issue.key` then payload; project key from context, payload, then `ADCEO`. |
| Validator | `src/validators/safetyValidator.js` | Looks up the destination status category with `asApp().requestJira(/rest/api/3/status/{id})`; In Progress = category key `indeterminate` or id 4. Accepts string, number or `{ id }` status IDs and a missing `from` (create transition). Calls `evaluateWorkflowTransition` (returns a `reason` for logs only). |
| Rovo/MCP | `src/rovo/actions.js` | Read-only helpers through a store whose `transact` throws. Adds `safetyNotice`. |

Each adapter exposes a `create*` factory so tests inject the in-memory store (`test-support/memoryStore.js`).

## 7a. Custom UI

| Surface | Module | Resolvers used |
| --- | --- | --- |
| Maintenance Ticket Panel (`static/issue-panel`) | `jira:issuePanel` | `getTicketPanel`, `seedFacility`, `bindTicketAsset`, `reserveIsolation`, `recordPadlock`, `verifyLiveDeadLive`, `signOffTechnician`, `signOffSupervisor`, `releaseIsolation` |
| Facility Dashboard (`static/dashboard`) | `jira:projectPage` | `getFacilityDashboard`, `seedFacility`, `simulateTamper`, `clearTamperHold` |

- The UIs render engine output only. Display states (`ENERGIZED`, `RESERVED`, `VERIFIED_ZERO_ENERGY`, `TAMPER_HOLD`), facility status (`NORMAL_ENERGIZED`, `ISOLATION_ACTIVE`, `CONFLICT_DETECTED`, `CRITICAL_TAMPER_HOLD`), lock roles and per-asset upstream/downstream/impact data come from `getFacilityDashboard` and `getTicketPanel`. `VERIFIED_ZERO_ENERGY` means the owning ticket passes readiness; it describes the digital record, not a field measurement.
- Live-Dead-Live is entered as three typed readings plus an instrument ID and an explicit attestation checkbox. The UI never pre-fills readings.
- CSP: `index.html` loads only `./app.js` and `./styles.css`; no inline scripts, styles or handlers; listeners are attached in JS; DOM is built with `textContent`/`setAttribute` (no `innerHTML`). No external fonts, scripts or egress.
- Build: `npm run build:ui` (`scripts/build-ui.mjs`) bundles `src/app.js` with esbuild (IIFE, ES2020, minified) and writes `dist/styles.css` as `static/shared/base.css` + the surface CSS. `test/ui-build.test.js` checks the output.

## 7. Tamper simulator

`simulateTamper({ breakerId })` requires a reserved breaker recorded as `OPEN / LOCKED`. It writes `TAMPER_HOLD` on the breaker and its downstream rows, sets the breaker to `CLOSED / 480V`, and logs `TAMPER_SIMULATED` with `details.label = 'SIMULATION'`. `clearTamperHold` restores rows, drops Live-Dead-Live and sign-offs from affected tickets, and logs `LOCK_RESERVED` with reason `TAMPER_HOLD_CLEARED`. The engine refuses `simulateTamper` unless `demoMode: true`; the resolver passes it and tags responses `simulated: true`. Supervisor role checks against Jira project roles are not implemented yet.

## 8. Jira and Rovo modules

- `jira:projectPage` `loto-dashboard`, `jira:issuePanel` `loto-issue-panel`: Custom UI, resolver `resolver`.
- `jira:workflowValidator` `loto-isolation-validator` (shown as *Electrical LOTO Safety Gate*): function `validate-isolation`, company-managed projects.
- `rovo:agent` `loto-assistant` and `rovo:mcp` `loto-mcp`: actions `get-facility-status`, `check-isolation-impact`, `get-ticket-safety-status`, all `actionVerb: GET`.
- `app.rovo`: `tag: eloto`, description and keywords for discovery.

## 9. Permissions

`storage:app`, `read:jira-work`. No egress. (`read:jira-user` was removed as unused before the Marketplace submission.)

## 10. Two-App-ID Marketplace setup

App 1 (current `app.id`) for development and judging; App 2 (later `forge register`) for the listing. Same source, `app.id` swapped at deploy time.

## 11. Testing

`npm test` runs `node --test`. `test/engine.test.js` builds an in-memory store whose schema is parsed from `manifest.yml`, and which enforces attribute types, conditional all-or-nothing transactions, unique keys and the 25-operation ceiling.
