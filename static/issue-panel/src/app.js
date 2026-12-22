// Maintenance Ticket Panel (jira:issuePanel, Custom UI).
//
// The panel holds no safety rules. It renders what the `getTicketPanel`
// resolver returns and sends human actions to the matching resolvers. The
// resolvers take the actor from the Forge context, so nothing here sends an
// accountId. After every action the panel reloads from the server.

import { view } from '@forge/bridge';
import {
  SAFETY_BOUNDARY_FALLBACK,
  accountLabel,
  actionButton,
  badge,
  callResolver,
  el,
  eventBadge,
  formatState,
  formatTimestamp,
  inlineError,
  mount,
  statePill,
} from '../../shared/ui.js';

const root = document.getElementById('app');

/** All UI state lives here; render() is a pure function of it. */
const state = {
  data: null,
  loadError: null,
  viewerAccountId: null,
  busy: null, // key of the action in flight
  errors: {}, // action key -> { code, message }
  flash: null, // short success message
  lastConflict: null, // structured conflict from the latest reserve attempt
  form: {
    assetId: '',
    padlocks: {},
    ldl: { liveCheckBeforeVolts: '', deadReadingVolts: '', liveCheckAfterVolts: '', instrumentId: '', attested: false },
  },
  open: { audit: false, gate: false },
};

// ---------------------------------------------------------------------------
// Data loading and actions
// ---------------------------------------------------------------------------

async function load() {
  const res = await callResolver('getTicketPanel');
  if (res.ok) {
    state.data = res.data;
    state.loadError = null;
    if (!state.form.assetId) {
      state.form.assetId = res.data.asset?.id ?? res.data.assetOptions.find((o) => o.selectable)?.id ?? '';
    }
  } else {
    state.loadError = res.error;
  }
  render();
}

/** Runs one resolver action, records its error or success message, then reloads. */
async function runAction(key, resolverName, payload, successText, afterSuccess) {
  if (state.busy) return;
  state.busy = key;
  state.errors[key] = null;
  state.flash = null;
  render();

  const res = await callResolver(resolverName, payload);
  if (res.ok) {
    if (key === 'reserve' || key === 'bind') state.lastConflict = null;
    state.flash = typeof successText === 'function' ? successText(res.data) : successText;
    afterSuccess?.(res.data);
  } else {
    state.errors[key] = res.error;
    if (res.error?.code === 'CONFLICT') state.lastConflict = res.data;
  }
  state.busy = null;
  await load();
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

const assetById = (id) => state.data?.facilityAssets?.find((a) => a.id === id);

function assetChip(id, { target = false } = {}) {
  const asset = assetById(id);
  return el(
    'span',
    { className: `asset-chip${target ? ' asset-chip--target' : ''}` },
    el('span', { className: 'asset-chip__id', text: id }),
    asset ? el('span', { className: 'asset-chip__name', text: `${asset.name} · ${asset.voltage}` }) : null,
    statePill(asset?.displayState ?? 'NOT_SEEDED'),
    asset && asset.activeTicketId && asset.activeTicketId !== 'NONE' ? badge(asset.activeTicketId, 'info', 'badge--mono') : null,
  );
}

function section(title, ...children) {
  return el('section', { className: 'card stack' }, el('h3', { className: 'section-title', text: title }), ...children);
}

function recordedLine(text) {
  return el('p', { className: 'recorded', text: `✓ ${text}` });
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function renderSafetyNotice() {
  return el(
    'div',
    { className: 'safety-notice', attrs: { role: 'note' } },
    el('span', { className: 'safety-notice__icon', text: '!' , attrs: { 'aria-hidden': 'true' } }),
    el('span', { text: state.data?.safetyBoundary ?? SAFETY_BOUNDARY_FALLBACK }),
  );
}

function renderHeader(d) {
  const allowed = d.readiness.allowed;
  return el(
    'header',
    { className: 'panel-header' },
    el(
      'div',
      { className: 'panel-header__title' },
      el('h2', { text: 'Electrical LOTO' }),
      badge(d.issueKey, 'neutral', 'badge--mono'),
      d.bound ? badge(d.ticketStatus, d.ticketStatus === 'RESERVED' ? 'progress' : 'neutral') : badge('Not bound', 'neutral'),
    ),
    el(
      'span',
      { className: 'gate' },
      allowed ? badge('Gate open', 'success') : badge('Gate closed', d.readiness.tamperHolds.length ? 'critical' : 'warning'),
      el('span', { className: 'muted', text: allowed ? 'Ready for active work' : 'Checks outstanding' }),
    ),
    el('div', { className: 'row' }, actionButton({ label: 'Refresh', tone: 'subtle', disabled: Boolean(state.busy), onClick: () => load() })),
  );
}

function renderSeedPrompt() {
  return el(
    'div',
    { className: 'banner banner--info' },
    el('span', { className: 'banner__icon', text: 'i', attrs: { 'aria-hidden': 'true' } }),
    el(
      'div',
      { className: 'banner__body' },
      el('p', { className: 'banner__title', text: 'The Apex Data Center sample facility is not set up yet.' }),
      el('p', { className: 'small', text: 'Seed it once to create the six reservation rows this panel works with.' }),
      el(
        'div',
        { className: 'row' },
        actionButton({
          label: 'Seed Apex Data Center',
          busyLabel: 'Seeding…',
          tone: 'primary',
          busy: state.busy === 'seed',
          disabled: Boolean(state.busy),
          onClick: () => runAction('seed', 'seedFacility', {}, 'Apex Data Center seeded.'),
        }),
      ),
      inlineError(state.errors.seed),
    ),
  );
}

function renderBanners(d) {
  const banners = [];
  const holds = d.readiness.tamperHolds;
  if (holds.length > 0) {
    banners.push(
      el(
        'div',
        { className: 'banner banner--critical', attrs: { role: 'alert' } },
        el('span', { className: 'banner__icon', text: '!', attrs: { 'aria-hidden': 'true' } }),
        el(
          'div',
          { className: 'banner__body' },
          el('p', { className: 'banner__title', text: 'CRITICAL TAMPER HOLD: work is halted' }),
          el('p', { className: 'small', text: `Tamper hold on ${holds.join(', ')} (simulated switchgear breach).` }),
          el('p', {
            className: 'small',
            text: 'An Electrical Supervisor must clear the hold. Live-Dead-Live and both sign-offs must then be re-verified.',
          }),
        ),
      ),
    );
  }

  // SimOps conflicts: those that exist now, plus one that just occurred on a reserve attempt.
  const live = d.readiness.conflicts.filter((c) => c.reason === 'RESERVED_BY_OTHER_TICKET');
  const attempted = (state.lastConflict?.collisions ?? []).filter((c) => c.reason === 'RESERVED_BY_OTHER_TICKET');
  const conflicts = live.length > 0 ? live : attempted;
  if (conflicts.length > 0) {
    const tickets = [...new Set(conflicts.map((c) => c.activeTicketId))];
    const assets = [...new Set(conflicts.map((c) => c.assetId))];
    banners.push(
      el(
        'div',
        { className: 'banner banner--warning', attrs: { role: 'alert' } },
        el('span', { className: 'banner__icon', text: '⚡', attrs: { 'aria-hidden': 'true' } }),
        el(
          'div',
          { className: 'banner__body' },
          el('p', { className: 'banner__title' }, 'SimOps conflict with ', el('strong', { text: tickets.join(', ') })),
          el('p', { className: 'small', text: `Contested assets: ${assets.join(', ')}. Nothing was locked for this ticket.` }),
          el('p', { className: 'small', text: `Coordinate with ${tickets.join(', ')} or wait for its lock to be released.` }),
        ),
      ),
    );
  }

  const evaluationFailed =
    !d.readiness.allowed && d.readiness.missingChecks.length === 0 && d.readiness.conflicts.length === 0 && holds.length === 0;
  if (evaluationFailed) {
    banners.push(
      el(
        'div',
        { className: 'banner banner--error', attrs: { role: 'alert' } },
        el('span', { className: 'banner__icon', text: '!', attrs: { 'aria-hidden': 'true' } }),
        el('div', { className: 'banner__body' }, el('p', { text: d.readiness.errorMessage })),
      ),
    );
  }
  return banners;
}

function renderBinding(d) {
  const reserved = d.ticketStatus === 'RESERVED';
  const select = el(
    'select',
    {
      id: 'asset-select',
      disabled: reserved || !d.seeded || Boolean(state.busy),
      on: { change: (e) => (state.form.assetId = e.target.value) },
    },
    d.assetOptions.map((o) =>
      el('option', {
        value: o.id,
        disabled: !o.selectable,
        selected: o.id === state.form.assetId,
        text: `${o.id} · ${o.name} (${o.voltage})${o.selectable ? '' : ' (source, not isolatable)'}`,
      }),
    ),
  );

  const chain = d.bound
    ? el(
        'div',
        { className: 'chain' },
        el(
          'div',
          { className: 'chain__group' },
          el('span', { className: 'field__label', text: 'Upstream isolation sources (lock these)' }),
          el('div', { className: 'chain__items' }, d.impact.isolationPoints.map((id) => assetChip(id))),
          el('span', { className: 'chain__arrow', text: `Feed path: ${[...d.upstreamAssets, d.asset.id].join(' → ')}` }),
        ),
        el(
          'div',
          { className: 'chain__group' },
          el('span', { className: 'field__label', text: 'Work asset' }),
          el('div', { className: 'chain__items' }, assetChip(d.asset.id, { target: true })),
        ),
        el(
          'div',
          { className: 'chain__group' },
          el('span', { className: 'field__label', text: 'Downstream impacted assets (de-energized with it)' }),
          el(
            'div',
            { className: 'chain__items' },
            d.impact.impactedAssets.filter((id) => id !== d.asset.id).length > 0
              ? d.impact.impactedAssets.filter((id) => id !== d.asset.id).map((id) => assetChip(id))
              : el('span', { className: 'empty', text: 'None' }),
          ),
        ),
      )
    : el('p', { className: 'empty', text: 'Bind this issue to an asset to see its electrical chain.' });

  return section(
    'Asset binding & electrical chain',
    el(
      'div',
      { className: 'binding' },
      el('div', { className: 'field' }, el('label', { htmlFor: 'asset-select', text: 'Apex Data Center asset' }), select),
      actionButton({
        label: d.bound ? 'Re-bind' : 'Bind asset',
        busyLabel: 'Saving…',
        tone: 'primary',
        busy: state.busy === 'bind',
        disabled: reserved || !d.seeded || !state.form.assetId || Boolean(state.busy) || state.form.assetId === d.asset?.id,
        onClick: () => runAction('bind', 'bindTicketAsset', { assetId: state.form.assetId }, (r) => `Bound to ${r.assetId}.`),
      }),
    ),
    reserved ? el('p', { className: 'small muted', text: 'Release the lock to change the bound asset.' }) : null,
    inlineError(state.errors.bind),
    chain,
  );
}

/** Builds the six checklist rows from the engine readiness result. */
function checklistItems(d) {
  const r = d.readiness;
  const missing = new Set(r.missingChecks);
  const conflicted = r.conflicts.length > 0;
  const reserved = d.bound && d.ticketStatus === 'RESERVED' && !missing.has('ISOLATION_RESERVED');
  const padlocks = d.lockoutEvidence?.padlocks ?? {};
  const ldl = d.lockoutEvidence?.liveDeadLive;
  const tech = d.signOffs?.technician;
  const sup = d.signOffs?.supervisor;
  const signedBy = (s) => `${accountLabel(s.accountId, state.viewerAccountId)} · ${formatTimestamp(s.signedAt)}`;

  return [
    {
      label: 'Atomic isolation reserved (no SimOps conflict)',
      status: conflicted ? 'blocked' : reserved ? 'pass' : 'pending',
      detail: conflicted
        ? `Held by ${[...new Set(r.conflicts.map((c) => c.activeTicketId))].join(', ')}`
        : reserved
          ? `${d.impact.lockedAssets.length} assets locked`
          : d.bound
            ? 'Reserve the isolation'
            : 'Bind an asset first',
    },
    {
      label: 'Zero active tamper holds',
      status: r.tamperHolds.length > 0 ? 'blocked' : 'pass',
      detail: r.tamperHolds.length > 0 ? `Hold on ${r.tamperHolds.join(', ')}` : 'No holds',
    },
    {
      label: 'Physical padlock serial ID recorded',
      status: d.bound && !missing.has('PADLOCK_SERIAL') ? 'pass' : 'pending',
      detail: Object.entries(padlocks).map(([point, p]) => `${point}: ${p.serial}`).join(', ') || 'Not recorded',
    },
    {
      label: 'Live-Dead-Live 0.0 V verified',
      status: d.bound && !missing.has('LIVE_DEAD_LIVE_0V') ? 'pass' : 'pending',
      detail: ldl?.verified ? `${ldl.deadReadingVolts} V on ${ldl.instrumentId}` : 'Not verified',
    },
    {
      label: 'Field Technician human sign-off',
      status: d.bound && !missing.has('TECHNICIAN_SIGNOFF') ? 'pass' : 'pending',
      detail: tech ? signedBy(tech) : 'Not signed',
    },
    {
      label: 'Electrical Supervisor human sign-off',
      status: d.bound && !missing.has('SUPERVISOR_SIGNOFF') ? 'pass' : 'pending',
      detail: sup ? signedBy(sup) : 'Not signed',
      extra: sup?.singleUserDemoSignOff ? badge('Demo solo sign-off', 'neutral') : null,
    },
  ];
}

const CHECK_GLYPH = { pass: '✓', pending: '•', blocked: '✕' };
const CHECK_TEXT = { pass: 'Pass', pending: 'Pending', blocked: 'Blocked' };

function renderChecklist(d) {
  return section(
    'Safety pre-check (mirrors the workflow gate)',
    el(
      'ul',
      { className: 'checklist' },
      checklistItems(d).map((item) =>
        el(
          'li',
          {},
          el('span', { className: `check-icon check-icon--${item.status}`, text: CHECK_GLYPH[item.status], attrs: { 'aria-hidden': 'true' } }),
          el(
            'div',
            {},
            el('div', { className: 'checklist__label' }, item.label, el('span', { className: 'sr-only', text: ` (${CHECK_TEXT[item.status]})` })),
            el('div', { className: 'checklist__detail', text: item.detail }),
          ),
          el('div', { className: 'row' }, item.extra, badge(CHECK_TEXT[item.status], item.status === 'pass' ? 'success' : item.status === 'blocked' ? 'critical' : 'neutral')),
        ),
      ),
    ),
  );
}

function renderLockControls(d) {
  const reserved = d.ticketStatus === 'RESERVED';
  const held = d.readiness.tamperHolds.length > 0;
  return el(
    'div',
    { className: 'action-block' },
    el('span', { className: 'field__label', text: 'Isolation lock' }),
    el(
      'div',
      { className: 'row' },
      actionButton({
        label: 'Reserve Isolation',
        busyLabel: 'Reserving…',
        tone: 'primary',
        busy: state.busy === 'reserve',
        disabled: !d.bound || reserved || !d.seeded || Boolean(state.busy),
        onClick: () => runAction('reserve', 'reserveIsolation', {}, (r) => `Reserved ${r.lockedAssets.length} assets atomically.`),
      }),
      actionButton({
        label: 'Release Lock',
        busyLabel: 'Releasing…',
        tone: 'subtle',
        busy: state.busy === 'release',
        disabled: !reserved || held || Boolean(state.busy),
        title: held ? 'A tamper hold must be cleared first' : undefined,
        onClick: () => runAction('release', 'releaseIsolation', {}, 'Lock released. Assets are available again.'),
      }),
    ),
    inlineError(state.errors.reserve),
    inlineError(state.errors.release),
  );
}

function renderPadlocks(d) {
  const reserved = d.ticketStatus === 'RESERVED';
  const held = d.readiness.tamperHolds.length > 0;
  const padlocks = d.lockoutEvidence?.padlocks ?? {};
  return el(
    'div',
    { className: 'action-block' },
    el('span', { className: 'field__label', text: 'Padlock serial ID (one per isolation point)' }),
    d.impact.isolationPoints.map((pointId) => {
      const recorded = padlocks[pointId];
      const inputId = `padlock-${pointId}`;
      const key = `padlock-${pointId}`;
      return el(
        'div',
        { className: 'stack' },
        el(
          'div',
          { className: 'padlock-row' },
          el(
            'div',
            { className: 'field' },
            el('label', { htmlFor: inputId, text: `${pointId} padlock serial` }),
            el('input', {
              id: inputId,
              type: 'text',
              autocomplete: 'off',
              maxLength: 40,
              placeholder: 'e.g. PL-0402',
              value: state.form.padlocks[pointId] ?? '',
              disabled: !reserved || held || Boolean(state.busy),
              on: { input: (e) => (state.form.padlocks[pointId] = e.target.value) },
            }),
          ),
          actionButton({
            label: recorded ? 'Update' : 'Save',
            busyLabel: 'Saving…',
            tone: 'primary',
            busy: state.busy === key,
            disabled: !reserved || held || Boolean(state.busy),
            onClick: () =>
              runAction(
                key,
                'recordPadlock',
                { isolationPointId: pointId, padlockSerialId: (state.form.padlocks[pointId] ?? '').trim() },
                `Padlock recorded on ${pointId}.`,
                () => (state.form.padlocks[pointId] = ''),
              ),
          }),
        ),
        recorded ? recordedLine(`${recorded.serial} recorded by ${accountLabel(recorded.accountId, state.viewerAccountId)} · ${formatTimestamp(recorded.recordedAt)}`) : null,
        inlineError(state.errors[key]),
      );
    }),
  );
}

function renderLiveDeadLive(d) {
  const reserved = d.ticketStatus === 'RESERVED';
  const held = d.readiness.tamperHolds.length > 0;
  const missing = new Set(d.readiness.missingChecks);
  const ldl = d.lockoutEvidence?.liveDeadLive;
  const canVerify = reserved && !held && !missing.has('PADLOCK_SERIAL') && !ldl?.verified;
  const f = state.form.ldl;

  if (ldl?.verified) {
    return el(
      'div',
      { className: 'action-block' },
      el('span', { className: 'field__label', text: 'Live-Dead-Live verification' }),
      recordedLine(
        `Live ${ldl.liveCheckBeforeVolts} V → dead ${ldl.deadReadingVolts} V → live ${ldl.liveCheckAfterVolts} V on ${ldl.instrumentId}, attested by ${accountLabel(ldl.accountId, state.viewerAccountId)} · ${formatTimestamp(ldl.recordedAt)}`,
      ),
    );
  }

  const input = (name, label, placeholder) =>
    el(
      'div',
      { className: 'field' },
      el('label', { htmlFor: `ldl-${name}`, text: label }),
      el('input', {
        id: `ldl-${name}`,
        type: 'text',
        inputMode: name === 'instrumentId' ? 'text' : 'decimal',
        autocomplete: 'off',
        placeholder,
        value: f[name],
        disabled: !canVerify || Boolean(state.busy),
        on: { input: (e) => (f[name] = e.target.value) },
      }),
    );

  return el(
    'div',
    { className: 'action-block' },
    el('span', { className: 'field__label', text: 'Live-Dead-Live verification (enter the readings you measured)' }),
    el(
      'div',
      { className: 'ldl-grid' },
      input('liveCheckBeforeVolts', 'Live check before (V)', 'e.g. 480'),
      input('deadReadingVolts', 'Dead reading (V)', 'must be 0.0'),
      input('liveCheckAfterVolts', 'Live check after (V)', 'e.g. 480'),
      input('instrumentId', 'Test instrument ID', 'e.g. FLUKE-T6-01'),
    ),
    el(
      'label',
      { className: 'check' },
      el('input', {
        type: 'checkbox',
        checked: f.attested,
        disabled: !canVerify || Boolean(state.busy),
        on: {
          change: (e) => {
            f.attested = e.target.checked;
            render();
          },
        },
      }),
      el('span', { text: 'I personally performed this Live-Dead-Live test on the isolated conductors and the readings above are what the instrument showed.' }),
    ),
    el(
      'div',
      { className: 'row' },
      actionButton({
        label: 'Verify Live-Dead-Live (0.0V)',
        busyLabel: 'Verifying…',
        tone: 'primary',
        busy: state.busy === 'ldl',
        disabled: !canVerify || !f.attested || Boolean(state.busy),
        onClick: () =>
          runAction(
            'ldl',
            'verifyLiveDeadLive',
            {
              readings: {
                liveCheckBeforeVolts: f.liveCheckBeforeVolts.trim(),
                deadReadingVolts: f.deadReadingVolts.trim(),
                liveCheckAfterVolts: f.liveCheckAfterVolts.trim(),
                instrumentId: f.instrumentId.trim(),
              },
            },
            'Live-Dead-Live verified at 0.0 V.',
            () => Object.assign(f, { liveCheckBeforeVolts: '', deadReadingVolts: '', liveCheckAfterVolts: '', instrumentId: '', attested: false }),
          ),
      }),
    ),
    !canVerify && reserved && missing.has('PADLOCK_SERIAL') ? el('p', { className: 'small muted', text: 'Record every padlock serial first.' }) : null,
    inlineError(state.errors.ldl),
  );
}

function renderSignOffs(d) {
  const missing = new Set(d.readiness.missingChecks);
  const held = d.readiness.tamperHolds.length > 0;
  const ldlDone = d.bound && !missing.has('LIVE_DEAD_LIVE_0V');
  const tech = d.signOffs?.technician;
  const sup = d.signOffs?.supervisor;

  const card = (title, signature, button, note) =>
    el(
      'div',
      { className: 'signoff' },
      el('strong', { text: title }),
      signature
        ? recordedLine(`Signed by ${accountLabel(signature.accountId, state.viewerAccountId)} · ${formatTimestamp(signature.signedAt)}`)
        : button,
      signature?.singleUserDemoSignOff ? badge('Demo solo sign-off', 'neutral') : null,
      note,
    );

  return el(
    'div',
    { className: 'action-block' },
    el('span', { className: 'field__label', text: 'Human sign-offs' }),
    el(
      'div',
      { className: 'signoff-grid' },
      card(
        'Field Technician',
        tech,
        actionButton({
          label: 'Sign Off as Technician',
          busyLabel: 'Signing…',
          tone: 'primary',
          busy: state.busy === 'tech',
          disabled: !ldlDone || held || Boolean(state.busy),
          onClick: () => runAction('tech', 'signOffTechnician', {}, 'Technician sign-off recorded.'),
        }),
        inlineError(state.errors.tech),
      ),
      card(
        'Electrical Supervisor',
        sup,
        actionButton({
          label: 'Sign Off as Supervisor',
          busyLabel: 'Signing…',
          tone: 'primary',
          busy: state.busy === 'sup',
          disabled: !tech || held || Boolean(state.busy),
          onClick: () =>
            runAction('sup', 'signOffSupervisor', {}, (r) =>
              r.singleUserDemoSignOff ? 'Supervisor sign-off recorded as a demo solo sign-off.' : 'Supervisor sign-off recorded.',
            ),
        }),
        el(
          'div',
          {},
          !sup && tech && tech.accountId === state.viewerAccountId
            ? el('p', { className: 'small muted', text: 'You signed as technician, so this will be recorded as a demo solo sign-off.' })
            : null,
          inlineError(state.errors.sup),
        ),
      ),
    ),
  );
}

function renderActions(d) {
  if (!d.bound) return null;
  return section(
    'Lockout actions',
    el('div', { className: 'actions' }, renderLockControls(d), renderPadlocks(d), renderLiveDeadLive(d), renderSignOffs(d)),
  );
}

function collapsible(key, title, body) {
  return el(
    'details',
    { className: 'collapsible', open: state.open[key], on: { toggle: (e) => (state.open[key] = e.target.open) } },
    el('summary', { text: title }),
    el('div', { className: 'collapsible__body' }, body),
  );
}

function renderFooter(d) {
  const audit =
    d.auditEvents.length === 0
      ? el('p', { className: 'empty', text: 'No audit events for this issue yet.' })
      : el(
          'ul',
          { className: 'audit-list' },
          d.auditEvents.map((e) =>
            el(
              'li',
              {},
              el('div', { className: 'row' }, eventBadge(e.eventType), el('span', { className: 'small muted', text: formatTimestamp(e.timestamp) }), el('span', { className: 'small mono', text: e.assetId })),
              el('span', { className: 'small', text: `${formatState(e.previousState)} → ${formatState(e.newState)}` }),
              el('span', { className: 'small muted', text: `Actor: ${accountLabel(e.actorAccountId, state.viewerAccountId)}` }),
            ),
          ),
        );

  const gate = el(
    'ol',
    { className: 'gate-note' },
    el('li', { text: 'In a company-managed project, open Project settings → Workflows and edit the workflow.' }),
    el('li', { text: 'Select the transition into In Progress (for example Start Work), add a validator and choose "Electrical LOTO Safety Gate".' }),
    el('li', { text: 'Publish. Unbound issues pass; bound issues need every check above before work starts.' }),
  );

  return [
    collapsible('audit', `Ticket audit trail (${d.auditEvents.length}, append-only)`, audit),
    collapsible('gate', 'Workflow gate setup note', gate),
  ];
}

// ---------------------------------------------------------------------------
// Root render
// ---------------------------------------------------------------------------

function render() {
  if (!state.data) {
    mount(
      root,
      renderSafetyNotice(),
      state.loadError
        ? el(
            'div',
            { className: 'banner banner--error', attrs: { role: 'alert' } },
            el('span', { className: 'banner__icon', text: '!', attrs: { 'aria-hidden': 'true' } }),
            el('div', { className: 'banner__body' }, el('p', { text: state.loadError.message }), el('div', { className: 'row' }, actionButton({ label: 'Try again', onClick: () => load() }))),
          )
        : el('p', { className: 'loading', text: 'Loading Electrical LOTO safety status…' }),
    );
    return;
  }

  const d = state.data;
  mount(
    root,
    renderSafetyNotice(),
    renderHeader(d),
    d.seeded ? null : renderSeedPrompt(),
    renderBanners(d),
    state.flash ? el('p', { className: 'flash', attrs: { role: 'status' }, text: state.flash }) : null,
    renderBinding(d),
    renderChecklist(d),
    renderActions(d),
    renderFooter(d),
  );
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

view
  .getContext()
  .then((context) => {
    state.viewerAccountId = context?.accountId ?? null;
  })
  .catch(() => {})
  .finally(() => load());
