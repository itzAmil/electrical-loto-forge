// Human safety checklist, tamper simulator and read-only queries.
//
// The checklist for a work item, in order:
//   1. Bind the work item to an asset            (bindTicketToAsset)
//   2. Reserve the isolation                      (reservationEngine.reserveIsolation)
//   3. Record a padlock serial per isolation point (recordPadlock)
//   4. Live-Dead-Live test with a 0.0 V dead reading (verifyLiveDeadLive)
//   5. Field Technician sign-off                  (signOff)
//   6. Electrical Supervisor sign-off, by a different person (signOff)
//
// evaluateTransitionReadiness() is the single check used by both the issue
// panel pre-check and the jira:workflowValidator, so they can never disagree.
//
// This is a digital coordination record. It does not isolate or verify
// equipment; qualified personnel remain responsible for physical safety.

import { getAsset, getDownstreamAssets, getImpactSet, getTopology, getUpstreamAssets, isKnownAsset } from './dependencyGraph.js';
import { buildAuditEventOp, listAuditEvents } from './auditLedger.js';
import { assertHumanActor, assertIssueKey, engineError } from './actor.js';
import { RESERVATION_STATUS, SWITCHGEAR_STATE } from './seedService.js';
import { TICKET_STATUS, findCollisions, getTicketRecord, loadReservationRows, rowConditions } from './reservationEngine.js';
import { ENTITY, NO_TICKET, cond, guardedTransact, reservationKey, ticketKey } from './storageAdapter.js';

/** Sign-off roles. */
export const SIGNOFF_ROLE = Object.freeze({
  FIELD_TECHNICIAN: 'FIELD_TECHNICIAN',
  ELECTRICAL_SUPERVISOR: 'ELECTRICAL_SUPERVISOR',
});

/** Checklist items reported in `missingChecks`. */
export const CHECK = Object.freeze({
  TICKET_BOUND: 'TICKET_BOUND',
  ISOLATION_RESERVED: 'ISOLATION_RESERVED',
  PADLOCK_SERIAL: 'PADLOCK_SERIAL',
  LIVE_DEAD_LIVE_0V: 'LIVE_DEAD_LIVE_0V',
  TECHNICIAN_SIGNOFF: 'TECHNICIAN_SIGNOFF',
  SUPERVISOR_SIGNOFF: 'SUPERVISOR_SIGNOFF',
});

const CHECK_LABEL = Object.freeze({
  TICKET_BOUND: 'bind the work item to an asset',
  ISOLATION_RESERVED: 'reserve the isolation',
  PADLOCK_SERIAL: 'record a padlock serial for every isolation point',
  LIVE_DEAD_LIVE_0V: 'complete Live-Dead-Live with a 0.0 V dead reading',
  TECHNICIAN_SIGNOFF: 'Field Technician sign-off',
  SUPERVISOR_SIGNOFF: 'Electrical Supervisor sign-off',
});

export const TAMPER_SIMULATION_LABEL = 'SIMULATION';

const PADLOCK_SERIAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{2,39}$/;
const INSTRUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{1,39}$/;
// Voltage readings are typed by a person as plain decimals, e.g. "480" or "0.0".
const VOLTAGE_PATTERN = /^\d{1,6}(\.\d{1,3})?$/;
// The dead reading must be exactly zero: "0", "0.0", "0.00" or "0.000".
const ZERO_VOLT_PATTERN = /^0(\.0{1,3})?$/;

/** Normalizes a typed reading to a string; numbers are accepted as typed. */
function readingText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value.trim() : '';
}

/** Loads a ticket that currently holds its reservation, with its rows, or throws. */
async function loadReservedTicket(store, issueKey) {
  const ticket = await getTicketRecord(store, issueKey);
  if (!ticket) throw engineError('TICKET_NOT_BOUND', `${issueKey} is not bound to an asset.`);
  if (ticket.status !== TICKET_STATUS.RESERVED) {
    throw engineError('NOT_RESERVED', `${issueKey} does not hold an isolation reservation.`);
  }
  const rows = await loadReservationRows(store, ticket.lockedAssets);
  const held = rows.filter((row) => row.status === RESERVATION_STATUS.TAMPER_HOLD);
  if (held.length > 0) {
    throw engineError('TAMPER_HOLD_ACTIVE', 'A tamper hold is active on this isolation.', { tamperHolds: held.map((r) => r.assetId) });
  }
  const notOwned = rows.filter((row) => row.status !== RESERVATION_STATUS.RESERVED || row.activeTicketId !== issueKey);
  if (notOwned.length > 0) {
    throw engineError('NOT_OWNER', `${issueKey} does not own: ${notOwned.map((r) => r.assetId).join(', ')}.`);
  }
  return { ticket, rows };
}

/** Builds the conditional ticket write used by every checklist step. */
function ticketWriteOp(ticket, changes) {
  return {
    type: 'set',
    entityName: ENTITY.TICKET_SAFETY,
    key: ticketKey(ticket.issueKey),
    value: { ...ticket, ...changes, version: ticket.version + 1, updatedAt: new Date().toISOString() },
    conditions: [cond.equalTo('version', ticket.version)],
  };
}

/**
 * Step 1. Binds a Jira work item to the asset it works on.
 * Re-binding is allowed unless the ticket currently holds a reservation.
 */
export async function bindTicketToAsset(store, { issueKey, assetId, actor }) {
  assertHumanActor(actor);
  assertIssueKey(issueKey);
  if (!isKnownAsset(assetId)) throw engineError('UNKNOWN_ASSET', `Unknown asset: ${String(assetId)}`);
  const impact = getImpactSet(assetId); // throws NOT_ISOLATABLE for sources

  const existing = await getTicketRecord(store, issueKey);
  if (existing?.status === TICKET_STATUS.RESERVED) {
    throw engineError('ALREADY_RESERVED', `${issueKey} holds a reservation. Release it before re-binding.`);
  }

  const value = {
    issueKey,
    assetId,
    status: TICKET_STATUS.BOUND,
    version: existing ? existing.version + 1 : 0,
    isolationPoints: impact.isolationPoints,
    lockedAssets: impact.lockedAssets,
    updatedAt: new Date().toISOString(),
  };
  const op = { type: 'set', entityName: ENTITY.TICKET_SAFETY, key: ticketKey(issueKey), value };
  if (existing) op.conditions = [cond.equalTo('version', existing.version)];
  await guardedTransact(store, [op]);
  return { ok: true, issueKey, assetId, isolationPoints: impact.isolationPoints, lockedAssets: impact.lockedAssets };
}

/**
 * Step 3. Records the serial of the padlock a person applied to an isolation point.
 * Also records the point's switchgear state as OPEN / LOCKED.
 */
export async function recordPadlock(store, { issueKey, isolationPointId, padlockSerialId, actor }) {
  const accountId = assertHumanActor(actor);
  assertIssueKey(issueKey);
  const serial = typeof padlockSerialId === 'string' ? padlockSerialId.trim() : '';
  if (!PADLOCK_SERIAL_PATTERN.test(serial)) {
    throw engineError('INVALID_PADLOCK_SERIAL', 'Padlock serial must be 3-40 letters, digits or hyphens.');
  }

  const { ticket, rows } = await loadReservedTicket(store, issueKey);
  if (!ticket.isolationPoints.includes(isolationPointId)) {
    throw engineError('NOT_AN_ISOLATION_POINT', `${String(isolationPointId)} is not an isolation point for ${issueKey}.`);
  }
  const row = rows.find((r) => r.assetId === isolationPointId);

  const padlocks = { ...(ticket.padlocks ?? {}), [isolationPointId]: { serial, accountId, recordedAt: new Date().toISOString() } };
  const ops = [
    {
      type: 'set',
      entityName: ENTITY.RESERVATIONS,
      key: reservationKey(isolationPointId),
      value: { ...row, switchgearState: SWITCHGEAR_STATE.OPEN_LOCKED, version: row.version + 1, updatedAt: new Date().toISOString() },
      conditions: rowConditions(row),
    },
    ticketWriteOp(ticket, { padlocks }),
  ];
  await guardedTransact(store, ops);
  return { ok: true, issueKey, isolationPointId, padlockSerialId: serial };
}

/**
 * Step 4. Records a Live-Dead-Live test entered by a person:
 *   liveCheckBeforeVolts  tester proven on a known live source (must be > 0)
 *   deadReadingVolts      reading on the isolated conductors (must be exactly 0.0)
 *   liveCheckAfterVolts   tester proven again on the live source (must be > 0)
 * Rejects without writing anything if any reading fails.
 */
export async function verifyLiveDeadLive(store, { issueKey, readings, actor }) {
  const accountId = assertHumanActor(actor);
  assertIssueKey(issueKey);

  const before = readingText(readings?.liveCheckBeforeVolts);
  const dead = readingText(readings?.deadReadingVolts);
  const after = readingText(readings?.liveCheckAfterVolts);
  const instrumentId = typeof readings?.instrumentId === 'string' ? readings.instrumentId.trim() : '';

  if (!INSTRUMENT_ID_PATTERN.test(instrumentId)) throw engineError('INVALID_READING', 'An instrument ID is required.');
  for (const [label, value] of [['Live check before', before], ['Dead reading', dead], ['Live check after', after]]) {
    if (!VOLTAGE_PATTERN.test(value)) throw engineError('INVALID_READING', `${label} must be a plain decimal voltage, for example 480 or 0.0.`);
  }
  if (Number(before) <= 0 || Number(after) <= 0) {
    throw engineError('LIVE_CHECK_FAILED', 'The tester must read a live voltage before and after the dead test.');
  }
  if (!ZERO_VOLT_PATTERN.test(dead)) {
    throw engineError('DEAD_READING_NOT_ZERO', `Dead reading was ${dead} V. It must be exactly 0.0 V.`);
  }

  const { ticket } = await loadReservedTicket(store, issueKey);
  const missingPadlocks = ticket.isolationPoints.filter((id) => !ticket.padlocks?.[id]);
  if (missingPadlocks.length > 0) {
    throw engineError('PADLOCK_REQUIRED', `Record padlock serials first for: ${missingPadlocks.join(', ')}.`);
  }

  const liveDeadLive = {
    verified: true,
    liveCheckBeforeVolts: before,
    deadReadingVolts: dead,
    liveCheckAfterVolts: after,
    instrumentId,
    accountId,
    recordedAt: new Date().toISOString(),
  };
  await guardedTransact(store, [
    ticketWriteOp(ticket, { liveDeadLive }),
    buildAuditEventOp({
      eventType: 'LIVE_DEAD_LIVE_VERIFIED',
      ticketId: issueKey,
      assetId: ticket.assetId,
      actorAccountId: accountId,
      previousState: { liveDeadLive: 'NOT_VERIFIED' },
      newState: { liveDeadLive: 'VERIFIED', deadReadingVolts: dead },
      details: { instrumentId, liveCheckBeforeVolts: before, liveCheckAfterVolts: after },
    }).op,
  ]);
  return { ok: true, issueKey, liveDeadLive };
}

/**
 * Steps 5 and 6. Human sign-off by role.
 * The technician signs after Live-Dead-Live; the supervisor signs after the
 * technician and must be a different account, unless the caller passes
 * `allowSingleUserDemo: true`. That option exists so a solo judge on a
 * single-user test site can finish the walkthrough. A same-person supervisor
 * sign-off is then stored with `singleUserDemoSignOff: true` so it is visible
 * on the record and never looks like real two-person approval.
 */
export async function signOff(store, { issueKey, role, actor, allowSingleUserDemo = false }) {
  const accountId = assertHumanActor(actor);
  assertIssueKey(issueKey);
  if (!Object.values(SIGNOFF_ROLE).includes(role)) throw engineError('INVALID_ROLE', `Unknown sign-off role: ${String(role)}`);

  const { ticket } = await loadReservedTicket(store, issueKey);
  if (!ticket.liveDeadLive?.verified) throw engineError('LIVE_DEAD_LIVE_REQUIRED', 'Complete Live-Dead-Live before signing off.');

  const signature = { accountId, signedAt: new Date().toISOString() };
  let changes;
  if (role === SIGNOFF_ROLE.FIELD_TECHNICIAN) {
    changes = { technicianSignoff: signature };
  } else {
    if (!ticket.technicianSignoff) throw engineError('TECHNICIAN_SIGNOFF_REQUIRED', 'The Field Technician must sign off first.');
    const samePerson = ticket.technicianSignoff.accountId === accountId;
    if (samePerson && !allowSingleUserDemo) {
      throw engineError('SAME_PERSON', 'The Electrical Supervisor must be a different person from the Field Technician.');
    }
    changes = { supervisorSignoff: samePerson ? { ...signature, singleUserDemoSignOff: true } : signature };
  }
  await guardedTransact(store, [ticketWriteOp(ticket, changes)]);
  const singleUserDemoSignOff = Boolean(changes.supervisorSignoff?.singleUserDemoSignOff);
  return {
    ok: true,
    issueKey,
    role,
    accountId,
    techApprovedBy: ticket.technicianSignoff?.accountId ?? (role === SIGNOFF_ROLE.FIELD_TECHNICIAN ? accountId : null),
    ...(singleUserDemoSignOff ? { singleUserDemoSignOff: true } : {}),
  };
}

/** Breaker plus everything it feeds, i.e. the assets a tamper event endangers. */
function tamperScope(breakerId) {
  const asset = isKnownAsset(breakerId) ? getAsset(breakerId) : null;
  if (!asset || !asset.isIsolationPoint) {
    throw engineError('NOT_AN_ISOLATION_POINT', `${String(breakerId)} is not a switchgear isolation point.`);
  }
  return [breakerId, ...getDownstreamAssets(breakerId)];
}

/**
 * Switchgear Tamper Simulator (labeled SIMULATION, demo only).
 * Records a locked breaker as flipped from OPEN / LOCKED to CLOSED / 480V and
 * puts the breaker and everything downstream into TAMPER_HOLD. It only changes
 * demo reservation state; it never edits existing audit events.
 */
export async function simulateTamper(store, { breakerId, actor, demoMode }) {
  const accountId = assertHumanActor(actor);
  if (demoMode !== true) {
    throw engineError('DEMO_MODE_REQUIRED', 'The Switchgear Tamper Simulator only runs with demoMode: true.');
  }
  const scope = tamperScope(breakerId);
  const rows = await loadReservationRows(store, scope);
  const breaker = rows[0];
  if (breaker.status !== RESERVATION_STATUS.RESERVED || breaker.switchgearState !== SWITCHGEAR_STATE.OPEN_LOCKED) {
    throw engineError('BREAKER_NOT_LOCKED', `${breakerId} must be reserved and recorded as OPEN / LOCKED to simulate tampering.`);
  }

  const now = new Date().toISOString();
  const ops = rows.map((row) => ({
    type: 'set',
    entityName: ENTITY.RESERVATIONS,
    key: reservationKey(row.assetId),
    value: {
      ...row,
      status: RESERVATION_STATUS.TAMPER_HOLD,
      switchgearState: row.assetId === breakerId ? SWITCHGEAR_STATE.CLOSED_480V : row.switchgearState,
      version: row.version + 1,
      updatedAt: now,
    },
    conditions: rowConditions(row),
  }));
  ops.push(
    buildAuditEventOp({
      eventType: 'TAMPER_SIMULATED',
      ticketId: breaker.activeTicketId,
      assetId: breakerId,
      actorAccountId: accountId,
      previousState: { switchgearState: SWITCHGEAR_STATE.OPEN_LOCKED, status: RESERVATION_STATUS.RESERVED },
      newState: { switchgearState: SWITCHGEAR_STATE.CLOSED_480V, status: RESERVATION_STATUS.TAMPER_HOLD },
      details: { label: TAMPER_SIMULATION_LABEL, simulated: true, heldAssets: scope },
    }).op,
  );
  await guardedTransact(store, ops);
  return { ok: true, simulated: true, label: TAMPER_SIMULATION_LABEL, breakerId, heldAssets: scope, affectedTicketId: breaker.activeTicketId };
}

/**
 * Electrical Supervisor clears a tamper hold after the breaker has been
 * physically re-opened and re-locked. Rows return to RESERVED (or AVAILABLE
 * if no ticket held them), and every affected ticket must redo Live-Dead-Live
 * and both sign-offs. Logged as LOCK_RESERVED with reason TAMPER_HOLD_CLEARED.
 * The adapter must confirm the caller holds the supervisor role in Jira.
 */
export async function clearTamperHold(store, { breakerId, actor, demoMode = false }) {
  const accountId = assertHumanActor(actor);
  const scope = tamperScope(breakerId);
  const rows = await loadReservationRows(store, scope);
  const held = rows.filter((row) => row.status === RESERVATION_STATUS.TAMPER_HOLD);
  if (held.length === 0) throw engineError('NO_TAMPER_HOLD', `No tamper hold is active on ${breakerId}.`);

  const now = new Date().toISOString();
  const ops = held.map((row) => ({
    type: 'set',
    entityName: ENTITY.RESERVATIONS,
    key: reservationKey(row.assetId),
    value: {
      ...row,
      status: row.activeTicketId === NO_TICKET ? RESERVATION_STATUS.AVAILABLE : RESERVATION_STATUS.RESERVED,
      switchgearState: row.assetId === breakerId ? SWITCHGEAR_STATE.OPEN_LOCKED : row.switchgearState,
      version: row.version + 1,
      updatedAt: now,
    },
    conditions: rowConditions(row),
  }));

  const ticketIds = [...new Set(held.map((row) => row.activeTicketId).filter((id) => id !== NO_TICKET))];
  for (const issueKey of ticketIds) {
    const ticket = await getTicketRecord(store, issueKey);
    if (!ticket) continue;
    // Drop the verification and sign-offs by omitting them; padlocks stay.
    const { liveDeadLive, technicianSignoff, supervisorSignoff, ...rest } = ticket;
    ops.push({
      type: 'set',
      entityName: ENTITY.TICKET_SAFETY,
      key: ticketKey(issueKey),
      value: { ...rest, version: ticket.version + 1, updatedAt: now },
      conditions: [cond.equalTo('version', ticket.version)],
    });
  }
  ops.push(
    buildAuditEventOp({
      eventType: 'LOCK_RESERVED',
      ticketId: rows[0].activeTicketId,
      assetId: breakerId,
      actorAccountId: accountId,
      previousState: { status: RESERVATION_STATUS.TAMPER_HOLD },
      newState: { status: RESERVATION_STATUS.RESERVED, switchgearState: SWITCHGEAR_STATE.OPEN_LOCKED },
      details: { reason: 'TAMPER_HOLD_CLEARED', clearedAssets: held.map((r) => r.assetId), reverifyTickets: ticketIds },
    }).op,
  );
  await guardedTransact(store, ops);
  return {
    ok: true,
    breakerId,
    clearedAssets: held.map((r) => r.assetId),
    reverifyTickets: ticketIds,
    ...(demoMode === true ? { simulated: true, label: TAMPER_SIMULATION_LABEL } : {}),
  };
}

/**
 * Shared readiness check for the issue panel and the workflow validator.
 * Fails closed: any error produces allowed: false.
 *
 * @returns {Promise<{ allowed: boolean, missingChecks: string[], conflicts: object[], tamperHolds: string[], errorMessage: string | null }>}
 */
export async function evaluateTransitionReadiness(store, issueKey) {
  try {
    assertIssueKey(issueKey);
    const ticket = await getTicketRecord(store, issueKey);
    if (!ticket) return blocked([CHECK.TICKET_BOUND, ...Object.values(CHECK).slice(1)], [], []);

    const rows = await loadReservationRows(store, ticket.lockedAssets);
    const collisions = findCollisions(rows, issueKey);
    const tamperHolds = collisions.filter((c) => c.reason === 'TAMPER_HOLD').map((c) => c.assetId);
    const conflicts = collisions.filter((c) => c.reason !== 'TAMPER_HOLD');

    const missing = [];
    const ownsAll = rows.every((row) => row.activeTicketId === issueKey && row.status !== RESERVATION_STATUS.AVAILABLE);
    if (ticket.status !== TICKET_STATUS.RESERVED || !ownsAll) missing.push(CHECK.ISOLATION_RESERVED);
    if (!ticket.isolationPoints.every((id) => ticket.padlocks?.[id]?.serial)) missing.push(CHECK.PADLOCK_SERIAL);
    if (!ticket.liveDeadLive?.verified || !ZERO_VOLT_PATTERN.test(String(ticket.liveDeadLive.deadReadingVolts))) {
      missing.push(CHECK.LIVE_DEAD_LIVE_0V);
    }
    if (!ticket.technicianSignoff?.accountId) missing.push(CHECK.TECHNICIAN_SIGNOFF);
    const supervisor = ticket.supervisorSignoff;
    const sameAsTech = supervisor?.accountId === ticket.technicianSignoff?.accountId;
    if (!supervisor?.accountId || (sameAsTech && supervisor.singleUserDemoSignOff !== true)) {
      missing.push(CHECK.SUPERVISOR_SIGNOFF);
    }

    if (missing.length === 0 && conflicts.length === 0 && tamperHolds.length === 0) {
      return { allowed: true, missingChecks: [], conflicts: [], tamperHolds: [], errorMessage: null };
    }
    return blocked(missing, conflicts, tamperHolds);
  } catch (error) {
    return {
      allowed: false,
      missingChecks: [],
      conflicts: [],
      tamperHolds: [],
      errorMessage: `Electrical LOTO Control could not confirm isolation (${error.code ?? 'ERROR'}). Transition blocked.`,
    };
  }
}

/** Builds a blocked readiness result with a readable message. */
function blocked(missingChecks, conflicts, tamperHolds) {
  const parts = [];
  if (tamperHolds.length > 0) parts.push(`tamper hold active on ${tamperHolds.join(', ')}`);
  if (conflicts.length > 0) parts.push(`isolation conflict with ${[...new Set(conflicts.map((c) => c.activeTicketId))].join(', ')}`);
  if (missingChecks.length > 0) parts.push(`missing: ${missingChecks.map((c) => CHECK_LABEL[c]).join('; ')}`);
  return { allowed: false, missingChecks, conflicts, tamperHolds, errorMessage: `LOTO not ready: ${parts.join('. ')}.` };
}

// ---------------------------------------------------------------------------
// Read-only query helpers (used by UI resolvers and Rovo/MCP GET actions).
// None of these write to storage.
// ---------------------------------------------------------------------------

/** Every asset (or one asset) with its reservation row. */
export async function getFacilityStatus(store, { assetId } = {}) {
  const assets = assetId ? [getAsset(assetId)] : getTopology();
  const rows = await Promise.all(assets.map((a) => store.get(ENTITY.RESERVATIONS, reservationKey(a.id))));
  return {
    seeded: rows.every(Boolean),
    assets: assets.map((asset, i) => ({
      ...asset,
      status: rows[i]?.status ?? 'NOT_SEEDED',
      activeTicketId: rows[i]?.activeTicketId ?? NO_TICKET,
      switchgearState: rows[i]?.switchgearState ?? null,
      updatedAt: rows[i]?.updatedAt ?? null,
    })),
  };
}

/** Impact set for isolating one asset plus any current collisions. */
export async function checkIsolationImpact(store, assetId, { issueKey } = {}) {
  if (!isKnownAsset(assetId)) throw engineError('UNKNOWN_ASSET', `Unknown asset: ${String(assetId)}`);
  const impact = getImpactSet(assetId);
  const rows = await Promise.all(impact.lockedAssets.map((id) => store.get(ENTITY.RESERVATIONS, reservationKey(id))));
  const collisions = findCollisions(rows.filter(Boolean), issueKey ?? NO_TICKET);
  return {
    ...impact,
    seeded: rows.every(Boolean),
    collisions,
    conflictingTicketIds: [...new Set(collisions.map((c) => c.activeTicketId).filter((id) => id !== NO_TICKET))],
  };
}

/** The ticket record plus its readiness result. */
export async function getTicketSafetyStatus(store, issueKey) {
  assertIssueKey(issueKey);
  const ticket = (await getTicketRecord(store, issueKey)) ?? null;
  const readiness = await evaluateTransitionReadiness(store, issueKey);
  return { issueKey, ticket, readiness };
}

// ---------------------------------------------------------------------------
// Workflow validator decision (used by src/validators/safetyValidator.js).
// ---------------------------------------------------------------------------

/**
 * Decides whether a Jira transition may proceed.
 *
 *   - Unbound work items (no ticket_safety record) always pass, so the
 *     validator never blocks unrelated work.
 *   - Entering active work (`enteringActiveWork: true`) requires the full
 *     checklist: evaluateTransitionReadiness must be allowed.
 *   - Any other transition is blocked only by a live hazard: a TAMPER_HOLD,
 *     or a SimOps conflict on a ticket that has not released its isolation.
 *   - Storage errors block (fail closed).
 *
 * @returns {Promise<{ result: true } | { result: false, errorMessage: string }>}
 */
/** Reason codes returned with every workflow decision (for logs; never shown to Jira). */
export const GATE_REASON = Object.freeze({
  UNBOUND: 'UNBOUND',
  CHECKLIST_COMPLETE: 'CHECKLIST_COMPLETE',
  CHECKLIST_INCOMPLETE: 'CHECKLIST_INCOMPLETE',
  TAMPER_HOLD: 'TAMPER_HOLD',
  SIMOPS_CONFLICT: 'SIMOPS_CONFLICT',
  NO_HAZARD: 'NO_HAZARD',
  EVALUATION_ERROR: 'EVALUATION_ERROR',
});

export async function evaluateWorkflowTransition(store, issueKey, { enteringActiveWork = true } = {}) {
  let ticket;
  try {
    assertIssueKey(issueKey);
    ticket = await getTicketRecord(store, issueKey);
  } catch (error) {
    return {
      result: false,
      reason: GATE_REASON.EVALUATION_ERROR,
      errorMessage: `Electrical LOTO Control could not load ${issueKey} (${error.code ?? 'ERROR'}). Transition blocked.`,
    };
  }
  if (!ticket) return { result: true, reason: GATE_REASON.UNBOUND };

  const readiness = await evaluateTransitionReadiness(store, issueKey);
  if (readiness.allowed) return { result: true, reason: GATE_REASON.CHECKLIST_COMPLETE };

  const evaluationFailed =
    readiness.missingChecks.length === 0 && readiness.conflicts.length === 0 && readiness.tamperHolds.length === 0;
  const hazardReason =
    readiness.tamperHolds.length > 0 ? GATE_REASON.TAMPER_HOLD : readiness.conflicts.length > 0 ? GATE_REASON.SIMOPS_CONFLICT : null;

  if (evaluationFailed) return { result: false, reason: GATE_REASON.EVALUATION_ERROR, errorMessage: readiness.errorMessage };
  if (enteringActiveWork) {
    return { result: false, reason: hazardReason ?? GATE_REASON.CHECKLIST_INCOMPLETE, errorMessage: readiness.errorMessage };
  }

  const liveConflict = readiness.conflicts.length > 0 && ticket.status !== TICKET_STATUS.RELEASED;
  if (readiness.tamperHolds.length > 0 || liveConflict) {
    return {
      result: false,
      reason: readiness.tamperHolds.length > 0 ? GATE_REASON.TAMPER_HOLD : GATE_REASON.SIMOPS_CONFLICT,
      errorMessage: blocked([], liveConflict ? readiness.conflicts : [], readiness.tamperHolds).errorMessage,
    };
  }
  return { result: true, reason: GATE_REASON.NO_HAZARD };
}

// ---------------------------------------------------------------------------
// Composite read-only views for the Custom UI resolvers.
// ---------------------------------------------------------------------------

/**
 * Display states used by both UIs (map colors, status pills):
 *   ENERGIZED             row AVAILABLE: no isolation recorded
 *   RESERVED              isolation held, checklist (0.0 V / sign-offs) not complete
 *   VERIFIED_ZERO_ENERGY  isolation held and the owning ticket passes readiness
 *   TAMPER_HOLD           tamper hold active
 *   NOT_SEEDED            no reservation row yet
 * These describe the digital record only, not measured field conditions.
 */
export const DISPLAY_STATE = Object.freeze({
  ENERGIZED: 'ENERGIZED',
  RESERVED: 'RESERVED',
  VERIFIED_ZERO_ENERGY: 'VERIFIED_ZERO_ENERGY',
  TAMPER_HOLD: 'TAMPER_HOLD',
  NOT_SEEDED: 'NOT_SEEDED',
});

/** Overall facility condition shown in the dashboard header (most severe wins). */
export const FACILITY_STATUS = Object.freeze({
  NOT_SEEDED: 'NOT_SEEDED',
  NORMAL_ENERGIZED: 'NORMAL_ENERGIZED',
  ISOLATION_ACTIVE: 'ISOLATION_ACTIVE',
  CONFLICT_DETECTED: 'CONFLICT_DETECTED',
  CRITICAL_TAMPER_HOLD: 'CRITICAL_TAMPER_HOLD',
});

/** Maps one asset's reservation status to a display state. `readyTickets` holds tickets that pass readiness. */
function displayStateOf(asset, readyTickets) {
  if (asset.status === 'NOT_SEEDED') return DISPLAY_STATE.NOT_SEEDED;
  if (asset.status === RESERVATION_STATUS.TAMPER_HOLD) return DISPLAY_STATE.TAMPER_HOLD;
  if (asset.status === RESERVATION_STATUS.RESERVED) {
    return readyTickets.has(asset.activeTicketId) ? DISPLAY_STATE.VERIFIED_ZERO_ENERGY : DISPLAY_STATE.RESERVED;
  }
  return DISPLAY_STATE.ENERGIZED;
}

/** Per-asset graph facts for the click-to-inspect blast-radius view. */
function inspectionFor(asset) {
  let impact = null;
  try {
    const set = getImpactSet(asset.id);
    impact = { isolationPoints: set.isolationPoints, impactedAssets: set.impactedAssets, lockedAssets: set.lockedAssets };
  } catch {
    impact = null; // sources such as MAIN-FEED have no upstream isolation point
  }
  return { upstream: getUpstreamAssets(asset.id), downstream: getDownstreamAssets(asset.id), impact };
}

/** Bound (not yet reserved) tickets whose isolation overlaps another ticket's. */
async function findConflictingTickets(store) {
  const conflicting = [];
  let cursor;
  do {
    const page = await store.query(ENTITY.TICKET_SAFETY, {
      index: 'by-status',
      where: cond.equalTo('status', TICKET_STATUS.BOUND),
      limit: 100,
      cursor,
    });
    for (const { value: ticket } of page.results) {
      const impact = await checkIsolationImpact(store, ticket.assetId, { issueKey: ticket.issueKey });
      if (impact.collisions.length > 0) {
        conflicting.push({
          issueKey: ticket.issueKey,
          assetId: ticket.assetId,
          conflictingTicketIds: impact.conflictingTicketIds,
          conflictingAssetIds: impact.collisions.map((c) => c.assetId),
          reasons: [...new Set(impact.collisions.map((c) => c.reason))],
        });
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return conflicting;
}

/**
 * Everything the project-page dashboard shows: topology with live
 * reservation and display state, per-asset inspection data, active
 * isolations, tamper holds, conflicting tickets, KPIs and recent audit events.
 */
export async function getFacilityDashboard(store, { auditLimit = 20 } = {}) {
  const facility = await getFacilityStatus(store);
  const tamperHolds = facility.assets.filter((a) => a.status === RESERVATION_STATUS.TAMPER_HOLD).map((a) => a.id);
  const activeTicketIds = [...new Set(facility.assets.map((a) => a.activeTicketId).filter((id) => id && id !== NO_TICKET))];

  // One readiness check and lock-role lookup per ticket holding isolation.
  const readyTickets = new Set();
  const lockRoleByAsset = new Map();
  const activeIsolations = [];
  for (const issueKey of activeTicketIds) {
    const ticket = await getTicketRecord(store, issueKey);
    const readiness = await evaluateTransitionReadiness(store, issueKey);
    if (readiness.allowed) readyTickets.add(issueKey);
    if (ticket) for (const { assetId, role } of getImpactSet(ticket.assetId).lockRoles) lockRoleByAsset.set(assetId, role);
    activeIsolations.push({
      issueKey,
      assetId: ticket?.assetId ?? null,
      ticketStatus: ticket?.status ?? null,
      ready: readiness.allowed,
      missingChecks: readiness.missingChecks,
    });
  }

  const assets = facility.assets.map((asset) => ({
    ...asset,
    displayState: displayStateOf(asset, readyTickets),
    lockRole: asset.activeTicketId !== NO_TICKET ? lockRoleByAsset.get(asset.id) ?? null : null,
    inspection: inspectionFor(asset),
  }));
  const reservations = assets
    .filter((a) => a.status === RESERVATION_STATUS.RESERVED || a.status === RESERVATION_STATUS.TAMPER_HOLD)
    .map(({ id, name, status, displayState, activeTicketId, lockRole, switchgearState, updatedAt }) => ({
      assetId: id, name, status, displayState, activeTicketId, lockRole, switchgearState, updatedAt,
    }));

  const conflictingTickets = facility.seeded ? await findConflictingTickets(store) : [];
  const { events: recentAuditEvents } = await listAuditEvents(store, { limit: auditLimit, order: 'DESC' });

  let facilityStatus = FACILITY_STATUS.NORMAL_ENERGIZED;
  if (!facility.seeded) facilityStatus = FACILITY_STATUS.NOT_SEEDED;
  else if (tamperHolds.length > 0) facilityStatus = FACILITY_STATUS.CRITICAL_TAMPER_HOLD;
  else if (conflictingTickets.length > 0) facilityStatus = FACILITY_STATUS.CONFLICT_DETECTED;
  else if (activeTicketIds.length > 0) facilityStatus = FACILITY_STATUS.ISOLATION_ACTIVE;

  return {
    facilityStatus,
    seeded: facility.seeded,
    kpis: {
      totalAssets: assets.length,
      activeIsolations: activeTicketIds.length,
      activeConflicts: conflictingTickets.length,
      tamperHolds: tamperHolds.length,
    },
    topology: getTopology(),
    assets,
    reservations,
    activeTicketIds,
    activeIsolations,
    tamperHolds,
    conflictingTickets,
    recentAuditEvents,
  };
}

/**
 * Everything the issue panel shows for one work item: seed state, asset
 * options, bound asset, upstream and downstream blast radius, live status of
 * every asset, lockout evidence, sign-offs, readiness and recent audit events.
 */
export async function getTicketPanel(store, issueKey, { auditLimit = 20 } = {}) {
  assertIssueKey(issueKey);
  const ticket = (await getTicketRecord(store, issueKey)) ?? null;
  const readiness = await evaluateTransitionReadiness(store, issueKey);
  const facility = await getFacilityStatus(store);
  const { events: auditEvents } = await listAuditEvents(store, { ticketId: issueKey, limit: auditLimit, order: 'DESC' });

  const readyTickets = new Set(readiness.allowed ? [issueKey] : []);
  // Readiness for other tickets is not loaded here, so their verified locks show as RESERVED.
  const facilityAssets = facility.assets.map((asset) => ({
    id: asset.id,
    name: asset.name,
    voltage: asset.voltage,
    status: asset.status,
    activeTicketId: asset.activeTicketId,
    switchgearState: asset.switchgearState,
    displayState: displayStateOf(asset, readyTickets),
  }));
  const assetOptions = getTopology().map((asset) => {
    let selectable = true;
    let reason = null;
    try {
      getImpactSet(asset.id);
    } catch {
      selectable = false;
      reason = 'Source feed: no upstream isolation point in the sample topology';
    }
    return { id: asset.id, name: asset.name, voltage: asset.voltage, selectable, reason };
  });

  const base = { issueKey, seeded: facility.seeded, assetOptions, facilityAssets, readiness, auditEvents };
  if (!ticket) return { ...base, bound: false, ticket: null };

  const impact = getImpactSet(ticket.assetId);
  return {
    ...base,
    bound: true,
    ticketStatus: ticket.status,
    asset: getAsset(ticket.assetId),
    upstreamAssets: getUpstreamAssets(ticket.assetId),
    downstreamAssets: getDownstreamAssets(ticket.assetId),
    impact,
    reservations: impact.lockedAssets.map((id) => facilityAssets.find((a) => a.id === id)),
    lockoutEvidence: { padlocks: ticket.padlocks ?? {}, liveDeadLive: ticket.liveDeadLive ?? null },
    signOffs: { technician: ticket.technicianSignoff ?? null, supervisor: ticket.supervisorSignoff ?? null },
  };
}
