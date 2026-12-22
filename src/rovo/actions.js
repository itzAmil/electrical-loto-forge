// Rovo agent and Rovo MCP action handlers (all actionVerb: GET).
//
// Runtime contract (Forge docs, "Action" module and "Build a Rovo MCP hello world app"):
//   handler(payload, context)
//   payload = {
//     <inputName>: <value>,          // action inputs, top level (LLM-extracted, may be wrong)
//     context: {                     // present when invoked from an Atlassian surface
//       cloudId, moduleKey,
//       jira: { url, resourceType, issueKey, issueId, issueType, issueTypeId, projectKey, projectId }
//     }
//   }
//   context = { accountId, ... }      // the invoking user
//   return: any string or JSON object; the agent turns it into a natural-language answer.
// The same handler serves Rovo Chat (rovo:agent) and MCP clients (rovo:mcp tools).
//
// These handlers are strictly read-only. They call only the engine's read
// helpers through a store whose transact() always throws. Responses are
// shaped into small JSON objects and never include account IDs.

import { createForgeStore } from '../engine/storageAdapter.js';
import { checkIsolationImpact, getFacilityStatus, getTicketSafetyStatus } from '../engine/safetyEngine.js';

export const SAFETY_NOTICE =
  'AI insights from Electrical LOTO Control are read-only. Physical lockout approvals, padlocks, Live-Dead-Live tests ' +
  'and sign-offs must be completed by qualified people inside Jira.';

const LOG_TAG = '[LOTO-ROVO]';
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,49}$/;

/** Wraps a store so reads work and every write attempt fails. */
export function readOnlyStore(store) {
  return {
    get: (entityName, key) => store.get(entityName, key),
    query: (entityName, options) => store.query(entityName, options),
    transact: async () => {
      const error = new Error('Rovo/MCP actions are read-only.');
      error.code = 'READ_ONLY';
      throw error;
    },
  };
}

/** Normalizes an ID-like value: numbers become strings, trimmed, upper-cased ("ch-01 " -> "CH-01"). */
function normalizeId(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : undefined;
}

/** Jira context from the payload, if the action was invoked from a Jira surface. */
const jiraContext = (payload) => payload?.context?.jira ?? {};

/**
 * Picks an issue key: the action input if it looks like a Jira key, otherwise the
 * deterministic Jira context (the docs warn that LLM-extracted inputs can be wrong).
 */
export function resolveIssueKey(payload) {
  const fromInput = normalizeId(payload?.issueKey);
  if (fromInput && ISSUE_KEY_PATTERN.test(fromInput)) return { issueKey: fromInput, source: 'input' };
  const fromContext = normalizeId(jiraContext(payload).issueKey);
  if (fromContext && ISSUE_KEY_PATTERN.test(fromContext)) return { issueKey: fromContext, source: 'context' };
  return { issueKey: fromInput ?? fromContext, source: fromInput ? 'input' : fromContext ? 'context' : 'none' };
}

/** Project key from the input or the Jira context (informational only). */
export function resolveProjectKey(payload) {
  for (const candidate of [normalizeId(payload?.projectKey), normalizeId(jiraContext(payload).projectKey)]) {
    if (candidate && PROJECT_KEY_PATTERN.test(candidate)) return candidate;
  }
  return null;
}

function log(fields) {
  console.log(`${LOG_TAG} ${JSON.stringify(fields)}`);
}

/** Runs a read and returns { safetyNotice, ...data } or { safetyNotice, error }, logging one line. */
async function readOnly(action, inputs, fn, summarize) {
  try {
    const data = await fn();
    log({ action, inputs, ok: true, summary: summarize(data) });
    return { safetyNotice: SAFETY_NOTICE, ...data };
  } catch (error) {
    const known = Boolean(error?.code) && error.name !== 'ForgeKvsAPIError';
    log({ action, inputs, ok: false, error: known ? error.code : 'INTERNAL_ERROR' });
    if (known) return { safetyNotice: SAFETY_NOTICE, error: { code: error.code, message: error.message } };
    return { safetyNotice: SAFETY_NOTICE, error: { code: 'INTERNAL_ERROR', message: 'The LOTO data could not be read.' } };
  }
}

/** Creates the three read-only handlers with an injectable store (for tests). */
export function createRovoActions({ getStore }) {
  const store = () => readOnlyStore(getStore());

  return {
    // get-facility-status
    async rovoFacilityStatus(payload) {
      const assetId = normalizeId(payload?.assetId);
      const projectKey = resolveProjectKey(payload);
      return readOnly(
        'get-facility-status',
        { assetId: assetId ?? null, projectKey },
        async () => {
          const facility = await getFacilityStatus(store(), assetId ? { assetId } : {});
          const assets = facility.assets.map((a) => ({
            assetId: a.id,
            name: a.name,
            voltage: a.voltage,
            isolationPoint: a.isIsolationPoint,
            status: a.status,
            activeTicketId: a.activeTicketId,
            switchgearState: a.switchgearState,
          }));
          return {
            facility: 'Apex Data Center (sample topology)',
            projectKey,
            seeded: facility.seeded,
            activeTicketIds: [...new Set(assets.map((a) => a.activeTicketId).filter((id) => id && id !== 'NONE'))],
            tamperHolds: assets.filter((a) => a.status === 'TAMPER_HOLD').map((a) => a.assetId),
            assets,
          };
        },
        (d) => ({ assets: d.assets.length, activeTickets: d.activeTicketIds.length, tamperHolds: d.tamperHolds.length }),
      );
    },

    // check-isolation-impact
    async rovoCheckImpact(payload) {
      const assetId = normalizeId(payload?.assetId);
      return readOnly(
        'check-isolation-impact',
        { assetId: assetId ?? null },
        async () => {
          const impact = await checkIsolationImpact(store(), assetId);
          return {
            assetId: impact.targetAssetId,
            isolationPoints: impact.isolationPoints,
            impactedAssets: impact.impactedAssets,
            lockedAssets: impact.lockedAssets,
            seeded: impact.seeded,
            conflictingTicketIds: impact.conflictingTicketIds,
            collisions: impact.collisions,
            reservableNow: impact.seeded && impact.collisions.length === 0,
          };
        },
        (d) => ({ isolationPoints: d.isolationPoints.length, lockedAssets: d.lockedAssets.length, conflicts: d.conflictingTicketIds.length }),
      );
    },

    // get-ticket-safety-status
    async rovoTicketStatus(payload) {
      const { issueKey, source } = resolveIssueKey(payload);
      return readOnly(
        'get-ticket-safety-status',
        { issueKey: issueKey ?? null, issueKeySource: source },
        async () => {
          const { ticket, readiness } = await getTicketSafetyStatus(store(), issueKey);
          return {
            issueKey,
            bound: Boolean(ticket),
            assetId: ticket?.assetId ?? null,
            ticketStatus: ticket?.status ?? null,
            isolationPoints: ticket?.isolationPoints ?? [],
            checks: {
              padlocksRecorded: ticket ? ticket.isolationPoints.every((id) => Boolean(ticket.padlocks?.[id])) : false,
              liveDeadLiveVerified: Boolean(ticket?.liveDeadLive?.verified),
              technicianSignedOff: Boolean(ticket?.technicianSignoff),
              supervisorSignedOff: Boolean(ticket?.supervisorSignoff),
              singleUserDemoSignOff: Boolean(ticket?.supervisorSignoff?.singleUserDemoSignOff),
            },
            readiness: {
              allowed: readiness.allowed,
              missingChecks: readiness.missingChecks,
              conflicts: readiness.conflicts,
              tamperHolds: readiness.tamperHolds,
              errorMessage: readiness.errorMessage,
            },
          };
        },
        (d) => ({ bound: d.bound, allowed: d.readiness.allowed, missingChecks: d.readiness.missingChecks.length }),
      );
    },
  };
}

const actions = createRovoActions({ getStore: createForgeStore });

/** Forge entry points referenced by manifest.yml. The second argument (invoking user's context) is not needed. */
export const rovoFacilityStatus = (payload) => actions.rovoFacilityStatus(payload);
export const rovoCheckImpact = (payload) => actions.rovoCheckImpact(payload);
export const rovoTicketStatus = (payload) => actions.rovoTicketStatus(payload);
