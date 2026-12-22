// Unit tests for the Electrical LOTO engine (src/engine).
//
// Run with `npm test` (node --test). No Forge runtime is needed: the engine
// receives the in-memory store from test-support/memoryStore.js.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryEntityStore, SCHEMA } from '../test-support/memoryStore.js';

import {
  ENTITY,
  MAX_TRANSACTION_OPS,
  TX_ERROR,
  guardedTransact,
  reservationKey,
  ticketKey,
} from '../src/engine/storageAdapter.js';
import {
  getAsset,
  getDownstreamAssets,
  getImpactSet,
  getTopology,
  getUpstreamAssets,
  LOCK_ROLE,
} from '../src/engine/dependencyGraph.js';
import * as auditLedger from '../src/engine/auditLedger.js';
import { seedApexDataCenter, resetDemo } from '../src/engine/seedService.js';
import { reserveIsolation, releaseIsolation } from '../src/engine/reservationEngine.js';
import {
  CHECK,
  SIGNOFF_ROLE,
  bindTicketToAsset,
  checkIsolationImpact,
  clearTamperHold,
  evaluateTransitionReadiness,
  evaluateWorkflowTransition,
  getFacilityStatus,
  getTicketSafetyStatus,
  recordPadlock,
  signOff,
  simulateTamper,
  verifyLiveDeadLive,
} from '../src/engine/safetyEngine.js';

const { AUDIT_EVENT_TYPES, appendAuditEvent, listAuditEvents } = auditLedger;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const human = (accountId) => ({ accountId, type: 'HUMAN' });
const TECH = human('acc-technician-1');
const SUPER = human('acc-supervisor-1');
const GOOD_READINGS = { liveCheckBeforeVolts: '480', deadReadingVolts: '0.0', liveCheckAfterVolts: '480', instrumentId: 'FLUKE-T6-01' };

let store;
beforeEach(async () => {
  store = new MemoryEntityStore(SCHEMA);
  await seedApexDataCenter(store);
});

const reservation = (assetId) => store.get(ENTITY.RESERVATIONS, reservationKey(assetId));
const auditFor = async (ticketId) => (await listAuditEvents(store, { ticketId })).events;
const eventTypes = (events) => events.map((e) => e.eventType);

/** Runs the full human checklist for a ticket bound to `assetId`. */
async function completeChecklist(issueKey, assetId) {
  await bindTicketToAsset(store, { issueKey, assetId, actor: TECH });
  const reserved = await reserveIsolation(store, { issueKey, actor: TECH });
  assert.equal(reserved.ok, true);
  for (const pointId of reserved.isolationPoints) {
    await recordPadlock(store, { issueKey, isolationPointId: pointId, padlockSerialId: `PL-${pointId}`, actor: TECH });
  }
  await verifyLiveDeadLive(store, { issueKey, readings: GOOD_READINGS, actor: TECH });
  await signOff(store, { issueKey, role: SIGNOFF_ROLE.FIELD_TECHNICIAN, actor: TECH });
  await signOff(store, { issueKey, role: SIGNOFF_ROLE.ELECTRICAL_SUPERVISOR, actor: SUPER });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('manifest schema', () => {
  test('declares every entity and index the engine uses', () => {
    for (const name of Object.values(ENTITY)) assert.ok(SCHEMA[name], `missing entity ${name}`);
    assert.deepEqual(Object.keys(SCHEMA[ENTITY.RESERVATIONS].indexes).sort(), ['by-status', 'by-ticket']);
    assert.deepEqual(SCHEMA[ENTITY.AUDIT_EVENTS].indexes['by-ticket'], { partition: ['ticketId'], range: 'timestamp' });
    for (const attr of ['timestamp', 'ticketId', 'assetId', 'actorAccountId', 'eventType', 'previousState', 'newState']) {
      assert.ok(SCHEMA[ENTITY.AUDIT_EVENTS].attributes[attr], `audit_events.${attr} missing`);
    }
  });
});

describe('dependency graph (Apex Data Center)', () => {
  test('topology is the locked DAG', () => {
    assert.deepEqual(getTopology().map((a) => a.id), ['MAIN-FEED', 'BUS-A', 'BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.deepEqual(getAsset('CH-01').parents, ['PANEL-1']);
    assert.deepEqual(getUpstreamAssets('CH-01'), ['MAIN-FEED', 'BUS-A', 'BKR-402', 'PANEL-1']);
    assert.deepEqual(getDownstreamAssets('BKR-402'), ['PANEL-1', 'CH-01', 'P-04']);
    assert.throws(() => getAsset('NOPE'), { code: 'UNKNOWN_ASSET' });
  });

  test('blast radius for CH-01', () => {
    const impact = getImpactSet('CH-01');
    assert.deepEqual(impact.isolationPoints, ['BKR-402']);
    assert.deepEqual(impact.impactedAssets, ['PANEL-1', 'CH-01', 'P-04']);
    assert.deepEqual(impact.lockedAssets, ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.deepEqual(impact.lockRoles, [
      { assetId: 'BKR-402', role: LOCK_ROLE.ISOLATION_POINT },
      { assetId: 'PANEL-1', role: LOCK_ROLE.DOWNSTREAM_IMPACTED },
      { assetId: 'CH-01', role: LOCK_ROLE.WORK_ASSET },
      { assetId: 'P-04', role: LOCK_ROLE.DOWNSTREAM_IMPACTED },
    ]);
  });

  test('blast radius for P-04 shares BKR-402 with CH-01', () => {
    const impact = getImpactSet('P-04');
    assert.deepEqual(impact.isolationPoints, ['BKR-402']);
    assert.deepEqual(impact.lockedAssets, ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.equal(impact.lockRoles.find((r) => r.assetId === 'P-04').role, LOCK_ROLE.WORK_ASSET);
  });

  test('blast radius for BKR-402 isolates at MAIN-FEED', () => {
    const impact = getImpactSet('BKR-402');
    assert.deepEqual(impact.isolationPoints, ['MAIN-FEED']);
    assert.deepEqual(impact.impactedAssets, ['BUS-A', 'BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.deepEqual(impact.lockedAssets, ['MAIN-FEED', 'BUS-A', 'BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.equal(new Set(impact.lockedAssets).size, impact.lockedAssets.length, 'deduplicated');
    assert.throws(() => getImpactSet('MAIN-FEED'), { code: 'NOT_ISOLATABLE' });
  });
});

describe('seed service', () => {
  test('creates deterministic reservation rows', async () => {
    const rows = store.rows(ENTITY.RESERVATIONS);
    assert.equal(rows.length, 6);
    for (const row of rows) {
      assert.equal(row.status, 'AVAILABLE');
      assert.equal(row.activeTicketId, 'NONE');
      assert.equal(row.version, 0);
    }
    assert.equal((await reservation('BKR-402')).switchgearState, 'CLOSED / ENERGIZED');
  });

  test('demo reset clears tickets and reservations but keeps the audit ledger', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    const auditBefore = store.rows(ENTITY.AUDIT_EVENTS).length;
    const result = await resetDemo(store);
    assert.equal(result.deletedTickets, 1);
    assert.equal(store.rows(ENTITY.TICKET_SAFETY).length, 0);
    assert.equal((await reservation('CH-01')).status, 'AVAILABLE');
    assert.equal(store.rows(ENTITY.AUDIT_EVENTS).length, auditBefore);
  });
});

describe('reservation engine: atomic SimOps', () => {
  test('ticket 2 on P-04 conflicts with ticket 1 on CH-01 and changes nothing', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    const first = await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    assert.equal(first.ok, true);
    const lockedBefore = await Promise.all(first.lockedAssets.map(reservation));

    await bindTicketToAsset(store, { issueKey: 'OPS-2', assetId: 'P-04', actor: SUPER });
    const second = await reserveIsolation(store, { issueKey: 'OPS-2', actor: SUPER });

    assert.equal(second.ok, false);
    assert.equal(second.reason, 'CONFLICT');
    assert.deepEqual(second.conflictingTicketIds, ['OPS-1']);
    assert.deepEqual(second.conflictingAssetIds, ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);

    // Ticket 1's locks are untouched (same values, same versions).
    assert.deepEqual(await Promise.all(first.lockedAssets.map(reservation)), lockedBefore);
    for (const row of lockedBefore) assert.equal(row.activeTicketId, 'OPS-1');
    assert.equal((await store.get(ENTITY.TICKET_SAFETY, ticketKey('OPS-2'))).status, 'BOUND');

    const events = await auditFor('OPS-2');
    assert.deepEqual(eventTypes(events), ['LOCK_REQUESTED', 'CONFLICT_DETECTED']);
    assert.deepEqual(events[1].details.conflictingTicketIds, ['OPS-1']);
  });

  test('a concurrent winner makes the conditional transaction abort atomically', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    await bindTicketToAsset(store, { issueKey: 'OPS-2', assetId: 'P-04', actor: SUPER });

    // OPS-2 reads AVAILABLE rows, then OPS-1 commits first, just before OPS-2's transaction.
    let firstResult;
    const originalTransact = store.transact.bind(store);
    let calls = 0;
    store.transact = async (ops) => {
      calls += 1;
      // Call 1 is OPS-2's LOCK_REQUESTED audit write; call 2 is its reservation transaction.
      if (calls === 2) {
        store.transact = originalTransact;
        firstResult = await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
      }
      return originalTransact(ops);
    };
    const second = await reserveIsolation(store, { issueKey: 'OPS-2', actor: SUPER });
    store.transact = originalTransact;

    assert.equal(firstResult.ok, true);
    assert.equal(second.ok, false);
    assert.deepEqual(second.conflictingTicketIds, ['OPS-1']);
    for (const id of firstResult.lockedAssets) assert.equal((await reservation(id)).activeTicketId, 'OPS-1');
    assert.ok(eventTypes(await auditFor('OPS-2')).includes('CONFLICT_DETECTED'));
  });

  test('successful reservation updates rows, ticket and audit together', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    const row = await reservation('BKR-402');
    assert.equal(row.status, 'RESERVED');
    assert.equal(row.version, 1);
    assert.equal((await reservation('MAIN-FEED')).status, 'AVAILABLE');
    assert.equal((await store.get(ENTITY.TICKET_SAFETY, ticketKey('OPS-1'))).status, 'RESERVED');
    assert.deepEqual(eventTypes(await auditFor('OPS-1')), ['LOCK_REQUESTED', 'LOCK_RESERVED']);
  });
});

describe('transaction guard', () => {
  const op = (i) => ({ type: 'set', entityName: ENTITY.RESERVATIONS, key: `reservation:X-${i}`, value: { assetId: `X-${i}` } });

  test('rejects more than 25 operations before calling transact()', async () => {
    const ops = Array.from({ length: MAX_TRANSACTION_OPS + 1 }, (_, i) => op(i));
    const callsBefore = store.transactCalls;
    await assert.rejects(guardedTransact(store, ops), { code: TX_ERROR.TOO_MANY_OPS });
    assert.equal(store.transactCalls, callsBefore, 'store.transact was not called');
    assert.equal(store.rows(ENTITY.RESERVATIONS).length, 6, 'nothing written');
  });

  test('rejects duplicate keys and empty transactions', async () => {
    await assert.rejects(guardedTransact(store, [op(1), op(1)]), { code: TX_ERROR.DUPLICATE_KEY });
    await assert.rejects(guardedTransact(store, []), { code: TX_ERROR.EMPTY });
  });

  test('accepts exactly 25 operations', async () => {
    await guardedTransact(store, Array.from({ length: MAX_TRANSACTION_OPS }, (_, i) => op(i)));
    assert.equal(store.rows(ENTITY.RESERVATIONS).length, 6 + 25);
  });

  test('the in-memory store also enforces the ceiling if the guard is bypassed', async () => {
    await assert.rejects(store.transact(Array.from({ length: 26 }, (_, i) => op(i))), { code: 'TOO_MANY_OPERATIONS' });
  });
});

describe('safety engine: transition readiness', () => {
  test('blocks at each missing human check and passes when all are done', async () => {
    const key = 'OPS-7';
    let r = await evaluateTransitionReadiness(store, key);
    assert.equal(r.allowed, false);
    assert.ok(r.missingChecks.includes(CHECK.TICKET_BOUND));

    await bindTicketToAsset(store, { issueKey: key, assetId: 'CH-01', actor: TECH });
    r = await evaluateTransitionReadiness(store, key);
    assert.ok(r.missingChecks.includes(CHECK.ISOLATION_RESERVED));

    await reserveIsolation(store, { issueKey: key, actor: TECH });
    r = await evaluateTransitionReadiness(store, key);
    assert.deepEqual(r.missingChecks, [CHECK.PADLOCK_SERIAL, CHECK.LIVE_DEAD_LIVE_0V, CHECK.TECHNICIAN_SIGNOFF, CHECK.SUPERVISOR_SIGNOFF]);

    await recordPadlock(store, { issueKey: key, isolationPointId: 'BKR-402', padlockSerialId: 'PL-0402', actor: TECH });
    assert.equal((await reservation('BKR-402')).switchgearState, 'OPEN / LOCKED');
    r = await evaluateTransitionReadiness(store, key);
    assert.deepEqual(r.missingChecks, [CHECK.LIVE_DEAD_LIVE_0V, CHECK.TECHNICIAN_SIGNOFF, CHECK.SUPERVISOR_SIGNOFF]);

    await verifyLiveDeadLive(store, { issueKey: key, readings: GOOD_READINGS, actor: TECH });
    r = await evaluateTransitionReadiness(store, key);
    assert.deepEqual(r.missingChecks, [CHECK.TECHNICIAN_SIGNOFF, CHECK.SUPERVISOR_SIGNOFF]);

    await signOff(store, { issueKey: key, role: SIGNOFF_ROLE.FIELD_TECHNICIAN, actor: TECH });
    r = await evaluateTransitionReadiness(store, key);
    assert.deepEqual(r.missingChecks, [CHECK.SUPERVISOR_SIGNOFF]);
    assert.match(r.errorMessage, /Electrical Supervisor sign-off/);

    await signOff(store, { issueKey: key, role: SIGNOFF_ROLE.ELECTRICAL_SUPERVISOR, actor: SUPER });
    r = await evaluateTransitionReadiness(store, key);
    assert.deepEqual(r, { allowed: true, missingChecks: [], conflicts: [], tamperHolds: [], errorMessage: null });
    assert.ok(eventTypes(await auditFor(key)).includes('LIVE_DEAD_LIVE_VERIFIED'));
  });

  test('Live-Dead-Live requires exactly 0.0 V and live checks before and after', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-8', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-8', actor: TECH });
    await recordPadlock(store, { issueKey: 'OPS-8', isolationPointId: 'BKR-402', padlockSerialId: 'PL-1', actor: TECH });
    const attempt = (readings) => verifyLiveDeadLive(store, { issueKey: 'OPS-8', readings: { ...GOOD_READINGS, ...readings }, actor: TECH });

    await assert.rejects(attempt({ deadReadingVolts: '0.1' }), { code: 'DEAD_READING_NOT_ZERO' });
    await assert.rejects(attempt({ deadReadingVolts: '0.001' }), { code: 'DEAD_READING_NOT_ZERO' });
    await assert.rejects(attempt({ deadReadingVolts: '' }), { code: 'INVALID_READING' });
    await assert.rejects(attempt({ deadReadingVolts: '-0' }), { code: 'INVALID_READING' });
    await assert.rejects(attempt({ deadReadingVolts: undefined }), { code: 'INVALID_READING' });
    await assert.rejects(attempt({ liveCheckAfterVolts: '0' }), { code: 'LIVE_CHECK_FAILED' });
    await assert.rejects(attempt({ instrumentId: '' }), { code: 'INVALID_READING' });

    const ticket = await store.get(ENTITY.TICKET_SAFETY, ticketKey('OPS-8'));
    assert.equal(ticket.liveDeadLive, undefined, 'failed readings write nothing');
    assert.ok(!eventTypes(await auditFor('OPS-8')).includes('LIVE_DEAD_LIVE_VERIFIED'));
  });

  test('sign-offs are human-only and need two different people', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-9', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-9', actor: TECH });
    await recordPadlock(store, { issueKey: 'OPS-9', isolationPointId: 'BKR-402', padlockSerialId: 'PL-9', actor: TECH });
    await verifyLiveDeadLive(store, { issueKey: 'OPS-9', readings: GOOD_READINGS, actor: TECH });

    const role = SIGNOFF_ROLE.FIELD_TECHNICIAN;
    await assert.rejects(signOff(store, { issueKey: 'OPS-9', role, actor: { accountId: '', type: 'HUMAN' } }), { code: 'HUMAN_ACTOR_REQUIRED' });
    await assert.rejects(signOff(store, { issueKey: 'OPS-9', role, actor: { type: 'HUMAN' } }), { code: 'HUMAN_ACTOR_REQUIRED' });
    await assert.rejects(signOff(store, { issueKey: 'OPS-9', role, actor: { accountId: 'rovo-agent', type: 'AGENT' } }), { code: 'HUMAN_ACTOR_REQUIRED' });
    await assert.rejects(signOff(store, { issueKey: 'OPS-9', role, actor: { accountId: 'acc-1' } }), { code: 'HUMAN_ACTOR_REQUIRED' });

    await assert.rejects(signOff(store, { issueKey: 'OPS-9', role: SIGNOFF_ROLE.ELECTRICAL_SUPERVISOR, actor: SUPER }), { code: 'TECHNICIAN_SIGNOFF_REQUIRED' });
    await signOff(store, { issueKey: 'OPS-9', role, actor: TECH });
    await assert.rejects(signOff(store, { issueKey: 'OPS-9', role: SIGNOFF_ROLE.ELECTRICAL_SUPERVISOR, actor: TECH }), { code: 'SAME_PERSON' });
  });

  test('fails closed when data cannot be loaded', async () => {
    const empty = new MemoryEntityStore(SCHEMA);
    empty.rawSet(ENTITY.TICKET_SAFETY, ticketKey('OPS-3'), {
      issueKey: 'OPS-3', assetId: 'CH-01', status: 'RESERVED', version: 0,
      isolationPoints: ['BKR-402'], lockedAssets: ['BKR-402', 'PANEL-1', 'CH-01', 'P-04'], updatedAt: 'x',
    });
    const r = await evaluateTransitionReadiness(empty, 'OPS-3');
    assert.equal(r.allowed, false);
    assert.match(r.errorMessage, /NOT_SEEDED/);
    assert.equal((await evaluateTransitionReadiness(store, 'not a key')).allowed, false);
  });
});

describe('safety engine: tamper simulator', () => {
  test('BKR-402 tamper sets TAMPER_HOLD, blocks transitions and logs TAMPER_SIMULATED', async () => {
    await completeChecklist('OPS-1', 'CH-01');
    assert.equal((await evaluateTransitionReadiness(store, 'OPS-1')).allowed, true);

    const result = await simulateTamper(store, { breakerId: 'BKR-402', actor: SUPER, demoMode: true });
    assert.equal(result.simulated, true);
    assert.equal(result.label, 'SIMULATION');

    const breaker = await reservation('BKR-402');
    assert.equal(breaker.switchgearState, 'CLOSED / 480V');
    for (const id of ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']) assert.equal((await reservation(id)).status, 'TAMPER_HOLD');
    assert.equal((await reservation('MAIN-FEED')).status, 'AVAILABLE');

    const r = await evaluateTransitionReadiness(store, 'OPS-1');
    assert.equal(r.allowed, false);
    assert.deepEqual(r.tamperHolds, ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.match(r.errorMessage, /tamper hold/);

    const tamperEvent = (await auditFor('OPS-1')).find((e) => e.eventType === 'TAMPER_SIMULATED');
    assert.ok(tamperEvent);
    assert.equal(tamperEvent.details.label, 'SIMULATION');
    assert.deepEqual(tamperEvent.previousState.switchgearState, 'OPEN / LOCKED');
    assert.deepEqual(tamperEvent.newState.switchgearState, 'CLOSED / 480V');

    // Release and new reservations are blocked while the hold is active.
    await assert.rejects(releaseIsolation(store, { issueKey: 'OPS-1', actor: TECH }), { code: 'TAMPER_HOLD_ACTIVE' });
    await bindTicketToAsset(store, { issueKey: 'OPS-2', assetId: 'P-04', actor: SUPER });
    const blocked = await reserveIsolation(store, { issueKey: 'OPS-2', actor: SUPER });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.collisions.some((c) => c.reason === 'TAMPER_HOLD'));
  });

  test('supervisor clearance restores the reservation and requires re-verification', async () => {
    await completeChecklist('OPS-1', 'CH-01');
    await simulateTamper(store, { breakerId: 'BKR-402', actor: SUPER, demoMode: true });
    const cleared = await clearTamperHold(store, { breakerId: 'BKR-402', actor: SUPER });
    assert.deepEqual(cleared.reverifyTickets, ['OPS-1']);
    assert.equal((await reservation('BKR-402')).status, 'RESERVED');
    assert.equal((await reservation('BKR-402')).switchgearState, 'OPEN / LOCKED');

    const r = await evaluateTransitionReadiness(store, 'OPS-1');
    assert.deepEqual(r.missingChecks, [CHECK.LIVE_DEAD_LIVE_0V, CHECK.TECHNICIAN_SIGNOFF, CHECK.SUPERVISOR_SIGNOFF]);
    assert.deepEqual(r.tamperHolds, []);
  });

  test('tampering needs a reserved, padlocked breaker', async () => {
    await assert.rejects(simulateTamper(store, { breakerId: 'BKR-402', actor: SUPER, demoMode: true }), { code: 'BREAKER_NOT_LOCKED' });
    await assert.rejects(simulateTamper(store, { breakerId: 'CH-01', actor: SUPER, demoMode: true }), { code: 'NOT_AN_ISOLATION_POINT' });
  });
});

describe('reservation engine: release', () => {
  test('release restores AVAILABLE and logs LOCK_RELEASED', async () => {
    await completeChecklist('OPS-1', 'CH-01');
    const result = await releaseIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    assert.deepEqual(result.releasedAssets, ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    for (const id of result.releasedAssets) {
      const row = await reservation(id);
      assert.equal(row.status, 'AVAILABLE');
      assert.equal(row.activeTicketId, 'NONE');
    }
    assert.equal((await reservation('BKR-402')).switchgearState, 'CLOSED / ENERGIZED');
    assert.equal((await store.get(ENTITY.TICKET_SAFETY, ticketKey('OPS-1'))).status, 'RELEASED');
    assert.equal(eventTypes(await auditFor('OPS-1')).at(-1), 'LOCK_RELEASED');
    assert.equal((await evaluateTransitionReadiness(store, 'OPS-1')).allowed, false);

    // The freed isolation can now be reserved by another ticket.
    await bindTicketToAsset(store, { issueKey: 'OPS-2', assetId: 'P-04', actor: SUPER });
    assert.equal((await reserveIsolation(store, { issueKey: 'OPS-2', actor: SUPER })).ok, true);
  });

  test('only the owning ticket can release', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    await bindTicketToAsset(store, { issueKey: 'OPS-2', assetId: 'P-04', actor: SUPER });
    await assert.rejects(releaseIsolation(store, { issueKey: 'OPS-2', actor: SUPER }), { code: 'NOT_RESERVED' });
    await assert.rejects(releaseIsolation(store, { issueKey: 'OPS-1', actor: { accountId: 'bot', type: 'AGENT' } }), { code: 'HUMAN_ACTOR_REQUIRED' });
    assert.equal((await reservation('BKR-402')).activeTicketId, 'OPS-1');
  });
});

describe('audit ledger', () => {
  test('exposes no update or delete functions', () => {
    const exported = Object.keys(auditLedger);
    assert.deepEqual(exported.sort(), ['AUDIT_EVENT_TYPES', 'appendAuditEvent', 'buildAuditEventOp', 'listAuditEvents']);
    assert.ok(exported.every((name) => !/update|delete|remove|edit|clear|purge/i.test(name)));
    assert.ok(Object.isFrozen(AUDIT_EVENT_TYPES));
  });

  test('accepts exactly the six event types and validates required fields', async () => {
    assert.deepEqual([...AUDIT_EVENT_TYPES], [
      'LOCK_REQUESTED', 'CONFLICT_DETECTED', 'LOCK_RESERVED', 'LIVE_DEAD_LIVE_VERIFIED', 'TAMPER_SIMULATED', 'LOCK_RELEASED',
    ]);
    const base = { ticketId: 'OPS-5', assetId: 'CH-01', actorAccountId: 'acc-1', previousState: 'A', newState: 'B' };
    await assert.rejects(appendAuditEvent(store, { ...base, eventType: 'LOCK_DELETED' }), { code: 'INVALID_AUDIT_EVENT' });
    await assert.rejects(appendAuditEvent(store, { ...base, eventType: 'LOCK_REQUESTED', actorAccountId: '' }), { code: 'INVALID_AUDIT_EVENT' });
    await assert.rejects(appendAuditEvent(store, { ...base, eventType: 'LOCK_REQUESTED', newState: undefined }), { code: 'INVALID_AUDIT_EVENT' });

    const record = await appendAuditEvent(store, { ...base, eventType: 'LOCK_REQUESTED' });
    for (const field of ['timestamp', 'ticketId', 'assetId', 'actorAccountId', 'eventType', 'previousState', 'newState']) {
      assert.ok(record[field] !== undefined, `${field} recorded`);
    }
    assert.deepEqual(eventTypes(await auditFor('OPS-5')), ['LOCK_REQUESTED']);
  });
});

describe('read-only query helpers', () => {
  test('report facility, impact and ticket status without writing', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    const callsBefore = store.transactCalls;

    const facility = await getFacilityStatus(store);
    assert.equal(facility.seeded, true);
    assert.equal(facility.assets.find((a) => a.id === 'BKR-402').activeTicketId, 'OPS-1');

    const impact = await checkIsolationImpact(store, 'P-04');
    assert.deepEqual(impact.conflictingTicketIds, ['OPS-1']);

    const status = await getTicketSafetyStatus(store, 'OPS-1');
    assert.equal(status.ticket.status, 'RESERVED');
    assert.equal(status.readiness.allowed, false);

    assert.equal(store.transactCalls, callsBefore, 'read-only helpers made no writes');
  });
});

describe('storage adapter matches the installed @forge/kvs SDK', () => {
  test('cond helpers produce the same clauses as FilterConditions', async () => {
    const { FilterConditions, Filter, Sort } = await import('@forge/kvs');
    const { cond, toForgeFilter } = await import('../src/engine/storageAdapter.js');
    assert.deepEqual(cond.equalTo('version', 3), { property: 'version', ...FilterConditions.equalTo(3) });
    assert.deepEqual(cond.notEqualTo('status', 'X'), { property: 'status', ...FilterConditions.notEqualTo('X') });
    assert.deepEqual(cond.exists('a'), { property: 'a', ...FilterConditions.exists() });
    assert.deepEqual(cond.notExists('a'), { property: 'a', ...FilterConditions.notExists() });

    const conditions = [cond.equalTo('version', 0), cond.equalTo('status', 'AVAILABLE')];
    const ours = toForgeFilter(conditions);
    const sdk = new Filter().and('version', FilterConditions.equalTo(0)).and('status', FilterConditions.equalTo('AVAILABLE'));
    assert.equal(ours.operator(), 'and');
    assert.deepEqual(ours.filters(), sdk.filters());
    assert.equal(toForgeFilter([]), undefined);
    assert.deepEqual([Sort.ASC, Sort.DESC], ['ASC', 'DESC']);
  });
});

describe('demo-only engine options', () => {
  test('simulateTamper requires demoMode: true', async () => {
    await completeChecklist('OPS-1', 'CH-01');
    await assert.rejects(simulateTamper(store, { breakerId: 'BKR-402', actor: SUPER }), { code: 'DEMO_MODE_REQUIRED' });
    await assert.rejects(simulateTamper(store, { breakerId: 'BKR-402', actor: SUPER, demoMode: 'yes' }), { code: 'DEMO_MODE_REQUIRED' });
    assert.equal((await reservation('BKR-402')).status, 'RESERVED');
  });

  test('single-user demo supervisor sign-off is flagged and satisfies readiness', async () => {
    await bindTicketToAsset(store, { issueKey: 'OPS-4', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-4', actor: TECH });
    await recordPadlock(store, { issueKey: 'OPS-4', isolationPointId: 'BKR-402', padlockSerialId: 'PL-4', actor: TECH });
    await verifyLiveDeadLive(store, { issueKey: 'OPS-4', readings: GOOD_READINGS, actor: TECH });
    await signOff(store, { issueKey: 'OPS-4', role: SIGNOFF_ROLE.FIELD_TECHNICIAN, actor: TECH });
    const result = await signOff(store, { issueKey: 'OPS-4', role: SIGNOFF_ROLE.ELECTRICAL_SUPERVISOR, actor: TECH, allowSingleUserDemo: true });
    assert.equal(result.singleUserDemoSignOff, true);
    const ticket = await store.get(ENTITY.TICKET_SAFETY, ticketKey('OPS-4'));
    assert.equal(ticket.supervisorSignoff.singleUserDemoSignOff, true);
    assert.equal((await evaluateTransitionReadiness(store, 'OPS-4')).allowed, true);
  });
});

describe('workflow transition decision', () => {
  test('unbound passes, active work needs the checklist, other transitions only block on hazards', async () => {
    assert.deepEqual(await evaluateWorkflowTransition(store, 'OPS-50'), { result: true, reason: 'UNBOUND' });

    await bindTicketToAsset(store, { issueKey: 'OPS-1', assetId: 'CH-01', actor: TECH });
    await reserveIsolation(store, { issueKey: 'OPS-1', actor: TECH });
    const active = await evaluateWorkflowTransition(store, 'OPS-1', { enteringActiveWork: true });
    assert.equal(active.result, false);
    assert.match(active.errorMessage, /padlock/);
    assert.equal(active.reason, 'CHECKLIST_INCOMPLETE');
    assert.deepEqual(await evaluateWorkflowTransition(store, 'OPS-1', { enteringActiveWork: false }), { result: true, reason: 'NO_HAZARD' });

    await bindTicketToAsset(store, { issueKey: 'OPS-2', assetId: 'P-04', actor: SUPER });
    const conflicted = await evaluateWorkflowTransition(store, 'OPS-2', { enteringActiveWork: false });
    assert.equal(conflicted.result, false);
    assert.match(conflicted.errorMessage, /OPS-1/);
    assert.equal(conflicted.reason, 'SIMOPS_CONFLICT');
  });
});
