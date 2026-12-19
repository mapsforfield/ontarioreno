import { PrismaNeon } from '@prisma/adapter-neon';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { resolveDatabaseUrl } from './db-url.js';
import { isDbWrite, noteDbWrite } from './db-idle.js';

const globalForPrisma = global as unknown as { prisma: PrismaClient };

function createPrismaClient() {
  // Preview resolves ONLY from PREVIEW_DATABASE_*. The public flow writes real
  // Appointment rows, so a Preview deployment must never reach production.
  const connectionString = resolveDatabaseUrl();
  // PrismaNeon takes a PoolConfig object directly (not a Pool instance)
  const adapter = new PrismaNeon({ connectionString });
  const client = new PrismaClient({ adapter } as never);
  // Every write moves the "something changed" marker, so the widget and the
  // delivery ping know when a saved answer is out of date. See lib/db-idle.ts.
  return client.$extends({
    query: {
      async $allOperations({ operation, args, query }) {
        const result = await query(args);
        if (isDbWrite(operation, result)) await noteDbWrite();
        return result;
      },
    },
  }) as unknown as PrismaClient;
}

// Singleton pattern for serverless — reuse across warm invocations
export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
