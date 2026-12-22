// In-memory Custom Entity Store used by the unit tests.
//
// It behaves like the Forge Custom Entity Store for everything the engine uses:
//   - the entity schema (names, attributes, types, indexes) is read from manifest.yml
//   - transactions are all-or-nothing with per-operation conditions
//   - at most 25 operations and unique keys per transaction
//   - strings must be non-empty, integers must be 32-bit
//
// It lives outside test/ so node --test does not load it as a test file.

import { readFileSync } from 'node:fs';
import { MAX_TRANSACTION_OPS } from '../src/engine/storageAdapter.js';

// ---------------------------------------------------------------------------
// Manifest schema parser (only the app.storage.entities block).
// ---------------------------------------------------------------------------

export function parseManifestEntities(text) {
  const entities = {};
  let inEntities = false;
  let entity = null;
  let section = null;
  let index = null;
  let indexPart = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^ {4}entities:\s*$/.test(line)) {
      inEntities = true;
      continue;
    }
    if (!inEntities || !line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent <= 4) break;
    let m;
    if (indent === 6 && (m = line.match(/- name: (\S+)/))) {
      entity = { attributes: {}, indexes: {} };
      entities[m[1]] = entity;
    } else if (indent === 8) {
      section = line.trim().replace(':', '');
    } else if (section === 'attributes' && indent === 10 && (m = line.match(/^\s*(\w+): \{ type: (\w+) \}/))) {
      entity.attributes[m[1]] = m[2];
    } else if (section === 'indexes' && indent === 10 && (m = line.match(/- name: (\S+)/))) {
      index = { partition: [], range: null };
      entity.indexes[m[1]] = index;
    } else if (section === 'indexes' && indent === 12) {
      indexPart = line.trim().replace(':', '');
    } else if (section === 'indexes' && indent === 14) {
      const attr = line.trim().replace(/^- /, '');
      if (indexPart === 'partition') index.partition.push(attr);
      else index.range = attr;
    }
  }
  return entities;
}

export const SCHEMA = parseManifestEntities(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));

// ---------------------------------------------------------------------------
// In-memory Custom Entity Store.
// ---------------------------------------------------------------------------

function kvsError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function matches(actual, { condition, values }) {
  switch (condition) {
    case 'EQUAL_TO':
      return actual === values[0];
    case 'NOT_EQUAL_TO':
      return actual !== values[0];
    case 'EXISTS':
      return actual !== undefined;
    case 'NOT_EXISTS':
      return actual === undefined;
    case 'BEGINS_WITH':
      return typeof actual === 'string' && actual.startsWith(values[0]);
    case 'GREATER_THAN':
      return actual > values[0];
    case 'GREATER_THAN_EQUAL_TO':
      return actual >= values[0];
    case 'LESS_THAN':
      return actual < values[0];
    case 'LESS_THAN_EQUAL_TO':
      return actual <= values[0];
    case 'BETWEEN':
      return actual >= values[0] && actual <= values[1];
    default:
      throw new Error(`Unsupported condition ${condition}`);
  }
}

export class MemoryEntityStore {
  constructor(schema) {
    this.schema = schema;
    this.tables = new Map(Object.keys(schema).map((name) => [name, new Map()]));
    this.transactCalls = 0;
  }

  table(entityName) {
    const table = this.tables.get(entityName);
    if (!table) throw kvsError('UNKNOWN_ENTITY', `Entity ${entityName} is not declared in manifest.yml`);
    return table;
  }

  validateValue(entityName, value) {
    const attributes = this.schema[entityName].attributes;
    for (const [attr, v] of Object.entries(value)) {
      const type = attributes[attr];
      if (!type) throw kvsError('UNKNOWN_ATTRIBUTE', `${entityName}.${attr} is not declared in manifest.yml`);
      const ok =
        (type === 'string' && typeof v === 'string' && v.trim().length > 0) ||
        (type === 'integer' && Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) ||
        (type === 'float' && typeof v === 'number' && Number.isFinite(v)) ||
        (type === 'boolean' && typeof v === 'boolean') ||
        (type === 'any' && v !== undefined && v !== null);
      if (!ok) throw kvsError('INVALID_TYPE', `${entityName}.${attr} must be ${type}, got ${JSON.stringify(v)}`);
    }
  }

  async get(entityName, key) {
    const value = this.table(entityName).get(key);
    return value === undefined ? undefined : structuredClone(value);
  }

  async query(entityName, { index, partition, where, sort = 'ASC', limit = 100, cursor } = {}) {
    const def = this.schema[entityName]?.indexes[index];
    if (!def) throw kvsError('UNKNOWN_INDEX', `Index ${entityName}.${index} is not declared in manifest.yml`);
    if (def.partition.length > 0 && (!Array.isArray(partition) || partition.length !== def.partition.length)) {
      throw kvsError('PARTITION_REQUIRED', `Index ${index} needs partition values for ${def.partition.join(', ')}`);
    }
    let items = [...this.table(entityName).entries()].filter(
      ([, v]) => def.partition.every((attr, i) => v[attr] === partition[i]) && v[def.range] !== undefined,
    );
    if (where) items = items.filter(([, v]) => matches(v[def.range], where));
    items.sort(([ka, a], [kb, b]) => (a[def.range] < b[def.range] ? -1 : a[def.range] > b[def.range] ? 1 : ka < kb ? -1 : 1));
    if (sort === 'DESC') items.reverse();
    const offset = cursor ? Number(cursor) : 0;
    const page = items.slice(offset, offset + limit);
    return {
      results: page.map(([key, value]) => ({ key, value: structuredClone(value) })),
      nextCursor: offset + limit < items.length ? String(offset + limit) : undefined,
    };
  }

  async transact(ops) {
    this.transactCalls += 1;
    if (ops.length > MAX_TRANSACTION_OPS) throw kvsError('TOO_MANY_OPERATIONS', 'More than 25 operations');
    const keys = ops.map((op) => op.key);
    if (new Set(keys).size !== keys.length) throw kvsError('DUPLICATE_KEY', 'Key used more than once');

    // Validate everything first; apply only if every condition holds.
    for (const op of ops) {
      const table = this.table(op.entityName);
      if (op.type === 'set') this.validateValue(op.entityName, op.value);
      if (op.conditions?.length) {
        const current = table.get(op.key);
        const ok = op.conditions.every((c) =>
          c.condition === 'NOT_EXISTS' ? current === undefined || current[c.property] === undefined : current !== undefined && matches(current[c.property], c),
        );
        if (!ok) throw kvsError('CONDITION_FAILED', `Condition failed for ${op.key}`);
      }
    }
    for (const op of ops) {
      const table = this.table(op.entityName);
      if (op.type === 'set') table.set(op.key, structuredClone(op.value));
      if (op.type === 'delete') table.delete(op.key);
    }
  }

  // Test helpers (not part of the store interface the engine uses).
  rawSet(entityName, key, value) {
    this.table(entityName).set(key, structuredClone(value));
  }
  rows(entityName) {
    return [...this.table(entityName).values()].map((v) => structuredClone(v));
  }
}
