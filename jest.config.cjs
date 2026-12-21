module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.ts'],
  // Force deterministic realtime config before any test module loads — see
  // jest.env.cjs for why (inheriting .env's USE_REDIS_ADAPTER broke suites).
  setupFiles: ['<rootDir>/jest.env.cjs']
};
