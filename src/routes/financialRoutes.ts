import { Router, Request, Response } from 'express';
import { extractUserId, query } from '../config/db';
import { toContaEntity, toMetaEntity, toNotificacaoEntity } from '../adapters/legacyMapper';
import {
  aportarMetaRecord,
  createContaRecord,
  createMetaRecord,
  createParcelamentoRecord,
  createRecorrenciaRecord,
  createTransactionRecord,
  deleteContaRecord,
  deleteMetaRecord,
  deleteParcelamentoRecord,
  deleteTransactionRecord,
  getFinancialMetrics,
  listCategorias,
  listContas,
  listEnrichedTransactions,
  listMetas,
  listNotificacoes,
  listOrcamentosWithSpent,
  listParcelamentos,
  listRecorrencias,
  pagarParcelaRecord,
  toggleRecorrenciaRecord,
  updateContaRecord,
  updateParcelamentoRecord,
  updateRecorrenciaRecord,
  updateTransactionStatusRecord,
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

    const temCartaoCredito =
      body.temCartaoCredito !== undefined
        ? Boolean(body.temCartaoCredito)
        : body.tem_cartao_credito !== undefined
        ? Boolean(body.tem_cartao_credito)
        : body.TEM_CARTAO_CREDITO !== undefined
        ? Boolean(body.TEM_CARTAO_CREDITO)
        : false;
    const temCartaoDebito =
      body.temCartaoDebito !== undefined
        ? Boolean(body.temCartaoDebito)
        : body.tem_cartao_debito !== undefined
        ? Boolean(body.tem_cartao_debito)
        : body.TEM_CARTAO_DEBITO !== undefined
        ? Boolean(body.TEM_CARTAO_DEBITO)
        : true;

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
      temCartaoCredito,
      temCartaoDebito,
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
    const temCartaoCredito =
      body.temCartaoCredito !== undefined
        ? Boolean(body.temCartaoCredito)
        : body.tem_cartao_credito !== undefined
        ? Boolean(body.tem_cartao_credito)
        : body.TEM_CARTAO_CREDITO !== undefined
        ? Boolean(body.TEM_CARTAO_CREDITO)
        : null;
    const temCartaoDebito =
      body.temCartaoDebito !== undefined
        ? Boolean(body.temCartaoDebito)
        : body.tem_cartao_debito !== undefined
        ? Boolean(body.tem_cartao_debito)
        : body.TEM_CARTAO_DEBITO !== undefined
        ? Boolean(body.TEM_CARTAO_DEBITO)
        : null;

    const conta = await updateContaRecord(userId, idConta, {
      nome: body.NOME ?? body.nome,
      tipo: body.TIPO_CONTA ?? body.tipo,
      instituicao: body.INSTITUICAO ?? body.instituicao,
      saldoInicial: body.SALDO_INICIAL ?? body.saldo_inicial,
      limiteCredito: body.LIMITE_CREDITO ?? body.limite_credito,
      diaFechamento: body.DIA_FECHAMENTO_FATURA ?? body.dia_fechamento_fatura,
      diaVencimento: body.DIA_VENCIMENTO_FATURA ?? body.dia_vencimento_fatura,
      cor: body.COR ?? body.cor,
      ativa: body.ATIVA !== undefined ? Boolean(body.ATIVA) : null,
      temCartaoCredito,
      temCartaoDebito,
      ator: 'usuario',
    });

    if (!conta) {
      return res.status(404).json({ success: false, message: 'Conta não encontrada.' });
    }

    return res.json({ success: true, conta });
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
    const startDate = req.query.startDate ? String(req.query.startDate) : undefined;
    const endDate = req.query.endDate ? String(req.query.endDate) : undefined;

    const transacoes = await listEnrichedTransactions(userId, { tipo, idCategoria, idConta, limit, startDate, endDate });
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

    const rawRec = body.recorrencia ?? body.RECORRENCIA;
    let recorrencia = undefined;
    if (rawRec && typeof rawRec === 'object') {
      const rawFreq = String(rawRec.frequencia ?? rawRec.FREQUENCIA ?? 'mensal').toLowerCase();
      const frequencia = ['diaria', 'semanal', 'mensal', 'anual'].includes(rawFreq)
        ? (rawFreq as 'diaria' | 'semanal' | 'mensal' | 'anual')
        : 'mensal';
      recorrencia = {
        frequencia,
        intervalo: rawRec.intervalo !== undefined ? Number(rawRec.intervalo) : undefined,
        diaReferencia:
          rawRec.diaReferencia ?? rawRec.dia_referencia ?? rawRec.DIA_REFERENCIA
            ? Number(rawRec.diaReferencia ?? rawRec.dia_referencia ?? rawRec.DIA_REFERENCIA)
            : undefined,
        dataInicio:
          rawRec.dataInicio ?? rawRec.data_inicio ?? rawRec.DATA_INICIO
            ? String(rawRec.dataInicio ?? rawRec.data_inicio ?? rawRec.DATA_INICIO)
            : undefined,
        dataFim:
          rawRec.dataFim ?? rawRec.data_fim ?? rawRec.DATA_FIM
            ? String(rawRec.dataFim ?? rawRec.data_fim ?? rawRec.DATA_FIM)
            : undefined,
      };
    }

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
      recorrencia,
    });

    return res.status(201).json({ success: true, transacao });
  } catch (err: any) {
    console.error('POST /api/transacoes error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao criar transação.' });
  }
});

router.get('/recorrencias', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const recorrencias = await listRecorrencias(userId);
    return res.json({ success: true, recorrencias });
  } catch (err: any) {
    console.error('GET /api/recorrencias error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar recorrências.' });
  }
});

router.post('/recorrencias', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};
    const valor = Number(body.valor ?? body.VALOR ?? body.amount ?? 0);
    if (!Number.isFinite(valor) || valor <= 0) {
      return res.status(400).json({ success: false, message: 'O valor da recorrência deve ser maior que zero.' });
    }

    const rawFreq = String(body.frequencia ?? body.FREQUENCIA ?? 'mensal').toLowerCase();
    const frequencia = ['diaria', 'semanal', 'mensal', 'anual'].includes(rawFreq)
      ? (rawFreq as 'diaria' | 'semanal' | 'mensal' | 'anual')
      : 'mensal';

    const rawTipo = String(body.tipo ?? body.TIPO ?? 'despesa').toLowerCase();
    const tipo =
      rawTipo === 'receita' || rawTipo === 'e'
        ? 'receita'
        : rawTipo === 'transferencia'
        ? 'transferencia'
        : 'despesa';

    const recorrencia = await createRecorrenciaRecord({
      idUsuario: userId,
      idConta:
        body.id_conta ?? body.ID_CONTA ?? body.idConta
          ? Number(body.id_conta ?? body.ID_CONTA ?? body.idConta)
          : undefined,
      idCategoria:
        body.id_categoria ?? body.ID_CATEGORIA ?? body.idCategoria
          ? Number(body.id_categoria ?? body.ID_CATEGORIA ?? body.idCategoria)
          : undefined,
      tipo,
      descricao: body.descricao ?? body.DESCRICAO ?? body.description,
      valor,
      frequencia,
      intervalo: body.intervalo ?? body.INTERVALO ? Number(body.intervalo ?? body.INTERVALO) : 1,
      diaReferencia:
        body.dia_referencia ?? body.DIA_REFERENCIA ?? body.diaReferencia
          ? Number(body.dia_referencia ?? body.DIA_REFERENCIA ?? body.diaReferencia)
          : undefined,
      dataInicio:
        body.data_inicio ?? body.DATA_INICIO ?? body.dataInicio
          ? String(body.data_inicio ?? body.DATA_INICIO ?? body.dataInicio)
          : undefined,
      dataFim:
        body.data_fim ?? body.DATA_FIM ?? body.dataFim
          ? String(body.data_fim ?? body.DATA_FIM ?? body.dataFim)
          : undefined,
    });

    return res.status(201).json({ success: true, recorrencia });
  } catch (err: any) {
    console.error('POST /api/recorrencias error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao criar recorrência.' });
  }
});

router.put('/recorrencias/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idRecorrencia = Number(req.params.id);
    if (!Number.isInteger(idRecorrencia) || idRecorrencia <= 0) {
      return res.status(400).json({ success: false, message: 'ID da recorrência inválido.' });
    }

    const body = req.body || {};
    const rawValor = body.valor ?? body.VALOR ?? body.amount;
    const valor = rawValor !== undefined ? Number(rawValor) : undefined;
    if (valor !== undefined && (!Number.isFinite(valor) || valor <= 0)) {
      return res.status(400).json({ success: false, message: 'O valor da recorrência deve ser maior que zero.' });
    }

    let frequencia: 'diaria' | 'semanal' | 'mensal' | 'anual' | undefined;
    const rawFreq = body.frequencia ?? body.FREQUENCIA;
    if (rawFreq !== undefined) {
      const f = String(rawFreq).toLowerCase();
      if (!['diaria', 'semanal', 'mensal', 'anual'].includes(f)) {
        return res.status(400).json({ success: false, message: 'Frequência inválida.' });
      }
      frequencia = f as 'diaria' | 'semanal' | 'mensal' | 'anual';
    }

    let tipo: 'receita' | 'despesa' | 'transferencia' | undefined;
    const rawTipo = body.tipo ?? body.TIPO;
    if (rawTipo !== undefined) {
      const t = String(rawTipo).toLowerCase();
      tipo = t === 'receita' || t === 'e' ? 'receita' : t === 'transferencia' ? 'transferencia' : 'despesa';
    }

    const rawDia = body.dia_referencia ?? body.DIA_REFERENCIA ?? body.diaReferencia ?? body.dia_vencimento ?? body.diaVencimento;
    const rawConta = body.id_conta ?? body.ID_CONTA ?? body.idConta;
    const rawCat = body.id_categoria ?? body.ID_CATEGORIA ?? body.idCategoria;
    const rawAtiva = body.ativa ?? body.ATIVA ?? body.ativo;

    const recorrencia = await updateRecorrenciaRecord(userId, idRecorrencia, {
      idConta: rawConta !== undefined ? Number(rawConta) : undefined,
      idCategoria: rawCat !== undefined ? (rawCat === null ? null : Number(rawCat)) : undefined,
      tipo,
      descricao: body.descricao ?? body.DESCRICAO ?? body.description,
      valor,
      frequencia,
      intervalo:
        body.intervalo !== undefined || body.INTERVALO !== undefined
          ? Number(body.intervalo ?? body.INTERVALO)
          : undefined,
      diaReferencia: rawDia !== undefined ? (rawDia === null ? null : Number(rawDia)) : undefined,
      dataInicio:
        body.data_inicio ?? body.DATA_INICIO ?? body.dataInicio
          ? String(body.data_inicio ?? body.DATA_INICIO ?? body.dataInicio)
          : undefined,
      dataFim:
        body.data_fim !== undefined || body.DATA_FIM !== undefined || body.dataFim !== undefined
          ? (body.data_fim ?? body.DATA_FIM ?? body.dataFim) === null
            ? null
            : String(body.data_fim ?? body.DATA_FIM ?? body.dataFim)
          : undefined,
      ativa: rawAtiva !== undefined ? Boolean(rawAtiva) : undefined,
    });

    if (!recorrencia) {
      return res.status(404).json({ success: false, message: 'Recorrência não encontrada.' });
    }

    return res.json({ success: true, recorrencia });
  } catch (err: any) {
    console.error('PUT /api/recorrencias/:id error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao atualizar recorrência.' });
  }
});

router.patch('/recorrencias/:id/toggle', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idRecorrencia = Number(req.params.id);
    if (!Number.isInteger(idRecorrencia) || idRecorrencia <= 0) {
      return res.status(400).json({ success: false, message: 'ID da recorrência inválido.' });
    }

    const rawAtivo = req.body?.ativo ?? req.body?.ativa ?? req.body?.ATIVA;
    const explicitAtiva = typeof rawAtivo === 'boolean' ? rawAtivo : undefined;

    const recorrencia = await toggleRecorrenciaRecord(userId, idRecorrencia, explicitAtiva);
    if (!recorrencia) {
      return res.status(404).json({ success: false, message: 'Recorrência não encontrada.' });
    }

    return res.json({ success: true, recorrencia });
  } catch (err: any) {
    console.error('PATCH /api/recorrencias/:id/toggle error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao alternar status da recorrência.' });
  }
});

router.delete('/recorrencias/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idRecorrencia = Number(req.params.id);
    if (!Number.isInteger(idRecorrencia) || idRecorrencia <= 0) {
      return res.status(400).json({ success: false, message: 'ID da recorrência inválido.' });
    }
    const del = await query(
      'DELETE FROM recorrencia WHERE id_recorrencia = $1 AND id_usuario = $2 RETURNING id_recorrencia',
      [idRecorrencia, userId]
    );
    if (del.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Recorrência não encontrada.' });
    }
    return res.json({ success: true, idRecorrencia });
  } catch (err: any) {
    console.error('DELETE /api/recorrencias/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao remover recorrência.' });
  }
});

async function handlePatchTransactionStatus(req: Request, res: Response) {
  try {
    const userId = extractUserId(req);
    const idTransacao = Number(req.params.id);
    if (!Number.isInteger(idTransacao) || idTransacao <= 0) {
      return res.status(400).json({ success: false, message: 'ID da transação inválido.' });
    }

    const rawStatus = req.body?.status ?? req.body?.STATUS;
    if (!rawStatus || typeof rawStatus !== 'string') {
      return res.status(400).json({ success: false, message: 'Status é obrigatório (pendente, confirmada ou cancelada).' });
    }

    const normalized = rawStatus.trim().toLowerCase();
    const valid = ['pendente', 'confirmada', 'cancelada', 'p', 'c', 'x'];
    if (!valid.includes(normalized)) {
      return res.status(400).json({ success: false, message: 'Status inválido. Use pendente, confirmada ou cancelada.' });
    }

    const transacao = await updateTransactionStatusRecord(userId, idTransacao, normalized, 'usuario');
    if (!transacao) {
      return res.status(404).json({ success: false, message: 'Transação não encontrada.' });
    }

    return res.json({ success: true, transacao });
  } catch (err: any) {
    console.error('PATCH /api/transacoes/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar status da transação.' });
  }
}

router.patch('/transacoes/:id', handlePatchTransactionStatus);
router.patch('/transacoes/:id/status', handlePatchTransactionStatus);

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
    const startDate = req.query.startDate ? String(req.query.startDate) : undefined;
    const endDate = req.query.endDate ? String(req.query.endDate) : undefined;
    const metrics = await getFinancialMetrics(userId, { startDate, endDate });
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
    const titulo = body.TITULO ?? body.titulo ?? body.title ?? null;
    const descricao = body.DESCRICAO ?? body.descricao ?? body.description ?? null;
    const rawValorAlvo = body.VALOR_ALVO ?? body.valor_alvo ?? body.targetValue ?? body.target_value;
    const valorAlvo = rawValorAlvo !== undefined && rawValorAlvo !== null ? Number(rawValorAlvo) : null;
    const rawValorAtual = body.VALOR_ATUAL ?? body.valor_atual ?? body.currentValue ?? body.current_value;
    const valorAtual = rawValorAtual !== undefined && rawValorAtual !== null ? Number(rawValorAtual) : null;

    const rawDataAlvo = body.DATA_ALVO ?? body.data_alvo ?? body.dataAlvo ?? body.targetDate ?? body.target_date;
    const dataAlvoProvided = rawDataAlvo !== undefined;
    const cleanDataAlvo =
      dataAlvoProvided && rawDataAlvo && /^\d{4}-\d{2}-\d{2}/.test(String(rawDataAlvo))
        ? String(rawDataAlvo).slice(0, 10)
        : null;

    const rawStatus = body.STATUS ?? body.status;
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
           data_alvo = CASE WHEN $7::boolean THEN $8::date ELSE data_alvo END,
           status = COALESCE($9::status_meta, status),
           atualizado_em = now()
       WHERE id_meta = $1 AND id_usuario = $2
       RETURNING *`,
      [
        idMeta,
        userId,
        titulo !== null ? String(titulo).trim().slice(0, 150) : null,
        descricao !== null ? String(descricao).trim().slice(0, 500) : null,
        valorAlvo !== null && Number.isFinite(valorAlvo) && valorAlvo > 0 ? valorAlvo : null,
        valorAtual !== null && Number.isFinite(valorAtual) && valorAtual >= 0 ? valorAtual : null,
        dataAlvoProvided,
        cleanDataAlvo,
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

router.post('/metas/:id/aporte', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idMeta = Number(req.params.id);
    if (!Number.isInteger(idMeta) || idMeta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da meta inválido.' });
    }

    const { idConta, valor, data } = req.body || {};
    const parsedIdConta = Number(idConta);
    const parsedValor = Number(valor);

    if (!Number.isInteger(parsedIdConta) || parsedIdConta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da conta é obrigatório e deve ser válido.' });
    }
    if (!Number.isFinite(parsedValor) || parsedValor <= 0) {
      return res.status(400).json({ success: false, message: 'Valor do aporte deve ser um número positivo.' });
    }

    const result = await aportarMetaRecord(userId, idMeta, {
      idConta: parsedIdConta,
      valor: parsedValor,
      data: data ? String(data) : undefined,
      ator: 'usuario',
    });

    return res.status(200).json(result);
  } catch (err: any) {
    console.error('POST /api/metas/:id/aporte error:', err);
    return res.status(400).json({ success: false, message: err.message || 'Erro ao realizar aporte na meta.' });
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

router.get('/parcelamentos', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const parcelamentos = await listParcelamentos(userId);
    return res.json({ success: true, parcelamentos });
  } catch (err: any) {
    console.error('GET /api/parcelamentos error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao listar parcelamentos.' });
  }
});

router.post('/parcelamentos', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};

    const descricao = body.descricao ?? body.DESCRICAO ?? body.description;
    const valorTotal = Number(body.valorTotal ?? body.valor_total ?? body.VALOR_TOTAL ?? body.amount ?? 0);
    const totalParcelas = Number(
      body.totalParcelas ?? body.total_parcelas ?? body.TOTAL_PARCELAS ?? body.installments ?? 0
    );
    const valorEntrada = Number(body.valorEntrada ?? body.valor_entrada ?? body.VALOR_ENTRADA ?? 0);
    const idConta = Number(body.idConta ?? body.id_conta ?? body.ID_CONTA ?? 0);
    const idCategoria =
      body.idCategoria ?? body.id_categoria ?? body.ID_CATEGORIA
        ? Number(body.idCategoria ?? body.id_categoria ?? body.ID_CATEGORIA)
        : undefined;
    const dataPrimeiraParcela = body.dataPrimeiraParcela ?? body.data_primeira_parcela ?? body.DATA_PRIMEIRA_PARCELA;

    if (!descricao || String(descricao).trim() === '') {
      return res.status(400).json({ success: false, message: 'Descrição do parcelamento é obrigatória.' });
    }
    if (!Number.isFinite(valorTotal) || valorTotal <= 0) {
      return res.status(400).json({ success: false, message: 'Valor total deve ser maior que zero.' });
    }
    if (!Number.isInteger(totalParcelas) || totalParcelas < 2) {
      return res.status(400).json({ success: false, message: 'Total de parcelas deve ser no mínimo 2.' });
    }
    if (!Number.isInteger(idConta) || idConta <= 0) {
      return res.status(400).json({ success: false, message: 'ID da conta é obrigatório e deve ser válido.' });
    }

    const result = await createParcelamentoRecord(userId, {
      descricao: String(descricao).trim(),
      valorTotal,
      totalParcelas,
      valorEntrada,
      idConta,
      idCategoria,
      dataPrimeiraParcela: dataPrimeiraParcela ? String(dataPrimeiraParcela) : undefined,
      ator: 'usuario',
    });

    return res.status(201).json(result);
  } catch (err: any) {
    console.error('POST /api/parcelamentos error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao criar parcelamento.' });
  }
});

router.put('/parcelamentos/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idParcelamento = Number(req.params.id);
    if (!Number.isInteger(idParcelamento) || idParcelamento <= 0) {
      return res.status(400).json({ success: false, message: 'ID do parcelamento inválido.' });
    }

    const body = req.body || {};
    const descricao = body.descricao ?? body.DESCRICAO;
    const valorEntrada =
      body.valorEntrada !== undefined || body.valor_entrada !== undefined || body.VALOR_ENTRADA !== undefined
        ? Number(body.valorEntrada ?? body.valor_entrada ?? body.VALOR_ENTRADA)
        : undefined;
    const valorParcela =
      body.valorParcela !== undefined || body.valor_parcela !== undefined || body.VALOR_PARCELA !== undefined
        ? Number(body.valorParcela ?? body.valor_parcela ?? body.VALOR_PARCELA)
        : undefined;
    const totalParcelas =
      body.totalParcelas !== undefined || body.total_parcelas !== undefined || body.TOTAL_PARCELAS !== undefined
        ? Number(body.totalParcelas ?? body.total_parcelas ?? body.TOTAL_PARCELAS)
        : undefined;

    const result = await updateParcelamentoRecord(userId, idParcelamento, {
      descricao: descricao !== undefined ? String(descricao).trim() : undefined,
      valorEntrada,
      valorParcela,
      totalParcelas,
      ator: 'usuario',
    });

    return res.json(result);
  } catch (err: any) {
    console.error('PUT /api/parcelamentos/:id error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao atualizar parcelamento.' });
  }
});

async function handlePagarParcela(req: Request, res: Response) {
  try {
    const userId = extractUserId(req);
    const idParcelamento = Number(req.params.id);
    if (!Number.isInteger(idParcelamento) || idParcelamento <= 0) {
      return res.status(400).json({ success: false, message: 'ID do parcelamento inválido.' });
    }
    const rawTxId = req.body?.idTransacao ?? req.body?.id_transacao;
    const idTransacao = rawTxId ? Number(rawTxId) : undefined;
    const result = await pagarParcelaRecord(userId, idParcelamento, idTransacao, 'usuario');
    return res.json(result);
  } catch (err: any) {
    console.error('POST /api/parcelamentos/:id/pagar error:', err);
    return res.status(400).json({ success: false, message: err?.message || 'Erro ao registrar pagamento da parcela.' });
  }
}

router.post('/parcelamentos/:id/pagar', handlePagarParcela);
router.patch('/parcelamentos/:id/pagar', handlePagarParcela);

router.delete('/parcelamentos/:id', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const idParcelamento = Number(req.params.id);
    if (!Number.isInteger(idParcelamento) || idParcelamento <= 0) {
      return res.status(400).json({ success: false, message: 'ID do parcelamento inválido.' });
    }

    const deleted = await deleteParcelamentoRecord(userId, idParcelamento, 'usuario');
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Parcelamento não encontrado.' });
    }

    return res.json({ success: true, idParcelamento });
  } catch (err: any) {
    console.error('DELETE /api/parcelamentos/:id error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao desativar parcelamento.' });
  }
});

export default router;
