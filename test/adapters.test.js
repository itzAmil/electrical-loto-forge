// Unit tests for the thin adapters: resolvers, workflow validator, Rovo/MCP actions.
// Every adapter gets the same in-memory Custom Entity Store used by the engine tests.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryEntityStore, SCHEMA } from '../test-support/memoryStore.js';

import { ENTITY, reservationKey } from '../src/engine/storageAdapter.js';
import { seedApexDataCenter } from '../src/engine/seedService.js';
import { createResolverHandlers, DEFAULT_PROJECT_KEY } from '../src/resolvers/index.js';
import { createValidatorHandler } from '../src/validators/safetyValidator.js';
import { createRovoActions, SAFETY_NOTICE } from '../src/rovo/actions.js';
import * as entry from '../src/index.js';

const TECH_ID = 'acc-technician-1';
const SUPER_ID = 'acc-supervisor-1';
const READINGS = { liveCheckBeforeVolts: '480', deadReadingVolts: '0.0', liveCheckAfterVolts: '480', instrumentId: 'FLUKE-T6-01' };

// Jira status IDs used by the validator tests and their status categories.
const STATUS = { TODO: '1', IN_PROGRESS: '3', DONE: '10001' };
const CATEGORY = {
  [STATUS.TODO]: { key: 'new', id: 2 },
  [STATUS.IN_PROGRESS]: { key: 'indeterminate', id: 4 },
  [STATUS.DONE]: { key: 'done', id: 3 },
};

let store;
let resolvers;
let validatorHandler;
let rovo;

beforeEach(async () => {
  store = new MemoryEntityStore(SCHEMA);
  await seedApexDataCenter(store);
  resolvers = createResolverHandlers({ getStore: () => store });
  validatorHandler = createValidatorHandler({ getStore: () => store, getStatusCategory: async (id) => CATEGORY[id] ?? null });
  rovo = createRovoActions({ getStore: () => store });
});

/** Builds a resolver request like the one Forge passes from the issue panel. */
const panelReq = (issueKey, accountId, payload = {}) => ({
  payload,
  context: { accountId, extension: { issue: { key: issueKey }, project: { key: 'ADCEO' } } },
});

/** Calls a resolver and asserts success, returning `data`. */
async function ok(name, req) {
  const res = await resolvers[name](req);
  assert.equal(res.ok, true, `${name} failed: ${JSON.stringify(res.error)}`);
  return res.data;
}

/** Walks a ticket through every human step up to (not including) the supervisor sign-off. */
async function prepareForSupervisor(issueKey, assetId = 'CH-01') {
  await ok('bindTicketAsset', panelReq(issueKey, TECH_ID, { assetId }));
  await ok('reserveIsolation', panelReq(issueKey, TECH_ID));
  await ok('recordPadlock', panelReq(issueKey, TECH_ID, { isolationPointId: 'BKR-402', padlockSerialId: 'PL-0402' }));
  await ok('verifyLiveDeadLive', panelReq(issueKey, TECH_ID, { readings: READINGS }));
  await ok('signOffTechnician', panelReq(issueKey, TECH_ID));
}

const transition = (issueKey, toId = STATUS.IN_PROGRESS) => ({
  issue: { id: '10001', key: issueKey },
  transition: { from: { id: STATUS.TODO }, to: { id: toId } },
  user: { accountId: TECH_ID },
  context: { cloudId: 'cloud-1' },
});

/** Snapshot of every stored record, used to prove read-only paths write nothing. */
const snapshot = () => JSON.stringify(Object.values(ENTITY).map((name) => store.rows(name)));

describe('src/index.js', () => {
  test('exports every handler named in manifest.yml', () => {
    for (const name of ['resolverHandler', 'validatorHandler', 'rovoFacilityStatus', 'rovoCheckImpact', 'rovoTicketStatus']) {
      assert.equal(typeof entry[name], 'function', `${name} export`);
    }
  });
});

describe('resolvers', () => {
  test('human safety actions reject a missing or empty context accountId', async () => {
    const actions = ['seedFacility', 'bindTicketAsset', 'reserveIsolation', 'recordPadlock', 'verifyLiveDeadLive',
      'signOffTechnician', 'signOffSupervisor', 'releaseIsolation', 'simulateTamper', 'clearTamperHold'];
    for (const name of actions) {
      for (const accountId of [undefined, '', '   ']) {
        const res = await resolvers[name](panelReq('OPS-1', accountId, { assetId: 'CH-01', accountId: 'spoofed-payload-id' }));
        assert.equal(res.ok, false, `${name} with accountId=${JSON.stringify(accountId)}`);
        assert.equal(res.error.code, 'AUTH_REQUIRED');
      }
    }
    assert.equal(store.rows(ENTITY.TICKET_SAFETY).length, 0, 'nothing was written');
  });

  test('identity comes from req.context, not the payload', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID, { accountId: 'spoofed-payload-id' }));
    const events = store.rows(ENTITY.AUDIT_EVENTS);
    assert.ok(events.length > 0);
    assert.ok(events.every((e) => e.actorAccountId === TECH_ID));
  });

  test('signOffSupervisor succeeds for a second user', async () => {
    await prepareForSupervisor('OPS-1');
    const data = await ok('signOffSupervisor', panelReq('OPS-1', SUPER_ID));
    assert.equal(data.accountId, SUPER_ID);
    assert.equal(data.singleUserDemoSignOff, undefined);
  });

  test('signOffSupervisor succeeds for a solo demo user and flags it', async () => {
    await prepareForSupervisor('OPS-1');
    const data = await ok('signOffSupervisor', panelReq('OPS-1', TECH_ID));
    assert.equal(data.singleUserDemoSignOff, true);
    assert.equal(data.techApprovedBy, TECH_ID);
    const panel = await ok('getTicketPanel', panelReq('OPS-1', TECH_ID));
    assert.equal(panel.signOffs.supervisor.singleUserDemoSignOff, true);
    assert.equal(panel.readiness.allowed, true);
  });

  test('a SimOps conflict returns a structured error naming the holding ticket', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID));
    await ok('bindTicketAsset', panelReq('OPS-2', SUPER_ID, { assetId: 'P-04' }));
    const res = await resolvers.reserveIsolation(panelReq('OPS-2', SUPER_ID));
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'CONFLICT');
    assert.deepEqual(res.data.conflictingTicketIds, ['OPS-1']);
    assert.match(res.error.message, /OPS-1/);
  });

  test('engine validation errors come back as codes, not exceptions', async () => {
    await prepareForSupervisor('OPS-1');
    const res = await resolvers.verifyLiveDeadLive(panelReq('OPS-1', TECH_ID, { ...READINGS, deadReadingVolts: '3.2' }));
    assert.deepEqual(res.error.code, 'DEAD_READING_NOT_ZERO');
  });

  test('getFacilityDashboard returns topology, reservations, conflicts, holds and audit', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID));
    await ok('bindTicketAsset', panelReq('OPS-2', SUPER_ID, { assetId: 'P-04' }));
    await resolvers.reserveIsolation(panelReq('OPS-2', SUPER_ID));

    const data = await ok('getFacilityDashboard', { payload: {}, context: { accountId: TECH_ID, extension: {} } });
    assert.equal(data.projectKey, DEFAULT_PROJECT_KEY);
    assert.equal(data.facilityStatus, 'CONFLICT_DETECTED');
    assert.deepEqual(data.kpis, { totalAssets: 6, activeIsolations: 1, activeConflicts: 1, tamperHolds: 0 });
    const bkr = data.assets.find((a) => a.id === 'BKR-402');
    assert.equal(bkr.displayState, 'RESERVED');
    assert.equal(bkr.lockRole, 'ISOLATION_POINT');
    assert.deepEqual(bkr.inspection.downstream, ['PANEL-1', 'CH-01', 'P-04']);
    assert.equal(data.assets.find((a) => a.id === 'MAIN-FEED').inspection.impact, null);
    assert.deepEqual(data.reservations.map((r) => r.assetId), ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    assert.equal(data.topology.length, 6);
    assert.equal(data.assets.find((a) => a.id === 'BKR-402').activeTicketId, 'OPS-1');
    assert.deepEqual(data.activeTicketIds, ['OPS-1']);
    assert.deepEqual(data.conflictingTickets.map((t) => [t.issueKey, t.conflictingTicketIds]), [['OPS-2', ['OPS-1']]]);
    assert.equal(data.recentAuditEvents[0].eventType, 'CONFLICT_DETECTED', 'newest first');
    assert.match(data.safetyBoundary, /digital coordination tool only/);

    const fromPayload = await ok('getFacilityDashboard', { payload: { projectKey: 'OPS' }, context: { extension: {} } });
    assert.equal(fromPayload.projectKey, 'OPS');
  });

  test('getTicketPanel returns blast radius, reservations, evidence and readiness', async () => {
    const unbound = await ok('getTicketPanel', panelReq('OPS-9', TECH_ID));
    assert.equal(unbound.bound, false);
    assert.equal(unbound.seeded, true);
    assert.equal(unbound.assetOptions.find((o) => o.id === 'MAIN-FEED').selectable, false);
    assert.equal(unbound.assetOptions.find((o) => o.id === 'CH-01').selectable, true);

    await prepareForSupervisor('OPS-1');
    const data = await ok('getTicketPanel', { payload: { issueKey: 'OPS-1' }, context: { accountId: TECH_ID, extension: {} } });
    assert.equal(data.asset.id, 'CH-01');
    assert.deepEqual(data.upstreamAssets, ['MAIN-FEED', 'BUS-A', 'BKR-402', 'PANEL-1']);
    assert.deepEqual(data.downstreamAssets, []);
    assert.deepEqual(data.impact.isolationPoints, ['BKR-402']);
    assert.ok(data.reservations.every((r) => r.status === 'RESERVED'));
    assert.equal(data.lockoutEvidence.padlocks['BKR-402'].serial, 'PL-0402');
    assert.equal(data.lockoutEvidence.liveDeadLive.deadReadingVolts, '0.0');
    assert.equal(data.signOffs.technician.accountId, TECH_ID);
    assert.deepEqual(data.readiness.missingChecks, ['SUPERVISOR_SIGNOFF']);
    assert.equal(data.facilityAssets.find((a) => a.id === 'MAIN-FEED').displayState, 'ENERGIZED');
    assert.equal(data.reservations[0].displayState, 'RESERVED');

    await ok('signOffSupervisor', panelReq('OPS-1', SUPER_ID));
    const verified = await ok('getTicketPanel', panelReq('OPS-1', TECH_ID));
    assert.ok(verified.reservations.every((r) => r.displayState === 'VERIFIED_ZERO_ENERGY'));
    assert.ok(data.auditEvents.some((e) => e.eventType === 'LIVE_DEAD_LIVE_VERIFIED'));
  });

  test('simulateTamper passes demoMode, triggers TAMPER_HOLD and is tagged as a simulation', async () => {
    await prepareForSupervisor('OPS-1');
    await ok('signOffSupervisor', panelReq('OPS-1', SUPER_ID));
    const data = await ok('simulateTamper', { payload: { breakerId: 'BKR-402' }, context: { accountId: SUPER_ID, extension: {} } });
    assert.equal(data.simulated, true);
    assert.equal(data.demoEvent, true);
    assert.equal(data.label, 'SIMULATION');
    assert.equal((await store.get(ENTITY.RESERVATIONS, reservationKey('BKR-402'))).status, 'TAMPER_HOLD');
    assert.equal((await store.get(ENTITY.RESERVATIONS, reservationKey('CH-01'))).status, 'TAMPER_HOLD');

    const cleared = await ok('clearTamperHold', { payload: { breakerId: 'BKR-402' }, context: { accountId: SUPER_ID, extension: {} } });
    assert.equal(cleared.simulated, true);
    assert.equal((await store.get(ENTITY.RESERVATIONS, reservationKey('BKR-402'))).status, 'RESERVED');
  });

  test('releaseIsolation and seedFacility work for an authenticated human', async () => {
    await prepareForSupervisor('OPS-1');
    const released = await ok('releaseIsolation', panelReq('OPS-1', TECH_ID));
    assert.deepEqual(released.releasedAssets, ['BKR-402', 'PANEL-1', 'CH-01', 'P-04']);
    const seeded = await ok('seedFacility', { payload: {}, context: { accountId: TECH_ID, extension: { project: { key: 'ADCEO' } } } });
    assert.equal(seeded.projectKey, 'ADCEO');
    assert.equal(seeded.deletedTickets, 1);
    assert.equal(seeded.seededAssets.length, 6);
  });
});

describe('workflow validator', () => {
  test('returns { result: true } for unbound issues and a missing issue key', async () => {
    assert.deepEqual(await validatorHandler(transition('OPS-77')), { result: true });
    assert.deepEqual(await validatorHandler({ transition: { to: { id: STATUS.IN_PROGRESS } } }), { result: true });
    assert.deepEqual(await validatorHandler(undefined), { result: true });
  });

  test('blocks entering active work until padlock, Live-Dead-Live and both sign-offs exist', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID));

    let res = await validatorHandler(transition('OPS-1'));
    assert.equal(res.result, false);
    assert.match(res.errorMessage, /padlock/);
    assert.deepEqual(Object.keys(res).sort(), ['errorMessage', 'result']);

    await ok('recordPadlock', panelReq('OPS-1', TECH_ID, { isolationPointId: 'BKR-402', padlockSerialId: 'PL-0402' }));
    res = await validatorHandler(transition('OPS-1'));
    assert.match(res.errorMessage, /Live-Dead-Live/);

    await ok('verifyLiveDeadLive', panelReq('OPS-1', TECH_ID, { readings: READINGS }));
    res = await validatorHandler(transition('OPS-1'));
    assert.match(res.errorMessage, /Field Technician/);

    await ok('signOffTechnician', panelReq('OPS-1', TECH_ID));
    res = await validatorHandler(transition('OPS-1'));
    assert.match(res.errorMessage, /Electrical Supervisor/);

    await ok('signOffSupervisor', panelReq('OPS-1', SUPER_ID));
    assert.deepEqual(await validatorHandler(transition('OPS-1')), { result: true });
  });

  test('blocks under a SimOps conflict, even outside active work', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID));
    await ok('bindTicketAsset', panelReq('OPS-2', SUPER_ID, { assetId: 'P-04' }));

    for (const toId of [STATUS.IN_PROGRESS, STATUS.TODO]) {
      const res = await validatorHandler(transition('OPS-2', toId));
      assert.equal(res.result, false);
      assert.match(res.errorMessage, /conflict with OPS-1/);
    }
  });

  test('blocks under a tamper hold, even after full verification', async () => {
    await prepareForSupervisor('OPS-1');
    await ok('signOffSupervisor', panelReq('OPS-1', SUPER_ID));
    assert.deepEqual(await validatorHandler(transition('OPS-1')), { result: true });

    await ok('simulateTamper', { payload: { breakerId: 'BKR-402' }, context: { accountId: SUPER_ID, extension: {} } });
    for (const toId of [STATUS.IN_PROGRESS, STATUS.DONE]) {
      const res = await validatorHandler(transition('OPS-1', toId));
      assert.equal(res.result, false);
      assert.match(res.errorMessage, /tamper hold/);
    }
  });

  test('non-active transitions pass for a bound ticket without hazards', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID));
    assert.deepEqual(await validatorHandler(transition('OPS-1', STATUS.DONE)), { result: true });
  });

  test('applies the full checklist when the status lookup fails, and fails closed on storage errors', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    const failingLookup = createValidatorHandler({ getStore: () => store, getStatusCategory: async () => { throw new Error('403'); } });
    assert.equal((await failingLookup(transition('OPS-1', STATUS.DONE))).result, false);

    const brokenStore = { get: async () => { throw new Error('down'); }, query: async () => ({ results: [] }), transact: async () => {} };
    const failing = createValidatorHandler({ getStore: () => brokenStore, getStatusCategory: async () => ({ key: 'indeterminate', id: 4 }) });
    const res = await failing(transition('OPS-1'));
    assert.equal(res.result, false);
    assert.equal(typeof res.errorMessage, 'string');
  });
});

describe('Rovo / MCP actions', () => {
  test('all three return live read-only data with safetyNotice and write nothing', async () => {
    await ok('bindTicketAsset', panelReq('OPS-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('OPS-1', TECH_ID));
    const before = snapshot();
    const transactsBefore = store.transactCalls;

    const facility = await rovo.rovoFacilityStatus({}, {});
    assert.equal(facility.safetyNotice, SAFETY_NOTICE);
    assert.equal(facility.assets.find((a) => a.assetId === 'BKR-402').activeTicketId, 'OPS-1');
    assert.deepEqual(facility.activeTicketIds, ['OPS-1']);

    const one = await rovo.rovoFacilityStatus({ assetId: 'ch-01' }, {});
    assert.deepEqual(one.assets.map((a) => a.assetId), ['CH-01']);

    const impact = await rovo.rovoCheckImpact({ assetId: 'P-04' }, {});
    assert.equal(impact.safetyNotice, SAFETY_NOTICE);
    assert.deepEqual(impact.isolationPoints, ['BKR-402']);
    assert.deepEqual(impact.conflictingTicketIds, ['OPS-1']);

    const ticket = await rovo.rovoTicketStatus({ context: { jira: { issueKey: 'OPS-1' } } }, {});
    assert.equal(ticket.safetyNotice, SAFETY_NOTICE);
    assert.equal(ticket.ticketStatus, 'RESERVED');
    assert.equal(ticket.checks.padlocksRecorded, false);
    assert.equal(ticket.readiness.allowed, false);

    assert.equal(snapshot(), before, 'no records changed');
    assert.equal(store.transactCalls, transactsBefore, 'no transactions attempted');
  });

  test('invalid input returns an error with safetyNotice instead of throwing', async () => {
    const res = await rovo.rovoCheckImpact({ assetId: 'NOPE' }, {});
    assert.equal(res.error.code, 'UNKNOWN_ASSET');
    assert.equal(res.safetyNotice, SAFETY_NOTICE);
    const missing = await rovo.rovoTicketStatus({}, {});
    assert.equal(missing.error.code, 'INVALID_ISSUE_KEY');
  });
});

// ---------------------------------------------------------------------------
// Payload shapes documented by Forge (jira:workflowValidator lambda, Rovo action)
// ---------------------------------------------------------------------------

/** Captures console.log lines with a tag while `fn` runs. */
async function captureLogs(tag, fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => {
    const line = args.join(' ');
    if (line.startsWith(tag)) lines.push(JSON.parse(line.slice(tag.length + 1)));
    else original(...args);
  };
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.log = original;
  }
}

/** The lambda validator payload exactly as documented (issue, configuration, context, user, transition, modifiedFields). */
const documentedValidatorPayload = (issueKey, toId = STATUS.IN_PROGRESS) => ({
  issue: { id: '10042', key: issueKey },
  configuration: {},
  context: { cloudId: 'a1b2c3d4-0000-4000-8000-000000000000' },
  user: { accountId: TECH_ID },
  transition: { from: { id: STATUS.TODO }, to: { id: toId } },
  modifiedFields: { labels: null },
});

describe('workflow validator: documented Jira payloads', () => {
  test('full documented payload: blocked before checks, passes after, with telemetry', async () => {
    await ok('bindTicketAsset', panelReq('ADCEOC-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('ADCEOC-1', TECH_ID));

    const blocked = await captureLogs('[LOTO-VALIDATOR]', () => validatorHandler(documentedValidatorPayload('ADCEOC-1')));
    assert.equal(blocked.result.result, false);
    assert.ok(blocked.result.errorMessage.length <= 450);
    assert.deepEqual(Object.keys(blocked.result).sort(), ['errorMessage', 'result']);
    assert.equal(blocked.lines.length, 1);
    assert.deepEqual(
      { issueKey: blocked.lines[0].issueKey, cat: blocked.lines[0].targetStatusCategory, allowed: blocked.lines[0].allowed, reason: blocked.lines[0].reason },
      { issueKey: 'ADCEOC-1', cat: 'indeterminate', allowed: false, reason: 'CHECKLIST_INCOMPLETE' },
    );
    assert.ok(!JSON.stringify(blocked.lines).includes(TECH_ID), 'telemetry has no accountId');

    await ok('recordPadlock', panelReq('ADCEOC-1', TECH_ID, { isolationPointId: 'BKR-402', padlockSerialId: 'PL-0402' }));
    await ok('verifyLiveDeadLive', panelReq('ADCEOC-1', TECH_ID, { readings: READINGS }));
    await ok('signOffTechnician', panelReq('ADCEOC-1', TECH_ID));
    await ok('signOffSupervisor', panelReq('ADCEOC-1', TECH_ID));
    const passed = await captureLogs('[LOTO-VALIDATOR]', () => validatorHandler(documentedValidatorPayload('ADCEOC-1')));
    assert.deepEqual(passed.result, { result: true });
    assert.equal(passed.lines[0].reason, 'CHECKLIST_COMPLETE');
  });

  test('create transition (no `from`) on a new, unbound issue passes', async () => {
    const payload = documentedValidatorPayload('ADCEOC-9', STATUS.TODO);
    delete payload.transition.from;
    const { result, lines } = await captureLogs('[LOTO-VALIDATOR]', () => validatorHandler(payload));
    assert.deepEqual(result, { result: true });
    assert.equal(lines[0].reason, 'UNBOUND');
    assert.equal(lines[0].fromStatusId, null);
  });

  test('status IDs as strings, numbers or objects are all understood', async () => {
    await ok('bindTicketAsset', panelReq('ADCEOC-2', TECH_ID, { assetId: 'CH-01' }));
    for (const to of [{ id: STATUS.IN_PROGRESS }, STATUS.IN_PROGRESS, Number(STATUS.IN_PROGRESS), { id: Number(STATUS.IN_PROGRESS) }]) {
      const { result } = await captureLogs('[LOTO-VALIDATOR]', () =>
        validatorHandler({ issue: { id: 10043, key: 'adceoc-2' }, transition: { to } }),
      );
      assert.equal(result.result, false, `to=${JSON.stringify(to)}`);
    }
  });

  test('In Progress is recognised by category id 4 even if the key differs', async () => {
    await ok('bindTicketAsset', panelReq('ADCEOC-3', TECH_ID, { assetId: 'CH-01' }));
    const byId = createValidatorHandler({ getStore: () => store, getStatusCategory: async () => ({ key: 'something-else', id: 4 }) });
    assert.equal((await captureLogs('[LOTO-VALIDATOR]', () => byId(documentedValidatorPayload('ADCEOC-3')))).result.result, false);
    const done = createValidatorHandler({ getStore: () => store, getStatusCategory: async () => ({ key: 'done', id: 3 }) });
    assert.deepEqual((await captureLogs('[LOTO-VALIDATOR]', () => done(documentedValidatorPayload('ADCEOC-3')))).result, { result: true });
  });

  test('ID-only issue is resolved to a key; unresolvable payloads pass without crashing', async () => {
    await ok('bindTicketAsset', panelReq('ADCEOC-4', TECH_ID, { assetId: 'CH-01' }));
    const resolving = createValidatorHandler({
      getStore: () => store,
      getStatusCategory: async (id) => CATEGORY[id] ?? null,
      getIssueKey: async (id) => (id === '10044' ? 'ADCEOC-4' : null),
    });
    const r1 = await captureLogs('[LOTO-VALIDATOR]', () => resolving({ issue: { id: '10044' }, transition: { to: { id: STATUS.IN_PROGRESS } } }));
    assert.equal(r1.result.result, false);
    assert.equal(r1.lines[0].issueKey, 'ADCEOC-4');

    const throwing = createValidatorHandler({ getStore: () => store, getStatusCategory: async () => null, getIssueKey: async () => { throw new Error('404'); } });
    for (const payload of [{ issue: { id: '999' } }, {}, null, { issue: 'x' }]) {
      const r = await captureLogs('[LOTO-VALIDATOR]', () => throwing(payload));
      assert.deepEqual(r.result, { result: true });
      assert.equal(r.lines[0].reason, 'NO_ISSUE_KEY');
    }
  });
});

describe('Rovo / MCP actions: documented invocation shapes', () => {
  test('Rovo Chat on an issue: top-level inputs plus payload.context.jira', async () => {
    await ok('bindTicketAsset', panelReq('ADCEOC-1', TECH_ID, { assetId: 'CH-01' }));
    await ok('reserveIsolation', panelReq('ADCEOC-1', TECH_ID));
    const payload = {
      issueKey: 'the chiller ticket', // LLM-extracted input can be wrong; context wins
      context: {
        cloudId: 'a1b2c3d4-0000-4000-8000-000000000000',
        moduleKey: 'get-ticket-safety-status',
        jira: { url: 'https://one-atlas-avku.atlassian.net/browse/ADCEOC-1', resourceType: 'issue', issueKey: 'ADCEOC-1', issueId: 10042, projectKey: 'ADCEOC', projectId: 10010 },
      },
    };
    const before = snapshot();
    const { result, lines } = await captureLogs('[LOTO-ROVO]', () => rovo.rovoTicketStatus(payload, { accountId: TECH_ID }));
    assert.equal(result.issueKey, 'ADCEOC-1');
    assert.equal(result.ticketStatus, 'RESERVED');
    assert.equal(result.safetyNotice, SAFETY_NOTICE);
    assert.deepEqual(lines[0], { action: 'get-ticket-safety-status', inputs: { issueKey: 'ADCEOC-1', issueKeySource: 'context' }, ok: true, summary: { bound: true, allowed: false, missingChecks: 4 } });
    assert.ok(!JSON.stringify(result).includes(TECH_ID), 'response has no accountId');
    assert.equal(snapshot(), before);
  });

  test('MCP client: inputs only, context without jira, numeric and lower-case values', async () => {
    const before = snapshot();
    const facility = await captureLogs('[LOTO-ROVO]', () => rovo.rovoFacilityStatus({ projectKey: 'adceoc', context: { cloudId: 'x', moduleKey: 'get-facility-status' } }));
    assert.equal(facility.result.projectKey, 'ADCEOC');
    assert.equal(facility.result.assets.length, 6);
    assert.deepEqual(facility.lines[0].summary, { assets: 6, activeTickets: 0, tamperHolds: 0 });

    const impact = await captureLogs('[LOTO-ROVO]', () => rovo.rovoCheckImpact({ assetId: ' p-04 ', context: { cloudId: 'x', moduleKey: 'check-isolation-impact' } }));
    assert.equal(impact.result.assetId, 'P-04');
    assert.equal(impact.result.reservableNow, true);
    assert.deepEqual(impact.lines[0].inputs, { assetId: 'P-04' });

    const missing = await captureLogs('[LOTO-ROVO]', () => rovo.rovoTicketStatus({ context: { cloudId: 'x' } }));
    assert.equal(missing.result.error.code, 'INVALID_ISSUE_KEY');
    assert.equal(missing.lines[0].ok, false);
    assert.equal(snapshot(), before, 'no storage writes');
  });

  test('every Rovo/MCP action in manifest.yml is GET and maps to a read-only handler', () => {
    const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
    const actionBlock = manifest.split(/\r?\n  action:\r?\n/)[1].split(/\r?\n  function:\r?\n/)[0];
    const verbs = [...actionBlock.matchAll(/actionVerb: (\w+)/g)].map((m) => m[1]);
    assert.deepEqual(verbs, ['GET', 'GET', 'GET']);
    const mcpTools = manifest.split(/\r?\n  rovo:mcp:\r?\n/)[1].split(/\r?\n  action:\r?\n/)[0];
    for (const key of ['get-facility-status', 'check-isolation-impact', 'get-ticket-safety-status']) {
      assert.ok(mcpTools.includes(`- ${key}`), `${key} exposed as MCP tool`);
      assert.ok(key.length < 64);
    }
    for (const handler of ['index.rovoFacilityStatus', 'index.rovoCheckImpact', 'index.rovoTicketStatus']) assert.ok(manifest.includes(`handler: ${handler}`));
  });
});
