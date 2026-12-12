const MAX_ENTRIES = 8;
const PHASES = new Set([
  'start', 'thread/start', 'goal/set', 'goal/readback-after-create',
  'goal/pause', 'restart', 'goal/resume-and-complete',
  'first-Goal-command-approval', 'unknown',
]);
const METHODS = new Set([
  'initialize', 'thread/start', 'thread/goal/set', 'thread/goal/get',
  'thread/resume', 'thread/turns/list', 'unknown',
]);
const OUTCOMES = new Set([
  'matched', 'error', 'unmatched', 'malformed', 'timeout', 'child-exit', 'unknown',
]);

function safeEnum(value, allowed) {
  return allowed.has(value) ? value : 'unknown';
}

function elapsedBucket(value) {
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  if (value < 100) return 'lt-100ms';
  if (value < 1000) return 'lt-1s';
  if (value < 12_000) return 'lt-12s';
  return '12s+';
}

export function createNativeGoalRpcTrace() {
  const entries = [];
  return {
    record(value = {}) {
      const event = value && typeof value === 'object' ? value : {};
      entries.push({
        phase: safeEnum(event.phase, PHASES),
        method: safeEnum(event.method, METHODS),
        outcome: safeEnum(event.outcome, OUTCOMES),
        elapsedBucket: elapsedBucket(event.elapsedMs),
      });
      if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
    },
    snapshot() {
      return entries.map(entry => ({ ...entry }));
    },
  };
}

export function readGoalAfterCreate(call, threadId) {
  return call('thread/goal/get', { threadId }, 'goal/readback-after-create');
}
