// One-click Apex Data Center seed and demo reset.
//
// Seeding writes one deterministic row per topology asset into `reservations`
// with key "reservation:<ASSET_ID>":
//
//   { assetId, status: 'AVAILABLE', activeTicketId: 'NONE', version: 0, switchgearState, updatedAt }
//
// Starting every row at version 0 lets the reservation engine use exact
// "version equals N" conditions in its transactions.
//
// The reset also deletes demo `ticket_safety` rows. It never touches
// `audit_events`: the ledger is append-only, so history from earlier demo runs stays.

import { getTopology } from './dependencyGraph.js';
import { ENTITY, NO_TICKET, MAX_TRANSACTION_OPS, guardedTransact, reservationKey } from './storageAdapter.js';

export const RESERVATION_STATUS = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  RESERVED: 'RESERVED',
  TAMPER_HOLD: 'TAMPER_HOLD',
});

/** Recorded switchgear states. Non-switchgear assets use NOT_APPLICABLE. */
export const SWITCHGEAR_STATE = Object.freeze({
  CLOSED_ENERGIZED: 'CLOSED / ENERGIZED',
  OPEN_LOCKED: 'OPEN / LOCKED',
  CLOSED_480V: 'CLOSED / 480V',
  NOT_APPLICABLE: 'N/A',
});

/** The seed-state switchgear value for an asset. */
export function initialSwitchgearState(asset) {
  return asset.isIsolationPoint ? SWITCHGEAR_STATE.CLOSED_ENERGIZED : SWITCHGEAR_STATE.NOT_APPLICABLE;
}

/** Builds the seed row for one asset. */
export function buildSeedReservation(asset, updatedAt) {
  return {
    assetId: asset.id,
    status: RESERVATION_STATUS.AVAILABLE,
    activeTicketId: NO_TICKET,
    version: 0,
    switchgearState: initialSwitchgearState(asset),
    updatedAt,
  };
}

/** Splits a list into chunks of at most `size` items. */
function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/**
 * Writes (or overwrites) every reservation row with its seed values.
 * Runs in batches of at most 25 operations. Returns the seeded asset IDs.
 */
export async function seedApexDataCenter(store) {
  const updatedAt = new Date().toISOString();
  const ops = getTopology().map((asset) => ({
    type: 'set',
    entityName: ENTITY.RESERVATIONS,
    key: reservationKey(asset.id),
    value: buildSeedReservation(asset, updatedAt),
  }));
  for (const batch of chunk(ops, MAX_TRANSACTION_OPS)) await guardedTransact(store, batch);
  return { seededAssets: ops.map((op) => op.value.assetId) };
}

/**
 * Clean demo reset: deletes every ticket_safety row, then re-seeds reservations.
 * Audit events are left untouched.
 */
export async function resetDemo(store) {
  const ticketKeys = [];
  let cursor;
  do {
    const page = await store.query(ENTITY.TICKET_SAFETY, { index: 'by-status', limit: 100, cursor });
    for (const result of page.results) ticketKeys.push(result.key);
    cursor = page.nextCursor;
  } while (cursor);

  const deleteOps = ticketKeys.map((key) => ({ type: 'delete', entityName: ENTITY.TICKET_SAFETY, key }));
  for (const batch of chunk(deleteOps, MAX_TRANSACTION_OPS)) await guardedTransact(store, batch);

  const { seededAssets } = await seedApexDataCenter(store);
  return { deletedTickets: ticketKeys.length, seededAssets };
}
