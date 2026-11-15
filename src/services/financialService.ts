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

  const ins = await query(
    `INSERT INTO conta (
       id_usuario, nome, tipo, instituicao, saldo_inicial, moeda,
       limite_credito, dia_fechamento_fatura, dia_vencimento_fatura, cor, ativa
     ) VALUES ($1, $2, $3::tipo_conta, $4, $5, $6, $7, $8, $9, $10, true)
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
      JSON.stringify({ nome: conta.NOME, tipo: conta.TIPO_CONTA, saldoInicial: conta.SALDO_INICIAL }),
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
