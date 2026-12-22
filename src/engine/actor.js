// Actor and input validation shared by the engine modules.
//
// Safety actions (reserve, release, padlock, Live-Dead-Live, sign-off, hold
// clearance, tamper simulation) must be performed by a person. Adapters build
// the actor from the Forge invocation context, never from the request body:
//
//   { accountId: context.accountId, type: 'HUMAN' }
//
// Rovo agents, MCP tools, automation and app identities must never be passed
// in as HUMAN. The engine rejects anything that is not explicitly HUMAN.

export const ACTOR_TYPE = Object.freeze({ HUMAN: 'HUMAN' });

/** Builds an engine error with a stable `code` the adapters can map to messages. */
export function engineError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

/**
 * Throws HUMAN_ACTOR_REQUIRED unless the actor is a person with a non-empty
 * Atlassian accountId. Returns the trimmed accountId.
 */
export function assertHumanActor(actor) {
  const accountId = typeof actor?.accountId === 'string' ? actor.accountId.trim() : '';
  if (!accountId || /\s/.test(accountId) || accountId.length > 128) {
    throw engineError('HUMAN_ACTOR_REQUIRED', 'A signed-in person (Atlassian accountId) is required for this action.');
  }
  if (actor.type !== ACTOR_TYPE.HUMAN) {
    throw engineError('HUMAN_ACTOR_REQUIRED', 'Only a person can perform this action. Agents and automation are not allowed.');
  }
  return accountId;
}

/** Jira issue keys look like OPS-12. */
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}$/;

/** Throws INVALID_ISSUE_KEY for anything that is not a Jira issue key. */
export function assertIssueKey(issueKey) {
  if (typeof issueKey !== 'string' || !ISSUE_KEY_PATTERN.test(issueKey)) {
    throw engineError('INVALID_ISSUE_KEY', `Invalid Jira issue key: ${String(issueKey)}`);
  }
  return issueKey;
}
