# Requirements: Electrical LOTO Control

Forge app name: **Electrical LOTO Control**
Product name: Electrical Safety Intelligence & Isolation Coordination Platform
Target: Codegeist 2026, Jira Cloud (with Rovo). Free app.

## 1. Purpose

Coordinate electrical lockout/tagout (LOTO) work inside Jira. The app binds a Jira work item to an electrical asset, computes which isolation points must be locked and which assets lose power, reserves that isolation atomically so two work items cannot hold overlapping isolation (SimOps conflicts), and tracks the human checklist (padlocks, Live-Dead-Live, sign-offs) that gates workflow transitions.

**Safety boundary:** Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. Physical safety remains the responsibility of qualified personnel following site procedures and applicable regulations.

## 2. Platform constraints

- R2.1 100% Forge-native: no external servers, databases, egress or Forge Remote.
- R2.2 All domain logic lives in `src/engine/`. Resolvers, the workflow validator and Rovo/MCP handlers are thin adapters.
- R2.3 Storage is the `@forge/kvs` Custom Entity Store. Every `kvs.transact()` has at most **25 operations** with **unique keys**, enforced by an engine guard before the call.
- R2.4 Runtime Node.js 24.x, arm64, 256 MB.

## 3. Sample data: Apex Data Center

- R3.1 The app ships one static topology (DAG): `MAIN-FEED -> BUS-A -> BKR-402 -> PANEL-1 -> CH-01` and `PANEL-1 -> P-04`. `MAIN-FEED` and `BKR-402` are isolation points.
- R3.2 A one-click seed creates one reservation row per asset (`reservation:<ASSET_ID>`, `status: AVAILABLE`, `activeTicketId: NONE`, `version: 0`).
- R3.3 A clean demo reset deletes demo ticket records and re-seeds reservations. It never modifies or deletes audit events.

## 4. Functional requirements

### 4.1 Impact analysis
- R4.1 For an asset, the engine returns the deduplicated isolation points (nearest upstream isolation point on every path), the downstream impacted assets, and the lock role of each locked asset (`ISOLATION_POINT`, `WORK_ASSET`, `DOWNSTREAM_IMPACTED`).

### 4.2 Atomic SimOps reservation
- R4.2 Reserving isolation for a bound work item updates every locked reservation row, the ticket record and the audit ledger in one conditional transaction.
- R4.3 If any row is held by another ticket or is in `TAMPER_HOLD`, the reservation aborts without changing any existing lock, logs `CONFLICT_DETECTED`, and returns the conflicting ticket keys and assets.
- R4.4 A concurrent writer that wins a race makes the transaction fail on its conditions; the engine re-reads and reports the conflict.
- R4.5 Release verifies that the ticket owns every row, is blocked by an active tamper hold, restores rows to `AVAILABLE`, and logs `LOCK_RELEASED`.

### 4.3 Human checklist
- R4.6 Steps: bind work item to asset; reserve isolation; record a padlock serial per isolation point; Live-Dead-Live test; Field Technician sign-off; Electrical Supervisor sign-off.
- R4.7 Live-Dead-Live: live check before and after must read above 0 V; the dead reading must be exactly **0.0 V** (`0`, `0.0`, `0.00`, `0.000`). Any other value is rejected and nothing is written. Success logs `LIVE_DEAD_LIVE_VERIFIED`.
- R4.8 Every safety action needs a human actor: a non-empty `accountId` taken from the Forge context and actor type `HUMAN`. Agents, automation and app identities are rejected.
- R4.9 The supervisor signs after the technician and should be a different account. **Single-user judge compatibility:** the resolver allows the same authenticated human to sign as supervisor so a solo judge can finish the walkthrough; that sign-off is stored and returned with `singleUserDemoSignOff: true`. Agents can never sign.

### 4.4 Transition readiness
- R4.10 One shared check, `evaluateTransitionReadiness`, serves the issue panel pre-check and `jira:workflowValidator`. It returns `{ allowed, missingChecks, conflicts, tamperHolds, errorMessage }` and fails closed on any error.
- R4.10a The validator returns only `{ result: true }` or `{ result: false, errorMessage }`. A payload without an issue key and work items not bound to an asset pass. Transitions into active work (destination status category In Progress) need the full checklist. Other transitions are blocked only by a tamper hold or a SimOps conflict on a ticket that has not released its isolation. Storage errors block. Each invocation logs one `[LOTO-VALIDATOR]` line (issue key, status IDs, target status category, allowed, reason) with no account IDs; error messages are capped at 450 characters.

### 4.5 Switchgear Tamper Simulator (labeled SIMULATION)
- R4.11 A labeled demo action flips a reserved, padlocked breaker (for example `BKR-402`) from `OPEN / LOCKED` to `CLOSED / 480V`, puts the breaker and all downstream assets into `TAMPER_HOLD`, and logs `TAMPER_SIMULATED`. Transitions are blocked immediately.
- R4.12 An Electrical Supervisor clears the hold. Rows return to `RESERVED` (or `AVAILABLE`), and affected tickets must redo Live-Dead-Live and both sign-offs. Logged as `LOCK_RESERVED` with reason `TAMPER_HOLD_CLEARED`.

### 4.6 Audit ledger
- R4.13 `audit_events` is append-only at the application level: the app exposes a writer and a reader, and no update or delete path. The app must not claim hardware or cryptographic immutability.
- R4.14 Allowed event types: `LOCK_REQUESTED`, `CONFLICT_DETECTED`, `LOCK_RESERVED`, `LIVE_DEAD_LIVE_VERIFIED`, `TAMPER_SIMULATED`, `LOCK_RELEASED`.
- R4.15 Every record has `timestamp`, `ticketId`, `assetId`, `actorAccountId`, `eventType`, `previousState`, `newState`.
- R4.16 Padlock serials and sign-offs are stored on the ticket record with the `accountId` and time. They have no separate audit event type.

### 4.7 Jira and Rovo surfaces
- R4.17 `jira:projectPage` (Custom UI): facility status, reservations, conflicts, audit viewer, seed/reset and tamper simulator (labeled).
- R4.18 `jira:issuePanel` (Custom UI): checklist for the work item and readiness pre-check.
- R4.19 `jira:workflowValidator` (company-managed projects): blocks the configured transition unless readiness is `allowed`.
- R4.20 `rovo:agent` and `rovo:mcp`: read-only `GET` actions only (`get-facility-status`, `check-isolation-impact`, `get-ticket-safety-status`). Every response includes a `safetyNotice` saying AI insights are read-only and approvals are completed by qualified people in Jira. Responses are compact JSON without account IDs; inputs are read top-level with `payload.context.jira` as fallback for the issue/project key; each call logs one `[LOTO-ROVO]` line.
- R4.21 The tamper simulator only runs when the adapter passes `demoMode: true`; its responses are tagged `simulated: true`, `label: SIMULATION`.

## 5. Non-functional
- R5.1 Least-privilege scopes: `storage:app`, `read:jira-work`.
- R5.2 Engine unit tests run with `node --test` against an in-memory store that enforces conditional transactions, unique keys and the 25-operation ceiling.
- R5.3 UI does not rely on color alone for status.

## 6. Distribution
- R6.1 Two App IDs: the current `app.id` for development and judging, a second one (created later with `forge register`) for the Marketplace listing. Same source; only `app.id` differs.
- R6.2 `app.rovo` metadata is defined (`tag: eloto`), as required for `rovo:mcp` from 5 Jan 2027.
