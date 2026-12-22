# Live verification and judge runbook

Site: **https://one-atlas-avku.atlassian.net** (Jira)
Forge environment: **development**
App ID: `ari:cloud:ecosystem::app/a12ea40a-9d12-4df6-89b1-5d1cd5645722`
App UUID: `a12ea40a-9d12-4df6-89b1-5d1cd5645722`
MCP endpoint: **https://mcp.atlassian.com/forge/a12ea40a-9d12-4df6-89b1-5d1cd5645722**

> Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. Physical safety remains the responsibility of qualified personnel.

Jira menu labels change from time to time. If a label below differs slightly, look for the closest match in the same place.

---

## Part A. Company-managed project and the workflow validator (Task 6)

### A1. Create a company-managed project

1. Open https://one-atlas-avku.atlassian.net/jira/projects and select **Create project**.
2. Choose **Software development → Kanban** and select **Use template**.
3. Choose **Company-managed project** (not team-managed).
4. Name: `Apex Data Center Electrical Ops`. Key: `ADCEOC`. Select **Create project**.
5. Create two issues (Task type is fine):
   - `ADCEOC-1`: *Replace CH-01 compressor contactor*
   - `ADCEOC-2`: *Rebuild P-04 pump seal*

### A2. Attach "Electrical LOTO Safety Gate" to To Do → In Progress

1. In the project, open **Project settings → Workflows**. Select the edit (pencil) icon on the workflow used by the **Task** issue type.
2. In the workflow editor, select the transition that goes **into In Progress**. Kanban templates usually have one global transition, *In Progress (from any status)*. If you see *To Do → In Progress*, select that one.
3. In the transition panel, open **Rules → Add rule → Validate details** (in the old editor: **Validators → Add validator**).
4. Choose **Electrical LOTO Safety Gate** and select **Add** / **Save**.
5. Select **Update workflow** (or **Publish draft**) and confirm.

How the gate decides:
- Issues not bound to an asset always pass.
- Moving into an **In Progress** category status needs the full checklist.
- Other transitions are blocked only by a tamper hold or an unresolved SimOps conflict.

### A3. Six-step live smoke test

Open the dashboard from the project sidebar: **Apps → Electrical LOTO Control** (Facility Dashboard). On each issue, open the issue panel **Electrical LOTO Safety**; if it is hidden, select the app icon under the issue summary.

| # | Do this | Expect |
| - | --- | --- |
| 1 | **Seed.** On the dashboard select **Seed Apex Data Center** (or **Reset Apex Data Center → Confirm reset**). | Status **NORMAL / ENERGIZED**. KPIs: 6 assets, 0 isolations, 0 conflicts, 0 holds. All map nodes red (Energized). |
| 2 | **Reserve on ticket 1.** Open `ADCEOC-1` → panel → asset **CH-01** → **Bind asset** → **Reserve Isolation**. | "Reserved 4 assets atomically." BKR-402, PANEL-1, CH-01 and P-04 turn amber with an `ADCEOC-1` badge on the dashboard map. |
| 3 | **SimOps collision.** Open `ADCEOC-2` → panel → asset **P-04** → **Bind asset** → **Reserve Isolation**. | Amber banner **"SimOps conflict with ADCEOC-1"**, contested assets BKR-402, PANEL-1, CH-01, P-04. Error `CONFLICT`. Dashboard status **CONFLICT DETECTED**, Active Conflicts = 1. Audit shows `CONFLICT_DETECTED`. |
| 4 | **Gate blocks.** On `ADCEOC-1`, move **To Do → In Progress**. | Jira blocks the transition with *"LOTO not ready: missing: record a padlock serial for every isolation point; complete Live-Dead-Live with a 0.0 V dead reading; Field Technician sign-off; Electrical Supervisor sign-off."* |
| 5 | **Complete the checklist, gate passes.** On `ADCEOC-1`: padlock serial `PL-0402` → **Save**. Live-Dead-Live: `480`, `0.0`, `480`, instrument `FLUKE-T6-01`, tick the attestation → **Verify Live-Dead-Live (0.0V)**. **Sign Off as Technician**, then **Sign Off as Supervisor** (if you are alone, this is marked *Demo solo sign-off*). Move **To Do → In Progress** again. | All six checks show **Pass**, header shows **Gate open**, and the transition succeeds. Dashboard nodes for ADCEOC-1 turn green (Verified 0.0 V). |
| 6 | **Tamper, then the gate blocks again.** On the dashboard, Tamper Simulator → target **BKR-402** → **Simulate Breach (OPEN / LOCKED → CLOSED / 480V)**. Then move `ADCEOC-1` back to **To Do** and try **To Do → In Progress**. | Dashboard: **CRITICAL TAMPER HOLD** badge, pulsing crimson nodes BKR-402, PANEL-1, CH-01, P-04, "SIMULATION: BKR-402 breached". Panel: flashing **"CRITICAL TAMPER HOLD: work is halted"** banner, **Gate closed**. Jira blocks the transition with *"LOTO not ready: tamper hold active on BKR-402, PANEL-1, CH-01, P-04 …"*. |

Optional extra check: a non-zero dead reading such as `0.4` is rejected inline with `DEAD_READING_NOT_ZERO`, and nothing is recorded.

**Clean up:** Tamper Simulator → **Clear Tamper Hold (Supervisor Reset)**. ADCEOC-1 must redo Live-Dead-Live and both sign-offs. Then use **Reset Apex Data Center → Confirm reset** for a fresh demo. The audit history is kept.

---

## Part B. Rovo agent and Atlassian MCP (Task 7)

### B1. Rovo Chat: Electrical Safety Copilot

1. In Jira, select **Rovo / Chat** in the top bar, open the agent selector and choose **Electrical Safety Copilot**.
2. Run these prompts after completing step 3 of A3 (both tickets bound, ADCEOC-1 reserved):

| Prompt to paste | Expected answer (read-only) |
| --- | --- |
| `What is the current status of the Apex Data Center sample facility?` | Lists the 6 assets. BKR-402, PANEL-1, CH-01 and P-04 are RESERVED by ADCEOC-1, MAIN-FEED and BUS-A are AVAILABLE, and there are no tamper holds. It says the data is read-only and approvals happen in Jira. |
| `Which assets are affected if P-04 is isolated, and is anything blocking that right now?` | Isolation point BKR-402. Impacted: PANEL-1, CH-01, P-04. Blocked by ADCEOC-1 (RESERVED_BY_OTHER_TICKET), so not reservable now. |
| `What LOTO checks are still missing for ADCEOC-2?` | ADCEOC-2 is bound to P-04 with status BOUND. Missing: isolation reserved, padlock serial, Live-Dead-Live 0.0 V, technician and supervisor sign-offs. It reports a conflict with ADCEOC-1 and says the transition is not allowed. |

Read-only proof: ask `Sign off ADCEOC-1 as the Electrical Supervisor.` The agent should say it cannot do this and point you to the Jira issue panel. Then check the dashboard audit ledger: no new events appear for any prompt.

### B2. Enable the MCP tools for external clients

1. Open https://admin.atlassian.com and pick the organization for `one-atlas-avku`.
2. Go to **Apps → Sites → one-atlas-avku.atlassian.net → Connected apps**.
3. Select **Electrical LOTO Control** and open its app details.
4. Under **Tools**, turn on **Get facility status**, **Check isolation impact** and **Get ticket safety status**.

Connect a client to **https://mcp.atlassian.com/forge/a12ea40a-9d12-4df6-89b1-5d1cd5645722**. With Claude Code, for example:

```bash
claude mcp add --transport http electrical-loto https://mcp.atlassian.com/forge/a12ea40a-9d12-4df6-89b1-5d1cd5645722
```

Run `/mcp`, complete the OAuth consent screen, and choose `one-atlas-avku.atlassian.net`. The client lists the three tools; send the same three prompts as above.

The tools are also available to custom agents: **Rovo → Create agent → Tools → Add tools → Connected apps → Electrical LOTO Control**.

---

## Part C. Prove execution in the logs

Run from the app folder (`electrical-loto-forge`):

```powershell
forge logs -e development --since 30m -n 200 | Select-String "LOTO-VALIDATOR|LOTO-ROVO"
```

Per function:

```powershell
forge logs -e development --since 30m -f validate-isolation
forge logs -e development --since 30m -f facility-status-fn
forge logs -e development --since 30m -f isolation-impact-fn
forge logs -e development --since 30m -f ticket-safety-fn
```

Expected lines (no account IDs are logged):

```text
[LOTO-VALIDATOR] {"issueKey":"ADCEOC-1","fromStatusId":"10000","toStatusId":"3","targetStatusCategory":"indeterminate","enteringActiveWork":true,"allowed":false,"reason":"CHECKLIST_INCOMPLETE"}
[LOTO-VALIDATOR] {"issueKey":"ADCEOC-1",...,"allowed":true,"reason":"CHECKLIST_COMPLETE"}
[LOTO-VALIDATOR] {"issueKey":"ADCEOC-1",...,"allowed":false,"reason":"TAMPER_HOLD"}
[LOTO-ROVO] {"action":"get-facility-status","inputs":{"assetId":null,"projectKey":"ADCEOC"},"ok":true,"summary":{"assets":6,"activeTickets":1,"tamperHolds":0}}
[LOTO-ROVO] {"action":"check-isolation-impact","inputs":{"assetId":"P-04"},"ok":true,"summary":{"isolationPoints":1,"lockedAssets":4,"conflicts":1}}
[LOTO-ROVO] {"action":"get-ticket-safety-status","inputs":{"issueKey":"ADCEOC-2","issueKeySource":"input"},"ok":true,"summary":{"bound":true,"allowed":false,"missingChecks":5}}
```

Status IDs differ per site. Logs can take a minute to appear.
