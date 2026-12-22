# Devpost submission: Electrical LOTO Control

Paste each section into the matching Devpost field. Items marked **TODO** need your input.

## Name
Electrical LOTO Control

## Tagline (under 60 characters)
Atomic electrical lockout coordination inside Jira

## Inspiration
Maintenance crews that work on shared electrical equipment have to agree on who isolates what, and when. Two work orders that touch the same breaker can quietly collide, and a lockout checklist living in a spreadsheet is easy to skip. We wanted that coordination to live where the work orders already are: Jira.

## What it does
Electrical LOTO Control is a Forge app for Jira Cloud that coordinates electrical lockout/tagout work on a sample facility, the Apex Data Center.

- **Impact analysis.** For any asset, it works out which isolation points must be locked and which downstream equipment loses power.
- **Atomic SimOps reservation.** Reserving isolation for a work item locks every affected asset in one conditional transaction. If another ticket already holds any of them, nothing changes and the app names the conflicting ticket and assets.
- **Human checklist.** A padlock serial per isolation point, a Live-Dead-Live test (the dead reading must be exactly 0.0 V), and Field Technician and Electrical Supervisor sign-offs. Every one is entered by a signed-in person; the actor comes from the Forge context, never from the request.
- **Workflow gate.** *Electrical LOTO Safety Gate* is a `jira:workflowValidator` that blocks the transition into In Progress until the checklist is complete, and blocks any bound ticket while a tamper hold or conflict exists.
- **Labeled tamper simulator.** A demo control flips a locked breaker to CLOSED / 480V, puts it and everything downstream on hold, and blocks the gate. It is clearly marked as a simulation, not live SCADA.
- **Control-room dashboard.** An SVG single-line map with click-to-inspect blast radius, KPIs, reservations, alerts and the audit ledger.
- **Read-only Rovo agent and MCP tools.** *Electrical Safety Copilot* and three MCP tools answer questions about facility status, isolation impact and ticket status. They cannot change anything.
- **Append-only audit ledger.** The app has no update or delete path for audit events.

## Safety boundary
Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. Physical safety remains the responsibility of qualified personnel following site procedures and applicable regulations.

## How we built it
- **Forge-native.** Custom UI for the dashboard (`jira:projectPage`) and issue panel (`jira:issuePanel`), `jira:workflowValidator`, `rovo:agent`, `rovo:mcp` and three `GET` actions. No external servers, databases or egress.
- **Storage.** `@forge/kvs` Custom Entity Store with three entities (`reservations`, `ticket_safety`, `audit_events`). Every write goes through one guard that rejects transactions over 25 operations or with duplicate keys, then uses conditional writes so a concurrent change aborts the whole transaction.
- **Architecture.** All domain rules live in `src/engine/`. The resolvers, validator and Rovo/MCP handlers are thin adapters, so the same readiness check serves the issue panel and the workflow gate.
- **Testing.** 67 `node --test` tests run against an in-memory store that enforces conditional transactions, unique keys, the 25-operation ceiling and the manifest's entity schema.
- **UI.** esbuild bundles each surface locally. No inline scripts or handlers, no `innerHTML`, no external fonts or scripts.

## Challenges we ran into
- Getting a multi-asset reservation to be genuinely all-or-nothing with conditional transactions, and proving it with a test where a second ticket wins the race.
- Forge's `rovo:agent` screening rejected our first agent description until we described it plainly as a read-only status assistant.
- The documented Jira and Rovo payload shapes differ from what a model extracts, so the handlers accept several shapes and prefer deterministic context.

## Accomplishments we're proud of
- The conflict case works end to end in a real Jira workflow: ADCEOC-2 is blocked by ADCEOC-1, and the gate blocks and then passes `ADCEOC-1` once the checklist is complete, confirmed in `forge logs`.
- Nothing safety-critical can be done by an agent or an automation.
- It passes `forge lint` and is eligible for the Runs on Atlassian program.

## What we learned
Forge's conditional transactions are enough to build real coordination logic without any external database, and keeping the rules in one engine module keeps the UI, validator and agent consistent.

## What's next
Project-role checks for the supervisor role, importing a site's real one-line diagram, a Marketplace listing, and more topologies than the single sample.

## Built with
Forge, Jira Cloud, Rovo, Rovo MCP, JavaScript, `@forge/kvs` Custom Entity Store, esbuild, Node.js test runner.

## Try it
- **Judges' install:** the development build is installed on `one-atlas-avku.atlassian.net` (project ADCEOC). **TODO:** add judge access instructions or credentials through Devpost's testing-instructions field.
- **Marketplace:** free listing submitted for review: **TODO** review ticket link.
- **Install your own copy:** the production build is deployed. Use the distribution link in the developer console: https://developer.atlassian.com/console/myapps/a12ea40a-9d12-4df6-89b1-5d1cd5645722/manage/distribution
- **Walkthrough:** `docs/LIVE_VERIFICATION.md` has exact steps, the MCP URL and test prompts. `docs/DEMO_SCRIPT.md` has the demo script.

## Testing instructions (Devpost field)
1. Open the ADCEOC project on the demo site and select **Electrical LOTO Control** in the project sidebar (or under Apps). Select **Seed Apex Data Center** if prompted.
2. Open `ADCEOC-1`, find the **Electrical LOTO Safety** panel, bind **CH-01** and **Reserve Isolation**.
3. Open `ADCEOC-2`, bind **P-04** and reserve. You should see a SimOps conflict naming `ADCEOC-1`.
4. On `ADCEOC-1` try moving to In Progress (blocked), complete the checklist (padlock, Live-Dead-Live 480 / 0.0 / 480, both sign-offs), then move again (passes).
5. On the dashboard use the Tamper Simulator on BKR-402 and watch both surfaces alert.
6. The single-user site marks a same-person supervisor sign-off as a *demo solo sign-off*.

## Links
- Repository: **TODO**
- Video (about 3 minutes): **TODO**
- Demo site: https://one-atlas-avku.atlassian.net

## Honest status
- Verified live on the development site: the SimOps conflict, the workflow gate blocking and then passing, and the Rovo agent and MCP tools being enabled.
- Not yet verified live at the time of writing: the tamper simulator page, and the exact answers of the three Rovo prompts.
- The production build is deployed but not installed on a site.
- A second App ID for the free Marketplace listing is registered and deployed to production (`d93fa47a-31e2-4c15-a578-38357ae28cea`). Marketplace review ticket: **TODO** (add after submitting).

## Marketplace Review Ticket
- **Ticket ID:** ECOHELP-201613
- **URL:** http://go.atlassian.com/marketplace-support/ECOHELP-201613
- **Submitted:** 2026-12-22 (v2.0.0)
