import { PoolClient } from 'pg';
import { query, withTransaction } from '../config/db';
import {
  toCategoriaEntity,
  toContaEntity,
  toEnrichedTransaction,
  toIsoDate,
  toIsoDateTime,
  toMetaEntity,
  toNotificacaoEntity,
  toOrcamentoEntity,
  toParcelamentoEntity,
  toRecorrenciaEntity,
  toStatusV2,
} from '../adapters/legacyMapper';
import { getUserSnapshot } from './userService';

export interface CreateTransactionInput {
  idUsuario: number;
  idConta?: number | null;
  idCategoria?: number | null;
  tipo: 'receita' | 'despesa' | 'transferencia';
  valor: number;
  dataTransacao?: string;
  descricao?: string;
  formaPagamento?: string;
  status?: 'confirmada' | 'pendente' | 'cancelada';
  origem?: 'manual' | 'importacao' | 'open_finance' | 'agente_ia' | 'recorrencia';
  anexos?: Array<{ urlArquivo: string; tipoMime?: string }>;
  recorrencia?: {
    frequencia?: 'diaria' | 'semanal' | 'mensal' | 'anual';
    intervalo?: number;
    diaReferencia?: number;
    dataInicio?: string;
    dataFim?: string;
  };
}

const VALID_FORMAS = new Set([
  'pix',
  'dinheiro',
  'debito',
  'credito',
  'boleto',
  'transferencia_bancaria',
  'outro',
]);

export function normalizeFormaPagamento(raw?: string | null): string {
  const clean = String(raw || 'pix').trim().toLowerCase();
  if (VALID_FORMAS.has(clean)) return clean;
  if (clean.includes('cred')) return 'credito';
  if (clean.includes('deb')) return 'debito';
  if (clean.includes('din')) return 'dinheiro';
  if (clean.includes('bol')) return 'boleto';
  if (clean.includes('transf')) return 'transferencia_bancaria';
  return 'pix';
}

export function calculateNextOccurrence(
  startDateStr: string,
  frequencia: string,
  intervalo = 1,
  diaReferencia?: number
): string {
  const d = new Date(startDateStr + 'T12:00:00Z');
  const step = Math.max(1, intervalo || 1);
  if (frequencia === 'diaria') {
    d.setUTCDate(d.getUTCDate() + step);
  } else if (frequencia === 'semanal') {
    d.setUTCDate(d.getUTCDate() + step * 7);
  } else if (frequencia === 'mensal') {
    const currentMonth = d.getUTCMonth();
    d.setUTCMonth(currentMonth + step);
    if (diaReferencia && diaReferencia >= 1 && diaReferencia <= 31) {
      d.setUTCDate(diaReferencia);
    }
  } else if (frequencia === 'anual') {
    d.setUTCFullYear(d.getUTCFullYear() + step);
  }
  return d.toISOString().split('T')[0];
}

export async function listContas(idUsuario: number) {
  const res = await query(
    'SELECT * FROM conta WHERE id_usuario = $1 AND ativa = true AND excluido_em IS NULL ORDER BY id_conta ASC',
    [idUsuario]
  );
  return res.rows.map(toContaEntity);
}

export async function listCategorias(idUsuario: number) {
  const res = await query(
    'SELECT * FROM categoria WHERE (id_usuario IS NULL OR id_usuario = $1) AND ativa = true ORDER BY id_categoria ASC',
    [idUsuario]
  );
  return res.rows.map(toCategoriaEntity);
}

function getSaoPauloDateStr(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export async function listEnrichedTransactions(
  idUsuario: number,
  filters?: { tipo?: string; idCategoria?: number; idConta?: number; limit?: number; startDate?: string; endDate?: string }
) {
  const params: any[] = [idUsuario];
  let where = 't.id_usuario = $1 AND t.excluido_em IS NULL';

  if (filters?.tipo) {
    const mapped =
      filters.tipo === 'E' || filters.tipo === 'receita'
        ? 'receita'
        : filters.tipo === 'S' || filters.tipo === 'despesa'
        ? 'despesa'
        : null;
    if (mapped) {
      params.push(mapped);
      where += ` AND t.tipo = $${params.length}::tipo_transacao`;
    }
  }

  if (filters?.idCategoria) {
    params.push(filters.idCategoria);
    where += ` AND t.id_categoria = $${params.length}`;
  }

  if (filters?.idConta) {
    params.push(filters.idConta);
    where += ` AND t.id_conta = $${params.length}`;
  }

  if (filters?.startDate && /^\d{4}-\d{2}-\d{2}/.test(filters.startDate)) {
    params.push(filters.startDate.slice(0, 10));
    where += ` AND t.data_competencia >= $${params.length}::date`;
  }

  if (filters?.endDate && /^\d{4}-\d{2}-\d{2}/.test(filters.endDate)) {
    params.push(filters.endDate.slice(0, 10));
    where += ` AND t.data_competencia <= $${params.length}::date`;
  }

  const limitClause = filters?.limit && filters.limit > 0 ? `LIMIT ${Math.min(500, filters.limit)}` : '';

  const txRes = await query(
    `SELECT t.*,
            c.nome AS categoria_nome,
            c.cor AS categoria_cor,
            c.icone AS categoria_icone,
            ct.nome AS conta_nome,
            ct.tipo AS conta_tipo
     FROM transacao t
     LEFT JOIN categoria c ON c.id_categoria = t.id_categoria
     LEFT JOIN conta ct ON ct.id_conta = t.id_conta
     WHERE ${where}
     ORDER BY t.data_competencia DESC, t.id_transacao DESC
     ${limitClause}`,
    params
  );

  if (txRes.rows.length === 0) return [];

  const txIds = txRes.rows.map((r) => Number(r.id_transacao));
  const anexoRes = await query('SELECT * FROM anexo WHERE id_transacao = ANY($1::bigint[])', [txIds]);
  const anexosByTx = new Map<number, any[]>();
  for (const a of anexoRes.rows) {
    const id = Number(a.id_transacao);
    const list = anexosByTx.get(id) || [];
    list.push(a);
    anexosByTx.set(id, list);
  }

  return txRes.rows.map((row) => toEnrichedTransaction(row, anexosByTx.get(Number(row.id_transacao)) || []));
}

export async function createTransactionRecord(input: CreateTransactionInput) {
  if (!Number.isFinite(input.valor) || input.valor <= 0) {
    throw new Error('Valor da transação deve ser maior que zero.');
  }

  const dataComp =
    input.dataTransacao && /^\d{4}-\d{2}-\d{2}/.test(input.dataTransacao)
      ? input.dataTransacao.slice(0, 10)
      : new Date().toISOString().split('T')[0];

  const statusV2 = toStatusV2(input.status);
  const forma = normalizeFormaPagamento(input.formaPagamento);
  const origem = input.origem || 'manual';

  const insertedId = await withTransaction(async (client: PoolClient) => {
    let targetAccountId = input.idConta;
    if (!targetAccountId) {
      const accRes = await client.query(
        'SELECT id_conta FROM conta WHERE id_usuario = $1 AND ativa = true AND excluido_em IS NULL ORDER BY id_conta ASC LIMIT 1',
        [input.idUsuario]
      );
      if (accRes.rows.length === 0) {
        const createdAcc = await client.query(
          `INSERT INTO conta (id_usuario, nome, tipo, instituicao, saldo_inicial, moeda, cor, ativa)
           VALUES ($1, 'Conta Principal', 'corrente', 'FinAI Bank', 0, 'BRL', '#03bb85', true)
           RETURNING id_conta`,
          [input.idUsuario]
        );
        targetAccountId = Number(createdAcc.rows[0].id_conta);
      } else {
        targetAccountId = Number(accRes.rows[0].id_conta);
      }
    } else {
      const ownCheck = await client.query(
        'SELECT id_conta FROM conta WHERE id_conta = $1 AND id_usuario = $2 AND excluido_em IS NULL',
        [targetAccountId, input.idUsuario]
      );
      if (ownCheck.rows.length === 0) {
        throw new Error('Conta financeira não encontrada para este usuário.');
      }
    }

    let targetCategoryId = input.idCategoria;
    if (!targetCategoryId) {
      targetCategoryId = input.tipo === 'receita' ? 8 : 10;
    }

    let idRecorrencia: number | null = null;
    if (input.recorrencia) {
      const rec = input.recorrencia;
      const recFreq = rec.frequencia || 'mensal';
      const recIntervalo = Math.max(1, Number(rec.intervalo) || 1);
      const recDataInicio =
        rec.dataInicio && /^\d{4}-\d{2}-\d{2}/.test(rec.dataInicio) ? rec.dataInicio.slice(0, 10) : dataComp;
      const recDataFim = rec.dataFim && /^\d{4}-\d{2}-\d{2}/.test(rec.dataFim) ? rec.dataFim.slice(0, 10) : null;
      const parsedDay = rec.diaReferencia ? Number(rec.diaReferencia) : parseInt(recDataInicio.split('-')[2], 10);
      const recDiaRef = Number.isInteger(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : null;
      const nextOcc = calculateNextOccurrence(recDataInicio, recFreq, recIntervalo, recDiaRef || undefined);

      const recIns = await client.query(
        `INSERT INTO recorrencia (
           id_usuario, id_conta, id_categoria, tipo, descricao, valor, moeda,
           frequencia, intervalo, dia_referencia, data_inicio, data_fim, proxima_ocorrencia, ativa
         ) VALUES ($1, $2, $3, $4::tipo_transacao, $5, $6, 'BRL', $7::frequencia, $8, $9, $10, $11, $12, true)
         RETURNING id_recorrencia`,
        [
          input.idUsuario,
          targetAccountId,
          targetCategoryId,
          input.tipo,
          input.descricao ? String(input.descricao).trim().slice(0, 255) : 'Recorrência FinAI',
          input.valor,
          recFreq,
          recIntervalo,
          recDiaRef,
          recDataInicio,
          recDataFim,
          nextOcc,
        ]
      );
      idRecorrencia = Number(recIns.rows[0].id_recorrencia);
    }

    const txIns = await client.query(
      `INSERT INTO transacao (
         id_usuario, id_conta, id_categoria, id_recorrencia, tipo, valor, moeda, valor_conta,
         data_competencia, data_efetivacao, descricao, forma_pagamento, status, origem
       ) VALUES ($1, $2, $3, $4, $5::tipo_transacao, $6, 'BRL', $6, $7, $7, $8, $9::forma_pagamento, $10::status_transacao, $11::origem_transacao)
       RETURNING id_transacao`,
      [
        input.idUsuario,
        targetAccountId,
        targetCategoryId,
        idRecorrencia,
        input.tipo,
        input.valor,
        dataComp,
        input.descricao ? String(input.descricao).trim().slice(0, 300) : 'Lançamento FinAI',
        forma,
        statusV2,
        origem,
      ]
    );
    const idTransacao = Number(txIns.rows[0].id_transacao);

    if (statusV2 === 'confirmada') {
      const delta = input.tipo === 'receita' ? input.valor : input.tipo === 'despesa' ? -input.valor : 0;
      if (delta !== 0) {
        await client.query(
          `UPDATE conta SET saldo_inicial = saldo_inicial + $2, atualizado_em = now() WHERE id_conta = $1`,
          [targetAccountId, delta]
        );
      }
    }

    await client.query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
       VALUES ($1, $2::ator_auditoria, 'criar', 'transacao', $3, $4::jsonb)`,
      [
        input.idUsuario,
        origem === 'agente_ia' ? 'agente' : 'usuario',
        idTransacao,
        JSON.stringify({ tipo: input.tipo, valor: input.valor, descricao: input.descricao }),
      ]
    );

    return idTransacao;
  });

  const enrichedRes = await query(
    `SELECT t.*,
            c.nome AS categoria_nome,
            c.cor AS categoria_cor,
            c.icone AS categoria_icone,
            ct.nome AS conta_nome,
            ct.tipo AS conta_tipo
     FROM transacao t
     LEFT JOIN categoria c ON c.id_categoria = t.id_categoria
     LEFT JOIN conta ct ON ct.id_conta = t.id_conta
     WHERE t.id_transacao = $1`,
    [insertedId]
  );

  return toEnrichedTransaction(enrichedRes.rows[0], []);
}

export async function getFinancialMetrics(
  idUsuario: number,
  filters?: { startDate?: string; endDate?: string }
) {
  const [txs, contas] = await Promise.all([
    listEnrichedTransactions(idUsuario, {
      startDate: filters?.startDate,
      endDate: filters?.endDate,
    }),
    listContas(idUsuario),
  ]);

  let totalGanhos = 0;
  let totalGastos = 0;

  const pieMap = new Map<string, { name: string; value: number; color: string }>();
  const timeMap = new Map<string, { date: string; entradas: number; saidas: number }>();

  for (const t of txs) {
    if (t.STATUS === 'X') continue;

    if (t.tipo === 'E') {
      totalGanhos += t.Valor;
    } else {
      totalGastos += t.Valor;
      const existingPie = pieMap.get(t.categoriaNome) || {
        name: t.categoriaNome,
        value: 0,
        color: t.categoriaCor || '#94a3b8',
      };
      existingPie.value = Number((existingPie.value + t.Valor).toFixed(2));
      pieMap.set(t.categoriaNome, existingPie);
    }

    const day = t.DATA_TRANSACAO;
    const entry = timeMap.get(day) || { date: day, entradas: 0, saidas: 0 };
    if (t.tipo === 'E') entry.entradas = Number((entry.entradas + t.Valor).toFixed(2));
    else entry.saidas = Number((entry.saidas + t.Valor).toFixed(2));
    timeMap.set(day, entry);
  }

  const saldoLiquido = Number((totalGanhos - totalGastos).toFixed(2));

  const checkingBalance = contas
    .filter((c) => c.TIPO_CONTA === 'corrente' || c.TIPO_CONTA === 'carteira' || c.TIPO_CONTA === 'poupanca')
    .reduce((sum, c) => sum + c.SALDO_INICIAL, 0);

  const fallbackBalance = contas.reduce((sum, c) => sum + Math.max(0, c.SALDO_INICIAL), 0);
  const saldoLivre = Number((checkingBalance > 0 ? checkingBalance : fallbackBalance).toFixed(2));

  const expensePieData = Array.from(pieMap.values()).sort((a, b) => b.value - a.value);
  const timeSeriesData = Array.from(timeMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((pt) => {
      const [, m, d] = pt.date.split('-');
      return { ...pt, label: `${d}/${m}` };
    });

  return {
    consolidated: {
      totalGanhos: Number(totalGanhos.toFixed(2)),
      totalGastos: Number(totalGastos.toFixed(2)),
      saldoLiquido,
      saldoLivre,
    },
    expensePieData,
    timeSeriesData,
  };
}

export async function listOrcamentosWithSpent(idUsuario: number) {
  const res = await query(
    `SELECT o.*,
            c.nome AS categoria_nome,
            c.cor AS categoria_cor,
            COALESCE(
              (SELECT SUM(t.valor)
               FROM transacao t
               WHERE t.id_usuario = o.id_usuario
                 AND t.id_categoria = o.id_categoria
                 AND t.tipo = 'despesa'
                 AND t.status = 'confirmada'
                 AND t.excluido_em IS NULL
                 AND date_trunc('month', t.data_competencia) = date_trunc('month', o.competencia)),
              0
            ) AS gasto_atual
     FROM orcamento o
     JOIN categoria c ON c.id_categoria = o.id_categoria
     WHERE o.id_usuario = $1
     ORDER BY o.id_orcamento ASC`,
    [idUsuario]
  );

  return res.rows.map((r) => ({
    ...toOrcamentoEntity(r),
    categoriaNome: String(r.categoria_nome),
    categoriaCor: r.categoria_cor ? String(r.categoria_cor).trim() : '#03bb85',
    gastoAtual: Number(r.gasto_atual || 0),
  }));
}

export async function listMetas(idUsuario: number) {
  const res = await query(
    "SELECT * FROM meta WHERE id_usuario = $1 AND status <> 'abandonada' ORDER BY id_meta ASC",
    [idUsuario]
  );
  return res.rows.map(toMetaEntity);
}

export async function listNotificacoes(idUsuario: number) {
  const res = await query(
    'SELECT * FROM notificacao WHERE id_usuario = $1 ORDER BY criado_em DESC, id_notificacao DESC',
    [idUsuario]
  );
  return res.rows.map(toNotificacaoEntity);
}

const VALID_CONTA_TIPOS = new Set(['corrente', 'poupanca', 'cartao_credito', 'carteira', 'investimento']);

function sanitizeDayOfMonth(val: any): number | null {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  if (Number.isInteger(num) && num >= 1 && num <= 31) return num;
  return null;
}

export async function createContaRecord(
  idUsuario: number,
  input: {
    nome: string;
    tipo?: string;
    instituicao?: string | null;
    saldoInicial?: number;
    moeda?: string;
    limiteCredito?: number | null;
    diaFechamento?: number | null;
    diaVencimento?: number | null;
    cor?: string;
    temCartaoCredito?: boolean;
    temCartaoDebito?: boolean;
    ator?: 'usuario' | 'agente';
  }
) {
  const nome = String(input.nome || '').trim();
  if (!nome) {
    throw new Error('Nome da conta é obrigatório.');
  }

  const rawTipo = String(input.tipo || 'corrente').trim();
  const tipo = VALID_CONTA_TIPOS.has(rawTipo) ? rawTipo : 'corrente';
  const instituicao = input.instituicao ?? 'FinAI';
  const saldoInicial = Number(input.saldoInicial ?? 0);
  const moeda = String(input.moeda || 'BRL').slice(0, 3).toUpperCase() || 'BRL';
  const limiteCredito =
    input.limiteCredito !== undefined && input.limiteCredito !== null && Number.isFinite(Number(input.limiteCredito))
      ? Number(input.limiteCredito)
      : null;
  const diaFechamento = sanitizeDayOfMonth(input.diaFechamento);
  const diaVencimento = sanitizeDayOfMonth(input.diaVencimento);
  const rawCor = String(input.cor || '#03bb85').trim();
  const cor = /^#[0-9A-Fa-f]{6}$/.test(rawCor) ? rawCor : '#03bb85';
  const temCartaoCredito = Boolean(input.temCartaoCredito ?? false);
  const temCartaoDebito = Boolean(input.temCartaoDebito ?? true);

  const ins = await query(
    `INSERT INTO conta (
       id_usuario, nome, tipo, instituicao, saldo_inicial, moeda,
       limite_credito, dia_fechamento_fatura, dia_vencimento_fatura, cor, ativa,
       tem_cartao_credito, tem_cartao_debito
     ) VALUES ($1, $2, $3::tipo_conta, $4, $5, $6, $7, $8, $9, $10, true, $11, $12)
     RETURNING *`,
    [
      idUsuario,
      nome.slice(0, 100),
      tipo,
      instituicao ? String(instituicao).slice(0, 100) : null,
      Number.isFinite(saldoInicial) ? saldoInicial : 0,
      moeda,
      limiteCredito !== null && limiteCredito >= 0 ? limiteCredito : null,
      diaFechamento,
      diaVencimento,
      cor,
      temCartaoCredito,
      temCartaoDebito,
    ]
  );

  const conta = toContaEntity(ins.rows[0]);
  await query(
    `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
     VALUES ($1, $2::ator_auditoria, 'criar', 'conta', $3, $4::jsonb)`,
    [
      idUsuario,
      input.ator === 'agente' ? 'agente' : 'usuario',
      conta.ID_CONTA,
      JSON.stringify({
        nome: conta.NOME,
        tipo: conta.TIPO_CONTA,
        saldoInicial: conta.SALDO_INICIAL,
        temCartaoCredito: conta.temCartaoCredito,
        temCartaoDebito: conta.temCartaoDebito,
      }),
    ]
  );

  return conta;
}

export async function updateContaRecord(
  idUsuario: number,
  idConta: number,
  input: {
    nome?: string | null;
    tipo?: string | null;
    instituicao?: string | null;
    saldoInicial?: number | null;
    limiteCredito?: number | null;
    diaFechamento?: number | null;
    diaVencimento?: number | null;
    cor?: string | null;
    ativa?: boolean | null;
    temCartaoCredito?: boolean | null;
    temCartaoDebito?: boolean | null;
    ator?: 'usuario' | 'agente';
  }
) {
  const nome = input.nome !== undefined && input.nome !== null ? String(input.nome).trim().slice(0, 100) : null;
  const rawTipo = input.tipo ? String(input.tipo).trim() : null;
  const tipo = rawTipo && VALID_CONTA_TIPOS.has(rawTipo) ? rawTipo : null;
  const instituicao =
    input.instituicao !== undefined && input.instituicao !== null ? String(input.instituicao).slice(0, 100) : null;
  const saldoInicial =
    input.saldoInicial !== undefined && input.saldoInicial !== null && Number.isFinite(Number(input.saldoInicial))
      ? Number(input.saldoInicial)
      : null;
  const limiteCredito =
    input.limiteCredito !== undefined &&
    input.limiteCredito !== null &&
    Number.isFinite(Number(input.limiteCredito)) &&
    Number(input.limiteCredito) >= 0
      ? Number(input.limiteCredito)
      : null;
  const diaFechamento = sanitizeDayOfMonth(input.diaFechamento);
  const diaVencimento = sanitizeDayOfMonth(input.diaVencimento);
  const rawCor = input.cor ? String(input.cor).trim() : null;
  const cor = rawCor && /^#[0-9A-Fa-f]{6}$/.test(rawCor) ? rawCor : null;
  const ativa = input.ativa !== undefined && input.ativa !== null ? Boolean(input.ativa) : null;
  const temCartaoCredito =
    input.temCartaoCredito !== undefined && input.temCartaoCredito !== null ? Boolean(input.temCartaoCredito) : null;
  const temCartaoDebito =
    input.temCartaoDebito !== undefined && input.temCartaoDebito !== null ? Boolean(input.temCartaoDebito) : null;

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
         tem_cartao_credito = COALESCE($12, tem_cartao_credito),
         tem_cartao_debito = COALESCE($13, tem_cartao_debito),
         atualizado_em = now()
     WHERE id_conta = $1 AND id_usuario = $2 AND excluido_em IS NULL
     RETURNING *`,
    [
      idConta,
      idUsuario,
      nome,
      tipo,
      instituicao,
      saldoInicial,
      limiteCredito,
      diaFechamento,
      diaVencimento,
      cor,
      ativa,
      temCartaoCredito,
      temCartaoDebito,
    ]
  );

  if (upd.rows.length === 0) {
    return null;
  }

  const conta = toContaEntity(upd.rows[0]);
  await query(
    `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
     VALUES ($1, $2::ator_auditoria, 'atualizar', 'conta', $3, $4::jsonb)`,
    [
      idUsuario,
      input.ator === 'agente' ? 'agente' : 'usuario',
      conta.ID_CONTA,
      JSON.stringify({
        nome: conta.NOME,
        tipo: conta.TIPO_CONTA,
        saldoInicial: conta.SALDO_INICIAL,
        temCartaoCredito: conta.temCartaoCredito,
        temCartaoDebito: conta.temCartaoDebito,
      }),
    ]
  );

  return conta;
}

export async function deleteContaRecord(
  idUsuario: number,
  idConta: number,
  ator: 'usuario' | 'agente' = 'usuario'
) {
  const upd = await query(
    `UPDATE conta
     SET ativa = false, excluido_em = now(), atualizado_em = now()
     WHERE id_conta = $1 AND id_usuario = $2 AND excluido_em IS NULL
     RETURNING *`,
    [idConta, idUsuario]
  );

  if (upd.rows.length === 0) {
    return null;
  }

  const conta = toContaEntity(upd.rows[0]);
  await query(
    `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
     VALUES ($1, $2::ator_auditoria, 'excluir', 'conta', $3, $4::jsonb, '{"ativa": false}'::jsonb)`,
    [
      idUsuario,
      ator,
      conta.ID_CONTA,
      JSON.stringify({ nome: conta.NOME, tipo: conta.TIPO_CONTA, saldoInicial: conta.SALDO_INICIAL }),
    ]
  );

  return conta;
}

export async function deleteTransactionRecord(
  idUsuario: number,
  idTransacao: number,
  ator: 'usuario' | 'agente' = 'usuario'
) {
  return withTransaction(async (client: PoolClient) => {
    const curRes = await client.query(
      `SELECT * FROM transacao WHERE id_transacao = $1 AND id_usuario = $2 AND excluido_em IS NULL FOR UPDATE`,
      [idTransacao, idUsuario]
    );
    if (curRes.rows.length === 0) {
      return null;
    }

    const row = curRes.rows[0];
    await client.query(
      `UPDATE transacao
       SET excluido_em = now(), status = 'cancelada', atualizado_em = now()
       WHERE id_transacao = $1`,
      [idTransacao]
    );

    const valor = Number(row.valor);
    if (row.status === 'confirmada') {
      const reverseDelta = row.tipo === 'receita' ? -valor : row.tipo === 'despesa' ? valor : 0;
      if (reverseDelta !== 0) {
        await client.query(
          `UPDATE conta SET saldo_inicial = saldo_inicial + $2, atualizado_em = now() WHERE id_conta = $1`,
          [row.id_conta, reverseDelta]
        );
      }
    }

    await client.query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
       VALUES ($1, $2::ator_auditoria, 'excluir', 'transacao', $3, $4::jsonb, '{"status": "cancelada"}'::jsonb)`,
      [
        idUsuario,
        ator,
        idTransacao,
        JSON.stringify({ tipo: row.tipo, valor, descricao: row.descricao }),
      ]
    );

    return {
      id_renda: Number(row.id_transacao),
      tipo: row.tipo === 'receita' ? 'E' : 'S',
      Valor: valor,
      DESCRICAO: row.descricao || 'Transação removida',
    };
  });
}

async function syncParcelamentoCompletion(client: PoolClient, idParcelamento: number) {
  const parcRes = await client.query(
    `SELECT p.id_parcelamento, p.valor_total, p.valor_entrada, p.ativa,
            COUNT(t.id_transacao) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL AND t.excluido_em IS NULL) AS parcelas_restantes,
            COALESCE(SUM(t.valor) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL AND t.excluido_em IS NULL), 0) AS valor_parcelas_pagas
     FROM parcelamento p
     LEFT JOIN transacao t ON t.id_parcelamento = p.id_parcelamento
     WHERE p.id_parcelamento = $1
     GROUP BY p.id_parcelamento`,
    [idParcelamento]
  );
  if (parcRes.rows.length === 0) return;
  const p = parcRes.rows[0];
  const parcelasRestantes = Number(p.parcelas_restantes || 0);
  const valorPagoTotal = Number(p.valor_entrada || 0) + Number(p.valor_parcelas_pagas || 0);
  const valorTotal = Number(p.valor_total || 0);
  const isQuitado = parcelasRestantes === 0 || (valorTotal > 0 && valorPagoTotal + 0.01 >= valorTotal);
  if (isQuitado && p.ativa) {
    await client.query(`UPDATE parcelamento SET ativa = false WHERE id_parcelamento = $1`, [idParcelamento]);
  } else if (!isQuitado && !p.ativa) {
    await client.query(`UPDATE parcelamento SET ativa = true WHERE id_parcelamento = $1`, [idParcelamento]);
  }
}

export async function updateTransactionStatusRecord(
  idUsuario: number,
  idTransacao: number,
  rawStatus: string,
  ator: 'usuario' | 'agente' = 'usuario'
) {
  const newStatus = toStatusV2(rawStatus);
  const updatedId = await withTransaction(async (client: PoolClient) => {
    const curRes = await client.query(
      `SELECT * FROM transacao WHERE id_transacao = $1 AND id_usuario = $2 AND excluido_em IS NULL FOR UPDATE`,
      [idTransacao, idUsuario]
    );
    if (curRes.rows.length === 0) {
      return null;
    }

    const row = curRes.rows[0];
    const oldStatus = row.status as 'confirmada' | 'pendente' | 'cancelada';
    const valor = Number(row.valor);

    if (oldStatus !== newStatus) {
      let delta = 0;
      if (oldStatus === 'confirmada' && newStatus !== 'confirmada') {
        delta = row.tipo === 'receita' ? -valor : row.tipo === 'despesa' ? valor : 0;
      } else if (oldStatus !== 'confirmada' && newStatus === 'confirmada') {
        delta = row.tipo === 'receita' ? valor : row.tipo === 'despesa' ? -valor : 0;
      }

      if (delta !== 0) {
        await client.query(
          `UPDATE conta SET saldo_inicial = saldo_inicial + $2, atualizado_em = now() WHERE id_conta = $1`,
          [row.id_conta, delta]
        );
      }

      await client.query(
        `UPDATE transacao
         SET status = $2::status_transacao,
             data_efetivacao = CASE WHEN $2 = 'confirmada' THEN COALESCE(data_efetivacao, CURRENT_DATE) ELSE data_efetivacao END,
             atualizado_em = now()
         WHERE id_transacao = $1`,
        [idTransacao, newStatus]
      );

      if (row.id_parcelamento) {
        await syncParcelamentoCompletion(client, Number(row.id_parcelamento));
      }

      await client.query(
        `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
         VALUES ($1, $2::ator_auditoria, 'atualizar', 'transacao', $3, $4::jsonb, $5::jsonb)`,
        [
          idUsuario,
          ator,
          idTransacao,
          JSON.stringify({ status: oldStatus, valor, tipo: row.tipo }),
          JSON.stringify({ status: newStatus, valor, tipo: row.tipo }),
        ]
      );
    }

    return idTransacao;
  });

  if (!updatedId) return null;

  const enrichedRes = await query(
    `SELECT t.*,
            c.nome AS categoria_nome,
            c.cor AS categoria_cor,
            c.icone AS categoria_icone,
            ct.nome AS conta_nome,
            ct.tipo AS conta_tipo
     FROM transacao t
     LEFT JOIN categoria c ON c.id_categoria = t.id_categoria
     LEFT JOIN conta ct ON ct.id_conta = t.id_conta
     WHERE t.id_transacao = $1`,
    [updatedId]
  );

  return toEnrichedTransaction(enrichedRes.rows[0], []);
}

export async function createMetaRecord(
  idUsuario: number,
  input: {
    titulo: string;
    descricao?: string | null;
    valorAlvo: number;
    valorAtual?: number;
    dataInicio?: string;
    dataAlvo?: string | null;
    idCategoria?: number;
    status?: string;
    ator?: 'usuario' | 'agente';
  }
) {
  const titulo = String(input.titulo || '').trim();
  const valorAlvo = Number(input.valorAlvo || 0);
  if (!titulo || !Number.isFinite(valorAlvo) || valorAlvo <= 0) {
    throw new Error('Título e valor alvo positivo são obrigatórios.');
  }

  const valorAtual =
    input.valorAtual !== undefined && Number.isFinite(Number(input.valorAtual)) && Number(input.valorAtual) >= 0
      ? Number(input.valorAtual)
      : 0;
  const idCategoria = input.idCategoria ? Number(input.idCategoria) : 7;

  const startDate =
    input.dataInicio && /^\d{4}-\d{2}-\d{2}/.test(String(input.dataInicio))
      ? String(input.dataInicio).slice(0, 10)
      : new Date().toISOString().split('T')[0];

  let targetDate: string | null =
    input.dataAlvo && /^\d{4}-\d{2}-\d{2}/.test(String(input.dataAlvo))
      ? String(input.dataAlvo).slice(0, 10)
      : null;

  if (targetDate && targetDate < startDate) {
    targetDate = startDate;
  }

  const rawStatus = String(input.status || 'ativa');
  const status = rawStatus === 'C' || rawStatus === 'concluida' || valorAtual >= valorAlvo ? 'concluida' : 'ativa';

  const ins = await query(
    `INSERT INTO meta (
       id_usuario, id_categoria, titulo, descricao, valor_alvo, valor_atual,
       moeda, data_inicio, data_alvo, status
     ) VALUES ($1, $2, $3, $4, $5, $6, 'BRL', $7, $8, $9::status_meta)
     RETURNING *`,
    [
      idUsuario,
      idCategoria,
      titulo.slice(0, 150),
      input.descricao ? String(input.descricao).slice(0, 500) : null,
      valorAlvo,
      valorAtual,
      startDate,
      targetDate,
      status,
    ]
  );

  const meta = toMetaEntity(ins.rows[0]);
  await query(
    `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
     VALUES ($1, $2::ator_auditoria, 'criar', 'meta', $3, $4::jsonb)`,
    [
      idUsuario,
      input.ator === 'agente' ? 'agente' : 'usuario',
      meta.ID_META,
      JSON.stringify({ titulo: meta.TITULO, valorAlvo: meta.VALOR_ALVO }),
    ]
  );

  return meta;
}

export async function updateMetaProgressRecord(
  idUsuario: number,
  input: {
    idMeta?: number;
    tituloBusca?: string;
    valorAdicional?: number;
    novoValorAtual?: number;
    novoValorAlvo?: number;
    ator?: 'usuario' | 'agente';
  }
) {
  const metasRes = await query(
    "SELECT * FROM meta WHERE id_usuario = $1 AND status <> 'abandonada' ORDER BY id_meta ASC",
    [idUsuario]
  );
  if (metasRes.rows.length === 0) return null;

  let target = input.idMeta ? metasRes.rows.find((m) => Number(m.id_meta) === Number(input.idMeta)) : undefined;
  if (!target && input.tituloBusca) {
    const q = input.tituloBusca.trim().toLowerCase();
    const words = q.split(/\s+/).filter((w) => w.length >= 3);
    target =
      metasRes.rows.find((m) => String(m.titulo).toLowerCase().includes(q)) ||
      metasRes.rows.find((m) => words.some((w) => String(m.titulo).toLowerCase().includes(w)));
  }
  if (!target) {
    target = metasRes.rows.find((m) => m.status === 'ativa') || metasRes.rows[0];
  }

  const currentVal = Number(target.valor_atual || 0);
  const nextAlvo =
    input.novoValorAlvo && Number.isFinite(input.novoValorAlvo) && input.novoValorAlvo > 0
      ? Number(input.novoValorAlvo)
      : Number(target.valor_alvo);

  let nextVal = currentVal;
  if (input.novoValorAtual !== undefined && Number.isFinite(Number(input.novoValorAtual))) {
    nextVal = Math.max(0, Number(input.novoValorAtual));
  } else if (input.valorAdicional !== undefined && Number.isFinite(Number(input.valorAdicional))) {
    nextVal = Math.max(0, Number((currentVal + Number(input.valorAdicional)).toFixed(2)));
  }

  const nextStatus = nextVal >= nextAlvo ? 'concluida' : 'ativa';

  const upd = await query(
    `UPDATE meta
     SET valor_atual = $3, valor_alvo = $4, status = $5::status_meta, atualizado_em = now()
     WHERE id_meta = $1 AND id_usuario = $2
     RETURNING *`,
    [target.id_meta, idUsuario, nextVal, nextAlvo, nextStatus]
  );

  if (input.valorAdicional && Number(input.valorAdicional) > 0) {
    await query(
      `INSERT INTO meta_aporte (id_meta, valor, data_aporte) VALUES ($1, $2, CURRENT_DATE)`,
      [target.id_meta, Number(input.valorAdicional)]
    );
  }

  const meta = toMetaEntity(upd.rows[0]);
  await query(
    `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
     VALUES ($1, $2::ator_auditoria, 'atualizar', 'meta', $3, $4::jsonb, $5::jsonb)`,
    [
      idUsuario,
      input.ator === 'agente' ? 'agente' : 'usuario',
      meta.ID_META,
      JSON.stringify({ valorAtual: currentVal }),
      JSON.stringify({ valorAtual: meta.VALOR_ATUAL, valorAlvo: meta.VALOR_ALVO, status: meta.STATUS }),
    ]
  );

  return meta;
}

export async function aportarMetaRecord(
  idUsuario: number,
  idMeta: number,
  input: {
    idConta: number;
    valor: number;
    data?: string;
    ator?: 'usuario' | 'agente';
  }
) {
  const valor = Number(input.valor);
  if (!Number.isFinite(valor) || valor <= 0) {
    throw new Error('Valor do aporte deve ser um número positivo.');
  }

  return withTransaction(async (client: PoolClient) => {
    // 1. Valide a meta e a conta (ambas devem pertencer ao userId logado).
    const metaRes = await client.query(
      `SELECT * FROM meta WHERE id_meta = $1 AND id_usuario = $2 AND status <> 'abandonada' FOR UPDATE`,
      [idMeta, idUsuario]
    );
    if (metaRes.rows.length === 0) {
      throw new Error('Meta financeira não encontrada para este usuário.');
    }
    const metaRow = metaRes.rows[0];

    const contaRes = await client.query(
      `SELECT * FROM conta WHERE id_conta = $1 AND id_usuario = $2 AND ativa = true AND excluido_em IS NULL FOR UPDATE`,
      [input.idConta, idUsuario]
    );
    if (contaRes.rows.length === 0) {
      throw new Error('Conta financeira não encontrada para este usuário.');
    }
    const contaRow = contaRes.rows[0];

    const idCategoria = metaRow.id_categoria ? Number(metaRow.id_categoria) : 7;
    const dataCompetencia = input.data ? toIsoDate(input.data) : toIsoDate(new Date());
    const descricao = `Aporte na meta: ${metaRow.titulo}`.slice(0, 255);

    // 2. Crie uma transação na tabela 'transacao' debitando da conta:
    //    tipo = 'despesa', id_conta = idConta, valor = valor, id_categoria = meta.id_categoria || 7,
    //    descricao = 'Aporte na meta: ' + meta.titulo, status = 'confirmada', data_competencia = data || CURRENT_DATE
    const txIns = await client.query(
      `INSERT INTO transacao (
         id_usuario, id_conta, id_categoria, tipo, valor, valor_conta,
         moeda, data_competencia, data_efetivacao, descricao,
         forma_pagamento, status, origem, categorizada_por_ia
       ) VALUES (
         $1, $2, $3, 'despesa', $4, $4,
         'BRL', $5, $5, $6,
         'transferencia_bancaria', 'confirmada', 'manual', false
       ) RETURNING *`,
      [idUsuario, input.idConta, idCategoria, valor, dataCompetencia, descricao]
    );
    const txRow = txIns.rows[0];

    // 3. Atualize a conta: deduza o saldo 'saldo_inicial = saldo_inicial - valor'.
    await client.query(
      `UPDATE conta
       SET saldo_inicial = saldo_inicial - $2,
           atualizado_em = now()
       WHERE id_conta = $1`,
      [input.idConta, valor]
    );

    // 4. Insira na tabela 'meta_aporte' (id_meta, id_transacao, valor, data_aporte).
    const aporteIns = await client.query(
      `INSERT INTO meta_aporte (id_meta, id_transacao, valor, data_aporte)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [idMeta, txRow.id_transacao, valor, dataCompetencia]
    );
    const aporteRow = aporteIns.rows[0];

    // 5. Atualize a meta: 'valor_atual = valor_atual + valor'. Se valor_atual >= valor_alvo, altere status para 'concluida'.
    const novoValorAtual = Number(metaRow.valor_atual) + valor;
    const valorAlvo = Number(metaRow.valor_alvo);
    const novoStatus = novoValorAtual >= valorAlvo ? 'concluida' : metaRow.status;

    const updMeta = await client.query(
      `UPDATE meta
       SET valor_atual = $2,
           status = $3::status_meta,
           atualizado_em = now()
       WHERE id_meta = $1
       RETURNING *`,
      [idMeta, novoValorAtual, novoStatus]
    );
    const metaAtualizada = updMeta.rows[0];

    // 6. Registre em 'log_auditoria'.
    await client.query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
       VALUES ($1, $2::ator_auditoria, 'atualizar', 'meta', $3, $4::jsonb, $5::jsonb)`,
      [
        idUsuario,
        input.ator === 'agente' ? 'agente' : 'usuario',
        idMeta,
        JSON.stringify({ valorAtual: Number(metaRow.valor_atual), status: metaRow.status }),
        JSON.stringify({
          valorAtual: novoValorAtual,
          status: novoStatus,
          aporteValor: valor,
          idConta: input.idConta,
          idTransacao: Number(txRow.id_transacao),
        }),
      ]
    );

    // 7. Retorne '{ success: true, meta, transacao, aporte }'.
    const meta = toMetaEntity(metaAtualizada);
    const transacao = {
      ...toEnrichedTransaction({
        ...txRow,
        conta_nome: contaRow.nome,
        conta_tipo: contaRow.tipo,
        categoria_nome: 'Investimentos',
      }),
      id_transacao: Number(txRow.id_transacao),
      valor: Number(txRow.valor),
      tipo: txRow.tipo,
      descricao: txRow.descricao,
      status: txRow.status,
    };
    const aporte = {
      id_aporte: Number(aporteRow.id_aporte),
      id_meta: Number(aporteRow.id_meta),
      id_transacao: Number(aporteRow.id_transacao),
      valor: Number(aporteRow.valor),
      data_aporte: toIsoDate(aporteRow.data_aporte),
      criado_em: toIsoDateTime(aporteRow.criado_em),
    };

    return {
      success: true,
      meta,
      transacao,
      aporte,
    };
  });
}

export async function deleteMetaRecord(
  idUsuario: number,
  input: { idMeta?: number; tituloBusca?: string; ator?: 'usuario' | 'agente' }
) {
  let idTarget = input.idMeta;
  if (!idTarget && input.tituloBusca) {
    const metasRes = await query(
      "SELECT id_meta, titulo FROM meta WHERE id_usuario = $1 AND status <> 'abandonada' ORDER BY id_meta DESC",
      [idUsuario]
    );
    const q = input.tituloBusca.trim().toLowerCase();
    const match =
      metasRes.rows.find((m) => String(m.titulo).toLowerCase().includes(q)) ||
      metasRes.rows.find((m) =>
        q
          .split(/\s+/)
          .filter((w) => w.length >= 3)
          .some((w) => String(m.titulo).toLowerCase().includes(w))
      );
    idTarget = match ? Number(match.id_meta) : undefined;
  }

  if (!idTarget) return null;

  const del = await query('DELETE FROM meta WHERE id_meta = $1 AND id_usuario = $2 RETURNING *', [idTarget, idUsuario]);
  if (del.rows.length === 0) return null;

  const meta = toMetaEntity(del.rows[0]);
  await query(
    `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
     VALUES ($1, $2::ator_auditoria, 'excluir', 'meta', $3, $4::jsonb, '{"deleted": true}'::jsonb)`,
    [
      idUsuario,
      input.ator === 'agente' ? 'agente' : 'usuario',
      meta.ID_META,
      JSON.stringify({ titulo: meta.TITULO }),
    ]
  );

  return meta;
}

export async function getFullUserContext(idUsuario: number) {
  const [snapshot, metrics, transacoes, orcamentos, categorias, notificacoes] = await Promise.all([
    getUserSnapshot(idUsuario),
    getFinancialMetrics(idUsuario),
    listEnrichedTransactions(idUsuario, { limit: 20 }),
    listOrcamentosWithSpent(idUsuario),
    listCategorias(idUsuario),
    listNotificacoes(idUsuario),
  ]);

  return {
    snapshot,
    metrics,
    transacoes,
    orcamentos,
    categorias,
    notificacoes,
  };
}

export async function listRecorrencias(idUsuario: number) {
  const res = await query(
    `SELECT r.*,
            c.nome AS categoria_nome,
            ct.nome AS conta_nome
     FROM recorrencia r
     LEFT JOIN categoria c ON c.id_categoria = r.id_categoria
     LEFT JOIN conta ct ON ct.id_conta = r.id_conta
     WHERE r.id_usuario = $1
     ORDER BY r.id_recorrencia DESC`,
    [idUsuario]
  );
  return res.rows.map(toRecorrenciaEntity);
}

export async function createRecorrenciaRecord(input: {
  idUsuario: number;
  idConta?: number;
  idCategoria?: number;
  tipo?: 'receita' | 'despesa' | 'transferencia';
  descricao?: string;
  valor: number;
  frequencia?: 'diaria' | 'semanal' | 'mensal' | 'anual';
  intervalo?: number;
  diaReferencia?: number;
  dataInicio?: string;
  dataFim?: string;
  proximaOcorrencia?: string;
}) {
  if (!Number.isFinite(input.valor) || input.valor <= 0) {
    throw new Error('Valor da recorrência deve ser maior que zero.');
  }

  const recFreq = input.frequencia || 'mensal';
  const recIntervalo = Math.max(1, Number(input.intervalo) || 1);
  const recDataInicio =
    input.dataInicio && /^\d{4}-\d{2}-\d{2}/.test(input.dataInicio)
      ? input.dataInicio.slice(0, 10)
      : new Date().toISOString().split('T')[0];
  const recDataFim =
    input.dataFim && /^\d{4}-\d{2}-\d{2}/.test(input.dataFim) ? input.dataFim.slice(0, 10) : null;
  const parsedDay = input.diaReferencia ? Number(input.diaReferencia) : parseInt(recDataInicio.split('-')[2], 10);
  const recDiaRef = Number.isInteger(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : null;
  const nextOcc =
    input.proximaOcorrencia && /^\d{4}-\d{2}-\d{2}/.test(input.proximaOcorrencia)
      ? input.proximaOcorrencia.slice(0, 10)
      : calculateNextOccurrence(recDataInicio, recFreq, recIntervalo, recDiaRef || undefined);

  let targetAccountId = input.idConta;
  if (!targetAccountId) {
    const accRes = await query(
      'SELECT id_conta FROM conta WHERE id_usuario = $1 AND ativa = true AND excluido_em IS NULL ORDER BY id_conta ASC LIMIT 1',
      [input.idUsuario]
    );
    if (accRes.rows.length === 0) {
      const createdAcc = await query(
        `INSERT INTO conta (id_usuario, nome, tipo, instituicao, saldo_inicial, moeda, cor, ativa)
         VALUES ($1, 'Conta Principal', 'corrente', 'FinAI Bank', 0, 'BRL', '#03bb85', true)
         RETURNING id_conta`,
        [input.idUsuario]
      );
      targetAccountId = Number(createdAcc.rows[0].id_conta);
    } else {
      targetAccountId = Number(accRes.rows[0].id_conta);
    }
  }

  let targetCategoryId = input.idCategoria;
  if (!targetCategoryId) {
    targetCategoryId = input.tipo === 'receita' ? 8 : 10;
  }

  const tipo = input.tipo || 'despesa';

  const res = await query(
    `INSERT INTO recorrencia (
       id_usuario, id_conta, id_categoria, tipo, descricao, valor, moeda,
       frequencia, intervalo, dia_referencia, data_inicio, data_fim, proxima_ocorrencia, ativa
     ) VALUES ($1, $2, $3, $4::tipo_transacao, $5, $6, 'BRL', $7::frequencia, $8, $9, $10, $11, $12, true)
     RETURNING *`,
    [
      input.idUsuario,
      targetAccountId,
      targetCategoryId,
      tipo,
      input.descricao ? String(input.descricao).trim().slice(0, 255) : 'Recorrência FinAI',
      input.valor,
      recFreq,
      recIntervalo,
      recDiaRef,
      recDataInicio,
      recDataFim,
      nextOcc,
    ]
  );

  return toRecorrenciaEntity(res.rows[0]);
}

export async function updateRecorrenciaRecord(
  idUsuario: number,
  idRecorrencia: number,
  input: {
    idConta?: number;
    idCategoria?: number | null;
    tipo?: 'receita' | 'despesa' | 'transferencia';
    descricao?: string;
    valor?: number;
    frequencia?: 'diaria' | 'semanal' | 'mensal' | 'anual';
    intervalo?: number;
    diaReferencia?: number | null;
    dataInicio?: string;
    dataFim?: string | null;
    proximaOcorrencia?: string;
    ativa?: boolean;
  }
) {
  const curRes = await query(
    'SELECT * FROM recorrencia WHERE id_recorrencia = $1 AND id_usuario = $2',
    [idRecorrencia, idUsuario]
  );
  if (curRes.rows.length === 0) {
    return null;
  }
  const cur = curRes.rows[0];

  if (input.valor !== undefined && (!Number.isFinite(input.valor) || input.valor <= 0)) {
    throw new Error('Valor da recorrência deve ser maior que zero.');
  }

  if (input.idConta !== undefined) {
    const accRes = await query(
      'SELECT id_conta FROM conta WHERE id_conta = $1 AND id_usuario = $2 AND excluido_em IS NULL',
      [input.idConta, idUsuario]
    );
    if (accRes.rows.length === 0) {
      throw new Error('Conta financeira não encontrada para este usuário.');
    }
  }

  const nextTipo = input.tipo ?? cur.tipo;
  const nextFreq = input.frequencia ?? cur.frequencia;
  const nextIntervalo = input.intervalo !== undefined ? Math.max(1, Number(input.intervalo) || 1) : Number(cur.intervalo);
  const nextDataInicio =
    input.dataInicio && /^\d{4}-\d{2}-\d{2}/.test(input.dataInicio)
      ? input.dataInicio.slice(0, 10)
      : toIsoDate(cur.data_inicio);
  const nextDataFim =
    input.dataFim === null
      ? null
      : input.dataFim && /^\d{4}-\d{2}-\d{2}/.test(input.dataFim)
      ? input.dataFim.slice(0, 10)
      : cur.data_fim
      ? toIsoDate(cur.data_fim)
      : null;

  const nextDiaRef =
    input.diaReferencia === null
      ? null
      : input.diaReferencia !== undefined
      ? Number.isInteger(input.diaReferencia) && input.diaReferencia >= 1 && input.diaReferencia <= 31
        ? input.diaReferencia
        : cur.dia_referencia
      : cur.dia_referencia;

  const scheduleChanged =
    input.frequencia !== undefined ||
    input.intervalo !== undefined ||
    input.diaReferencia !== undefined ||
    input.dataInicio !== undefined;

  const nextProx =
    input.proximaOcorrencia && /^\d{4}-\d{2}-\d{2}/.test(input.proximaOcorrencia)
      ? input.proximaOcorrencia.slice(0, 10)
      : scheduleChanged
      ? calculateNextOccurrence(nextDataInicio, nextFreq, nextIntervalo, nextDiaRef || undefined)
      : cur.proxima_ocorrencia
      ? toIsoDate(cur.proxima_ocorrencia)
      : null;

  const nextDescricao =
    input.descricao !== undefined ? String(input.descricao).trim().slice(0, 255) || cur.descricao : cur.descricao;
  const nextValor = input.valor !== undefined ? input.valor : Number(cur.valor);
  const nextContaId = input.idConta !== undefined ? input.idConta : Number(cur.id_conta);
  const nextCatId =
    input.idCategoria !== undefined ? input.idCategoria : cur.id_categoria != null ? Number(cur.id_categoria) : null;
  const nextAtiva = input.ativa !== undefined ? Boolean(input.ativa) : Boolean(cur.ativa);

  const upd = await query(
    `UPDATE recorrencia
     SET id_conta = $3,
         id_categoria = $4,
         tipo = $5::tipo_transacao,
         descricao = $6,
         valor = $7,
         frequencia = $8::frequencia,
         intervalo = $9,
         dia_referencia = $10,
         data_inicio = $11,
         data_fim = $12,
         proxima_ocorrencia = $13,
         ativa = $14
     WHERE id_recorrencia = $1 AND id_usuario = $2
     RETURNING *`,
    [
      idRecorrencia,
      idUsuario,
      nextContaId,
      nextCatId,
      nextTipo,
      nextDescricao,
      nextValor,
      nextFreq,
      nextIntervalo,
      nextDiaRef,
      nextDataInicio,
      nextDataFim,
      nextProx,
      nextAtiva,
    ]
  );

  const joined = await query(
    `SELECT r.*, c.nome AS categoria_nome, ct.nome AS conta_nome
     FROM recorrencia r
     LEFT JOIN categoria c ON c.id_categoria = r.id_categoria
     LEFT JOIN conta ct ON ct.id_conta = r.id_conta
     WHERE r.id_recorrencia = $1 AND r.id_usuario = $2`,
    [upd.rows[0].id_recorrencia, idUsuario]
  );

  return toRecorrenciaEntity(joined.rows[0]);
}

export async function toggleRecorrenciaRecord(
  idUsuario: number,
  idRecorrencia: number,
  explicitAtiva?: boolean
) {
  const upd = await query(
    `UPDATE recorrencia
     SET ativa = COALESCE($3, NOT ativa)
     WHERE id_recorrencia = $1 AND id_usuario = $2
     RETURNING id_recorrencia`,
    [idRecorrencia, idUsuario, explicitAtiva !== undefined ? explicitAtiva : null]
  );
  if (upd.rows.length === 0) {
    return null;
  }

  const joined = await query(
    `SELECT r.*, c.nome AS categoria_nome, ct.nome AS conta_nome
     FROM recorrencia r
     LEFT JOIN categoria c ON c.id_categoria = r.id_categoria
     LEFT JOIN conta ct ON ct.id_conta = r.id_conta
     WHERE r.id_recorrencia = $1 AND r.id_usuario = $2`,
    [idRecorrencia, idUsuario]
  );

  return toRecorrenciaEntity(joined.rows[0]);
}

export function addMonthsToDate(baseDateStr: string, monthsToAdd: number): string {
  const parts = baseDateStr.split('-');
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);

  const targetDate = new Date(Date.UTC(y, m + monthsToAdd, 1));
  const targetYear = targetDate.getUTCFullYear();
  const targetMonth = targetDate.getUTCMonth();

  const daysInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(d, daysInMonth);

  const finalDate = new Date(Date.UTC(targetYear, targetMonth, targetDay));
  return finalDate.toISOString().slice(0, 10);
}

async function getOrCreateFaturaCartao(
  client: PoolClient,
  idConta: number,
  dataCompetencia: string,
  diaFechamento?: number | null,
  diaVencimento?: number | null
): Promise<number> {
  const parts = dataCompetencia.split('-');
  const yearNum = parseInt(parts[0], 10);
  const monthNum = parseInt(parts[1], 10);
  const competencia = `${parts[0]}-${parts[1]}-01`;

  const existing = await client.query(
    'SELECT id_fatura FROM fatura_cartao WHERE id_conta = $1 AND competencia = $2',
    [idConta, competencia]
  );
  if (existing.rows.length > 0) {
    return Number(existing.rows[0].id_fatura);
  }

  const closeDay = Math.min(Math.max(1, diaFechamento || 20), 28);
  const dueDay = Math.min(Math.max(1, diaVencimento || 27), 28);
  const dataFechamento = `${parts[0]}-${parts[1]}-${String(closeDay).padStart(2, '0')}`;

  let dueYear = yearNum;
  let dueMonth = monthNum;
  if (dueDay <= closeDay) {
    dueMonth += 1;
    if (dueMonth > 12) {
      dueMonth = 1;
      dueYear += 1;
    }
  }
  const dataVencimento = `${dueYear}-${String(dueMonth).padStart(2, '0')}-${String(dueDay).padStart(2, '0')}`;

  try {
    const ins = await client.query(
      `INSERT INTO fatura_cartao (id_conta, competencia, data_fechamento, data_vencimento, valor_total, status)
       VALUES ($1, $2, $3, $4, 0, 'aberta')
       RETURNING id_fatura`,
      [idConta, competencia, dataFechamento, dataVencimento]
    );
    return Number(ins.rows[0].id_fatura);
  } catch (err: any) {
    const retry = await client.query(
      'SELECT id_fatura FROM fatura_cartao WHERE id_conta = $1 AND competencia = $2',
      [idConta, competencia]
    );
    if (retry.rows.length > 0) {
      return Number(retry.rows[0].id_fatura);
    }
    throw err;
  }
}

export async function listParcelamentos(idUsuario: number) {
  const res = await query(
    `SELECT p.*,
            c.nome AS conta_nome,
            c.cor AS conta_cor,
            c.instituicao AS conta_instituicao,
            c.tem_cartao_credito AS conta_tem_cartao_credito,
            COUNT(t.id_transacao) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL) AS parcelas_pagas,
            COUNT(t.id_transacao) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS parcelas_restantes,
            COALESCE(SUM(t.valor) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL), 0) AS valor_pago,
            MIN(t.data_competencia) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS proxima_parcela_data
     FROM parcelamento p
     LEFT JOIN conta c ON c.id_conta = p.id_conta
     LEFT JOIN transacao t ON t.id_parcelamento = p.id_parcelamento AND t.excluido_em IS NULL
     WHERE p.id_usuario = $1 AND p.ativa = true
     GROUP BY p.id_parcelamento, c.id_conta
     ORDER BY p.id_parcelamento DESC`,
    [idUsuario]
  );
  return res.rows.map(toParcelamentoEntity);
}

export interface CreateParcelamentoInput {
  descricao: string;
  valorTotal: number;
  totalParcelas: number;
  valorEntrada?: number;
  idConta: number;
  idCategoria?: number;
  dataPrimeiraParcela?: string;
  ator?: 'usuario' | 'agente';
}

export async function createParcelamentoRecord(idUsuario: number, input: CreateParcelamentoInput) {
  const descricao = String(input.descricao || '').trim();
  const valorTotal = Number(input.valorTotal);
  const totalParcelas = Number(input.totalParcelas);
  const valorEntrada = Number(input.valorEntrada) > 0 ? Number(input.valorEntrada) : 0;
  const idConta = Number(input.idConta);

  if (!descricao) {
    throw new Error('Descrição do parcelamento é obrigatória.');
  }
  if (!Number.isFinite(valorTotal) || valorTotal <= 0) {
    throw new Error('Valor total deve ser maior que zero.');
  }
  if (!Number.isInteger(totalParcelas) || totalParcelas < 2) {
    throw new Error('Total de parcelas deve ser no mínimo 2.');
  }
  if (valorEntrada >= valorTotal) {
    throw new Error('Valor da entrada deve ser menor que o valor total.');
  }
  if (!Number.isInteger(idConta) || idConta <= 0) {
    throw new Error('ID da conta é obrigatório e deve ser válido.');
  }

  const valorFinanciado = valorTotal - valorEntrada;
  const valorParcelaBase = Number((valorFinanciado / totalParcelas).toFixed(2));
  const dataPrimeira =
    input.dataPrimeiraParcela && /^\d{4}-\d{2}-\d{2}/.test(input.dataPrimeiraParcela)
      ? input.dataPrimeiraParcela.slice(0, 10)
      : new Date().toISOString().split('T')[0];
  const idCategoria = input.idCategoria ? Number(input.idCategoria) : 7;
  const currentYearMonth = getSaoPauloDateStr().slice(0, 7);

  return await withTransaction(async (client: PoolClient) => {
    // 1. Valida a conta e o usuário
    const accRes = await client.query(
      'SELECT id_conta, nome, tipo, instituicao, cor, tem_cartao_credito, dia_fechamento_fatura, dia_vencimento_fatura FROM conta WHERE id_conta = $1 AND id_usuario = $2 AND ativa = true AND excluido_em IS NULL',
      [idConta, idUsuario]
    );
    if (accRes.rows.length === 0) {
      throw new Error('Conta financeira não encontrada ou inativa.');
    }
    const conta = accRes.rows[0];
    const isCartao = Boolean(conta.tem_cartao_credito) || conta.tipo === 'cartao_credito';

    // 2. Insere em parcelamento
    const parcIns = await client.query(
      `INSERT INTO parcelamento (
         id_usuario, id_conta, descricao, valor_total, valor_entrada, valor_parcela,
         total_parcelas, data_primeira_parcela, ativa
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
       RETURNING *`,
      [
        idUsuario,
        idConta,
        descricao,
        valorTotal,
        valorEntrada,
        valorParcelaBase,
        totalParcelas,
        dataPrimeira,
      ]
    );
    const parcelamento = parcIns.rows[0];
    const idParcelamento = Number(parcelamento.id_parcelamento);

    // 3. Se valorEntrada > 0: cria transação de saída/despesa referente à entrada
    if (valorEntrada > 0) {
      const entradaForma = isCartao ? 'credito' : 'pix';
      await client.query(
        `INSERT INTO transacao (
           id_usuario, id_conta, id_categoria, tipo, valor, moeda, valor_conta,
           data_competencia, data_efetivacao, descricao, forma_pagamento, status, origem, id_parcelamento
         ) VALUES ($1, $2, $3, 'despesa', $4, 'BRL', $4, $5, $5, $6, $7::forma_pagamento, 'confirmada', 'manual', $8)`,
        [
          idUsuario,
          idConta,
          idCategoria,
          valorEntrada,
          dataPrimeira,
          `Entrada: ${descricao}`,
          entradaForma,
          idParcelamento,
        ]
      );

      // Debita da conta se for saldo direto
      if (conta.tipo !== 'cartao_credito') {
        await client.query(
          'UPDATE conta SET saldo_inicial = saldo_inicial - $1, atualizado_em = now() WHERE id_conta = $2',
          [valorEntrada, idConta]
        );
      }
    }

    // 4. Para cada parcela n de 1 até totalParcelas
    let somaParcelas = 0;
    for (let n = 1; n <= totalParcelas; n++) {
      let valorDaParcela = valorParcelaBase;
      if (n === totalParcelas) {
        valorDaParcela = Number((valorFinanciado - somaParcelas).toFixed(2));
      } else {
        somaParcelas += valorDaParcela;
      }

      const dataCompetencia = addMonthsToDate(dataPrimeira, n - 1);
      const parcelYearMonth = dataCompetencia.slice(0, 7);

      let idFatura: number | null = null;
      if (isCartao) {
        idFatura = await getOrCreateFaturaCartao(
          client,
          idConta,
          dataCompetencia,
          conta.dia_fechamento_fatura,
          conta.dia_vencimento_fatura
        );
      }

      // Todas as parcelas sao geradas inicialmente como 'pendente'
      const statusParcela: 'pendente' = 'pendente';
      const formaPgto = isCartao ? 'credito' : 'outro';

      await client.query(
        `INSERT INTO transacao (
           id_usuario, id_conta, id_categoria, id_parcelamento, numero_parcela, id_fatura,
           tipo, valor, moeda, valor_conta, data_competencia, data_efetivacao,
           descricao, forma_pagamento, status, origem
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           'despesa', $7, 'BRL', $7, $8, NULL,
           $9, $10::forma_pagamento, $11::status_transacao, 'manual'
         )`,
        [
          idUsuario,
          idConta,
          idCategoria,
          idParcelamento,
          n,
          idFatura,
          valorDaParcela,
          dataCompetencia,
          `${descricao} (${n}/${totalParcelas})`,
          formaPgto,
          statusParcela,
        ]
      );

      // Se tiver fatura, acumula valor total na fatura
      if (idFatura) {
        await client.query(
          'UPDATE fatura_cartao SET valor_total = valor_total + $1 WHERE id_fatura = $2',
          [valorDaParcela, idFatura]
        );
      }
    }

    // 5. Registra em log_auditoria
    await client.query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
       VALUES ($1, $2::ator_auditoria, 'criar', 'parcelamento', $3, $4::jsonb)`,
      [
        idUsuario,
        input.ator === 'agente' ? 'agente' : 'usuario',
        idParcelamento,
        JSON.stringify({
          descricao,
          valorTotal,
          valorEntrada,
          valorParcela: valorParcelaBase,
          totalParcelas,
          idConta,
        }),
      ]
    );

    const aggRes = await client.query(
      `SELECT p.*,
              c.nome AS conta_nome,
              c.cor AS conta_cor,
              c.instituicao AS conta_instituicao,
              c.tem_cartao_credito AS conta_tem_cartao_credito,
              COUNT(t.id_transacao) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL) AS parcelas_pagas,
              COUNT(t.id_transacao) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS parcelas_restantes,
              COALESCE(SUM(t.valor) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL), 0) AS valor_pago,
              MIN(t.data_competencia) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS proxima_parcela_data
       FROM parcelamento p
       LEFT JOIN conta c ON c.id_conta = p.id_conta
       LEFT JOIN transacao t ON t.id_parcelamento = p.id_parcelamento AND t.excluido_em IS NULL
       WHERE p.id_parcelamento = $1
       GROUP BY p.id_parcelamento, c.id_conta`,
      [idParcelamento]
    );

    return {
      success: true,
      parcelamento: toParcelamentoEntity(aggRes.rows[0]),
    };
  });
}

export interface UpdateParcelamentoInput {
  descricao?: string;
  valorEntrada?: number;
  valorParcela?: number;
  totalParcelas?: number;
  ator?: 'usuario' | 'agente';
}

export async function updateParcelamentoRecord(
  idUsuario: number,
  idParcelamento: number,
  input: UpdateParcelamentoInput
) {
  return await withTransaction(async (client: PoolClient) => {
    const checkRes = await client.query(
      'SELECT * FROM parcelamento WHERE id_parcelamento = $1 AND id_usuario = $2 AND ativa = true',
      [idParcelamento, idUsuario]
    );
    if (checkRes.rows.length === 0) {
      throw new Error('Parcelamento não encontrado ou inativo.');
    }
    const current = checkRes.rows[0];

    const novaDescricao =
      input.descricao !== undefined ? String(input.descricao).trim().slice(0, 255) : current.descricao;
    const novoValorEntrada =
      input.valorEntrada !== undefined && Number.isFinite(Number(input.valorEntrada))
        ? Number(input.valorEntrada)
        : Number(current.valor_entrada);
    const novoValorParcela =
      input.valorParcela !== undefined && Number.isFinite(Number(input.valorParcela)) && Number(input.valorParcela) > 0
        ? Number(input.valorParcela)
        : Number(current.valor_parcela);
    const novoTotalParcelas =
      input.totalParcelas !== undefined &&
      Number.isInteger(Number(input.totalParcelas)) &&
      Number(input.totalParcelas) >= 2
        ? Number(input.totalParcelas)
        : Number(current.total_parcelas);

    const novoValorTotal = novoValorEntrada + novoValorParcela * novoTotalParcelas;

    const upd = await client.query(
      `UPDATE parcelamento
       SET descricao = $3,
           valor_entrada = $4,
           valor_parcela = $5,
           total_parcelas = $6,
           valor_total = $7
       WHERE id_parcelamento = $1 AND id_usuario = $2
       RETURNING *`,
      [idParcelamento, idUsuario, novaDescricao, novoValorEntrada, novoValorParcela, novoTotalParcelas, novoValorTotal]
    );

    if (input.valorParcela !== undefined) {
      await client.query(
        `UPDATE transacao
         SET valor = $1, valor_conta = $1, atualizado_em = now()
         WHERE id_parcelamento = $2 AND status = 'pendente'`,
        [novoValorParcela, idParcelamento]
      );
    }

    if (input.descricao !== undefined) {
      await client.query(
        `UPDATE transacao
         SET descricao = $1 || ' (' || numero_parcela || '/' || $3 || ')', atualizado_em = now()
         WHERE id_parcelamento = $2 AND status = 'pendente' AND numero_parcela IS NOT NULL`,
        [novaDescricao, idParcelamento, novoTotalParcelas]
      );
    }

    await client.query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
       VALUES ($1, $2::ator_auditoria, 'atualizar', 'parcelamento', $3, $4::jsonb, $5::jsonb)`,
      [
        idUsuario,
        input.ator === 'agente' ? 'agente' : 'usuario',
        idParcelamento,
        JSON.stringify(current),
        JSON.stringify(upd.rows[0]),
      ]
    );

    const aggRes = await client.query(
      `SELECT p.*,
              c.nome AS conta_nome,
              c.cor AS conta_cor,
              c.instituicao AS conta_instituicao,
              c.tem_cartao_credito AS conta_tem_cartao_credito,
              COUNT(t.id_transacao) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL) AS parcelas_pagas,
              COUNT(t.id_transacao) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS parcelas_restantes,
              COALESCE(SUM(t.valor) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL), 0) AS valor_pago,
              MIN(t.data_competencia) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS proxima_parcela_data
       FROM parcelamento p
       LEFT JOIN conta c ON c.id_conta = p.id_conta
       LEFT JOIN transacao t ON t.id_parcelamento = p.id_parcelamento AND t.excluido_em IS NULL
       WHERE p.id_parcelamento = $1
       GROUP BY p.id_parcelamento, c.id_conta`,
      [idParcelamento]
    );

    return {
      success: true,
      parcelamento: toParcelamentoEntity(aggRes.rows[0]),
    };
  });
}

export async function pagarParcelaRecord(
  idUsuario: number,
  idParcelamento: number,
  idTransacao?: number,
  ator: 'usuario' | 'agente' = 'usuario'
) {
  const targetRes = idTransacao
    ? await query(
        `SELECT id_transacao FROM transacao
         WHERE id_transacao = $1 AND id_parcelamento = $2 AND id_usuario = $3 AND status = 'pendente' AND excluido_em IS NULL
         LIMIT 1`,
        [idTransacao, idParcelamento, idUsuario]
      )
    : await query(
        `SELECT id_transacao FROM transacao
         WHERE id_parcelamento = $1 AND id_usuario = $2 AND status = 'pendente' AND numero_parcela IS NOT NULL AND excluido_em IS NULL
         ORDER BY numero_parcela ASC
         LIMIT 1`,
        [idParcelamento, idUsuario]
      );

  if (targetRes.rows.length === 0) {
    throw new Error('Nenhuma parcela pendente encontrada para este parcelamento.');
  }

  const transacao = await updateTransactionStatusRecord(
    idUsuario,
    Number(targetRes.rows[0].id_transacao),
    'confirmada',
    ator
  );

  const aggRes = await query(
    `SELECT p.*,
            c.nome AS conta_nome,
            c.cor AS conta_cor,
            c.instituicao AS conta_instituicao,
            c.tem_cartao_credito AS conta_tem_cartao_credito,
            COUNT(t.id_transacao) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL) AS parcelas_pagas,
            COUNT(t.id_transacao) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS parcelas_restantes,
            COALESCE(SUM(t.valor) FILTER (WHERE t.status = 'confirmada' AND t.numero_parcela IS NOT NULL), 0) AS valor_pago,
            MIN(t.data_competencia) FILTER (WHERE t.status = 'pendente' AND t.numero_parcela IS NOT NULL) AS proxima_parcela_data
     FROM parcelamento p
     LEFT JOIN conta c ON c.id_conta = p.id_conta
     LEFT JOIN transacao t ON t.id_parcelamento = p.id_parcelamento AND t.excluido_em IS NULL
     WHERE p.id_parcelamento = $1 AND p.id_usuario = $2
     GROUP BY p.id_parcelamento, c.id_conta`,
    [idParcelamento, idUsuario]
  );

  return {
    success: true,
    parcelamento: aggRes.rows[0] ? toParcelamentoEntity(aggRes.rows[0]) : null,
    transacao,
  };
}

export async function deleteParcelamentoRecord(
  idUsuario: number,
  idParcelamento: number,
  ator: 'usuario' | 'agente' = 'usuario'
) {
  return await withTransaction(async (client: PoolClient) => {
    const checkRes = await client.query(
      'SELECT * FROM parcelamento WHERE id_parcelamento = $1 AND id_usuario = $2 AND ativa = true',
      [idParcelamento, idUsuario]
    );
    if (checkRes.rows.length === 0) {
      return null;
    }
    const current = checkRes.rows[0];

    await client.query(
      'UPDATE parcelamento SET ativa = false WHERE id_parcelamento = $1 AND id_usuario = $2',
      [idParcelamento, idUsuario]
    );

    const pendentes = await client.query(
      `SELECT id_fatura, SUM(valor) as soma
       FROM transacao
       WHERE id_parcelamento = $1 AND status = 'pendente' AND id_fatura IS NOT NULL
       GROUP BY id_fatura`,
      [idParcelamento]
    );
    for (const r of pendentes.rows) {
      if (r.id_fatura && Number(r.soma) > 0) {
        await client.query(
          'UPDATE fatura_cartao SET valor_total = GREATEST(0, valor_total - $1) WHERE id_fatura = $2',
          [Number(r.soma), Number(r.id_fatura)]
        );
      }
    }

    await client.query("DELETE FROM transacao WHERE id_parcelamento = $1 AND status = 'pendente'", [idParcelamento]);

    await client.query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_antes, dados_depois)
       VALUES ($1, $2::ator_auditoria, 'excluir', 'parcelamento', $3, $4::jsonb, '{"ativa": false}'::jsonb)`,
      [idUsuario, ator, idParcelamento, JSON.stringify(current)]
    );

    return true;
  });
}
