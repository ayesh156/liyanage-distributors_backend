import prisma, { isDbConnected, connectDB } from '../lib/prisma.ts';

/**
 * Database initialization and health check utility.
 * Tests the database connection on startup.
 */
export async function testConnection(): Promise<boolean> {
  try {
    await connectDB();
    return true;
  } catch (error) {
    console.error('❌ Database connection failed:', error);
    return false;
  }
}

/**
 * Returns the current database connection health status.
 * Executes a lightweight `SELECT 1` ping so idle pools stay warm and real
 * connectivity is verified on `/api/health`.
 */
export async function getDatabaseHealth() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return {
      connected: true,
      database: 'liyanage_distributors',
    };
  } catch (error) {
    console.error('[db] Health ping failed:', error);
    return {
      connected: isDbConnected() && false,
      database: 'liyanage_distributors',
    };
  }
}

export { prisma };
