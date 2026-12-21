/**
 * Jest setup file (runs before each test file's module graph is populated).
 *
 * Owns realtime config for the test suite. The developer `.env` now sets
 * USE_REDIS_ADAPTER=true so local runs exercise multi-instance parity with
 * production — but `.env` is machine state, and inheriting it made
 * metrics.test.ts enter the adapter path against its hand-rolled Redis stub
 * (no .duplicate()), so ChatBroker correctly fail-closed and /ready gated 503.
 *
 * Tests that genuinely need the adapter set the flag THEMSELVES and restore it
 * (see chatMultiInstance.test.ts, which runs two real brokers against Redis).
 * Forcing the baseline here also makes runs deterministic regardless of what a
 * developer's .env contains — CI has no .env at all.
 */
process.env.NODE_ENV = 'test';
process.env.USE_REDIS_ADAPTER = 'false';
