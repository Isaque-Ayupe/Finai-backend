import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { query } from '../config/db';

export interface AuthenticatedRequest extends Request {
  userId?: number;
  sessionToken?: string;
}

export function generateSessionToken(): string {
  return `finai_${crypto.randomBytes(32).toString('hex')}`;
}

export function hashSessionToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({
        success: false,
        message: 'Não autenticado. Token Bearer ausente.',
      });
    }

    const tokenHash = hashSessionToken(token);
    const sessionRes = await query<{ id_usuario: number }>(
      `SELECT s.id_usuario
       FROM sessao_login s
       JOIN usuario u ON u.id_usuario = s.id_usuario
       WHERE s.refresh_token_hash = $1
         AND s.revogada_em IS NULL
         AND s.expira_em > now()
         AND u.ativo = true
         AND u.excluido_em IS NULL
       LIMIT 1`,
      [tokenHash]
    );

    if (sessionRes.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Sessão inválida ou expirada. Faça login novamente.',
      });
    }

    req.userId = Number(sessionRes.rows[0].id_usuario);
    req.sessionToken = token;
    return next();
  } catch (err) {
    console.error('Auth middleware error:', err);
    return res.status(401).json({
      success: false,
      message: 'Falha na validação da sessão.',
    });
  }
}
