// jira:workflowValidator adapter ("Electrical LOTO Safety Gate").
//
// Runtime contract (Forge docs, jira:workflowValidator "Validating with lambda functions"):
//   payload = {
//     issue:        { id, key },                      // id/key of the work item
//     configuration: { ... },                         // only if the validator has saved config
//     context:      { cloudId },
//     user:         { accountId },                    // the person transitioning
//     transition:   { from: { id }, to: { id } },      // `from` is omitted on the create transition
//     modifiedFields: { ... }                         // needs read:jira-work
//   }
//   return { result: boolean, errorMessage?: string }  // errorMessage is shown when result is false
//
// The decision lives in the engine (evaluateWorkflowTransition). This adapter
// only extracts the IDs, works out whether the destination status is "active
// work", calls the engine, and returns exactly { result: true } or
// { result: false, errorMessage }.
//
// Auth: validators run without an interactive user, so Jira REST calls use
// api.asApp() (as in the official Forge validator tutorial). asUser() would
// need offline user impersonation, which this app does not use.

import api, { route } from '@forge/api';
import { createForgeStore } from '../engine/storageAdapter.js';
import { evaluateWorkflowTransition } from '../engine/safetyEngine.js';

/** Jira's In Progress status category: key "indeterminate", id 4. */
const ACTIVE_WORK_CATEGORY_KEY = 'indeterminate';
const ACTIVE_WORK_CATEGORY_ID = 4;

/** Keep the message shown in the transition dialog short and readable. */
export const MAX_ERROR_MESSAGE_LENGTH = 450;

const LOG_TAG = '[LOTO-VALIDATOR]';

/** Accepts an ID given as a string, a number, or an object with an `id` field. */
function idOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value.id === null || value.id === undefined ? null : String(value.id);
  return String(value);
}

/** Extracts the identifiers the validator needs from the Jira payload, defensively. */
export function parseValidatorPayload(payload) {
  const issue = payload?.issue;
  const rawKey = issue && typeof issue === 'object' ? issue.key : undefined;
  const issueKey = typeof rawKey === 'string' && rawKey.trim() ? rawKey.trim().toUpperCase() : null;
  return {
    issueKey,
    issueId: issue && typeof issue === 'object' ? idOf(issue.id) : idOf(issue),
    fromStatusId: idOf(payload?.transition?.from), // null on the create transition
    toStatusId: idOf(payload?.transition?.to),
  };
}

/** True when a status category (from GET /rest/api/3/status/{id}) is In Progress. */
export function isActiveWorkCategory(category) {
  return category?.key === ACTIVE_WORK_CATEGORY_KEY || Number(category?.id) === ACTIVE_WORK_CATEGORY_ID;
}

/** Trims an error message to MAX_ERROR_MESSAGE_LENGTH characters. */
export function clampMessage(message) {
  const text = String(message ?? 'Electrical LOTO Control blocked this transition.').replace(/\s+/g, ' ').trim();
  return text.length <= MAX_ERROR_MESSAGE_LENGTH ? text : `${text.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
}

/**
 * Looks up a status's category. Returns { key, id } or null.
 * GET /rest/api/3/status/{idOrName}, scope read:jira-work, as the app.
 */
export async function getJiraStatusCategory(statusId) {
  const response = await api.asApp().requestJira(route`/rest/api/3/status/${statusId}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return null;
  const body = await response.json();
  const category = body?.statusCategory;
  return category ? { key: category.key ?? null, id: category.id ?? null } : null;
}

/**
 * Resolves an issue key from an issue ID, for the unlikely case Jira sends only the ID.
 * GET /rest/api/3/issue/{id}?fields=project, scope read:jira-work, as the app.
 */
export async function getJiraIssueKey(issueId) {
  const response = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}?fields=project`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return null;
  const body = await response.json();
  return typeof body?.key === 'string' ? body.key : null;
}

function logDecision(fields) {
  // Non-sensitive: issue key, status IDs and the outcome only. No accountIds or payload bodies.
  console.log(`${LOG_TAG} ${JSON.stringify(fields)}`);
}

/** Creates the validator with injectable storage and Jira lookups (for tests). */
export function createValidatorHandler({ getStore, getStatusCategory, getIssueKey = async () => null }) {
  return async function validatorHandler(payload) {
    const ids = parseValidatorPayload(payload);
    let { issueKey } = ids;

    if (!issueKey && ids.issueId) {
      try {
        issueKey = (await getIssueKey(ids.issueId))?.toUpperCase() ?? null;
      } catch {
        issueKey = null;
      }
    }
    if (!issueKey) {
      // Never crash or block unrelated transitions.
      logDecision({ ...ids, targetStatusCategory: null, allowed: true, reason: 'NO_ISSUE_KEY' });
      return { result: true };
    }

    let targetStatusCategory = 'UNKNOWN';
    let enteringActiveWork = true; // unknown destination -> apply the full checklist
    if (ids.toStatusId) {
      try {
        const category = await getStatusCategory(ids.toStatusId);
        if (category) {
          targetStatusCategory = category.key ?? String(category.id);
          enteringActiveWork = isActiveWorkCategory(category);
        }
      } catch {
        targetStatusCategory = 'LOOKUP_FAILED';
      }
    }

    try {
      const decision = await evaluateWorkflowTransition(getStore(), issueKey, { enteringActiveWork });
      logDecision({ issueKey, fromStatusId: ids.fromStatusId, toStatusId: ids.toStatusId, targetStatusCategory, enteringActiveWork, allowed: decision.result, reason: decision.reason });
      return decision.result ? { result: true } : { result: false, errorMessage: clampMessage(decision.errorMessage) };
    } catch (error) {
      // Fail closed: if the safety record cannot be read, do not let work start.
      logDecision({ issueKey, toStatusId: ids.toStatusId, targetStatusCategory, enteringActiveWork, allowed: false, reason: 'EVALUATION_ERROR', error: error?.code ?? error?.name ?? 'Error' });
      return { result: false, errorMessage: 'Electrical LOTO Control could not verify isolation. Transition blocked.' };
    }
  };
}

/** Forge entry point referenced by manifest.yml (`index.validatorHandler`). */
export const validatorHandler = createValidatorHandler({
  getStore: createForgeStore,
  getStatusCategory: getJiraStatusCategory,
  getIssueKey: getJiraIssueKey,
});
