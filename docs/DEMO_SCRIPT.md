# Demo script and video shot list (about 3 minutes)

Site: https://one-atlas-avku.atlassian.net, project **ADCEOC**, Forge environment **development**.
Reset first: dashboard → **Reset Apex Data Center → Confirm reset**. Have `ADCEOC-1` (CH-01 work) and `ADCEOC-2` (P-04 work) open in two tabs. The workflow gate *Electrical LOTO Safety Gate* must be on the transition into In Progress.

Keep the safety line visible or spoken once near the start:
"Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. Physical safety stays with qualified personnel."

| Time | Screen | Say | Do |
| --- | --- | --- | --- |
| 0:00 | Dashboard, normal state | "Two crews, one panel. Electrical lockout/tagout work gets coordinated in spreadsheets and radios. This app puts the coordination inside Jira." | Show the SVG map: six assets, all red (energized), KPI strip at zero. |
| 0:20 | Click **BKR-402** on the map | "Click any asset to see its blast radius: upstream feeds, everything downstream, and what you must lock to work on it." | Inspector lists PANEL-1, CH-01, P-04 downstream. |
| 0:35 | `ADCEOC-1` issue panel | "A technician binds the ticket to CH-01 and reserves the isolation." | Bind **CH-01** → **Reserve Isolation**. Four assets turn amber with the ticket key. |
| 0:55 | `ADCEOC-2` issue panel | "A second crew needs P-04. It shares the same breaker." | Bind **P-04** → **Reserve Isolation**. Show the SimOps banner naming `ADCEOC-1` and the contested assets. Mention the reservation is one conditional transaction, so nothing was locked half-way. |
| 1:15 | `ADCEOC-1`, try In Progress | "The workflow gate stops work from starting early." | Move to In Progress. Jira shows the blocked message listing what is missing. |
| 1:30 | `ADCEOC-1` panel | "Everything that matters is a human act: padlock serial, three Live-Dead-Live readings that the person types in, and two sign-offs. A dead reading must be exactly 0.0 V." | Enter padlock `PL-0402`. Try dead reading `0.4` and show the rejection. Enter `480 / 0.0 / 480`, instrument `FLUKE-T6-01`, tick the attestation. Sign off as technician, then supervisor (point out the *Demo solo sign-off* badge on a single-user site). |
| 2:00 | `ADCEOC-1` | "Now the gate opens." | Move to In Progress. It passes. Dashboard nodes turn green. |
| 2:15 | Dashboard, Tamper Simulator | "A labeled simulation: a locked breaker is flipped closed. This is demo state, not live SCADA." | Select **BKR-402** → **Simulate Breach**. Crimson pulsing nodes, **CRITICAL TAMPER HOLD**. Switch to the panel: flashing banner, gate closed. Try the transition: blocked. |
| 2:40 | Dashboard, audit ledger | "Every step is an append-only event. The app has no update or delete path for it." | Scroll the ledger. Do not call it tamper-proof or immutable. |
| 2:50 | Rovo Chat, **Electrical Safety Copilot** | "The agent and MCP tools are read-only." | Ask: *"Which assets are affected if P-04 is isolated, and is anything blocking that right now?"* Then ask it to sign off; it should decline. |
| 3:00 | Closing slide | "100% Forge-native, no external servers, no egress. Runs on Atlassian eligible." | Show the repo or the Devpost page. |

## Before recording
- Run `npm test` and `forge lint` once and keep the output for the write-up (67 tests passing at the last run).
- Confirm the tamper simulator on the project page. It was not yet checked live when this script was written.
- Record at 1080p, browser zoom 110%, one take per scene.
- Check `forge logs -e development --since 30m` shows `[LOTO-VALIDATOR]` lines for the scenes you filmed (optional B-roll).

## If something fails on camera
| Symptom | Fix |
| --- | --- |
| Panel says the facility is not set up | Select **Seed Apex Data Center**. |
| Gate does not block | Re-check the validator is on the transition into the **In Progress** category status, and the workflow was published. |
| Reserve says conflict unexpectedly | Dashboard **Reset Apex Data Center** and start again. |
| Project page not in sidebar | It is a project page: open the ADCEOC project and look for **Electrical LOTO Control** in its sidebar or under **Apps**. |
