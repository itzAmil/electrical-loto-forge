# Tasks: Electrical LOTO Control

Status key: `[x]` done, `[ ]` not started.

- [x] **Task 1: Project setup**
  - Folders, spec documents, dependencies, stub exports, placeholder `dist` files.
  - `manifest.yml` with entities, resources, modules, permissions and `app.rovo`. `AGENTS.md` rules, `README.md`.

- [x] **Task 2: Shared electrical intelligence engine + unit tests**
  - `src/engine/` modules and `test/engine.test.js` with the in-memory Custom Entity Store.

- [x] **Task 3: Thin adapters, adapter tests, first deploy**
  - Resolvers, workflow validator, Rovo/MCP actions, `src/index.js`; `test/adapters.test.js`; deploy + install to development.

- [x] **Task 4: Facility Dashboard Custom UI (`jira:projectPage`)**
  - KPI strip, SVG single-line map with blast-radius inspector, labeled tamper simulator, reservations, alerts and audit ledger.

- [x] **Task 5: Maintenance Ticket Panel Custom UI (`jira:issuePanel`)** + esbuild pipeline
  - Binding and electrical chain, conflict and tamper banners, safety pre-check, lockout actions, audit trail, gate setup note.
  - `scripts/build-ui.mjs`, `static/shared/`, `test/ui-build.test.js`.

- [x] **Task 6: Workflow validator setup and live verification** (verified on ADCEOC; tamper step still to run from the project page)
  - Attach *Electrical LOTO Safety Gate* to a company-managed workflow on the demo site and verify blocking/passing live.

- [x] **Task 7: Rovo agent and MCP verification**
  - Check the read-only actions in Rovo and the Connected Apps MCP toggle.

- [ ] **Task 8: Production deploy and Marketplace submission** (listing submission left)
  - [x] Development install on one-atlas-avku.atlassian.net kept; primary production shared through the console distribution link.
  - [x] Second App ID registered: `ari:cloud:ecosystem::app/d93fa47a-31e2-4c15-a578-38357ae28cea` (Developer Space `cdafe043-…`).
  - [x] `app-ids.json` + `scripts/use-app-id.mjs` + `test/app-ids.test.js`.
  - [x] Removed unused `read:jira-user`. Production deployed: primary 3.0.0, marketplace 2.0.0, both Runs on Atlassian eligible, indexes ACTIVE.
  - [x] Decisions: personal data handling stays as-is (described in the listing); demo features stay.
  - [ ] Submit the free listing in the Partner Portal and record the review ticket link (`docs/MARKETPLACE_LISTING.md`).

- [x] **Task 9: Demo and submission (documents)**
  - `docs/DEMO_SCRIPT.md`, `docs/DEVPOST_SUBMISSION.md`, `docs/LIVE_VERIFICATION.md`.
  - Open items for the team: record the video, add the repository link, add judge access details, run the tamper simulator once on the live project page.
