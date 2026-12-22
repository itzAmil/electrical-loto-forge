// Facility Dashboard (jira:projectPage, Custom UI).
//
// A control-room view of the Apex Data Center sample facility. It renders the
// `getFacilityDashboard` resolver result: KPIs, an SVG single-line circuit map
// with click-to-inspect blast radius, the labeled tamper simulator, and the
// reservation, alert and audit tables. All graph facts (upstream, downstream,
// impact sets) and states come from the engine; this file only lays them out.

import { view } from '@forge/bridge';
import {
  DISPLAY_STATE,
  LOCK_ROLE_LABEL,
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
  svg,
} from '../../shared/ui.js';

const root = document.getElementById('app');

const state = {
  data: null,
  loadError: null,
  viewerAccountId: null,
  busy: null,
  errors: {},
  flash: null,
  selectedAssetId: 'BKR-402',
  confirmReset: false,
  tamperTarget: 'BKR-402',
};

const FACILITY_STATUS = {
  NOT_SEEDED: { label: 'NOT SEEDED', tone: 'neutral' },
  NORMAL_ENERGIZED: { label: 'NORMAL / ENERGIZED', tone: 'danger' },
  ISOLATION_ACTIVE: { label: 'ISOLATION ACTIVE', tone: 'warning' },
  CONFLICT_DETECTED: { label: 'CONFLICT DETECTED', tone: 'warning' },
  CRITICAL_TAMPER_HOLD: { label: 'CRITICAL TAMPER HOLD', tone: 'critical' },
};

// ---------------------------------------------------------------------------
// Data loading and actions
// ---------------------------------------------------------------------------

async function load() {
  const res = await callResolver('getFacilityDashboard');
  if (res.ok) {
    state.data = res.data;
    state.loadError = null;
    if (!res.data.assets.some((a) => a.id === state.selectedAssetId)) state.selectedAssetId = res.data.assets[0]?.id ?? null;
  } else {
    state.loadError = res.error;
  }
  render();
}

async function runAction(key, resolverName, payload, successText) {
  if (state.busy) return;
  state.busy = key;
  state.errors[key] = null;
  state.flash = null;
  render();
  const res = await callResolver(resolverName, payload);
  if (res.ok) state.flash = typeof successText === 'function' ? successText(res.data) : successText;
  else state.errors[key] = res.error;
  state.busy = null;
  state.confirmReset = false;
  await load();
}

// ---------------------------------------------------------------------------
// Header, KPIs
// ---------------------------------------------------------------------------

function renderSafetyNotice() {
  return el(
    'div',
    { className: 'safety-notice', attrs: { role: 'note' } },
    el('span', { className: 'safety-notice__icon', text: '!', attrs: { 'aria-hidden': 'true' } }),
    el('span', { text: state.data?.safetyBoundary ?? SAFETY_BOUNDARY_FALLBACK }),
  );
}

function renderHeader(d) {
  const status = FACILITY_STATUS[d.facilityStatus] ?? FACILITY_STATUS.NOT_SEEDED;
  const seedLabel = d.seeded ? 'Reset Apex Data Center' : 'Seed Apex Data Center';

  const resetButton = actionButton({
    label: seedLabel,
    busyLabel: d.seeded ? 'Resetting…' : 'Seeding…',
    tone: d.seeded ? 'warning' : 'primary',
    busy: state.busy === 'seed',
    disabled: Boolean(state.busy) || state.confirmReset,
    onClick: () => {
      if (d.seeded) {
        state.confirmReset = true;
        render();
      } else {
        runAction('seed', 'seedFacility', {}, 'Apex Data Center seeded.');
      }
    },
  });

  const confirm = state.confirmReset
    ? el(
        'div',
        { className: 'confirm', attrs: { role: 'alertdialog', 'aria-label': 'Confirm demo reset' } },
        el('span', {
          text: `Reset clears ${d.kpis.activeIsolations} active demo lock(s), ${d.kpis.tamperHolds} tamper hold(s) and every ticket checklist. Audit history is kept.`,
        }),
        actionButton({
          label: 'Confirm reset',
          busyLabel: 'Resetting…',
          tone: 'danger',
          busy: state.busy === 'seed',
          disabled: Boolean(state.busy),
          onClick: () => runAction('seed', 'seedFacility', {}, (r) => `Reset complete: ${r.deletedTickets} ticket record(s) cleared, ${r.seededAssets.length} assets re-seeded.`),
        }),
        actionButton({
          label: 'Cancel',
          tone: 'subtle',
          disabled: Boolean(state.busy),
          onClick: () => {
            state.confirmReset = false;
            render();
          },
        }),
      )
    : null;

  return [
    el(
      'header',
      { className: 'dash-header' },
      el(
        'div',
        { className: 'dash-header__title' },
        el('h1', { text: 'Facility Dashboard' }),
        el('span', { className: 'muted', text: `Apex Data Center · Project ${d.projectKey}` }),
      ),
      el(
        'div',
        { className: 'dash-header__status' },
        el('span', { className: 'small muted', text: 'Facility status' }),
        badge(status.label, status.tone, 'facility-status'),
        actionButton({ label: 'Refresh', tone: 'subtle', disabled: Boolean(state.busy), onClick: () => load() }),
        resetButton,
      ),
    ),
    confirm,
    inlineError(state.errors.seed),
  ];
}

function renderKpis(d) {
  const kpi = (value, label, tone) =>
    el('div', { className: `kpi kpi--${tone}` }, el('span', { className: 'kpi__value', text: String(value) }), el('span', { className: 'kpi__label', text: label }));
  return el(
    'section',
    { className: 'kpis', attrs: { 'aria-label': 'Facility KPIs' } },
    kpi(d.kpis.totalAssets, 'Total Assets', 'info'),
    kpi(d.kpis.activeIsolations, 'Active Isolations', 'warning'),
    kpi(d.kpis.activeConflicts, 'Active Conflicts', d.kpis.activeConflicts > 0 ? 'danger' : 'info'),
    kpi(d.kpis.tamperHolds, 'Tamper Holds', d.kpis.tamperHolds > 0 ? 'critical' : 'info'),
  );
}

// ---------------------------------------------------------------------------
// SVG single-line circuit map
// ---------------------------------------------------------------------------

const LAYOUT = { colW: 214, nodeW: 178, nodeH: 74, rowH: 112, padX: 20, padTop: 34, padBottom: 20 };

/** Column = longest feed path from a source; rows keep topology order. Pure layout, no safety logic. */
function layoutNodes(assets) {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const depth = new Map();
  const depthOf = (id) => {
    if (depth.has(id)) return depth.get(id);
    const parents = byId.get(id)?.parents ?? [];
    const value = parents.length === 0 ? 0 : 1 + Math.max(...parents.map(depthOf));
    depth.set(id, value);
    return value;
  };
  const columns = [];
  for (const asset of assets) {
    const col = depthOf(asset.id);
    (columns[col] ??= []).push(asset.id);
  }
  const maxRows = Math.max(...columns.map((c) => c.length));
  const height = LAYOUT.padTop + maxRows * LAYOUT.rowH + LAYOUT.padBottom;
  const width = LAYOUT.padX * 2 + columns.length * LAYOUT.colW - (LAYOUT.colW - LAYOUT.nodeW);
  const positions = new Map();
  columns.forEach((ids, col) => {
    const blockTop = LAYOUT.padTop + ((maxRows - ids.length) * LAYOUT.rowH) / 2;
    ids.forEach((id, row) => {
      positions.set(id, {
        x: LAYOUT.padX + col * LAYOUT.colW,
        y: blockTop + row * LAYOUT.rowH + (LAYOUT.rowH - LAYOUT.nodeH) / 2,
      });
    });
  });
  return { positions, width, height };
}

function selectAsset(id) {
  state.selectedAssetId = state.selectedAssetId === id ? null : id;
  render();
}

function renderCircuit(d) {
  const { positions, width, height } = layoutNodes(d.assets);
  const selected = d.assets.find((a) => a.id === state.selectedAssetId);
  const up = new Set(selected?.inspection.upstream ?? []);
  const down = new Set(selected?.inspection.downstream ?? []);
  const related = (id) => !selected || id === selected.id || up.has(id) || down.has(id);

  const edges = [];
  for (const asset of d.assets) {
    for (const parentId of asset.parents) {
      const from = positions.get(parentId);
      const to = positions.get(asset.id);
      const x1 = from.x + LAYOUT.nodeW;
      const y1 = from.y + LAYOUT.nodeH / 2;
      const x2 = to.x - 6;
      const y2 = to.y + LAYOUT.nodeH / 2;
      let cls = 'edge';
      if (selected) {
        const onUp = up.has(parentId) && (up.has(asset.id) || asset.id === selected.id);
        const onDown = down.has(asset.id) && (down.has(parentId) || parentId === selected.id);
        cls += onUp ? ' is-upstream' : onDown ? ' is-downstream' : ' is-dimmed';
      }
      edges.push(svg('path', { class: cls, d: `M ${x1} ${y1} C ${x1 + 36} ${y1}, ${x2 - 36} ${y2}, ${x2} ${y2}`, 'marker-end': 'url(#arrow)' }));
    }
  }

  const nodes = d.assets.map((asset) => {
    const { x, y } = positions.get(asset.id);
    const meta = DISPLAY_STATE[asset.displayState] ?? DISPLAY_STATE.NOT_SEEDED;
    let cls = `node node--${asset.displayState}`;
    if (selected) {
      if (asset.id === selected.id) cls += ' is-selected';
      else if (up.has(asset.id)) cls += ' is-upstream';
      else if (down.has(asset.id)) cls += ' is-downstream';
      else cls += ' is-dimmed';
    }
    const owner = asset.activeTicketId && asset.activeTicketId !== 'NONE' ? asset.activeTicketId : null;
    const tagWidth = owner ? Math.max(56, owner.length * 7 + 14) : 0;
    const stateLine = asset.isIsolationPoint && asset.switchgearState ? `${meta.label.toUpperCase()} · ${asset.switchgearState}` : meta.label.toUpperCase();

    return svg(
      'g',
      {
        class: cls,
        transform: `translate(${x} ${y})`,
        tabindex: '0',
        role: 'button',
        'aria-pressed': asset.id === state.selectedAssetId ? 'true' : 'false',
        'aria-label': `${asset.id} ${asset.name}, ${asset.voltage}, ${meta.label}${owner ? `, locked by ${owner}` : ''}`,
        on: {
          click: () => selectAsset(asset.id),
          keydown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              selectAsset(asset.id);
            }
          },
        },
      },
      svg('title', { text: `${asset.id}: ${asset.name}` }),
      svg('rect', { class: 'node__box', width: LAYOUT.nodeW, height: LAYOUT.nodeH, rx: 8, ry: 8 }),
      svg('text', { class: 'node__id', x: 12, y: 22, text: asset.id }),
      svg('text', { class: 'node__name', x: 12, y: 40, text: asset.name }),
      svg('text', { class: 'node__name', x: 12, y: 54, text: asset.voltage }),
      svg('text', { class: 'node__state', x: 12, y: 67, text: stateLine }),
      owner
        ? svg(
            'g',
            { class: 'ticket-tag', transform: `translate(${LAYOUT.nodeW - tagWidth} -20)` },
            svg('rect', { class: 'ticket-tag__box', width: tagWidth, height: 18, rx: 9, ry: 9 }),
            svg('text', { class: 'ticket-tag__text', x: tagWidth / 2, y: 13, 'text-anchor': 'middle', text: owner }),
          )
        : null,
    );
  });

  const circuit = svg(
    'svg',
    {
      class: 'circuit',
      viewBox: `0 0 ${width} ${height}`,
      role: 'group',
      'aria-label': 'Apex Data Center single-line circuit map',
    },
    svg(
      'defs',
      {},
      svg(
        'marker',
        { id: 'arrow', viewBox: '0 0 10 10', refX: '8', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' },
        svg('path', { class: 'arrowhead', d: 'M 0 0 L 10 5 L 0 10 z' }),
      ),
    ),
    edges,
    nodes,
  );

  const legendItem = (cls, label) => el('span', { className: 'legend__item' }, el('span', { className: `swatch swatch--${cls}`, attrs: { 'aria-hidden': 'true' } }), label);

  return el(
    'section',
    { className: 'card map-card' },
    el(
      'div',
      { className: 'map-card__head' },
      el('h2', { className: 'section-title', text: 'Single-line circuit map' }),
      el('span', { className: 'small muted', text: 'Select a node to inspect its blast radius' }),
    ),
    circuit,
    el(
      'div',
      { className: 'legend' },
      legendItem('ENERGIZED', 'Energized / available'),
      legendItem('RESERVED', 'Reserved (awaiting 0.0 V / sign-offs)'),
      legendItem('VERIFIED_ZERO_ENERGY', 'Verified zero energy'),
      legendItem('TAMPER_HOLD', 'Tamper hold'),
      legendItem('upstream', 'Upstream feed path'),
      legendItem('downstream', 'Downstream blast radius'),
    ),
  );
}

function renderInspector(d) {
  const asset = d.assets.find((a) => a.id === state.selectedAssetId);
  if (!asset) {
    return el('aside', { className: 'card inspector' }, el('h2', { className: 'section-title', text: 'Blast-radius inspector' }), el('p', { className: 'empty', text: 'Select a node on the map.' }));
  }
  const tags = (ids) => (ids.length ? el('div', { className: 'tag-list' }, ids.map((id) => badge(id, 'neutral', 'badge--mono'))) : el('span', { className: 'empty', text: 'None' }));
  const owner = asset.activeTicketId && asset.activeTicketId !== 'NONE' ? asset.activeTicketId : null;
  const impact = asset.inspection.impact;

  return el(
    'aside',
    { className: 'card inspector', attrs: { 'aria-live': 'polite' } },
    el('h2', { className: 'section-title', text: 'Blast-radius inspector' }),
    el('div', { className: 'row' }, el('strong', { className: 'mono', text: asset.id }), statePill(asset.displayState)),
    el('p', { className: 'muted', text: asset.name }),
    el(
      'dl',
      {},
      el('dt', { text: 'Voltage' }),
      el('dd', { text: asset.voltage }),
      el('dt', { text: 'Type' }),
      el('dd', { text: asset.type.replace(/_/g, ' ').toLowerCase() }),
      el('dt', { text: 'Reservation owner' }),
      el('dd', {}, owner ? badge(owner, 'info', 'badge--mono') : el('span', { className: 'empty', text: 'Unreserved' })),
      el('dt', { text: 'Lock role' }),
      el('dd', { text: asset.lockRole ? LOCK_ROLE_LABEL[asset.lockRole] ?? asset.lockRole : '—' }),
      asset.isIsolationPoint ? el('dt', { text: 'Switchgear' }) : null,
      asset.isIsolationPoint ? el('dd', { text: asset.switchgearState ?? '—' }) : null,
      el('dt', { text: 'Upstream feeds' }),
      el('dd', {}, tags(asset.inspection.upstream)),
      el('dt', { text: 'Downstream equipment' }),
      el('dd', {}, tags(asset.inspection.downstream)),
      el('dt', { text: 'To work on it, lock' }),
      el('dd', {}, impact ? tags(impact.isolationPoints) : el('span', { className: 'empty', text: 'Source feed: no upstream isolation point' })),
      el('dt', { text: 'Blast radius' }),
      el('dd', {}, impact ? tags(impact.impactedAssets) : el('span', { className: 'empty', text: '—' })),
    ),
  );
}

// ---------------------------------------------------------------------------
// Tamper simulator
// ---------------------------------------------------------------------------

function renderSimulator(d) {
  const breakers = d.assets.filter((a) => a.isIsolationPoint);
  const target = breakers.find((b) => b.id === state.tamperTarget) ?? breakers[0];
  const canSimulate = target?.status === 'RESERVED' && target.switchgearState === 'OPEN / LOCKED';
  const canClear = target?.status === 'TAMPER_HOLD';

  return el(
    'section',
    { className: 'card simulator', attrs: { 'aria-label': 'Switchgear tamper simulator' } },
    el(
      'div',
      { className: 'row' },
      el('h2', { className: 'section-title', text: 'Switchgear Tamper Simulator' }),
      badge('SIMULATED EVENT (DEMO — NOT LIVE SCADA)', 'sim'),
    ),
    el('p', {
      className: 'small muted',
      text: 'Records a simulated breach of a padlocked breaker and places it and everything downstream into TAMPER_HOLD. Demo state only; no equipment is controlled.',
    }),
    el(
      'div',
      { className: 'simulator__controls' },
      el(
        'div',
        { className: 'field' },
        el('label', { htmlFor: 'tamper-target', text: 'Target breaker' }),
        el(
          'select',
          {
            id: 'tamper-target',
            disabled: Boolean(state.busy),
            on: {
              change: (e) => {
                state.tamperTarget = e.target.value;
                render();
              },
            },
          },
          breakers.map((b) => el('option', { value: b.id, selected: b.id === target?.id, text: `${b.id} · ${b.switchgearState ?? '—'}` })),
        ),
      ),
      actionButton({
        label: 'Simulate Breach (OPEN / LOCKED → CLOSED / 480V)',
        busyLabel: 'Simulating…',
        tone: 'danger',
        busy: state.busy === 'tamper',
        disabled: !canSimulate || Boolean(state.busy),
        title: canSimulate ? undefined : 'Needs a reserved breaker with a recorded padlock (OPEN / LOCKED)',
        onClick: () => runAction('tamper', 'simulateTamper', { breakerId: target.id }, (r) => `SIMULATION: ${r.breakerId} breached. Tamper hold on ${r.heldAssets.join(', ')}.`),
      }),
      actionButton({
        label: 'Clear Tamper Hold (Supervisor Reset)',
        busyLabel: 'Clearing…',
        tone: 'subtle',
        busy: state.busy === 'clear',
        disabled: !canClear || Boolean(state.busy),
        onClick: () =>
          runAction('clear', 'clearTamperHold', { breakerId: target.id }, (r) =>
            `SIMULATION: hold cleared on ${r.clearedAssets.join(', ')}.${r.reverifyTickets.length ? ` ${r.reverifyTickets.join(', ')} must redo Live-Dead-Live and sign-offs.` : ''}`,
          ),
      }),
    ),
    el('p', { className: 'small muted', text: 'Clearing a hold resets Live-Dead-Live and both sign-offs on every affected ticket.' }),
    canSimulate || canClear ? null : el('p', { className: 'small muted', text: `${target?.id ?? 'Breaker'} must be reserved and padlocked (OPEN / LOCKED) before a breach can be simulated.` }),
    inlineError(state.errors.tamper),
    inlineError(state.errors.clear),
  );
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

function table(headers, rows, emptyText) {
  if (rows.length === 0) return el('p', { className: 'empty', text: emptyText });
  return el(
    'div',
    { className: 'table-wrap' },
    el('table', { className: 'table' }, el('thead', {}, el('tr', {}, headers.map((h) => el('th', { attrs: { scope: 'col' }, text: h })))), el('tbody', {}, rows)),
  );
}

function renderReservations(d) {
  const rows = d.reservations.map((r) =>
    el(
      'tr',
      {},
      el('td', {}, el('strong', { className: 'mono', text: r.assetId }), el('div', { className: 'small muted', text: r.name })),
      el('td', {}, statePill(r.displayState)),
      el('td', {}, badge(r.activeTicketId, 'info', 'badge--mono')),
      el('td', { text: r.lockRole ? LOCK_ROLE_LABEL[r.lockRole] ?? r.lockRole : '—' }),
      el('td', { className: 'small', text: formatTimestamp(r.updatedAt) }),
    ),
  );
  return el(
    'section',
    { className: 'card stack' },
    el('h2', { className: 'section-title', text: 'Active reservations & equipment under maintenance' }),
    table(['Asset', 'Status', 'Owning ticket', 'Lock role', 'Updated'], rows, 'No equipment is reserved. The facility is in its normal energized state.'),
  );
}

function renderAlerts(d) {
  const items = [];
  if (d.tamperHolds.length > 0) {
    items.push(
      el(
        'li',
        { className: 'banner banner--critical', attrs: { role: 'alert' } },
        el('span', { className: 'banner__icon', text: '!', attrs: { 'aria-hidden': 'true' } }),
        el(
          'div',
          { className: 'banner__body' },
          el('p', { className: 'banner__title', text: 'CRITICAL TAMPER HOLD (simulated)' }),
          el('p', { className: 'small', text: `Work halted on ${d.tamperHolds.join(', ')}. A supervisor must clear the hold, then Live-Dead-Live and sign-offs are re-verified.` }),
        ),
      ),
    );
  }
  for (const c of d.conflictingTickets) {
    items.push(
      el(
        'li',
        { className: 'banner banner--warning' },
        el('span', { className: 'banner__icon', text: '⚡', attrs: { 'aria-hidden': 'true' } }),
        el(
          'div',
          { className: 'banner__body' },
          el('p', { className: 'banner__title' }, 'SimOps conflict: ', el('span', { className: 'mono', text: c.issueKey }), ` (${c.assetId})`),
          el('p', { className: 'small', text: `Blocked by ${c.conflictingTicketIds.join(', ') || 'a tamper hold'} on ${c.conflictingAssetIds.join(', ')}.` }),
        ),
      ),
    );
  }
  for (const iso of d.activeIsolations.filter((i) => !i.ready)) {
    items.push(
      el(
        'li',
        { className: 'banner banner--info' },
        el('span', { className: 'banner__icon', text: 'i', attrs: { 'aria-hidden': 'true' } }),
        el(
          'div',
          { className: 'banner__body' },
          el('p', { className: 'banner__title' }, el('span', { className: 'mono', text: iso.issueKey }), ` holds isolation for ${iso.assetId ?? 'an asset'}`),
          el('p', { className: 'small', text: `Awaiting: ${iso.missingChecks.map((c) => c.replace(/_/g, ' ').toLowerCase()).join(', ') || 'hold clearance'}.` }),
        ),
      ),
    );
  }
  return el(
    'section',
    { className: 'card stack' },
    el('h2', { className: 'section-title', text: 'Conflicting tickets / safety alerts' }),
    items.length ? el('ul', { className: 'alerts' }, items) : el('p', { className: 'empty', text: 'No conflicts or safety alerts.' }),
  );
}

function renderAudit(d) {
  const rows = d.recentAuditEvents.map((e) =>
    el(
      'tr',
      {},
      el('td', { className: 'small', text: formatTimestamp(e.timestamp) }),
      el('td', {}, eventBadge(e.eventType)),
      el('td', {}, el('span', { className: 'mono', text: e.ticketId })),
      el('td', {}, el('span', { className: 'mono', text: e.assetId })),
      el('td', { className: 'small', text: accountLabel(e.actorAccountId, state.viewerAccountId) }),
      el('td', { className: 'state', text: `${formatState(e.previousState)} → ${formatState(e.newState)}` }),
    ),
  );
  return el(
    'section',
    { className: 'card stack' },
    el('div', { className: 'row' }, el('h2', { className: 'section-title', text: 'Append-only audit ledger' }), el('span', { className: 'small muted', text: `Latest ${d.recentAuditEvents.length} events` })),
    table(['Timestamp', 'Event', 'Ticket', 'Asset', 'Actor', 'Previous → New'], rows, 'No audit events yet.'),
  );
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
        : el('p', { className: 'loading', text: 'Loading Apex Data Center facility status…' }),
    );
    return;
  }

  const d = state.data;
  mount(
    root,
    renderHeader(d),
    renderSafetyNotice(),
    state.flash ? el('p', { className: 'flash', attrs: { role: 'status' }, text: state.flash }) : null,
    d.seeded
      ? null
      : el(
          'div',
          { className: 'banner banner--info' },
          el('span', { className: 'banner__icon', text: 'i', attrs: { 'aria-hidden': 'true' } }),
          el('div', { className: 'banner__body' }, el('p', { text: 'The Apex Data Center sample facility has not been seeded. Use "Seed Apex Data Center" to create its six assets.' })),
        ),
    renderKpis(d),
    el('div', { className: 'map-layout' }, renderCircuit(d), renderInspector(d)),
    renderSimulator(d),
    el('div', { className: 'tables' }, renderReservations(d), renderAlerts(d)),
    renderAudit(d),
  );
}

view
  .getContext()
  .then((context) => {
    state.viewerAccountId = context?.accountId ?? null;
  })
  .catch(() => {})
  .finally(() => load());
