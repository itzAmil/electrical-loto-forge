// Apex Data Center sample topology and graph queries.
//
// The topology is a directed acyclic graph (DAG). Each asset lists its
// `parents`, i.e. the assets that feed it power. Edges run from source to load:
//
//   MAIN-FEED -> BUS-A -> BKR-402 -> PANEL-1 -> CH-01
//                                           └-> P-04
//
// Assets with `isIsolationPoint: true` are devices a technician can open and
// padlock (a disconnect or breaker). To work safely on an asset you lock the
// nearest isolation point(s) upstream of it; everything downstream of those
// points is then de-energized and must be reserved for the work item.
//
// The data is static and deterministic so tests and demos always agree.

/** @typedef {{ id: string, name: string, type: string, voltage: string, isIsolationPoint: boolean, parents: string[] }} Asset */

/** @type {ReadonlyArray<Asset>} Listed in topological order (sources first). */
const APEX_TOPOLOGY = Object.freeze([
  { id: 'MAIN-FEED', name: 'Utility Main Feed Disconnect', type: 'UTILITY_DISCONNECT', voltage: '13.8kV', isIsolationPoint: true, parents: [] },
  { id: 'BUS-A', name: 'Main Switchboard Bus A', type: 'BUS', voltage: '480V', isIsolationPoint: false, parents: ['MAIN-FEED'] },
  { id: 'BKR-402', name: 'Feeder Breaker 402', type: 'BREAKER', voltage: '480V', isIsolationPoint: true, parents: ['BUS-A'] },
  { id: 'PANEL-1', name: 'Distribution Panel 1', type: 'PANEL', voltage: '480V', isIsolationPoint: false, parents: ['BKR-402'] },
  { id: 'CH-01', name: 'Cooling Chiller 01', type: 'CHILLER', voltage: '480V', isIsolationPoint: false, parents: ['PANEL-1'] },
  { id: 'P-04', name: 'Chilled Water Pump 04', type: 'PUMP', voltage: '480V', isIsolationPoint: false, parents: ['PANEL-1'] },
].map((asset) => Object.freeze({ ...asset, parents: Object.freeze([...asset.parents]) })));

/** Lock roles returned by getImpactSet. */
export const LOCK_ROLE = Object.freeze({
  ISOLATION_POINT: 'ISOLATION_POINT', // device that is opened and padlocked
  WORK_ASSET: 'WORK_ASSET', // the asset the work item is about
  DOWNSTREAM_IMPACTED: 'DOWNSTREAM_IMPACTED', // de-energized as a side effect
});

const BY_ID = new Map(APEX_TOPOLOGY.map((asset) => [asset.id, asset]));
const ORDER = new Map(APEX_TOPOLOGY.map((asset, index) => [asset.id, index]));

// Children lookup, built once from the parents lists.
const CHILDREN = new Map(APEX_TOPOLOGY.map((asset) => [asset.id, []]));
for (const asset of APEX_TOPOLOGY) {
  for (const parentId of asset.parents) CHILDREN.get(parentId).push(asset.id);
}

/** Sorts asset IDs into topology order so every result is deterministic. */
function sortByTopology(ids) {
  return [...ids].sort((a, b) => ORDER.get(a) - ORDER.get(b));
}

/** Throws a clear error for unknown asset IDs. */
function requireAsset(assetId) {
  const asset = BY_ID.get(assetId);
  if (!asset) {
    const error = new Error(`Unknown asset: ${assetId}`);
    error.code = 'UNKNOWN_ASSET';
    throw error;
  }
  return asset;
}

/** Returns a copy of the full topology. */
export function getTopology() {
  return APEX_TOPOLOGY.map((asset) => ({ ...asset, parents: [...asset.parents] }));
}

/** Returns true if the asset ID exists in the topology. */
export function isKnownAsset(assetId) {
  return typeof assetId === 'string' && BY_ID.has(assetId);
}

/** Returns one asset (copy) or throws UNKNOWN_ASSET. */
export function getAsset(assetId) {
  const asset = requireAsset(assetId);
  return { ...asset, parents: [...asset.parents] };
}

/** Returns every asset that feeds `assetId`, directly or indirectly, in topology order. */
export function getUpstreamAssets(assetId) {
  requireAsset(assetId);
  const found = new Set();
  const stack = [...BY_ID.get(assetId).parents];
  while (stack.length > 0) {
    const id = stack.pop();
    if (found.has(id)) continue;
    found.add(id);
    stack.push(...BY_ID.get(id).parents);
  }
  return sortByTopology(found);
}

/** Returns every asset fed by `assetId`, directly or indirectly, in topology order. */
export function getDownstreamAssets(assetId) {
  requireAsset(assetId);
  const found = new Set();
  const stack = [...CHILDREN.get(assetId)];
  while (stack.length > 0) {
    const id = stack.pop();
    if (found.has(id)) continue;
    found.add(id);
    stack.push(...CHILDREN.get(id));
  }
  return sortByTopology(found);
}

/**
 * Finds the nearest isolation point on every upstream path of `assetId`.
 * Walks up from the asset's parents and stops each path at the first
 * isolation point. If a path reaches a source with no isolation point, the
 * asset cannot be isolated and we throw.
 */
function findIsolationPoints(assetId) {
  const points = new Set();
  const visited = new Set();
  const stack = [...BY_ID.get(assetId).parents];
  if (stack.length === 0) {
    const error = new Error(`${assetId} is a source with no upstream isolation point.`);
    error.code = 'NOT_ISOLATABLE';
    throw error;
  }
  while (stack.length > 0) {
    const id = stack.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const asset = BY_ID.get(id);
    if (asset.isIsolationPoint) {
      points.add(id);
    } else if (asset.parents.length === 0) {
      const error = new Error(`No isolation point upstream of ${assetId} on the path through ${id}.`);
      error.code = 'NOT_ISOLATABLE';
      throw error;
    } else {
      stack.push(...asset.parents);
    }
  }
  return sortByTopology(points);
}

/**
 * Computes what isolating `assetId` involves (its blast radius).
 *
 * Returns:
 *   targetAssetId      the asset being worked on
 *   isolationPoints    deduplicated devices to open and padlock
 *   impactedAssets     deduplicated assets de-energized by those points (includes the target)
 *   lockedAssets       isolationPoints + impactedAssets, i.e. every reservation row to lock
 *   lockRoles          [{ assetId, role }] for every locked asset
 */
export function getImpactSet(assetId) {
  requireAsset(assetId);
  const isolationPoints = findIsolationPoints(assetId);

  const impacted = new Set([assetId]);
  for (const pointId of isolationPoints) {
    for (const id of getDownstreamAssets(pointId)) impacted.add(id);
  }
  // An isolation point is "locked", not "impacted", unless it is the work target.
  for (const pointId of isolationPoints) if (pointId !== assetId) impacted.delete(pointId);

  const impactedAssets = sortByTopology(impacted);
  const lockedAssets = sortByTopology(new Set([...isolationPoints, ...impactedAssets]));
  const lockRoles = lockedAssets.map((id) => ({
    assetId: id,
    role: isolationPoints.includes(id)
      ? LOCK_ROLE.ISOLATION_POINT
      : id === assetId
        ? LOCK_ROLE.WORK_ASSET
        : LOCK_ROLE.DOWNSTREAM_IMPACTED,
  }));

  return { targetAssetId: assetId, isolationPoints, impactedAssets, lockedAssets, lockRoles };
}
