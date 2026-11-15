import { Router, Request, Response } from 'express';
import { extractUserId } from '../config/db';
import { getChatHistory, processUserChatMessage } from '../services/chatbotService';

const router = Router();

router.get('/messages', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const messages = await getChatHistory(userId);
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
    const isAudio = Boolean(req.body?.isAudio);
    const audioDurationSeconds = req.body?.audioDurationSeconds ? Number(req.body.audioDurationSeconds) : undefined;

    if (!message) {
      return res.status(400).json({ success: false, message: 'Mensagem não pode ser vazia.' });
    }

    const result = await processUserChatMessage(userId, message, { isAudio, audioDurationSeconds });
    return res.json({ success: true, ...result });
  } catch (err: any) {
    console.error('POST /api/chat/message error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao processar mensagem no Gerente IA.' });
  }
});

export default router;
