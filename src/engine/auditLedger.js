// Append-only audit ledger for the `audit_events` custom entity.
//
// This module deliberately exports a writer and a reader only. There is no
// update or delete function anywhere in the app for audit events. That makes
// the ledger append-only at the application level. It is NOT hardware-backed
// or cryptographically immutable, and the app must not claim it is.
//
// Every record has: timestamp, ticketId, assetId, actorAccountId, eventType,
// previousState, newState, plus optional details.

import { ENTITY, auditKey, guardedTransact } from './storageAdapter.js';
import { engineError } from './actor.js';

/** The only event types the ledger accepts. */
export const AUDIT_EVENT_TYPES = Object.freeze([
  'LOCK_REQUESTED',
  'CONFLICT_DETECTED',
  'LOCK_RESERVED',
  'LIVE_DEAD_LIVE_VERIFIED',
  'TAMPER_SIMULATED',
  'LOCK_RELEASED',
]);

const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

// Events written in the same millisecond would otherwise sort in random order
// on the timestamp indexes. Within one function invocation we bump the clock
// by 1 ms when needed so events keep the order they were written in.
let lastTimestampMs = 0;
function nextTimestamp() {
  const nowMs = Math.max(Date.now(), lastTimestampMs + 1);
  lastTimestampMs = nowMs;
  return new Date(nowMs).toISOString();
}

/**
 * Validates an event and returns the transaction operation that writes it.
 * Other engine modules include this op in their own transaction so the audit
 * record and the state change commit together (or not at all).
 *
 * @returns {{ op: object, record: object }}
 */
export function buildAuditEventOp(event) {
  const { eventType, ticketId, assetId, actorAccountId, previousState, newState, details } = event ?? {};
  if (!AUDIT_EVENT_TYPES.includes(eventType)) {
    throw engineError('INVALID_AUDIT_EVENT', `Unsupported audit event type: ${String(eventType)}`);
  }
  if (!nonEmpty(ticketId) || !nonEmpty(assetId) || !nonEmpty(actorAccountId)) {
    throw engineError('INVALID_AUDIT_EVENT', 'Audit events need ticketId, assetId and actorAccountId.');
  }
  if (previousState === undefined || previousState === null || newState === undefined || newState === null) {
    throw engineError('INVALID_AUDIT_EVENT', 'Audit events need previousState and newState.');
  }

  const timestamp = nextTimestamp();
  const record = { timestamp, ticketId, assetId, actorAccountId, eventType, previousState, newState };
  if (details !== undefined && details !== null) record.details = details;

  const op = { type: 'set', entityName: ENTITY.AUDIT_EVENTS, key: auditKey(timestamp, globalThis.crypto.randomUUID()), value: record };
  return { op, record };
}

/** Appends one audit event in its own transaction. Returns the stored record. */
export async function appendAuditEvent(store, event) {
  const { op, record } = buildAuditEventOp(event);
  await guardedTransact(store, [op]);
  return record;
}

/**
 * Lists audit events, oldest first (order: 'ASC', the default) or newest first (order: 'DESC').
 * Filter by `ticketId` or `assetId` (uses the partitioned indexes), or omit both for all events.
 * Returns { events, nextCursor }.
 */
export async function listAuditEvents(store, { ticketId, assetId, limit = 100, cursor, order = 'ASC' } = {}) {
  let query;
  if (ticketId) query = { index: 'by-ticket', partition: [ticketId] };
  else if (assetId) query = { index: 'by-asset', partition: [assetId] };
  else query = { index: 'by-time' };

  const page = await store.query(ENTITY.AUDIT_EVENTS, { ...query, sort: order === 'DESC' ? 'DESC' : 'ASC', limit, cursor });
  return { events: page.results.map((result) => result.value), nextCursor: page.nextCursor };
}
