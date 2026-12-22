// Atomic SimOps isolation reservation and release.
//
// "SimOps" (simultaneous operations) conflicts happen when two work items need
// overlapping isolation. In the Apex topology, work on CH-01 and work on P-04
// both need BKR-402 locked, so only one work item can hold that isolation.
//
// Each topology asset has one row in `reservations` (key "reservation:<ASSET_ID>").
// A reservation updates every row in the work item's impact set in ONE
// conditional transaction. Each row update carries conditions
// (version, status, activeTicketId must still be what we read), so if another
// work item got there first the whole transaction fails and nothing changes.

import { getAsset, getImpactSet } from './dependencyGraph.js';
import { buildAuditEventOp, appendAuditEvent } from './auditLedger.js';
import { assertHumanActor, assertIssueKey, engineError } from './actor.js';
import { RESERVATION_STATUS, initialSwitchgearState } from './seedService.js';
import {
  ENTITY,
  NO_TICKET,
  TransactionGuardError,
  cond,
  guardedTransact,
  reservationKey,
  ticketKey,
} from './storageAdapter.js';

/** Lifecycle of a ticket_safety record. */
export const TICKET_STATUS = Object.freeze({
  BOUND: 'BOUND', // linked to an asset, no isolation held
  RESERVED: 'RESERVED', // holds the isolation for its impact set
  RELEASED: 'RELEASED', // isolation released; can be reserved again
});

/** Collision reasons returned to callers. */
export const COLLISION_REASON = Object.freeze({
  RESERVED_BY_OTHER_TICKET: 'RESERVED_BY_OTHER_TICKET',
  TAMPER_HOLD: 'TAMPER_HOLD',
});

/** Reads one ticket_safety record (or undefined). */
export async function getTicketRecord(store, issueKey) {
  return store.get(ENTITY.TICKET_SAFETY, ticketKey(issueKey));
}

/**
 * Reads the reservation rows for the given asset IDs, in the same order.
 * Throws NOT_SEEDED if any row is missing, so callers fail closed.
 */
export async function loadReservationRows(store, assetIds) {
  const rows = await Promise.all(assetIds.map((id) => store.get(ENTITY.RESERVATIONS, reservationKey(id))));
  const missing = assetIds.filter((_, i) => !rows[i]);
  if (missing.length > 0) {
    throw engineError('NOT_SEEDED', `Reservation rows are missing for: ${missing.join(', ')}. Run the Apex seed first.`);
  }
  return rows;
}

/**
 * Lists the rows that stop `issueKey` from holding them: rows in TAMPER_HOLD,
 * and rows reserved by a different ticket.
 */
export function findCollisions(rows, issueKey) {
  const collisions = [];
  for (const row of rows) {
    if (row.status === RESERVATION_STATUS.TAMPER_HOLD) {
      collisions.push({ assetId: row.assetId, reason: COLLISION_REASON.TAMPER_HOLD, activeTicketId: row.activeTicketId });
    } else if (row.status !== RESERVATION_STATUS.AVAILABLE && row.activeTicketId !== issueKey) {
      collisions.push({ assetId: row.assetId, reason: COLLISION_REASON.RESERVED_BY_OTHER_TICKET, activeTicketId: row.activeTicketId });
    }
  }
  return collisions;
}

/** Unique ticket keys that hold colliding rows (excludes NONE). */
function conflictingTicketIds(collisions) {
  return [...new Set(collisions.map((c) => c.activeTicketId).filter((id) => id && id !== NO_TICKET))];
}

/** Conditions that pin a reservation row to exactly what we read. */
export function rowConditions(row) {
  return [
    cond.equalTo('version', row.version),
    cond.equalTo('status', row.status),
    cond.equalTo('activeTicketId', row.activeTicketId),
  ];
}

/** Records CONFLICT_DETECTED and builds the structured result returned to callers. */
async function reportConflict(store, { issueKey, ticket, accountId, collisions }) {
  const conflictingTickets = conflictingTicketIds(collisions);
  await appendAuditEvent(store, {
    eventType: 'CONFLICT_DETECTED',
    ticketId: issueKey,
    assetId: ticket.assetId,
    actorAccountId: accountId,
    previousState: { ticketStatus: ticket.status },
    newState: { ticketStatus: ticket.status, result: 'RESERVATION_ABORTED' },
    details: { conflictingTicketIds: conflictingTickets, collisions },
  });
  return {
    ok: false,
    reason: 'CONFLICT',
    issueKey,
    conflictingTicketIds: conflictingTickets,
    conflictingAssetIds: collisions.map((c) => c.assetId),
    collisions,
  };
}

/**
 * Reserves the full isolation impact set for a bound work item.
 *
 * Success: every impacted reservation row becomes RESERVED for `issueKey`,
 * the ticket record becomes RESERVED, and LOCK_RESERVED is appended, all in
 * one transaction.
 *
 * Conflict (another ticket holds an asset, or a TAMPER_HOLD is active): no
 * reservation row changes, CONFLICT_DETECTED is appended, and a structured
 * collision result is returned.
 */
export async function reserveIsolation(store, { issueKey, actor }) {
  const accountId = assertHumanActor(actor);
  assertIssueKey(issueKey);

  const ticket = await getTicketRecord(store, issueKey);
  if (!ticket) throw engineError('TICKET_NOT_BOUND', `${issueKey} is not bound to an asset.`);
  if (ticket.status === TICKET_STATUS.RESERVED) {
    return { ok: true, alreadyReserved: true, issueKey, lockedAssets: ticket.lockedAssets };
  }

  const impact = getImpactSet(ticket.assetId);

  await appendAuditEvent(store, {
    eventType: 'LOCK_REQUESTED',
    ticketId: issueKey,
    assetId: ticket.assetId,
    actorAccountId: accountId,
    previousState: { ticketStatus: ticket.status },
    newState: { ticketStatus: ticket.status, requested: impact.lockedAssets },
    details: { isolationPoints: impact.isolationPoints, impactedAssets: impact.impactedAssets },
  });

  const rows = await loadReservationRows(store, impact.lockedAssets);
  const collisions = findCollisions(rows, issueKey);
  if (collisions.length > 0) return reportConflict(store, { issueKey, ticket, accountId, collisions });

  const now = new Date().toISOString();
  const ops = rows.map((row) => ({
    type: 'set',
    entityName: ENTITY.RESERVATIONS,
    key: reservationKey(row.assetId),
    value: { ...row, status: RESERVATION_STATUS.RESERVED, activeTicketId: issueKey, version: row.version + 1, updatedAt: now },
    conditions: [
      cond.equalTo('version', row.version),
      cond.equalTo('status', RESERVATION_STATUS.AVAILABLE),
      cond.equalTo('activeTicketId', NO_TICKET),
    ],
  }));

  // A fresh reservation starts a fresh checklist: padlocks, readings and
  // sign-offs from an earlier reservation are dropped by omitting them.
  const newTicket = {
    issueKey,
    assetId: ticket.assetId,
    status: TICKET_STATUS.RESERVED,
    version: ticket.version + 1,
    isolationPoints: impact.isolationPoints,
    lockedAssets: impact.lockedAssets,
    updatedAt: now,
  };
  ops.push({
    type: 'set',
    entityName: ENTITY.TICKET_SAFETY,
    key: ticketKey(issueKey),
    value: newTicket,
    conditions: [cond.equalTo('version', ticket.version)],
  });
  ops.push(
    buildAuditEventOp({
      eventType: 'LOCK_RESERVED',
      ticketId: issueKey,
      assetId: ticket.assetId,
      actorAccountId: accountId,
      previousState: { ticketStatus: ticket.status, assets: RESERVATION_STATUS.AVAILABLE },
      newState: { ticketStatus: TICKET_STATUS.RESERVED, assets: RESERVATION_STATUS.RESERVED },
      details: { lockedAssets: impact.lockedAssets, lockRoles: impact.lockRoles },
    }).op,
  );

  try {
    await guardedTransact(store, ops);
  } catch (error) {
    if (error instanceof TransactionGuardError) throw error;
    // The transaction failed, possibly because another ticket won a race.
    // Re-read: if there is now a collision, report it; otherwise rethrow.
    const latest = await loadReservationRows(store, impact.lockedAssets);
    const raced = findCollisions(latest, issueKey);
    if (raced.length > 0) return reportConflict(store, { issueKey, ticket, accountId, collisions: raced });
    throw error;
  }

  return { ok: true, issueKey, isolationPoints: impact.isolationPoints, lockedAssets: impact.lockedAssets, lockRoles: impact.lockRoles };
}

/**
 * Releases the isolation held by `issueKey`.
 * Verifies ownership first: the ticket must be RESERVED and every locked row
 * must be RESERVED by this ticket. Rows in TAMPER_HOLD block release until a
 * supervisor clears the hold.
 */
export async function releaseIsolation(store, { issueKey, actor }) {
  const accountId = assertHumanActor(actor);
  assertIssueKey(issueKey);

  const ticket = await getTicketRecord(store, issueKey);
  if (!ticket || ticket.status !== TICKET_STATUS.RESERVED) {
    throw engineError('NOT_RESERVED', `${issueKey} does not hold an isolation reservation.`);
  }

  const rows = await loadReservationRows(store, ticket.lockedAssets);
  const held = rows.filter((row) => row.status === RESERVATION_STATUS.TAMPER_HOLD);
  if (held.length > 0) {
    throw engineError('TAMPER_HOLD_ACTIVE', 'A tamper hold is active. An Electrical Supervisor must clear it before release.', {
      tamperHolds: held.map((row) => row.assetId),
    });
  }
  const notOwned = rows.filter((row) => row.status !== RESERVATION_STATUS.RESERVED || row.activeTicketId !== issueKey);
  if (notOwned.length > 0) {
    throw engineError('NOT_OWNER', `${issueKey} does not own: ${notOwned.map((row) => row.assetId).join(', ')}.`);
  }

  const now = new Date().toISOString();
  const ops = rows.map((row) => ({
    type: 'set',
    entityName: ENTITY.RESERVATIONS,
    key: reservationKey(row.assetId),
    value: {
      ...row,
      status: RESERVATION_STATUS.AVAILABLE,
      activeTicketId: NO_TICKET,
      version: row.version + 1,
      switchgearState: initialSwitchgearState(getAsset(row.assetId)),
      updatedAt: now,
    },
    conditions: rowConditions(row),
  }));

  // Keep the completed checklist on the record for reference; status shows it is released.
  ops.push({
    type: 'set',
    entityName: ENTITY.TICKET_SAFETY,
    key: ticketKey(issueKey),
    value: { ...ticket, status: TICKET_STATUS.RELEASED, version: ticket.version + 1, updatedAt: now },
    conditions: [cond.equalTo('version', ticket.version)],
  });
  ops.push(
    buildAuditEventOp({
      eventType: 'LOCK_RELEASED',
      ticketId: issueKey,
      assetId: ticket.assetId,
      actorAccountId: accountId,
      previousState: { ticketStatus: TICKET_STATUS.RESERVED, assets: RESERVATION_STATUS.RESERVED },
      newState: { ticketStatus: TICKET_STATUS.RELEASED, assets: RESERVATION_STATUS.AVAILABLE },
      details: { releasedAssets: ticket.lockedAssets },
    }).op,
  );

  await guardedTransact(store, ops);
  return { ok: true, issueKey, releasedAssets: ticket.lockedAssets };
}

