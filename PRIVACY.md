# Privacy Policy — Electrical LOTO Control

**Last updated:** December 22, 2026  
**Developer / Vendor:** Amil Gauri  
**Contact:** itzamilgauri@gmail.com

## 1. Platform & Data Storage
Electrical LOTO Control is built on Atlassian Forge and runs exclusively on Atlassian's cloud infrastructure ("Runs on Atlassian"). All application data is stored in Forge hosted storage within your Jira Cloud instance. The app performs **no external network egress** and does not send, copy, or store any data on external servers.

## 2. Information We Store
To coordinate electrical lockout/tagout (LOTO) workflows inside Jira, the app stores only:
- Atlassian Account IDs (`accountId`) of users who record padlocks, Live-Dead-Live verification readings, and sign-offs
- Jira issue keys and project/asset identifiers (e.g., breaker, panel, and equipment IDs)
- LOTO checklist state, reservation status, and append-only audit event entries

The app does not store email addresses, passwords, or sensitive personal data in its logs or storage.

## 3. Permissions (Scopes) Used
- **`storage:app`** — stores asset reservations, LOTO checklists, and the append-only audit log in Forge hosted storage.
- **`read:jira-work`** — allows the Jira workflow validator to read the destination status category when gating transitions.

The app's Rovo agent and Atlassian MCP tools are strictly read-only.

## 4. Data Retention & Deletion
Data is retained in Forge hosted storage until the app is uninstalled from your Jira site or the demo data is reset. Audit events are append-only and are not edited or deleted during normal operation. The app does not currently integrate with Atlassian's Personal data reporting API.

## 5. Third-Party Sharing
We do not sell, rent, or share user data with third parties.

## 6. Contact & Support
If you have questions about this privacy policy or data handling, contact **itzamilgauri@gmail.com** or open an issue on the project's GitHub repository.
