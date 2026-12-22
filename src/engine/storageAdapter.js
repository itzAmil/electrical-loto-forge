// Storage adapter for the Electrical LOTO engine.
//
// The engine never talks to @forge/kvs directly. It talks to a small "store"
// object with three methods:
//
//   get(entityName, key)              -> Promise<value | undefined>
//   query(entityName, queryOptions)   -> Promise<{ results: [{ key, value }], nextCursor }>
//   transact(ops)                     -> Promise<void>  (all-or-nothing)
//
// In Forge we build that store from @forge/kvs (createForgeStore below).
// In unit tests we pass an in-memory store with the same behaviour.
// This is plain dependency injection: engine functions take `store` as their
// first argument, so the same code runs in both places.
//
// Transaction operations are plain objects so they are easy to inspect and test:
//
//   { type: 'set',    entityName, key, value, conditions? }
//   { type: 'delete', entityName, key, conditions? }
//   { type: 'check',  entityName, key, conditions }      // conditions required
//
// `conditions` is an array of clauses in the exact shape produced by
// @forge/kvs FilterConditions, plus the attribute name, for example:
//   [{ property: 'version', condition: 'EQUAL_TO', values: [0] }]
// All clauses in the array must match (AND semantics).

import { kvs, Filter, Sort } from '@forge/kvs';

/** Custom entity names. These must match app.storage.entities in manifest.yml. */
export const ENTITY = Object.freeze({
  RESERVATIONS: 'reservations',
  TICKET_SAFETY: 'ticket_safety',
  AUDIT_EVENTS: 'audit_events',
});

/** Key builders. Distinct prefixes keep keys unique across entities in one transaction. */
export const reservationKey = (assetId) => `reservation:${assetId}`;
export const ticketKey = (issueKey) => `ticket:${issueKey}`;
export const auditKey = (timestamp, id) => `audit:${timestamp}:${id}`;

/** Placeholder stored in reservations.activeTicketId when no ticket holds the asset (KVS strings cannot be empty). */
export const NO_TICKET = 'NONE';

/** Forge Custom Entity Store limit: at most 25 operations per transaction. */
export const MAX_TRANSACTION_OPS = 25;

/** Error codes thrown by the guard so callers and tests can tell them apart. */
export const TX_ERROR = Object.freeze({
  EMPTY: 'TX_EMPTY',
  TOO_MANY_OPS: 'TX_TOO_MANY_OPS',
  DUPLICATE_KEY: 'TX_DUPLICATE_KEY',
  INVALID_OP: 'TX_INVALID_OP',
});

/** Error raised when a transaction fails the engine guard (before any storage call). */
export class TransactionGuardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TransactionGuardError';
    this.code = code;
  }
}

/**
 * Helper to build a condition clause. Mirrors FilterConditions from @forge/kvs
 * for the conditions the engine needs, without importing Forge-only runtime code.
 */
export const cond = Object.freeze({
  equalTo: (property, value) => ({ property, condition: 'EQUAL_TO', values: [value] }),
  notEqualTo: (property, value) => ({ property, condition: 'NOT_EQUAL_TO', values: [value] }),
  exists: (property) => ({ property, condition: 'EXISTS', values: [true] }),
  notExists: (property) => ({ property, condition: 'NOT_EXISTS', values: [true] }),
});

/**
 * Validates a list of transaction operations against the Forge limits.
 * Throws TransactionGuardError when the list is empty, has more than 25
 * operations, reuses a key, or contains a malformed operation.
 *
 * Key uniqueness is checked across the whole transaction, not per entity,
 * because Forge documents "each key can only be used once in a transaction".
 * The engine uses distinct key prefixes (reservation:, ticket:, audit:) so
 * this never limits legitimate writes.
 */
export function assertValidTransaction(ops) {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new TransactionGuardError(TX_ERROR.EMPTY, 'Transaction has no operations.');
  }
  if (ops.length > MAX_TRANSACTION_OPS) {
    throw new TransactionGuardError(
      TX_ERROR.TOO_MANY_OPS,
      `Transaction has ${ops.length} operations; the limit is ${MAX_TRANSACTION_OPS}.`,
    );
  }
  const seen = new Set();
  for (const op of ops) {
    if (!op || !['set', 'delete', 'check'].includes(op.type) || !op.entityName || !op.key) {
      throw new TransactionGuardError(TX_ERROR.INVALID_OP, 'Transaction contains an invalid operation.');
    }
    if (op.type === 'check' && (!Array.isArray(op.conditions) || op.conditions.length === 0)) {
      throw new TransactionGuardError(TX_ERROR.INVALID_OP, `Check on ${op.key} has no conditions.`);
    }
    if (seen.has(op.key)) {
      throw new TransactionGuardError(TX_ERROR.DUPLICATE_KEY, `Key ${op.key} appears more than once in the transaction.`);
    }
    seen.add(op.key);
  }
}

/**
 * The only way engine code runs a transaction: guard first, then hand the
 * operations to the store. Nothing reaches storage if the guard fails.
 */
export async function guardedTransact(store, ops) {
  assertValidTransaction(ops);
  await store.transact(ops);
}

/**
 * Converts the engine's plain condition list into a @forge/kvs Filter.
 * Filter.and(field, clause) stores { property: field, ...clause }, which is the
 * exact shape the engine already uses, so the conversion is lossless.
 */
export function toForgeFilter(conditions) {
  if (!conditions || conditions.length === 0) return undefined;
  let filter = new Filter();
  for (const { property, condition, values } of conditions) {
    filter = filter.and(property, { condition, values });
  }
  return filter;
}

/**
 * Builds the production store backed by the Forge Custom Entity Store.
 * Only call this inside the Forge runtime (resolvers, validator, Rovo actions).
 */
export function createForgeStore() {
  return {
    async get(entityName, key) {
      return kvs.entity(entityName).get(key);
    },

    async query(entityName, { index, partition, where, sort, limit, cursor } = {}) {
      let builder = kvs.entity(entityName).query().index(index, partition ? { partition } : undefined);
      if (where) builder = builder.where(where);
      // The engine passes 'ASC' / 'DESC'; map to the SDK's Sort enum.
      if (sort) builder = builder.sort(sort === 'DESC' ? Sort.DESC : Sort.ASC);
      if (limit) builder = builder.limit(limit);
      if (cursor) builder = builder.cursor(cursor);
      return builder.getMany();
    },

    async transact(ops) {
      let tx = kvs.transact();
      for (const op of ops) {
        const filter = toForgeFilter(op.conditions);
        const entity = filter ? { entityName: op.entityName, conditions: filter } : { entityName: op.entityName };
        if (op.type === 'set') tx = tx.set(op.key, op.value, entity);
        else if (op.type === 'delete') tx = tx.delete(op.key, entity);
        else tx = tx.check(op.key, entity);
      }
      await tx.execute();
    },
  };
}
