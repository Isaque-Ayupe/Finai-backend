import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { query } from './config/db';
import authRoutes from './routes/authRoutes';
import userRoutes from './routes/userRoutes';
import financialRoutes from './routes/financialRoutes';
import chatRoutes from './routes/chatRoutes';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3001);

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
        name: dbRes.rows[0]?.database || 'FINai',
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

app.use('/api/auth', authRoutes);
app.use('/api/user', userRoutes);
app.use('/api', financialRoutes);
app.use('/api/chat', chatRoutes);

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Unhandled Express error:', err);
  res.status(500).json({ success: false, message: 'Erro interno do servidor.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`FinAI Backend running on http://0.0.0.0:${PORT}`);
});
