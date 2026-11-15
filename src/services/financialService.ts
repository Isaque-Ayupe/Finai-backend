import { PoolClient } from 'pg';
import { query, withTransaction } from '../config/db';
import {
  toCategoriaEntity,
  toContaEntity,
  toEnrichedTransaction,
  toMetaEntity,
  toNotificacaoEntity,
  toOrcamentoEntity,
  toStatusV2,
} from '../adapters/legacyMapper';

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

export async function listEnrichedTransactions(
  idUsuario: number,
  filters?: { tipo?: string; idCategoria?: number; idConta?: number; limit?: number }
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

    const txIns = await client.query(
      `INSERT INTO transacao (
         id_usuario, id_conta, id_categoria, tipo, valor, moeda, valor_conta,
         data_competencia, data_efetivacao, descricao, forma_pagamento, status, origem
       ) VALUES ($1, $2, $3, $4::tipo_transacao, $5, 'BRL', $5, $6, $6, $7, $8::forma_pagamento, $9::status_transacao, $10::origem_transacao)
       RETURNING id_transacao`,
      [
        input.idUsuario,
        targetAccountId,
        targetCategoryId,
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

export async function getFinancialMetrics(idUsuario: number) {
  const [txs, contas] = await Promise.all([
    listEnrichedTransactions(idUsuario),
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
