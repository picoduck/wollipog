// Workflow contracts pin CI's matrix to this inventory. Share the count without importing
// the planner/profile or the rolling validator (which depends on the timing collector).
export const NODE_SHARD_COUNT = 5;
export const NODE_SHARDS = Object.freeze(Array.from({ length: NODE_SHARD_COUNT }, (_, i) => i + 1));
