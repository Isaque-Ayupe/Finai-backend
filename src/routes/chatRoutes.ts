import { Router, Request, Response } from 'express';
import { extractUserId } from '../config/db';
import {
  getChatHistory,
  processUserChatMessage,
  listUserSessions,
  createUserSession,
  deleteUserSession,
} from '../services/chatbotService';

const router = Router();

router.get('/sessions', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const sessions = await listUserSessions(userId);
    return res.json({ success: true, sessions });
  } catch (err: any) {
    console.error('GET /api/chat/sessions error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar conversas do Gerente IA.' });
  }
});

router.post('/sessions', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const title = req.body?.title ? String(req.body.title).trim() : undefined;
    const session = await createUserSession(userId, title);
    return res.json({ success: true, session });
  } catch (err: any) {
    console.error('POST /api/chat/sessions error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao criar nova conversa.' });
  }
});

router.delete('/sessions/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const sessionId = Number(req.params.id);
    if (!sessionId || isNaN(sessionId)) {
      return res.status(400).json({ success: false, message: 'ID de sessão inválido.' });
    }
    await deleteUserSession(userId, sessionId);
    return res.json({ success: true, message: 'Conversa excluída com sucesso.' });
  } catch (err: any) {
    console.error('DELETE /api/chat/sessions/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao excluir conversa.' });
  }
});

router.get('/messages', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const rawSessionId = req.query.sessionId;
    const sessionId = rawSessionId && !isNaN(Number(rawSessionId)) ? Number(rawSessionId) : undefined;
    const messages = await getChatHistory(userId, sessionId);
    return res.json({ success: true, messages });
  } catch (err: any) {
    console.error('GET /api/chat/messages error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao carregar histórico do Gerente IA.' });
  }
});

router.post('/message', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const message = String(req.body?.message ?? req.body?.content ?? '').trim();
    const rawSessionId = req.body?.sessionId;
    const sessionId = rawSessionId && !isNaN(Number(rawSessionId)) ? Number(rawSessionId) : undefined;
    const isAudio = Boolean(req.body?.isAudio);
    const audioDurationSeconds = req.body?.audioDurationSeconds ? Number(req.body.audioDurationSeconds) : undefined;

    if (!message) {
      return res.status(400).json({ success: false, message: 'Mensagem não pode ser vazia.' });
    }

    const result = await processUserChatMessage(userId, message, { isAudio, audioDurationSeconds, sessionId });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('POST /api/chat/message error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao processar mensagem no Gerente IA.' });
  }
});

export default router;
