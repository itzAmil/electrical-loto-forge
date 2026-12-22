# Electrical LOTO Control

A Forge app for Jira Cloud that coordinates electrical lockout/tagout (LOTO) work. It reserves isolation points per Jira work item, detects simultaneous-operations (SimOps) conflicts between work items, tracks padlocks, Live-Dead-Live verification and sign-offs, and blocks workflow transitions until every human check is complete.

Built for Codegeist 2026. It runs entirely on Forge: there are no external servers, databases or egress.

## Safety boundary

> Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. Physical safety remains the responsibility of qualified personnel following site procedures and applicable regulations.

- Every sign-off, padlock serial, Live-Dead-Live reading, reservation and release is entered by a person. The identity comes from the Forge context.
- Rovo and MCP tools are read-only.
- `audit_events` is append-only at the application level (the app has no update or delete path). It is not hardware-backed or cryptographically immutable.
- The Switchgear Tamper Simulator is a labeled demo feature. It changes demo reservation state only.

## Sample topology: Apex Data Center

```
MAIN-FEED -> BUS-A -> BKR-402 -> PANEL-1 -> CH-01
                                        â””-> P-04
```

`MAIN-FEED` and `BKR-402` are isolation points. Isolating `CH-01` or `P-04` requires locking `BKR-402`, which de-energizes `PANEL-1`, `CH-01` and `P-04`. So two work items on `CH-01` and `P-04` conflict, and the engine blocks the second one.

## Project layout

| Path | Contents |
| --- | --- |
| `src/engine/` | All domain logic (topology, reservations, safety checks, audit ledger, seed). |
| `src/resolvers/`, `src/validators/`, `src/rovo/` | Thin adapters over the engine. |
| `static/dashboard/`, `static/issue-panel/` | Custom UI sources (`src/`) and build output (`dist/`) for the Facility Dashboard and Maintenance Ticket Panel. |
| `static/shared/` | Shared UI helpers (safe DOM building, status vocabulary, formatting) and base CSS. |
| `scripts/build-ui.mjs` | esbuild pipeline: bundles `app.js`, copies `index.html`, merges CSS. |
| `test/` | Unit tests with an in-memory Custom Entity Store mock. |
| `.kiro/specs/electrical-loto/` | Requirements, design and task list. |

## Develop and test

```powershell
npm install
npm run build:ui   # bundle both Custom UIs into static/*/dist
npm test          # node --test (UI checks need build:ui first)
forge lint
```

## Deploy and install

```powershell
forge deploy --non-interactive -e development
forge install --non-interactive --site <your-site>.atlassian.net --product jira --environment development
```

Re-run the install with `--upgrade` after changing scopes or permissions. Custom Entity Store indexes take a few minutes to build after a deploy, and installation waits for them.

## Attach the workflow validator (company-managed projects)

The validator is registered for company-managed projects (the Forge default).

1. In the project, go to **Project settings > Workflows** and edit the workflow.
2. Select the transition to guard, for example **Start Work**.
3. Add a validator and choose **Electrical LOTO Safety Gate**.
4. Publish the workflow.

How the validator decides:

- Work items not bound to an asset always pass.
- Transitions into an **In Progress** category status need the full checklist: isolation reserved with no conflicts or tamper holds, padlocks recorded, Live-Dead-Live at 0.0 V, and Field Technician and Electrical Supervisor sign-offs.
- Other transitions are blocked only by a tamper hold or an unresolved SimOps conflict.
- If the app cannot load its data, it blocks the transition.

On a single-user test site the same person may sign as supervisor. That sign-off is marked `singleUserDemoSignOff: true`.

## Enable the MCP tools for external AI clients

The tools are available to Rovo custom agents once the app is installed. External MCP clients are off by default:

1. In **Atlassian Administration**, go to **Apps > Sites > your site > Connected apps**.
2. Open **Electrical LOTO Control**, open the app details, and turn on the tools to expose.
3. Point the MCP client at `https://mcp.atlassian.com/forge/<appId>`, where `<appId>` is the UUID after `ari:cloud:ecosystem::app/` in `manifest.yml`.

## Status and docs

- Development build: installed on the demo site, verified for the SimOps conflict and the workflow gate. Production build: deployed, distribution via the Forge developer console link.
- `docs/LIVE_VERIFICATION.md`: live test runbook, MCP endpoint and logs. `docs/DEMO_SCRIPT.md`: demo script. `docs/DEVPOST_SUBMISSION.md`: submission text.
- Two Forge apps are built from this source. `app-ids.json` holds both IDs and `npm run app:status|app:primary|app:marketplace` switches `manifest.yml` between them (the committed manifest always uses the primary). The Marketplace app (`d93fa47a-…`) is registered and deployed to production; listing steps are in `docs/MARKETPLACE_LISTING.md`.
