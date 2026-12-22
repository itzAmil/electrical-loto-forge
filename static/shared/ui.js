// Shared DOM helpers for both Custom UI surfaces (issue panel and dashboard).
//
// Safety rule: nothing here uses innerHTML. Every string is written with
// textContent or setAttribute, so ticket keys, serials and other stored data
// can never be interpreted as markup. Inline `style` and `on*` attributes are
// refused because the Forge Custom UI content security policy blocks them;
// listeners are attached with addEventListener instead.

import { invoke } from '@forge/bridge';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BLOCKED_PROPS = new Set(['innerHTML', 'outerHTML', 'style']);

/** Shown until the resolver returns its own copy of the safety boundary text. */
export const SAFETY_BOUNDARY_FALLBACK =
  'Electrical LOTO Control is a digital coordination tool only. Physical lockout/tagout and verification remain the responsibility of qualified personnel.';

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
}

function setAttributeSafely(node, name, value) {
  if (value === null || value === undefined || value === false) return;
  if (/^on/i.test(name) || name.toLowerCase() === 'style') throw new Error(`Attribute ${name} is not allowed`);
  node.setAttribute(name, value === true ? '' : String(value));
}

/**
 * Creates an HTML element.
 *   el('button', { className: 'btn', text: 'Save', on: { click: fn }, attrs: { 'aria-label': 'Save' } }, ...children)
 * Other keys are assigned as DOM properties (disabled, value, checked, type, ...).
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined) continue;
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value ?? '';
    else if (key === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    else if (key === 'attrs') for (const [name, v] of Object.entries(value)) setAttributeSafely(node, name, v);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (BLOCKED_PROPS.has(key)) throw new Error(`Property ${key} is not allowed`);
    else node[key] = value;
  }
  appendChildren(node, children);
  return node;
}

/** Creates an SVG element. `attrs` are set with setAttribute; `on` adds listeners. */
export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (name === 'on') for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    else if (name === 'text') node.textContent = value ?? '';
    else setAttributeSafely(node, name, value);
  }
  appendChildren(node, children);
  return node;
}

/** Replaces all children of `node`. */
export function mount(node, ...children) {
  node.replaceChildren();
  appendChildren(node, children);
}

/** Escapes text for the rare case a string must be placed into markup. The UI itself never needs it. */
export function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ---------------------------------------------------------------------------
// Status vocabulary shared by both surfaces
// ---------------------------------------------------------------------------

/** Display state (from the engine) -> tone and label. Labels make status readable without color. */
export const DISPLAY_STATE = Object.freeze({
  ENERGIZED: { tone: 'danger', label: 'Energized' },
  RESERVED: { tone: 'warning', label: 'Reserved' },
  VERIFIED_ZERO_ENERGY: { tone: 'success', label: 'Verified 0.0 V' },
  TAMPER_HOLD: { tone: 'critical', label: 'Tamper hold' },
  NOT_SEEDED: { tone: 'neutral', label: 'Not seeded' },
});

export const EVENT_TONE = Object.freeze({
  LOCK_REQUESTED: 'info',
  CONFLICT_DETECTED: 'warning',
  LOCK_RESERVED: 'progress',
  LIVE_DEAD_LIVE_VERIFIED: 'success',
  TAMPER_SIMULATED: 'critical',
  LOCK_RELEASED: 'neutral',
});

export const LOCK_ROLE_LABEL = Object.freeze({
  ISOLATION_POINT: 'Isolation point',
  WORK_ASSET: 'Work asset',
  DOWNSTREAM_IMPACTED: 'Downstream impacted',
});

/** Small rounded label. */
export function badge(text, tone = 'neutral', extraClass = '') {
  return el('span', { className: `badge badge--${tone} ${extraClass}`.trim(), text });
}

/** Status pill with a leading dot for a display state. */
export function statePill(displayState) {
  const meta = DISPLAY_STATE[displayState] ?? DISPLAY_STATE.NOT_SEEDED;
  return el('span', { className: `pill pill--${meta.tone}` }, el('span', { className: 'pill__dot', attrs: { 'aria-hidden': 'true' } }), meta.label);
}

/** Badge for an audit event type. */
export function eventBadge(eventType) {
  return badge(String(eventType ?? '').replace(/_/g, ' '), EVENT_TONE[eventType] ?? 'neutral', 'badge--mono');
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** "12 May 2026, 14:03" or an em dash for missing values. */
export function formatTimestamp(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : dateTimeFormat.format(date);
}

/** "14:03:12" for compact feeds. */
export function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : timeFormat.format(date);
}

/** Renders an audit previousState/newState value as short text. */
export function formatState(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value !== 'object') return String(value);
  return Object.entries(value)
    .map(([key, v]) => `${key}: ${Array.isArray(v) ? v.join(', ') : typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`)
    .join(' · ');
}

/** "You" for the signed-in user, otherwise a shortened Atlassian account ID. */
export function accountLabel(accountId, viewerAccountId) {
  if (!accountId) return '—';
  if (viewerAccountId && accountId === viewerAccountId) return 'You';
  return accountId.length > 14 ? `User …${accountId.slice(-6)}` : `User ${accountId}`;
}

// ---------------------------------------------------------------------------
// Resolver calls
// ---------------------------------------------------------------------------

/**
 * Calls a resolver and always resolves to the envelope the resolvers use:
 * { ok: true, data } or { ok: false, error: { code, message }, data? }.
 */
export async function callResolver(name, payload = {}) {
  try {
    const result = await invoke(name, payload);
    if (result && typeof result.ok === 'boolean') return result;
    return { ok: false, error: { code: 'BAD_RESPONSE', message: 'Unexpected response from Electrical LOTO Control.' } };
  } catch {
    return { ok: false, error: { code: 'NETWORK', message: 'Could not reach Electrical LOTO Control. Check your connection and try again.' } };
  }
}

/** Button with a built-in loading state. */
export function actionButton({ label, busyLabel, busy = false, disabled = false, tone = 'default', onClick, title }) {
  return el(
    'button',
    {
      type: 'button',
      className: `btn btn--${tone}${busy ? ' is-loading' : ''}`,
      disabled: disabled || busy,
      title,
      attrs: { 'aria-busy': busy ? 'true' : 'false' },
      on: { click: onClick },
    },
    busy ? el('span', { className: 'spinner', attrs: { 'aria-hidden': 'true' } }) : null,
    busy ? busyLabel ?? label : label,
  );
}

/** Inline error line for a failed action. */
export function inlineError(error) {
  if (!error) return null;
  return el('p', { className: 'inline-error', attrs: { role: 'alert' } }, el('strong', { text: error.code ? `${error.code}: ` : '' }), error.message ?? 'Request failed.');
}
