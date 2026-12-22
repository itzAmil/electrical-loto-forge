// Resolver adapter for the Custom UI surfaces (jira:projectPage and jira:issuePanel).
//
// This file holds no domain logic. Each handler:
//   1. reads identity and Jira context from `req.context` (never from the payload),
//   2. validates the minimum input it needs,
//   3. calls src/engine/*,
//   4. wraps the result in a consistent envelope:
//        { ok: true, data }                       success
//        { ok: false, error: { code, message } }  rejected or failed
//
// `req` is the object @forge/resolver passes to every handler:
//   req.payload  - what the frontend sent with invoke()
//   req.context  - Forge-provided context: accountId, extension.issue, extension.project, ...

import { makeResolver } from '@forge/resolver';
import { createForgeStore } from '../engine/storageAdapter.js';
import { ACTOR_TYPE, engineError } from '../engine/actor.js';
import { resetDemo } from '../engine/seedService.js';
import { reserveIsolation, releaseIsolation } from '../engine/reservationEngine.js';
import {
  SIGNOFF_ROLE,
  TAMPER_SIMULATION_LABEL,
  bindTicketToAsset,
  clearTamperHold,
  getFacilityDashboard,
  getTicketPanel,
  recordPadlock,
  signOff,
  simulateTamper,
  verifyLiveDeadLive,
} from '../engine/safetyEngine.js';

/** Project key used when neither the Jira context nor the payload provides one. */
export const DEFAULT_PROJECT_KEY = 'ADCEO';

/** Shown by every UI surface (see AGENTS.md rule 7). */
export const SAFETY_BOUNDARY =
  'Electrical LOTO Control is a digital coordination tool only. It does not isolate, de-energize or verify equipment. ' +
  'Physical safety remains the responsibility of qualified personnel following site procedures and applicable regulations.';

/**
 * Builds the human actor from the Forge context. The accountId of the signed-in
 * Jira user is the only identity source; payload fields are ignored.
 */
export function humanActorFrom(req) {
  const accountId = req?.context?.accountId;
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    throw engineError('AUTH_REQUIRED', 'Sign in to Jira to perform this safety action.');
  }
  return { accountId: accountId.trim(), type: ACTOR_TYPE.HUMAN };
}

/** Issue key from the issue panel context, falling back to the payload. */
function issueKeyFrom(req) {
  return req?.context?.extension?.issue?.key || req?.payload?.issueKey;
}

/** Project key from the project page context, falling back to the payload, then the default. */
function projectKeyFrom(req) {
  return req?.context?.extension?.project?.key || req?.payload?.projectKey || DEFAULT_PROJECT_KEY;
}

/** Errors created by the engine carry a stable code and a message that is safe to show. */
function isEngineError(error) {
  return Boolean(error?.code) && error.name !== 'ForgeKvsAPIError' && error.name !== 'ForgeKvsError';
}

/**
 * Runs a handler body and converts its outcome into the response envelope.
 * Engine results with `ok: false` (for example a SimOps conflict) become a
 * structured error that still carries the details in `data`.
 */
async function respond(name, fn) {
  try {
    const data = await fn();
    if (data && data.ok === false) {
      return {
        ok: false,
        error: { code: data.reason ?? 'REJECTED', message: conflictMessage(data) },
        data,
      };
    }
    return { ok: true, data };
  } catch (error) {
    if (isEngineError(error)) {
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    // Unexpected failure: log the name and code only (no payload, no personal data).
    console.error(`Resolver ${name} failed: ${error?.name ?? 'Error'} ${error?.code ?? ''}`.trim());
    return { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } };
  }
}

function conflictMessage(result) {
  if (result.reason === 'CONFLICT') {
    const tickets = result.conflictingTicketIds?.length ? result.conflictingTicketIds.join(', ') : 'an active tamper hold';
    return `Isolation conflict: the required assets are held by ${tickets}. Nothing was changed.`;
  }
  return 'The request was rejected.';
}

/**
 * Creates the resolver handlers. `getStore` is injected so tests can pass an
 * in-memory store; production uses the Forge Custom Entity Store.
 */
export function createResolverHandlers({ getStore }) {
  return {
    // ----- Read-only views -------------------------------------------------

    async getFacilityDashboard(req) {
      return respond('getFacilityDashboard', async () => ({
        projectKey: projectKeyFrom(req),
        safetyBoundary: SAFETY_BOUNDARY,
        ...(await getFacilityDashboard(getStore())),
      }));
    },

    async getTicketPanel(req) {
      return respond('getTicketPanel', async () => ({
        safetyBoundary: SAFETY_BOUNDARY,
        ...(await getTicketPanel(getStore(), issueKeyFrom(req))),
      }));
    },

    // ----- Demo data -------------------------------------------------------

    async seedFacility(req) {
      return respond('seedFacility', async () => {
        const actor = humanActorFrom(req);
        const result = await resetDemo(getStore());
        return { projectKey: projectKeyFrom(req), actorAccountId: actor.accountId, ...result };
      });
    },

    // ----- Human safety actions (actor from req.context.accountId only) ----

    async bindTicketAsset(req) {
      return respond('bindTicketAsset', async () =>
        bindTicketToAsset(getStore(), { issueKey: issueKeyFrom(req), assetId: req?.payload?.assetId, actor: humanActorFrom(req) }),
      );
    },

    async reserveIsolation(req) {
      return respond('reserveIsolation', async () =>
        reserveIsolation(getStore(), { issueKey: issueKeyFrom(req), actor: humanActorFrom(req) }),
      );
    },

    async recordPadlock(req) {
      return respond('recordPadlock', async () =>
        recordPadlock(getStore(), {
          issueKey: issueKeyFrom(req),
          isolationPointId: req?.payload?.isolationPointId,
          padlockSerialId: req?.payload?.padlockSerialId,
          actor: humanActorFrom(req),
        }),
      );
    },

    async verifyLiveDeadLive(req) {
      return respond('verifyLiveDeadLive', async () => {
        const p = req?.payload ?? {};
        const readings = p.readings ?? {
          liveCheckBeforeVolts: p.liveCheckBeforeVolts,
          deadReadingVolts: p.deadReadingVolts,
          liveCheckAfterVolts: p.liveCheckAfterVolts,
          instrumentId: p.instrumentId,
        };
        return verifyLiveDeadLive(getStore(), { issueKey: issueKeyFrom(req), readings, actor: humanActorFrom(req) });
      });
    },

    async signOffTechnician(req) {
      return respond('signOffTechnician', async () =>
        signOff(getStore(), { issueKey: issueKeyFrom(req), role: SIGNOFF_ROLE.FIELD_TECHNICIAN, actor: humanActorFrom(req) }),
      );
    },

    // Single-user judge compatibility: the same human may sign as supervisor
    // after signing as technician. The engine flags that sign-off with
    // singleUserDemoSignOff: true, and the response says so.
    async signOffSupervisor(req) {
      return respond('signOffSupervisor', async () =>
        signOff(getStore(), {
          issueKey: issueKeyFrom(req),
          role: SIGNOFF_ROLE.ELECTRICAL_SUPERVISOR,
          actor: humanActorFrom(req),
          allowSingleUserDemo: true,
        }),
      );
    },

    async releaseIsolation(req) {
      return respond('releaseIsolation', async () =>
        releaseIsolation(getStore(), { issueKey: issueKeyFrom(req), actor: humanActorFrom(req) }),
      );
    },

    // ----- Switchgear Tamper Simulator (labeled SIMULATION) ----------------

    async simulateTamper(req) {
      return respond('simulateTamper', async () => ({
        demoEvent: true,
        ...(await simulateTamper(getStore(), {
          breakerId: req?.payload?.breakerId ?? 'BKR-402',
          actor: humanActorFrom(req),
          demoMode: true,
        })),
        simulated: true,
        label: TAMPER_SIMULATION_LABEL,
      }));
    },

    async clearTamperHold(req) {
      return respond('clearTamperHold', async () => ({
        demoEvent: true,
        ...(await clearTamperHold(getStore(), {
          breakerId: req?.payload?.breakerId ?? 'BKR-402',
          actor: humanActorFrom(req),
          demoMode: true,
        })),
        simulated: true,
        label: TAMPER_SIMULATION_LABEL,
      }));
    },
  };
}

/** Forge entry point referenced by manifest.yml (`index.resolverHandler`). */
export const handler = makeResolver(createResolverHandlers({ getStore: createForgeStore }));
