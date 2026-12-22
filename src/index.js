// Entry point for every backend function declared in manifest.yml.
// Each export is a thin adapter; all domain logic lives in src/engine/.
//
//   manifest handler                  adapter
//   index.resolverHandler          -> src/resolvers/index.js (Custom UI resolvers)
//   index.validatorHandler         -> src/validators/safetyValidator.js (jira:workflowValidator)
//   index.rovoFacilityStatus       -> src/rovo/actions.js (Rovo agent + MCP, read-only)
//   index.rovoCheckImpact          -> src/rovo/actions.js
//   index.rovoTicketStatus         -> src/rovo/actions.js

export { handler as resolverHandler } from './resolvers/index.js';
export { validatorHandler } from './validators/safetyValidator.js';
export { rovoFacilityStatus, rovoCheckImpact, rovoTicketStatus } from './rovo/actions.js';
