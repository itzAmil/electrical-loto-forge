# Marketplace listing runbook (free app, vendor Amil Gauri)

Goal: list the Marketplace build of Electrical LOTO Control as a **free** Jira Cloud app and capture the Marketplace review ticket link before the Devpost deadline.

Both apps are built from the same source; only `app.id` differs (`app-ids.json`, `npm run app:status|app:primary|app:marketplace`). The committed manifest always uses **primary**.

| App | Use | App ID | Production |
| --- | --- | --- | --- |
| primary | development, demo, judging (dev install on one-atlas-avku) | `ari:cloud:ecosystem::app/a12ea40a-9d12-4df6-89b1-5d1cd5645722` | 3.0.0, not installed |
| marketplace | Marketplace listing | `ari:cloud:ecosystem::app/d93fa47a-31e2-4c15-a578-38357ae28cea` | 2.0.0, not installed |

Developer Space: **Electrical LOTO Control** (`cdafe043-a8bd-49bb-a260-eae975f6a4b5`).
Scopes: `storage:app`, `read:jira-work`. Egress: none. Runs on Atlassian: eligible (both apps).

Source: [List a Forge app on the Atlassian Marketplace](https://developer.atlassian.com/platform/marketplace/listing-forge-apps/). Portal labels change from time to time; if one differs, use the closest match.

---

## Checklist

### 1. Developer console (marketplace app)
- [ ] Open https://developer.atlassian.com/console/myapps/d93fa47a-31e2-4c15-a578-38357ae28cea
- [ ] **Distribution** → enable sharing and fill in the required fields (vendor/contact, privacy policy URL, the "personal data" questions). Save.
- [ ] Publish the **Developer Space** to the Marketplace as the listing guide describes (this links the space to your vendor profile **Amil Gauri**; create the vendor in the partner portal first if asked).
- [ ] Do **not** install the marketplace app on one-atlas-avku, and do not share its distribution link: once listed, Marketplace apps can't be distributed by link. Judges use the primary development install.

### 2. Vendor profile (Partner Portal)
- [ ] Open https://marketplace.atlassian.com/manage and sign in with the same Atlassian account (`itzamilgauri@gmail.com`).
- [ ] Confirm or create the partner/vendor **Amil Gauri** with a support contact email.
- [ ] Have a public **privacy policy URL** and a **support URL** (a GitHub README section or a simple page works). **TODO:** `__________` / `__________`

### 3. Create the listing
- [ ] **Create new app** (or **List a new app**) → choose the Forge app **Electrical LOTO Control** (`d93fa47a-…`) from the Developer Space.
- [ ] Hosting: **Cloud**, Atlassian app: **Jira**.
- [ ] Payment model: **Free**.
- [ ] **Name:** Electrical LOTO Control
- [ ] **Tagline:** Atomic electrical lockout coordination inside Jira
- [ ] **Summary / description / highlights:** copy from `docs/DEVPOST_SUBMISSION.md` (What it does). Include the safety boundary sentence verbatim:
  > Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. Physical safety remains the responsibility of qualified personnel following site procedures and applicable regulations.
- [ ] Do **not** describe the audit ledger as tamper-proof or immutable; use "append-only".
- [ ] State that the tamper simulator is a labeled demo feature and that a same-person supervisor sign-off is marked as a demo solo sign-off.
- [ ] **Logo** (144×144) and **banner** (1120×548) images. **TODO**
- [ ] **Screenshots** (at least 3): dashboard SVG map, issue panel checklist, SimOps conflict banner, tamper hold, audit ledger.
- [ ] Category: e.g. *IT & Helpdesk* / *Workflow*. Keywords: `loto`, `electrical`, `simops`, `isolation`, `safety`.
- [ ] Documentation link: repository README (**TODO** repo URL). Support link: your support URL.

### 4. Privacy & Security tab (be accurate)
- [ ] Data storage: **Forge hosted storage (Custom Entity Store), Runs on Atlassian**; no data leaves Atlassian; no egress.
- [ ] Personal data stored: **Atlassian account IDs** of the people who record padlocks, Live-Dead-Live tests and sign-offs, and of actors in the audit log, plus Jira issue keys and the facility asset IDs. No names, emails or other profile data.
- [ ] Retention: kept until the app is uninstalled or the demo is reset. Audit events are append-only: the app does not update or delete them. The app does not currently call the Personal data reporting API. Answer the questionnaire to match this exactly.
- [ ] Scope justifications:
  - `storage:app`: stores isolation reservations, ticket checklists and the audit ledger.
  - `read:jira-work`: the workflow validator reads the destination status category (and, if needed, the issue key) to decide whether a transition enters active work.
- [ ] Remote hosts: **none**.
- [ ] AI: the Rovo agent and MCP tools are read-only (`GET` actions); they cannot change data.

### 5. Submit and capture the ticket
- [ ] Select **Submit for approval**.
- [ ] Atlassian creates a review ticket (usually in the AMKT/Marketplace service desk); the link arrives by email and appears on the listing's approval status. Save it here: **Review ticket:** `__________`
- [ ] Paste the same link into `docs/DEVPOST_SUBMISSION.md` (the TODO under "Honest status") and into Devpost.
- [ ] Atlassian aims to decide within about a week; the deadline only needs the ticket link, not approval.

---

## Re-deploying the marketplace app later

```powershell
npm run app:marketplace
npm run build:ui
forge lint
forge deploy --non-interactive -e production
npm run app:primary
```

If a change modifies scopes, Forge requires `--approve MAJOR_VERSION_RULE` and creates a new major version. Always finish with `npm run app:primary`.

## Known gaps a reviewer may raise
- The app stores account IDs and does not run the Personal data reporting flow (kept this way on purpose to avoid egress and preserve append-only audit). Answer the privacy questions accurately; be ready to add reporting if review requires it.
- The demo features (tamper simulator, same-person supervisor sign-off) ship in the listing; both are labeled in the UI.
- The `rovo:agent` passed Atlassian's deploy-time screening on both apps; screening is at Atlassian's discretion and can change.

## Marketplace Review Ticket
- **Ticket ID:** ECOHELP-201613
- **URL:** http://go.atlassian.com/marketplace-support/ECOHELP-201613
- **Submitted:** 2026-12-22 (v2.0.0)
