import { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

const connectionString =
  process.env.DATABASE_URL ||
  `postgresql://${process.env.DB_USER || 'postgres'}:${encodeURIComponent(
    process.env.DB_PASSWORD || 'Fin@ai#26'
  )}@${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || '5432'}/${
    process.env.DB_NAME || 'FinAI'
  }`;

export const pool = new Pool({
  connectionString,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

export const CPF_ENCRYPTION_KEY = process.env.CPF_ENCRYPTION_KEY || 'finai_dev_lgpd_key_2026';
export const CPF_HMAC_KEY = process.env.CPF_HMAC_KEY || 'finai#20@26';

export async function query<T extends QueryResultRow = any>(
  text: string,
  params?: any[]
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export class UnauthorizedError extends Error {
  statusCode = 401;
  constructor(message = 'Não autenticado. Faça login para continuar.') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export function extractUserId(req: { userId?: number; headers?: Record<string, any> }): number {
  const parsed = Number(req.userId);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new UnauthorizedError();
  }
  return parsed;
}
