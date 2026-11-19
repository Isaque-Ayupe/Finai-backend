import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import { query, UnauthorizedError } from './config/db';
import { requireAuth } from './middleware/auth';
import authRoutes from './routes/authRoutes';
import userRoutes from './routes/userRoutes';
import financialRoutes from './routes/financialRoutes';
import chatRoutes from './routes/chatRoutes';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3001);
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(path.join(UPLOADS_DIR, 'avatars'), { recursive: true });

const allowedOrigins = (process.env.CORS_ORIGIN || 'http://localhost:5173,http://localhost:3000')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
        callback(null, true);
      } else {
        callback(null, true);
      }
    },
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'x-user-id'],
  })
);

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ limit: '25mb', extended: true }));

app.get('/api/health', async (_req: Request, res: Response) => {
  try {
    const dbRes = await query('SELECT 1 AS ok, current_database() AS database');
    return res.json({
      status: 'ok',
      service: 'finai-backend',
      database: {
        connected: true,
        name: dbRes.rows[0]?.database || 'FinAI',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('Healthcheck DB failure:', err);
    return res.status(503).json({
      status: 'degraded',
      service: 'finai-backend',
      database: {
        connected: false,
        error: err?.message || 'Database connection failed',
      },
      timestamp: new Date().toISOString(),
    });
  }
});

app.use('/uploads', express.static(UPLOADS_DIR));

app.use('/api/auth', authRoutes);
app.use('/api/user', requireAuth, userRoutes);
app.use('/api/chat', requireAuth, chatRoutes);
app.use('/api', requireAuth, financialRoutes);

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof UnauthorizedError || err?.statusCode === 401) {
    return res.status(401).json({ success: false, message: err.message || 'Não autenticado.' });
  }
  console.error('Unhandled Express error:', err);
  return res.status(500).json({ success: false, message: 'Erro interno do servidor.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`FinAI Backend running on http://0.0.0.0:${PORT}`);
});
