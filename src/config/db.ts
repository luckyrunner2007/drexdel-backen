import { PrismaClient } from '@prisma/client';
import { logger } from './logger';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

export const prisma = globalForPrisma.prisma ?? new PrismaClient({
  log: process.env.NODE_ENV === 'development' 
    ? ['query', 'error', 'warn'] 
    : ['error'],
});

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

export async function disconnectDB(): Promise<void> {
  await prisma.$disconnect();
}

// Latched so a polled health endpoint does not flood logs while the dev-only
// bypass is active. Reset as soon as a real database check succeeds again.
let fallbackWarned = false;

export async function checkDBHealth(): Promise<boolean> {
  const isProduction = process.env.NODE_ENV === 'production';
  const skipDbHealth = process.env.SKIP_DB_HEALTH === 'true';
  const fallbackSqlite = process.env.FALLBACK_SQLITE === 'true';

  // O7: the health-bypass flags are for LOCAL development only. Allowing them
  // in production would make /health and /ready report healthy while Postgres
  // is down, so orchestrators would never restart a broken instance.
  if (isProduction && (skipDbHealth || fallbackSqlite)) {
    logger.fatal(
      { skipDbHealth: process.env.SKIP_DB_HEALTH, fallbackSqlite: process.env.FALLBACK_SQLITE },
      'SKIP_DB_HEALTH / FALLBACK_SQLITE are not permitted in production — ignoring bypass and performing a real DB check'
    );
  }

  const bypassActive = !isProduction && skipDbHealth;
  if (bypassActive) return true;
  try {
    await prisma.$queryRaw`SELECT 1`;
    // A successful real check re-arms the bypass warning so a later outage is
    // reported again instead of being silently swallowed.
    fallbackWarned = false;
    return true;
  } catch (err) {
    // BLOCKER 1: this branch used to pull in the native driver `better-sqlite3`
    // through a runtime require(). That module is NOT a dependency of this
    // project, so `FALLBACK_SQLITE=true` reported the database as UNHEALTHY
    // while pretending to provide a fallback — and an in-memory SQLite probe
    // never proved anything about the Postgres datastore that actually backs
    // the API. The driver requirement is therefore gone, and the flag's real
    // meaning is now explicit and observable: a DEV-ONLY, loudly-logged health
    // bypass for local work when the primary DB is unreachable (e.g. Supabase
    // DNS hiccups). It remains ignored in production by the guard above, and it
    // never fakes data access: queries still fail normally, only /health and
    // /ready stop reporting degraded.
    if (!isProduction && fallbackSqlite) {
      if (!fallbackWarned) {
        fallbackWarned = true;
        logger.warn(
          {
            flag: 'FALLBACK_SQLITE',
            err: err instanceof Error ? err.message : String(err),
          },
          'Primary database unreachable — DEV-ONLY FALLBACK_SQLITE health bypass active. /health and /ready will report healthy without a database; do not enable this in production.'
        );
      }
      return true;
    }
    return false;
  }
}