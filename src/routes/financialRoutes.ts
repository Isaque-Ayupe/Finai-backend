import { Router, Request, Response } from 'express';
import { extractUserId, query } from '../config/db';
import { toContaEntity, toMetaEntity, toNotificacaoEntity } from '../adapters/legacyMapper';
import {
  createContaRecord,
  createMetaRecord,
  createTransactionRecord,
  deleteContaRecord,
  deleteMetaRecord,
  deleteTransactionRecord,
  getFinancialMetrics,
  listCategorias,
  listContas,
  listEnrichedTransactions,
  listMetas,
  listNotificacoes,
  listOrcamentosWithSpent,
} from '../services/financialService';

const router = Router();

const VALID_CONTA_TIPOS = new Set(['corrente', 'poupanca', 'cartao_credito', 'carteira', 'investimento']);

function sanitizeDayOfMonth(val: any): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (Number.isInteger(num) && num >= 1 && num <= 31) return num;
  return null;
}

router.get('/contas', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const contas = await listContas(userId);
    return res.json({ success: true, contas });
  } catch (err: any) {
    console.error('GET /api/contas error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar contas.' });
  }
});

router.post('/contas', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};
    const nome = String(body.NOME ?? body.nome ?? '').trim();
    if (!nome) {
      return res.status(400).json({ success: false, message: 'Nome da conta é obrigatório.' });
    }

    const conta = await createContaRecord(userId, {
      nome,
      tipo: body.TIPO_CONTA ?? body.tipo ?? 'corrente',
      instituicao: body.INSTITUICAO ?? body.instituicao ?? 'FinAI',
      saldoInicial: Number(body.SALDO_INICIAL ?? body.saldo_inicial ?? 0),
      moeda: body.MOEDA ?? body.moeda ?? 'BRL',
      limiteCredito:
        body.LIMITE_CREDITO !== undefined && body.LIMITE_CREDITO !== null && body.LIMITE_CREDITO !== ''
          ? Number(body.LIMITE_CREDITO)
          : null,
      diaFechamento: body.DIA_FECHAMENTO_FATURA ?? body.dia_fechamento_fatura,
      diaVencimento: body.DIA_VENCIMENTO_FATURA ?? body.dia_vencimento_fatura,
      cor: body.COR ?? body.cor ?? '#03bb85',
      ator: 'usuario',
    });

    return res.status(201).json({ success: true, conta });
  } catch (err: any) {
    console.error('POST /api/contas error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao criar conta financeira.' });
  }
});

router.put('/contas/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idConta = Number(req.params.id);
    if (!Number.isInteger(idConta) || idConta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da conta inválido.' });
    }

    const body = req.body || {};
    const nome = body.NOME ?? body.nome ?? null;
    const rawTipo = body.TIPO_CONTA ?? body.tipo;
    const tipo = rawTipo && VALID_CONTA_TIPOS.has(String(rawTipo)) ? String(rawTipo) : null;
    const instituicao = body.INSTITUICAO ?? body.instituicao ?? null;
    const saldoInicial =
      body.SALDO_INICIAL !== undefined && body.SALDO_INICIAL !== null ? Number(body.SALDO_INICIAL) : null;
    const limiteCredito =
      body.LIMITE_CREDITO !== undefined && body.LIMITE_CREDITO !== null ? Number(body.LIMITE_CREDITO) : null;
    const diaFechamento = sanitizeDayOfMonth(body.DIA_FECHAMENTO_FATURA ?? body.dia_fechamento_fatura);
    const diaVencimento = sanitizeDayOfMonth(body.DIA_VENCIMENTO_FATURA ?? body.dia_vencimento_fatura);
    const rawCor = body.COR ?? body.cor;
    const cor = rawCor && /^#[0-9A-Fa-f]{6}$/.test(String(rawCor).trim()) ? String(rawCor).trim() : null;
    const ativa = body.ATIVA !== undefined ? Boolean(body.ATIVA) : null;

    const upd = await query(
      `UPDATE conta
       SET nome = COALESCE($3, nome),
           tipo = COALESCE($4::tipo_conta, tipo),
           instituicao = COALESCE($5, instituicao),
           saldo_inicial = COALESCE($6, saldo_inicial),
           limite_credito = COALESCE($7, limite_credito),
           dia_fechamento_fatura = COALESCE($8, dia_fechamento_fatura),
           dia_vencimento_fatura = COALESCE($9, dia_vencimento_fatura),
           cor = COALESCE($10, cor),
           ativa = COALESCE($11, ativa),
           atualizado_em = now()
       WHERE id_conta = $1 AND id_usuario = $2 AND excluido_em IS NULL
       RETURNING *`,
      [
        idConta,
        userId,
        nome !== null ? String(nome).trim().slice(0, 100) : null,
        tipo,
        instituicao !== null ? String(instituicao).slice(0, 100) : null,
        saldoInicial !== null && Number.isFinite(saldoInicial) ? saldoInicial : null,
        limiteCredito !== null && Number.isFinite(limiteCredito) && limiteCredito >= 0 ? limiteCredito : null,
        diaFechamento,
        diaVencimento,
        cor,
        ativa,
      ]
    );

    if (upd.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Conta não encontrada.' });
    }

    return res.json({ success: true, conta: toContaEntity(upd.rows[0]) });
  } catch (err: any) {
    console.error('PUT /api/contas/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar conta financeira.' });
  }
});

router.delete('/contas/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idConta = Number(req.params.id);
    if (!Number.isInteger(idConta) || idConta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da conta inválido.' });
    }

    const conta = await deleteContaRecord(userId, idConta, 'usuario');
    if (!conta) {
      return res.status(404).json({ success: false, message: 'Conta não encontrada.' });
    }

    return res.json({ success: true, idConta, conta });
  } catch (err: any) {
    console.error('DELETE /api/contas/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao excluir conta financeira.' });
  }
});

router.get('/categorias', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const categorias = await listCategorias(userId);
    return res.json({ success: true, categorias });
  } catch (err: any) {
    console.error('GET /api/categorias error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar categorias.' });
  }
});

router.get('/transacoes', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const tipo = req.query.tipo ? String(req.query.tipo) : undefined;
    const idCategoria = req.query.idCategoria ? Number(req.query.idCategoria) : undefined;
    const idConta = req.query.idConta ? Number(req.query.idConta) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;

    const transacoes = await listEnrichedTransactions(userId, { tipo, idCategoria, idConta, limit });
    return res.json({ success: true, transacoes });
  } catch (err: any) {
    console.error('GET /api/transacoes error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar transações.' });
  }
});

router.post('/transacoes', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};

    const rawTipo = String(body.tipo ?? body.type ?? 'S').trim();
    const tipo =
      rawTipo === 'E' || rawTipo === 'receita'
        ? 'receita'
        : rawTipo === 'transferencia'
        ? 'transferencia'
        : 'despesa';

    const valor = Number(body.Valor ?? body.valor ?? body.amount ?? 0);
    if (!Number.isFinite(valor) || valor <= 0) {
      return res.status(400).json({ success: false, message: 'O valor da transação deve ser maior que zero.' });
    }

    const rawConta = body.ID_CONTA ?? body.id_conta ?? body.accountId;
    const rawCat = body.ID_CATEGORIA ?? body.id_categoria ?? body.categoryId;
    const dataTransacao = body.DATA_TRANSACAO ?? body.data_competencia ?? body.date;
    const descricao = body.DESCRICAO ?? body.descricao ?? body.description ?? 'Lançamento FinAI';
    const formaPagamento = body.FORMA_PAGAMENTO ?? body.forma_pagamento ?? 'pix';
    const status = body.STATUS ?? body.status ?? 'confirmada';
    const origem = body.origem === 'agente_ia' ? 'agente_ia' : 'manual';

    const transacao = await createTransactionRecord({
      idUsuario: userId,
      idConta: rawConta ? Number(rawConta) : undefined,
      idCategoria: rawCat ? Number(rawCat) : undefined,
      tipo,
      valor,
      dataTransacao: dataTransacao ? String(dataTransacao) : undefined,
      descricao: String(descricao),
      formaPagamento: String(formaPagamento),
      status,
      origem,
    });

    return res.status(201).json({ success: true, transacao });
  } catch (err: any) {
    console.error('POST /api/transacoes error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao criar transação.' });
  }
});

router.delete('/transacoes/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idTransacao = Number(req.params.id);
    if (!Number.isInteger(idTransacao) || idTransacao <= 0) {
      return res.status(400).json({ success: false, message: 'ID da transação inválido.' });
    }

    const deleted = await deleteTransactionRecord(userId, idTransacao, 'usuario');
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Transação não encontrada.' });
    }

    return res.json({ success: true, idTransacao, transacao: deleted });
  } catch (err: any) {
    console.error('DELETE /api/transacoes/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao excluir transação.' });
  }
});

router.get('/metrics', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const metrics = await getFinancialMetrics(userId);
    return res.json({ success: true, ...metrics });
  } catch (err: any) {
    console.error('GET /api/metrics error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao calcular métricas financeiras.' });
  }
});

router.get('/metas', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const metas = await listMetas(userId);
    return res.json({ success: true, metas });
  } catch (err: any) {
    console.error('GET /api/metas error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar metas.' });
  }
});

router.post('/metas', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};
    const titulo = String(body.TITULO ?? body.titulo ?? '').trim();
    const valorAlvo = Number(body.VALOR_ALVO ?? body.valor_alvo ?? 0);

    if (!titulo || !Number.isFinite(valorAlvo) || valorAlvo <= 0) {
      return res.status(400).json({ success: false, message: 'Título e valor alvo positivo são obrigatórios.' });
    }

    const meta = await createMetaRecord(userId, {
      titulo,
      descricao: body.DESCRICAO ?? body.descricao ?? null,
      valorAlvo,
      valorAtual: Number(body.VALOR_ATUAL ?? body.valor_atual ?? 0),
      dataInicio: body.DATA_INICIO,
      dataAlvo: body.DATA_ALVO,
      idCategoria: body.ID_CATEGORIA ? Number(body.ID_CATEGORIA) : 7,
      status: body.STATUS ?? 'A',
      ator: 'usuario',
    });

    return res.status(201).json({ success: true, meta });
  } catch (err: any) {
    console.error('POST /api/metas error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao criar meta.' });
  }
});

router.put('/metas/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idMeta = Number(req.params.id);
    if (!Number.isInteger(idMeta) || idMeta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da meta inválido.' });
    }

    const body = req.body || {};
    const titulo = body.TITULO ?? body.titulo ?? null;
    const descricao = body.DESCRICAO ?? body.descricao ?? null;
    const valorAlvo = body.VALOR_ALVO !== undefined ? Number(body.VALOR_ALVO) : null;
    const valorAtual = body.VALOR_ATUAL !== undefined ? Number(body.VALOR_ATUAL) : null;
    const rawStatus = body.STATUS;
    const status =
      rawStatus === 'C' || rawStatus === 'concluida'
        ? 'concluida'
        : rawStatus === 'X' || rawStatus === 'abandonada'
        ? 'abandonada'
        : rawStatus === 'A' || rawStatus === 'ativa'
        ? 'ativa'
        : null;

    const upd = await query(
      `UPDATE meta
       SET titulo = COALESCE($3, titulo),
           descricao = COALESCE($4, descricao),
           valor_alvo = COALESCE($5, valor_alvo),
           valor_atual = COALESCE($6, valor_atual),
           status = COALESCE($7::status_meta, status),
           atualizado_em = now()
       WHERE id_meta = $1 AND id_usuario = $2
       RETURNING *`,
      [
        idMeta,
        userId,
        titulo !== null ? String(titulo).slice(0, 150) : null,
        descricao !== null ? String(descricao).slice(0, 500) : null,
        valorAlvo !== null && Number.isFinite(valorAlvo) && valorAlvo > 0 ? valorAlvo : null,
        valorAtual !== null && Number.isFinite(valorAtual) && valorAtual >= 0 ? valorAtual : null,
        status,
      ]
    );

    if (upd.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Meta não encontrada.' });
    }

    return res.json({ success: true, meta: toMetaEntity(upd.rows[0]) });
  } catch (err: any) {
    console.error('PUT /api/metas/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar meta.' });
  }
});

router.delete('/metas/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idMeta = Number(req.params.id);
    if (!Number.isInteger(idMeta) || idMeta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da meta inválido.' });
    }

    const deleted = await deleteMetaRecord(userId, { idMeta, ator: 'usuario' });
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Meta não encontrada.' });
    }

    return res.json({ success: true, idMeta });
  } catch (err: any) {
    console.error('DELETE /api/metas/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao remover meta.' });
  }
});

router.get('/orcamentos', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const orcamentos = await listOrcamentosWithSpent(userId);
    return res.json({ success: true, orcamentos });
  } catch (err: any) {
    console.error('GET /api/orcamentos error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar orçamentos.' });
  }
});

router.get('/notificacoes', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const notificacoes = await listNotificacoes(userId);
    return res.json({ success: true, notificacoes });
  } catch (err: any) {
    console.error('GET /api/notificacoes error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar notificações.' });
  }
});

router.patch('/notificacoes/:id/read', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idNotif = Number(req.params.id);
    if (!Number.isInteger(idNotif) || idNotif <= 0) {
      return res.status(400).json({ success: false, message: 'ID da notificação inválido.' });
    }

    const upd = await query(
      `UPDATE notificacao
       SET lida_em = COALESCE(lida_em, now())
       WHERE id_notificacao = $1 AND id_usuario = $2
       RETURNING *`,
      [idNotif, userId]
    );

    if (upd.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Notificação não encontrada.' });
    }

    return res.json({ success: true, notificacao: toNotificacaoEntity(upd.rows[0]) });
  } catch (err: any) {
    console.error('PATCH /api/notificacoes/:id/read error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao marcar notificação como lida.' });
  }
});

export default router;
