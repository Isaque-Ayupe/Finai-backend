import { GoogleGenAI, Type, FunctionDeclaration } from '@google/genai';
import { query } from '../config/db';
import { toIsoDateTime } from '../adapters/legacyMapper';
import {
  createContaRecord,
  createMetaRecord,
  createTransactionRecord,
  deleteContaRecord,
  deleteMetaRecord,
  deleteTransactionRecord,
  getFinancialMetrics,
  getFullUserContext,
  listCategorias,
  listContas,
  listEnrichedTransactions,
  listMetas,
  listOrcamentosWithSpent,
  updateMetaProgressRecord,
} from './financialService';

export interface ToolRecord {
  toolName: string;
  status: 'success' | 'error';
  resultSummary?: string;
  data?: any;
}

export interface ChatMessageDTO {
  id: string;
  sender: 'user' | 'gerente' | 'system';
  content: string;
  timestamp: string;
  isAudio?: boolean;
  audioDurationSeconds?: number;
  toolInvocations?: ToolRecord[];
  interactiveCard?: {
    type: 'transaction' | 'goal' | 'chart_summary';
    title: string;
    subtitle: string;
    amount?: number;
    category?: string;
    badge?: string;
  };
}

function formatBRL(val: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(val);
}

function normalizePtBrToken(token: string): number {
  const cleaned = token.trim();
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
    return parseFloat(cleaned.replace(/\./g, '').replace(',', '.'));
  }
  return parseFloat(cleaned.replace(',', '.'));
}

function parseAmountFromText(text: string): number | null {
  const currencyMatch = text.match(/r\$\s*(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i);
  if (currencyMatch) {
    const val = normalizePtBrToken(currencyMatch[1]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  const strippedNonMoney = text.replace(
    /\b\d+(?:[.,]\d+)?\s*(?:%|por\s*cento|mes(?:es)?|m[êe]s|dias?|anos?|parcelas?|vezes|x)\b/gi,
    ' '
  );
  const numMatch = strippedNonMoney.match(/\b(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\b/);
  if (!numMatch) return null;
  const val = normalizePtBrToken(numMatch[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

function parseMonthsFromText(text: string): number | null {
  const match = text.match(/\b(\d+)\s*(?:mes(?:es)?|m[êe]s)\b/i);
  if (match) {
    const n = parseInt(match[1], 10);
    return n > 0 && n <= 360 ? n : null;
  }
  const yearMatch = text.match(/\b(\d+)\s*(?:anos?)\b/i);
  if (yearMatch) {
    const n = parseInt(yearMatch[1], 10) * 12;
    return n > 0 && n <= 360 ? n : null;
  }
  return null;
}

function parsePercentageFromText(text: string): number | null {
  const match = text.match(/(\d+(?:[.,]\d+)?)\s*(?:%|por\s*cento)/i);
  if (!match) return null;
  const val = parseFloat(match[1].replace(',', '.'));
  return Number.isFinite(val) && val > 0 ? val : null;
}

function extractCleanDescription(userText: string, tipo: 'receita' | 'despesa', accountName?: string): string {
  let cleaned = userText
    .replace(/^(por favor|oi|ol[áa]|finai|gerente|e[ií])[\s,]*/gi, '')
    .replace(/r\$\s*\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\br\$\s*\d+(?:[.,]\d{1,2})?/gi, '')
    .replace(/\b(registre|registra|lance|lan[çc]a|adicione|adiciona|cadastre|insira|anote|coloque)\b/gi, '')
    .replace(/\b(uma?|nova?|novo)\s+(entrada|sa[íi]da|despesa|receita|gasto|lan[çc]amento)\b/gi, '')
    .replace(/\b(entrada|sa[íi]da|despesa|receita|gasto|lan[çc]amento)\b/gi, '')
    .replace(/\b(no valor de|valor de|reais|pila|na categoria|categoria)\b/gi, '');

  if (accountName) {
    const tokens = accountName
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3);
    for (const tok of tokens) {
      cleaned = cleaned.replace(new RegExp(`\\b(no|na|do|da|em)?\\s*${tok}\\b`, 'gi'), '');
    }
  }

  cleaned = cleaned
    .replace(/\b(hoje|ontem|agora|por favor)\b/gi, '')
    .replace(/^\s*(de|da|do|no|na|em|para|pra|com)\s+/i, (match, prep) => {
      const p = String(prep).toLowerCase();
      return p === 'em' || p === 'no' || p === 'na' ? `${p} ` : '';
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || /^[\d.,\s-]+$/.test(cleaned)) {
    return tipo === 'receita' ? 'Entrada via Gerente IA' : 'Despesa via Gerente IA';
  }

  if (/^(em|no|na)\s+/i.test(cleaned)) {
    const prefix = tipo === 'receita' ? 'Entrada' : 'Saída';
    return `${prefix} ${cleaned.toLowerCase()}`.slice(0, 80);
  }

  return (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)).slice(0, 80);
}

async function resolveAccountForUser(idUsuario: number, hint?: string) {
  const contas = await listContas(idUsuario);
  if (contas.length === 0) return undefined;

  if (hint) {
    const lower = hint.toLowerCase();
    const matched = contas.find((c) => {
      const name = c.NOME.toLowerCase();
      const inst = (c.INSTITUICAO || '').toLowerCase();
      return (
        lower.includes(name) ||
        (inst && lower.includes(inst)) ||
        name
          .split(/\s+/)
          .filter((w) => w.length >= 4)
          .some((w) => lower.includes(w))
      );
    });
    if (matched) return matched;
  }

  return (
    contas.find((c) => c.TIPO_CONTA === 'corrente' || c.TIPO_CONTA === 'poupanca' || c.TIPO_CONTA === 'carteira') ||
    contas[0]
  );
}

function resolveCategoryId(
  categorias: Array<{ ID_CATEGORIA: number; NOME: string; TIPO: 'E' | 'S' }>,
  tipo: 'receita' | 'despesa',
  text: string
): number {
  const lower = text.toLowerCase();
  const desiredType: 'E' | 'S' = tipo === 'receita' ? 'E' : 'S';

  const sameTypeMatch = categorias.find((c) => c.TIPO === desiredType && lower.includes(c.NOME.toLowerCase()));
  if (sameTypeMatch) return sameTypeMatch.ID_CATEGORIA;

  if (tipo === 'receita') {
    if (/(sal[áa]rio|holerite|pagamento|mensal)/.test(lower)) return 8;
    if (/(freela|b[ôo]nus|bonus|extra|venda|casa|pix|receb|reembols)/.test(lower)) return 9;
    return 8;
  }

  if (/(almo[çc]|jantar|uber eats|ifood|restaurante|mercado|supermercado|caf[ée]|padaria|lanche|comida|a[çc]ougue)/.test(lower))
    return 1;
  if (/(casa|moradia|aluguel|condom[ií]nio|luz|energia|[áa]gua|internet|iptu|g[áa]s|faxina)/.test(lower)) return 2;
  if (/(uber|99|gasolina|combust|[ôo]nibus|metr[ôo]|estacion|ped[áa]gio|transporte)/.test(lower)) return 3;
  if (/(cinema|netflix|spotify|lazer|show|bar|viagem|jogo)/.test(lower)) return 4;
  if (/(curso|faculdade|livro|escola|educa[çc]|ingles|ingl[êe]s)/.test(lower)) return 5;
  if (/(farm[áa]cia|m[ée]dico|consulta|sa[úu]de|dentista|exame|rem[ée]dio|academia)/.test(lower)) return 6;
  if (/(invest|cdb|tesouro|a[çc][õo]es|fii|cripto|poupan)/.test(lower)) return 7;

  return 10;
}

async function ensureSessionForUser(idUsuario: number): Promise<{ idAgente: number; idSessao: number }> {
  const existing = await query(
    `SELECT a.id_agente, s.id_sessao
     FROM ia_agente a
     LEFT JOIN ia_sessao s ON s.id_agente = a.id_agente
     WHERE a.id_usuario = $1 AND a.ativo = true
     ORDER BY s.iniciada_em DESC NULLS LAST, a.id_agente ASC
     LIMIT 1`,
    [idUsuario]
  );

  let idAgente: number;
  let idSessao: number | null = null;

  if (existing.rows.length > 0) {
    idAgente = Number(existing.rows[0].id_agente);
    idSessao = existing.rows[0].id_sessao ? Number(existing.rows[0].id_sessao) : null;
  } else {
    const uRes = await query('SELECT nome FROM usuario WHERE id_usuario = $1', [idUsuario]);
    const userName = uRes.rows[0]?.nome || 'Cliente';
    const agRes = await query(
      `INSERT INTO ia_agente (id_usuario, id_modelo, tipo, versao_prompt, configuracao, ativo)
       VALUES ($1, 1, 'geral', 2, '{"tom": "consultivo_estrategico", "escopo": "completo"}'::jsonb, true)
       RETURNING id_agente`,
      [idUsuario]
    );
    idAgente = Number(agRes.rows[0].id_agente);
    const sRes = await query(
      `INSERT INTO ia_sessao (id_agente, canal, resumo) VALUES ($1, 'web', 'Sessão FinAI') RETURNING id_sessao`,
      [idAgente]
    );
    idSessao = Number(sRes.rows[0].id_sessao);
    await query(
      `INSERT INTO ia_mensagem (id_sessao, id_modelo, sequencia, papel, conteudo, tokens_entrada, tokens_saida, latencia_ms)
       VALUES ($1, 1, 1, 'agente', $2, 0, 40, 100)`,
      [
        idSessao,
        `Olá, ${userName}! Sou seu Gerente Financeiro FinAI com acesso completo ao sistema. Posso registrar entradas e saídas, gerenciar metas e contas, auditar orçamentos e gerar insights com base nos seus objetivos.`,
      ]
    );
  }

  if (!idSessao) {
    const sRes = await query(
      `INSERT INTO ia_sessao (id_agente, canal, resumo) VALUES ($1, 'web', 'Sessão FinAI') RETURNING id_sessao`,
      [idAgente]
    );
    idSessao = Number(sRes.rows[0].id_sessao);
  }

  return { idAgente, idSessao };
}

export async function getChatHistory(idUsuario: number): Promise<ChatMessageDTO[]> {
  const { idSessao } = await ensureSessionForUser(idUsuario);

  const msgRes = await query(
    `SELECT * FROM ia_mensagem WHERE id_sessao = $1 ORDER BY sequencia ASC, id_mensagem ASC`,
    [idSessao]
  );

  if (msgRes.rows.length === 0) return [];

  const msgIds = msgRes.rows.map((m) => Number(m.id_mensagem));
  const callRes = await query(
    `SELECT * FROM ia_chamada_ferramenta WHERE id_mensagem = ANY($1::bigint[]) ORDER BY id_chamada ASC`,
    [msgIds]
  );

  const callsByMsg = new Map<number, any[]>();
  for (const c of callRes.rows) {
    const id = Number(c.id_mensagem);
    const arr = callsByMsg.get(id) || [];
    arr.push(c);
    callsByMsg.set(id, arr);
  }

  return msgRes.rows.map((m) => {
    const msgCalls = callsByMsg.get(Number(m.id_mensagem)) || [];
    let interactiveCard: ChatMessageDTO['interactiveCard'];

    const toolInvocations: ToolRecord[] = msgCalls.map((c) => {
      const resultObj = c.resultado || {};
      if (!interactiveCard && resultObj.interactiveCard) {
        interactiveCard = resultObj.interactiveCard;
      }
      return {
        toolName: String(c.ferramenta),
        status: c.status === 'erro' || c.status === 'timeout' ? 'error' : 'success',
        resultSummary: resultObj.summary || undefined,
        data: resultObj.payload,
      };
    });

    return {
      id: String(m.id_mensagem),
      sender: m.papel === 'usuario' ? 'user' : m.papel === 'sistema' ? 'system' : 'gerente',
      content: String(m.conteudo),
      timestamp: toIsoDateTime(m.criado_em),
      ...(toolInvocations.length > 0 ? { toolInvocations } : {}),
      ...(interactiveCard ? { interactiveCard } : {}),
    };
  });
}

function computeSuggestedContribution(saldoLiquido: number, rendaEstimada: number): number {
  const raw =
    saldoLiquido >= 400
      ? Math.round(saldoLiquido * 0.5)
      : rendaEstimada > 0
      ? Math.round(rendaEstimada * 0.2)
      : 1000;
  return Math.max(200, raw);
}

async function generateContextualInsightsData(idUsuario: number) {
  const ctx = await getFullUserContext(idUsuario);
  const nome = ctx.snapshot?.pessoa?.Nome?.split(' ')[0] || 'Cliente';
  const perfilInvestidor = ctx.snapshot?.perfil?.PERFIL || 'moderado';
  const rendaEstimada = Number(ctx.snapshot?.perfil?.RENDA_MENSAL_ESTIMADA || 0);
  const contas = ctx.snapshot?.contas || [];
  const metas = ctx.snapshot?.metas || [];
  const c = ctx.metrics.consolidated;
  const topExpenses = ctx.metrics.expensePieData || [];
  const orcamentos = ctx.orcamentos || [];

  const capacidadeAporteBase = computeSuggestedContribution(c.saldoLiquido, rendaEstimada);

  const metasAnalise = metas.map((m) => {
    const restante = Math.max(0, m.VALOR_ALVO - m.VALOR_ATUAL);
    const pct = Math.min(100, Math.round((m.VALOR_ATUAL / Math.max(1, m.VALOR_ALVO)) * 100));
    const mesesComAporte = restante > 0 ? Math.ceil(restante / capacidadeAporteBase) : 0;
    const cobertoPorSaldoLivre = c.saldoLivre >= restante && restante > 0;
    return {
      idMeta: m.ID_META,
      titulo: m.TITULO,
      valorAtual: m.VALOR_ATUAL,
      valorAlvo: m.VALOR_ALVO,
      restante,
      percentual: pct,
      mesesEstimados: mesesComAporte,
      cobertoPorSaldoLivre,
    };
  });

  const orcamentosCriticos = orcamentos
    .map((o) => ({
      categoria: o.categoriaNome,
      gasto: o.gastoAtual,
      limite: o.VALOR_LIMITE,
      pct: o.VALOR_LIMITE > 0 ? Math.round((o.gastoAtual / o.VALOR_LIMITE) * 100) : 0,
    }))
    .filter((o) => o.pct >= 80);

  const recomendacaoPerfil =
    perfilInvestidor === 'conservador'
      ? 'Como seu perfil é Conservador, priorize liquidez diária (Tesouro Selic ou CDB 100%+ do CDI) para proteger suas metas sem volatilidade.'
      : perfilInvestidor === 'arrojado'
      ? 'Como seu perfil é Arrojado, mantenha a reserva em liquidez diária e acelere metas de médio/longo prazo com ETFs, FIIs ou Tesouro IPCA+.'
      : 'Como seu perfil é Moderado, combine renda fixa com liquidez diária para metas curtas e LCI/LCA ou IPCA+ para objetivos acima de 12 meses.';

  return {
    nome,
    perfilInvestidor,
    rendaEstimada,
    contasCount: contas.length,
    contas: contas.map((ct) => ({ nome: ct.NOME, tipo: ct.TIPO_CONTA, saldo: ct.SALDO_INICIAL })),
    consolidated: c,
    topExpenses: topExpenses.slice(0, 3),
    orcamentosCriticos,
    metasAnalise,
    capacidadeAporteBase,
    recomendacaoPerfil,
  };
}

async function runTool(
  idUsuario: number,
  toolName: string,
  args: Record<string, any>
): Promise<{ result: any; dataMutated: boolean }> {
  const start = Date.now();

  if (toolName === 'consultar_metricas_consolidadas') {
    const ctx = await getFullUserContext(idUsuario);
    const contas = ctx.snapshot?.contas || [];
    const metas = ctx.snapshot?.metas || [];
    const perfil = ctx.snapshot?.perfil;
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `Ganhos: ${formatBRL(ctx.metrics.consolidated.totalGanhos)} | Gastos: ${formatBRL(ctx.metrics.consolidated.totalGastos)}`,
        payload: {
          consolidated: ctx.metrics.consolidated,
          topExpenses: ctx.metrics.expensePieData.slice(0, 3),
          contasCount: contas.length,
          metasCount: metas.length,
          perfilInvestidor: perfil?.PERFIL || 'moderado',
          rendaEstimada: perfil?.RENDA_MENSAL_ESTIMADA || 0,
        },
        interactiveCard: {
          type: 'chart_summary' as const,
          title: 'Panorama Financeiro (PostgreSQL)',
          subtitle: `${contas.length} contas ativas · ${metas.length} metas · Perfil ${perfil?.PERFIL || 'moderado'}`,
          amount: ctx.metrics.consolidated.saldoLiquido,
          category: 'Fluxo de Caixa',
          badge: `Livre: ${formatBRL(ctx.metrics.consolidated.saldoLivre)}`,
        },
      },
    };
  }

  if (toolName === 'listar_transacoes_recentes') {
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 5));
    const txs = await listEnrichedTransactions(idUsuario, {
      tipo: args.tipo,
      limit,
    });
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `${txs.length} transações consultadas no PostgreSQL`,
        payload: txs.map((t) => ({
          id: t.id_renda,
          tipo: t.tipo === 'E' ? 'Entrada' : 'Saída',
          valor: t.Valor,
          descricao: t.DESCRICAO,
          categoria: t.categoriaNome,
          conta: t.contaNome,
          data: t.DATA_TRANSACAO,
        })),
      },
    };
  }

  if (toolName === 'criar_transacao_manual') {
    const valor = Number(args.valor || 0);
    const tipo = args.tipo === 'receita' || args.tipo === 'E' ? 'receita' : 'despesa';
    const descricao = String(args.descricao || (tipo === 'receita' ? 'Entrada via Gerente IA' : 'Despesa via Gerente IA')).trim();
    const categorias = await listCategorias(idUsuario);

    const idCategoria = args.idCategoria
      ? Number(args.idCategoria)
      : resolveCategoryId(categorias, tipo, `${descricao} ${args.categoria || ''}`);

    let idConta = args.idConta ? Number(args.idConta) : undefined;
    if (!idConta) {
      const resolvedAcc = await resolveAccountForUser(idUsuario, args.contaNome || descricao);
      if (resolvedAcc) idConta = resolvedAcc.ID_CONTA;
    }

    const created = await createTransactionRecord({
      idUsuario,
      idConta,
      idCategoria,
      tipo,
      valor,
      descricao,
      formaPagamento: args.formaPagamento || 'pix',
      status: 'confirmada',
      origem: 'agente_ia',
    });

    return {
      dataMutated: true,
      result: {
        durationMs: Date.now() - start,
        summary: `${tipo === 'receita' ? 'Entrada' : 'Saída'} de ${formatBRL(valor)} gravada no PostgreSQL (#${created.id_renda})`,
        payload: created,
        interactiveCard: {
          type: 'transaction' as const,
          title: created.DESCRICAO || 'Lançamento Registrado',
          subtitle: `${created.contaNome} · ${created.DATA_TRANSACAO}`,
          amount: created.tipo === 'E' ? created.Valor : -created.Valor,
          category: created.categoriaNome,
          badge: tipo === 'receita' ? 'Entrada Salva no PostgreSQL' : 'Saída Salva no PostgreSQL',
        },
      },
    };
  }

  if (toolName === 'excluir_transacao') {
    let targetId = args.idTransacao ? Number(args.idTransacao) : undefined;
    if (!targetId) {
      const recent = await listEnrichedTransactions(idUsuario, { limit: 15 });
      const search = String(args.descricaoBusca || '').toLowerCase().trim();
      const match = search
        ? recent.find((t) => (t.DESCRICAO || '').toLowerCase().includes(search))
        : recent[0];
      targetId = match?.id_renda;
    }

    if (!targetId) {
      return {
        dataMutated: false,
        result: {
          durationMs: Date.now() - start,
          summary: 'Nenhuma transação encontrada para exclusão',
          payload: { deleted: false },
        },
      };
    }

    const deleted = await deleteTransactionRecord(idUsuario, targetId, 'agente');
    return {
      dataMutated: Boolean(deleted),
      result: {
        durationMs: Date.now() - start,
        summary: deleted
          ? `Transação #${deleted.id_renda} (${deleted.DESCRICAO}) excluída e saldo estornado`
          : 'Transação não encontrada',
        payload: deleted || { deleted: false },
      },
    };
  }

  if (toolName === 'criar_meta_financeira') {
    const titulo = String(args.titulo || 'Nova Meta Financeira').trim();
    const valorAlvo = Number(args.valorAlvo || 1000);
    const valorAtual = Number(args.valorAtual || 0);
    const meses = Number(args.prazoMeses || 0);
    let dataAlvo = args.dataAlvo ? String(args.dataAlvo) : undefined;
    if (!dataAlvo && meses > 0) {
      const target = new Date();
      target.setMonth(target.getMonth() + meses);
      dataAlvo = target.toISOString().split('T')[0];
    }

    const meta = await createMetaRecord(idUsuario, {
      titulo,
      descricao: args.descricao || `Objetivo criado pelo Gerente IA`,
      valorAlvo,
      valorAtual,
      dataAlvo,
      ator: 'agente',
    });

    return {
      dataMutated: true,
      result: {
        durationMs: Date.now() - start,
        summary: `Meta "${meta.TITULO}" (${formatBRL(meta.VALOR_ALVO)}) criada no PostgreSQL`,
        payload: meta,
        interactiveCard: {
          type: 'goal' as const,
          title: meta.TITULO,
          subtitle: meta.DATA_ALVO ? `Alvo até ${meta.DATA_ALVO}` : 'Objetivo ativo no PostgreSQL',
          amount: meta.VALOR_ATUAL,
          category: `Alvo: ${formatBRL(meta.VALOR_ALVO)}`,
          badge: `${Math.round((meta.VALOR_ATUAL / Math.max(1, meta.VALOR_ALVO)) * 100)}% concluído`,
        },
      },
    };
  }

  if (toolName === 'atualizar_progresso_meta') {
    const meta = await updateMetaProgressRecord(idUsuario, {
      idMeta: args.idMeta ? Number(args.idMeta) : undefined,
      tituloBusca: args.tituloBusca ? String(args.tituloBusca) : undefined,
      valorAdicional: args.valorAdicional !== undefined ? Number(args.valorAdicional) : undefined,
      novoValorAtual: args.novoValorAtual !== undefined ? Number(args.novoValorAtual) : undefined,
      novoValorAlvo: args.novoValorAlvo !== undefined ? Number(args.novoValorAlvo) : undefined,
      ator: 'agente',
    });

    if (!meta) {
      return {
        dataMutated: false,
        result: {
          durationMs: Date.now() - start,
          summary: 'Nenhuma meta encontrada para atualização',
          payload: { updated: false },
        },
      };
    }

    const pct = Math.min(100, Math.round((meta.VALOR_ATUAL / Math.max(1, meta.VALOR_ALVO)) * 100));
    return {
      dataMutated: true,
      result: {
        durationMs: Date.now() - start,
        summary: `Meta "${meta.TITULO}" atualizada para ${formatBRL(meta.VALOR_ATUAL)} (${pct}%)`,
        payload: meta,
        interactiveCard: {
          type: 'goal' as const,
          title: meta.TITULO,
          subtitle: `${formatBRL(meta.VALOR_ATUAL)} de ${formatBRL(meta.VALOR_ALVO)}`,
          amount: meta.VALOR_ATUAL,
          category: 'Meta Atualizada',
          badge: `${pct}% concluído`,
        },
      },
    };
  }

  if (toolName === 'excluir_meta_financeira') {
    const deleted = await deleteMetaRecord(idUsuario, {
      idMeta: args.idMeta ? Number(args.idMeta) : undefined,
      tituloBusca: args.tituloBusca ? String(args.tituloBusca) : undefined,
      ator: 'agente',
    });
    return {
      dataMutated: Boolean(deleted),
      result: {
        durationMs: Date.now() - start,
        summary: deleted ? `Meta "${deleted.TITULO}" excluída do PostgreSQL` : 'Meta não encontrada',
        payload: deleted || { deleted: false },
      },
    };
  }

  if (toolName === 'criar_conta_financeira') {
    const conta = await createContaRecord(idUsuario, {
      nome: String(args.nome || 'Nova Conta').trim(),
      tipo: args.tipo || 'corrente',
      instituicao: args.instituicao || args.nome || 'FinAI',
      saldoInicial: Number(args.saldoInicial || 0),
      ator: 'agente',
    });
    return {
      dataMutated: true,
      result: {
        durationMs: Date.now() - start,
        summary: `Conta "${conta.NOME}" criada com saldo ${formatBRL(conta.SALDO_INICIAL)}`,
        payload: conta,
      },
    };
  }

  if (toolName === 'excluir_conta_financeira') {
    const contas = await listContas(idUsuario);
    let targetId = args.idConta ? Number(args.idConta) : undefined;
    if (!targetId && args.nomeBusca) {
      const q = String(args.nomeBusca).toLowerCase();
      const match = contas.find(
        (c) => c.NOME.toLowerCase().includes(q) || (c.INSTITUICAO || '').toLowerCase().includes(q)
      );
      targetId = match?.ID_CONTA;
    }

    const deleted = targetId ? await deleteContaRecord(idUsuario, targetId, 'agente') : null;
    return {
      dataMutated: Boolean(deleted),
      result: {
        durationMs: Date.now() - start,
        summary: deleted ? `Conta "${deleted.NOME}" excluída com sucesso` : 'Conta não encontrada',
        payload: deleted || { deleted: false },
      },
    };
  }

  if (toolName === 'analisar_orcamentos') {
    const orcamentos = await listOrcamentosWithSpent(idUsuario);
    const resumo = orcamentos.map((o) => {
      const pct = o.VALOR_LIMITE > 0 ? Math.round((o.gastoAtual / o.VALOR_LIMITE) * 100) : 0;
      return {
        categoria: o.categoriaNome,
        limite: o.VALOR_LIMITE,
        gasto: o.gastoAtual,
        percentualUtilizado: pct,
        alerta: pct >= 100 ? 'EXCEDIDO' : pct >= 80 ? 'ATENCAO' : 'OK',
      };
    });
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `${resumo.length} orçamentos analisados em tempo real`,
        payload: resumo,
      },
    };
  }

  if (toolName === 'simular_meta_tempo') {
    const [metas, metrics, snapshotCtx] = await Promise.all([
      listMetas(idUsuario),
      getFinancialMetrics(idUsuario),
      getFullUserContext(idUsuario),
    ]);
    const renda = Number(snapshotCtx.snapshot?.perfil?.RENDA_MENSAL_ESTIMADA || 0);
    const baseCapacidade = computeSuggestedContribution(metrics.consolidated.saldoLiquido, renda);
    const aporteMensal = Math.max(200, Number(args.aporteMensal) || baseCapacidade);
    const simulacoes = metas.map((m) => {
      const restante = Math.max(0, m.VALOR_ALVO - m.VALOR_ATUAL);
      const meses = restante > 0 ? Math.ceil(restante / aporteMensal) : 0;
      return {
        titulo: m.TITULO,
        valorAtual: m.VALOR_ATUAL,
        valorAlvo: m.VALOR_ALVO,
        restante,
        mesesEstimados: meses,
        cobertoPorSaldoLivre: metrics.consolidated.saldoLivre >= restante && restante > 0,
      };
    });

    const primeira = simulacoes[0];
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `${simulacoes.length} metas simuladas com aporte de ${formatBRL(aporteMensal)}/mês`,
        payload: { aporteMensal, saldoLivre: metrics.consolidated.saldoLivre, simulacoes },
        ...(primeira
          ? {
              interactiveCard: {
                type: 'goal' as const,
                title: primeira.titulo,
                subtitle: `Aporte base: ${formatBRL(aporteMensal)}/mês · ~${primeira.mesesEstimados} meses restantes`,
                amount: primeira.valorAtual,
                category: 'Projeção de Meta',
                badge: `${Math.round((primeira.valorAtual / Math.max(1, primeira.valorAlvo)) * 100)}% concluído`,
              },
            }
          : {}),
      },
    };
  }

  if (toolName === 'gerar_insights_personalizados') {
    const data = await generateContextualInsightsData(idUsuario);
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `Insights gerados para perfil ${data.perfilInvestidor} com ${data.metasAnalise.length} metas e ${data.contasCount} contas`,
        payload: data,
        interactiveCard: {
          type: 'chart_summary' as const,
          title: 'Diagnóstico & Estratégia Personalizada',
          subtitle: `Perfil ${data.perfilInvestidor} · ${data.metasAnalise.length} objetivos · ${data.contasCount} contas`,
          amount: data.consolidated.saldoLivre,
          category: 'Saldo Livre Total',
          badge:
            data.metasAnalise.length > 0
              ? `Meta principal: ${data.metasAnalise[0].percentual}%`
              : `Aporte sugerido: ${formatBRL(data.capacidadeAporteBase)}/mês`,
        },
      },
    };
  }

  throw new Error(`Ferramenta desconhecida: ${toolName}`);
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'consultar_metricas_consolidadas',
    description: 'Consulta ganhos totais, gastos totais, saldo líquido, saldo livre, perfil do usuário e quantidade de contas/metas no PostgreSQL.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'listar_transacoes_recentes',
    description: 'Lista as transações financeiras mais recentes do usuário no PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        limit: { type: Type.NUMBER, description: 'Quantidade de transações (padrão 5)' },
        tipo: { type: Type.STRING, description: 'Filtro opcional: E (receita/entrada) ou S (despesa/saída)' },
      },
    },
  },
  {
    name: 'criar_transacao_manual',
    description: 'Cria e persiste uma nova entrada (receita) ou saída (despesa) no PostgreSQL atualizando o saldo da conta.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tipo: { type: Type.STRING, description: 'receita ou despesa' },
        valor: { type: Type.NUMBER, description: 'Valor positivo em reais' },
        descricao: { type: Type.STRING, description: 'Descrição curta da transação' },
        contaNome: { type: Type.STRING, description: 'Nome opcional da conta mencionada pelo usuário' },
        formaPagamento: { type: Type.STRING, description: 'pix, credito, debito, dinheiro, boleto' },
      },
      required: ['tipo', 'valor', 'descricao'],
    },
  },
  {
    name: 'excluir_transacao',
    description: 'Exclui/estorna uma transação financeira por ID ou descrição e reverte o impacto no saldo da conta.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        idTransacao: { type: Type.NUMBER, description: 'ID da transação (opcional)' },
        descricaoBusca: { type: Type.STRING, description: 'Trecho da descrição para localizar a transação' },
      },
    },
  },
  {
    name: 'criar_meta_financeira',
    description: 'Cria uma nova meta/objetivo financeiro no PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        titulo: { type: Type.STRING, description: 'Nome da meta (ex: Viagem Europa, Reserva)' },
        valorAlvo: { type: Type.NUMBER, description: 'Valor objetivo total em reais' },
        valorAtual: { type: Type.NUMBER, description: 'Valor inicial já guardado (opcional)' },
        prazoMeses: { type: Type.NUMBER, description: 'Prazo desejado em meses (opcional)' },
      },
      required: ['titulo', 'valorAlvo'],
    },
  },
  {
    name: 'atualizar_progresso_meta',
    description: 'Registra aporte ou atualiza o progresso acumulado de uma meta existente.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tituloBusca: { type: Type.STRING, description: 'Nome ou trecho do título da meta' },
        valorAdicional: { type: Type.NUMBER, description: 'Valor a somar na meta atual' },
        novoValorAtual: { type: Type.NUMBER, description: 'Novo valor acumulado absoluto (opcional)' },
      },
    },
  },
  {
    name: 'excluir_meta_financeira',
    description: 'Exclui uma meta financeira do usuário por ID ou nome.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        idMeta: { type: Type.NUMBER },
        tituloBusca: { type: Type.STRING },
      },
    },
  },
  {
    name: 'criar_conta_financeira',
    description: 'Cria uma nova conta bancária, carteira ou cartão no PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        nome: { type: Type.STRING },
        tipo: { type: Type.STRING, description: 'corrente, poupanca, cartao_credito, carteira ou investimento' },
        saldoInicial: { type: Type.NUMBER },
      },
      required: ['nome'],
    },
  },
  {
    name: 'excluir_conta_financeira',
    description: 'Exclui/desativa uma conta financeira do usuário pelo ID ou nome.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        idConta: { type: Type.NUMBER },
        nomeBusca: { type: Type.STRING },
      },
    },
  },
  {
    name: 'analisar_orcamentos',
    description: 'Analisa o quanto já foi gasto em cada orçamento mensal cadastrado.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'simular_meta_tempo',
    description: 'Simula quanto tempo falta para concluir as metas financeiras com base na capacidade de poupança.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        aporteMensal: { type: Type.NUMBER, description: 'Aporte mensal hipotético em BRL' },
      },
    },
  },
  {
    name: 'gerar_insights_personalizados',
    description: 'Cruza perfil de investidor, renda estimada, contas, transações, orçamentos e metas para gerar recomendações estratégicas.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
];

function extractGoalTitle(text: string): string {
  const clean = text
    .replace(/r\$\s*\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?/gi, '')
    .replace(/\b\d+\s*(?:mes(?:es)?|m[êe]s|anos?)\b/gi, '')
    .replace(
      /\b(monte|crie|criar|nova|novo|um|uma|plano|financeiro|para|eu|juntar|guardar|meta|objetivo|de|no valor de|em|com)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'Novo Objetivo Financeiro';
  return (clean.charAt(0).toUpperCase() + clean.slice(1)).slice(0, 80);
}

function formatInsightsReply(data: Awaited<ReturnType<typeof generateContextualInsightsData>>): string {
  const c = data.consolidated;
  const parts: string[] = [];

  parts.push(
    `**Insights Estratégicos para ${data.nome}** (Perfil **${data.perfilInvestidor}**):\n` +
      `- **Saldo Livre em Contas (${data.contasCount}):** ${formatBRL(c.saldoLivre)}\n` +
      `- **Fluxo de Lançamentos:** +${formatBRL(c.totalGanhos)} entradas · -${formatBRL(c.totalGastos)} saídas · **${formatBRL(c.saldoLiquido)}** líquido`
  );

  if (data.metasAnalise.length > 0) {
    const goalLines = data.metasAnalise.map((m) => {
      const cobertura = m.cobertoPorSaldoLivre
        ? 'Saldo livre já cobre o restante!'
        : `~${m.mesesEstimados} meses aportando ${formatBRL(data.capacidadeAporteBase)}/mês`;
      return `- **${m.titulo}** (${m.percentual}%): ${formatBRL(m.valorAtual)} / ${formatBRL(m.valorAlvo)} · Faltam ${formatBRL(m.restante)} (${cobertura})`;
    });
    parts.push(`**Progresso & Plano nos seus Objetivos:**\n${goalLines.join('\n')}`);
  } else {
    parts.push(
      `**Objetivos:** Você ainda não possui metas cadastradas. Se quiser, diga *"Criar meta de R$ 10.000 para Reserva"* que eu registro agora para você!`
    );
  }

  if (data.topExpenses.length > 0) {
    const top = data.topExpenses[0];
    const saving15 = top.value * 0.15;
    parts.push(
      `**Oportunidade de Economia:** Sua maior categoria de gasto é **${top.name}** (${formatBRL(top.value)}). Reduzindo 15%, você libera **${formatBRL(saving15)}/mês** direto para suas metas.`
    );
  }

  if (data.orcamentosCriticos.length > 0) {
    const alerts = data.orcamentosCriticos.map(
      (o) => `- **${o.categoria}**: ${formatBRL(o.gasto)} de ${formatBRL(o.limite)} (${o.pct}%)`
    );
    parts.push(`**Atenção nos Orçamentos:**\n${alerts.join('\n')}`);
  }

  parts.push(`**Recomendação para seu Perfil:** ${data.recomendacaoPerfil}`);
  return parts.join('\n\n');
}

async function runDeterministicAgent(idUsuario: number, userText: string) {
  const lower = userText.toLowerCase();
  const executed: Array<{ toolName: string; args: any; result: any }> = [];
  let dataMutated = false;

  const isDeleteVerb = /(exclu|apag|remov|delet|estorn|cancel)/.test(lower);
  const isAccountWord = /(conta|cart[aã]o|banco|poupan|carteira)/.test(lower);
  const isGoalWord = /(meta|objetivo|juntar|guardar|plano financeiro|reserva de emerg|quanto tempo)/.test(lower);
  const isTxWord = /(transa[çc]|lan[çc]amento|gasto|despesa|entrada|sa[íi]da|receita|[úu]ltim)/.test(lower);

  // 1. Excluir conta via chat
  if (isDeleteVerb && isAccountWord && !isGoalWord && !isTxWord) {
    const cleanedName = userText
      .replace(/\b(exclu[ai]|apag[ua]e|remov[ae]|delet[ae]|a|o|conta|cart[aã]o|por favor)\b/gi, '')
      .trim();
    const out = await runTool(idUsuario, 'excluir_conta_financeira', { nomeBusca: cleanedName });
    executed.push({ toolName: 'excluir_conta_financeira', args: { nomeBusca: cleanedName }, result: out.result });
    dataMutated = out.dataMutated;
    const reply = out.dataMutated
      ? `Pronto! Excluí a conta **${out.result.payload.NOME}** do banco PostgreSQL.`
      : `Não encontrei uma conta ativa com o nome "${cleanedName || userText}". Você também pode excluir diretamente clicando na lixeira em **Minhas Contas e Cartões** no Dashboard.`;
    return { reply, executed, dataMutated };
  }

  // 2. Criar conta via chat
  if (/(cri[ae]|adicion|abr|cadastr)/.test(lower) && isAccountWord && !isGoalWord && !isTxWord) {
    const saldoInicial = parseAmountFromText(userText) || 0;
    const tipo = lower.includes('poupan')
      ? 'poupanca'
      : lower.includes('invest')
      ? 'investimento'
      : lower.includes('carteira')
      ? 'carteira'
      : lower.includes('cart')
      ? 'cartao_credito'
      : 'corrente';
    const nome =
      userText
        .replace(/r\$\s*\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?/gi, '')
        .replace(/\b(cri[ae]|adicion[ae]|abr[ai]|cadastr[ae]|uma?|nova?|conta|com saldo de|saldo|reais|poupan[çc]a|corrente)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || 'Nova Conta FinAI';
    const out = await runTool(idUsuario, 'criar_conta_financeira', { nome, tipo, saldoInicial });
    executed.push({ toolName: 'criar_conta_financeira', args: { nome, tipo, saldoInicial }, result: out.result });
    dataMutated = out.dataMutated;
    return {
      reply: `Conta **${out.result.payload.NOME}** (${tipo}) criada no PostgreSQL com saldo inicial de **${formatBRL(saldoInicial)}**.`,
      executed,
      dataMutated,
    };
  }

  // 3. Excluir transação via chat
  if (isDeleteVerb && isTxWord && !isGoalWord) {
    const busca = userText
      .replace(/\b(exclu[ai]|apag[ua]e|remov[ae]|delet[ae]|estorn[ae]|cancel[ae]|a|o|[úu]ltima|[úu]ltimo|transa[çc][aã]o|lan[çc]amento|entrada|sa[íi]da|despesa|receita|de|do|da)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const out = await runTool(idUsuario, 'excluir_transacao', { descricaoBusca: busca });
    executed.push({ toolName: 'excluir_transacao', args: { descricaoBusca: busca }, result: out.result });
    dataMutated = out.dataMutated;
    const reply = out.dataMutated
      ? `Excluí a transação **${out.result.payload.DESCRICAO}** (${formatBRL(out.result.payload.Valor)}) e estornei o saldo da conta no PostgreSQL.`
      : 'Não encontrei uma transação ativa correspondente para excluir.';
    return { reply, executed, dataMutated };
  }

  // 4. Gestão completa de Metas e Objetivos (excluir / aportar / criar / simular & auxiliar)
  if (isGoalWord) {
    const amount = parseAmountFromText(userText);

    if (isDeleteVerb) {
      const tituloBusca = extractGoalTitle(
        userText.replace(/\b(exclu[ai]|apag[ua]e|remov[ae]|delet[ae]|cancel[ae])\b/gi, '')
      );
      const out = await runTool(idUsuario, 'excluir_meta_financeira', { tituloBusca });
      executed.push({ toolName: 'excluir_meta_financeira', args: { tituloBusca }, result: out.result });
      dataMutated = out.dataMutated;
      return {
        reply: out.dataMutated
          ? `Meta **${out.result.payload.TITULO}** removida do banco de dados.`
          : `Não localizei uma meta ativa correspondente a "${tituloBusca}".`,
        executed,
        dataMutated,
      };
    }

    const isAporteIntent = /(aport|guard|depos|acrescent|som[ae]|adicion.*na meta|coloc.*na meta|atualiz.*meta)/.test(lower);
    if (isAporteIntent && amount !== null && !/(cri[ae]|nova meta)/.test(lower)) {
      const tituloBusca = extractGoalTitle(
        userText.replace(/\b(aport[ae]|guard[ae]|depos[ií]t[ae]|acrescent[ae]|som[ae]|atualiz[ae]|na|no)\b/gi, '')
      );
      const out = await runTool(idUsuario, 'atualizar_progresso_meta', {
        tituloBusca,
        valorAdicional: amount,
      });
      executed.push({
        toolName: 'atualizar_progresso_meta',
        args: { tituloBusca, valorAdicional: amount },
        result: out.result,
      });
      dataMutated = out.dataMutated;
      if (out.dataMutated) {
        const m = out.result.payload;
        const pct = Math.min(100, Math.round((m.VALOR_ATUAL / Math.max(1, m.VALOR_ALVO)) * 100));
        return {
          reply:
            `Aporte de **${formatBRL(amount)}** registrado na meta **${m.TITULO}**!\n\n` +
            `Progresso atualizado: **${formatBRL(m.VALOR_ATUAL)}** de **${formatBRL(m.VALOR_ALVO)}** (**${pct}%**).`,
          executed,
          dataMutated,
        };
      }
    }

    const isCreateGoalIntent =
      amount !== null && /(cri[ae]|mont[ae]|defin|nov[ao]|juntar|cadastr|estabelec|plano)/.test(lower);
    if (isCreateGoalIntent && amount !== null) {
      const prazoMeses = parseMonthsFromText(userText);
      const titulo = extractGoalTitle(userText);
      const existingMetas = await listMetas(idUsuario);
      const alreadyExists = existingMetas.some((m) => m.TITULO.toLowerCase() === titulo.toLowerCase());

      if (!alreadyExists) {
        const createOut = await runTool(idUsuario, 'criar_meta_financeira', {
          titulo,
          valorAlvo: amount,
          prazoMeses: prazoMeses || undefined,
        });
        executed.push({
          toolName: 'criar_meta_financeira',
          args: { titulo, valorAlvo: amount, prazoMeses },
          result: createOut.result,
        });
        dataMutated = true;
      }

      const aporteSugerido = prazoMeses ? Math.ceil(amount / prazoMeses) : undefined;
      const simOut = await runTool(idUsuario, 'simular_meta_tempo', { aporteMensal: aporteSugerido });
      executed.push({
        toolName: 'simular_meta_tempo',
        args: { aporteMensal: aporteSugerido },
        result: simOut.result,
      });

      const insightOut = await runTool(idUsuario, 'gerar_insights_personalizados', {});
      executed.push({ toolName: 'gerar_insights_personalizados', args: {}, result: insightOut.result });

      const mensalStr = aporteSugerido
        ? `Aportando **${formatBRL(aporteSugerido)}/mês**, você alcança **${formatBRL(amount)}** em **${prazoMeses} meses**.`
        : `Simulei o prazo considerando sua capacidade atual de aporte (**${formatBRL(simOut.result.payload.aporteMensal)}/mês**).`;

      const saldoNote =
        insightOut.result.payload.consolidated.saldoLivre >= amount
          ? `Com seu saldo livre atual (**${formatBRL(insightOut.result.payload.consolidated.saldoLivre)}**), você já tem liquidez para acelerar ou quitar essa meta.`
          : mensalStr;

      return {
        reply:
          `${alreadyExists ? `Analisei sua meta **${titulo}**` : `Criei a meta **${titulo}** (**${formatBRL(amount)}**) no PostgreSQL`}!\n\n` +
          `${mensalStr} ${saldoNote}`,
        executed,
        dataMutated,
      };
    }

    // Auxiliar / analisar metas existentes com base no contexto completo
    const [goalOut, insightOut] = await Promise.all([
      runTool(idUsuario, 'simular_meta_tempo', {}),
      runTool(idUsuario, 'gerar_insights_personalizados', {}),
    ]);
    executed.push({ toolName: 'simular_meta_tempo', args: {}, result: goalOut.result });
    executed.push({ toolName: 'gerar_insights_personalizados', args: {}, result: insightOut.result });

    return {
      reply: formatInsightsReply(insightOut.result.payload),
      executed,
      dataMutated,
    };
  }

  // 5. Registrar Entradas (receita) ou Saídas (despesa) em linguagem natural
  const amount = parseAmountFromText(userText);
  const isReceita = /(entrada|recebi|sal[áa]rio|freela|freelance|ganhei|entrou|receita|renda|b[ôo]nus|bonus|reembols|depositaram|pix recebido)/.test(
    lower
  );
  const isDespesa = /(sa[íi]da|gastei|paguei|comprei|despesa|gasto|d[ée]bito|fatura|boleto|almo[çc]|jantar|caf[ée]|padaria|mercado|uber|99|farm[áa]cia|conta de)/.test(
    lower
  );
  const hasRegisterVerb = /(registr|lanc|lan[çc]|adicion|inser|anot|coloc|cadastr)/.test(lower);
  const isPureSimulation = /(simul|rendendo|selic|cdi|juros|ao ano)/.test(lower) && !isReceita && !isDespesa && !hasRegisterVerb;

  if (amount !== null && !isPureSimulation && (isReceita || isDespesa || hasRegisterVerb)) {
    const tipo: 'receita' | 'despesa' = isReceita ? 'receita' : 'despesa';
    const targetAcc = await resolveAccountForUser(idUsuario, userText);
    const descricao = extractCleanDescription(userText, tipo, targetAcc?.NOME);

    const args = {
      tipo,
      valor: amount,
      descricao,
      contaNome: targetAcc?.NOME,
      idConta: targetAcc?.ID_CONTA,
      formaPagamento: lower.includes('crédito') || lower.includes('credito') ? 'credito' : lower.includes('débito') || lower.includes('debito') ? 'debito' : 'pix',
    };

    const out = await runTool(idUsuario, 'criar_transacao_manual', args);
    executed.push({ toolName: 'criar_transacao_manual', args, result: out.result });
    dataMutated = out.dataMutated;

    const metricsOut = await runTool(idUsuario, 'consultar_metricas_consolidadas', {});
    executed.push({ toolName: 'consultar_metricas_consolidadas', args: {}, result: metricsOut.result });

    const created = out.result.payload;
    const m = metricsOut.result.payload.consolidated;
    const reply =
      `Registrei sua **${tipo === 'receita' ? 'entrada' : 'saída'}** de **${formatBRL(amount)}** ("${created.DESCRICAO}") na conta **${created.contaNome}** (${created.categoriaNome}).\n\n` +
      `Panorama atualizado no FINai:\n` +
      `- **Entradas:** ${formatBRL(m.totalGanhos)}\n` +
      `- **Saídas:** ${formatBRL(m.totalGastos)}\n` +
      `- **Saldo Livre em Contas:** ${formatBRL(m.saldoLivre)}`;

    return { reply, executed, dataMutated };
  }

  // 6. Simulador de Investimentos (juros compostos com perfil)
  if (/(simul|rendendo|selic|cdi|juros|ao ano)/.test(lower)) {
    const ctxOut = await runTool(idUsuario, 'gerar_insights_personalizados', {});
    executed.push({ toolName: 'gerar_insights_personalizados', args: {}, result: ctxOut.result });

    const data = ctxOut.result.payload;
    const aporte = amount || data.capacidadeAporteBase || 500;
    const taxaAnual = parsePercentageFromText(userText) || 11;
    const meses = parseMonthsFromText(userText) || 12;
    const taxaMensal = Math.pow(1 + taxaAnual / 100, 1 / 12) - 1;
    const totalInvestido = aporte * meses;
    const montante = aporte * ((Math.pow(1 + taxaMensal, meses) - 1) / taxaMensal);
    const rendimento = montante - totalInvestido;

    return {
      reply:
        `**Simulação de Rendimento (${meses} meses a ${taxaAnual}% a.a.):**\n` +
        `- **Aporte mensal:** ${formatBRL(aporte)}\n` +
        `- **Total aportado:** ${formatBRL(totalInvestido)}\n` +
        `- **Juros estimados:** +${formatBRL(rendimento)}\n` +
        `- **Montante final:** **${formatBRL(montante)}**\n\n` +
        `${data.recomendacaoPerfil}`,
      executed,
      dataMutated,
    };
  }

  // 7. Orçamentos
  if (/(or[çc]amento|orcamento|limite|estour)/.test(lower)) {
    const [budOut, metricsOut] = await Promise.all([
      runTool(idUsuario, 'analisar_orcamentos', {}),
      runTool(idUsuario, 'consultar_metricas_consolidadas', {}),
    ]);
    executed.push({ toolName: 'analisar_orcamentos', args: {}, result: budOut.result });
    executed.push({ toolName: 'consultar_metricas_consolidadas', args: {}, result: metricsOut.result });

    const rows: any[] = budOut.result.payload;
    const lines = rows.map(
      (r) => `- **${r.categoria}**: ${formatBRL(r.gasto)} / ${formatBRL(r.limite)} (${r.percentualUtilizado}% · ${r.alerta})`
    );
    const reply =
      rows.length > 0
        ? `Aqui está a auditoria dos seus **orçamentos mensais** no PostgreSQL:\n\n${lines.join('\n')}`
        : 'Você ainda não possui orçamentos mensais cadastrados. Use suas metas e limites para acompanhar suas categorias!';
    return { reply, executed, dataMutated };
  }

  // 8. Extrato / listar transações recentes
  if (/(transa[çc]|transac|extrato|[úu]ltimas|ultimas|hist[óo]rico|movimenta[çc]|compras)/.test(lower)) {
    const [txOut, metricsOut] = await Promise.all([
      runTool(idUsuario, 'listar_transacoes_recentes', { limit: 8 }),
      runTool(idUsuario, 'consultar_metricas_consolidadas', {}),
    ]);
    executed.push({ toolName: 'listar_transacoes_recentes', args: { limit: 8 }, result: txOut.result });
    executed.push({ toolName: 'consultar_metricas_consolidadas', args: {}, result: metricsOut.result });

    const list: any[] = txOut.result.payload;
    if (list.length === 0) {
      return {
        reply:
          'Você ainda não tem transações registradas. Experimente enviar *"uma entrada de R$ 200 de freelance"* ou *"gastei R$ 35 no almoço"*!',
        executed,
        dataMutated,
      };
    }

    const lines = list.map(
      (t) => `- **${t.descricao}** (${t.categoria} · ${t.conta}) — ${t.tipo === 'Entrada' ? '+' : '-'}${formatBRL(t.valor)} em ${t.data}`
    );
    return {
      reply: `Consultei suas **${list.length} transações mais recentes** no PostgreSQL:\n\n${lines.join('\n')}`,
      executed,
      dataMutated,
    };
  }

  // 9. Insights personalizados completos com contexto do usuário (default / auxílio / economia / objetivos)
  const [insightOut, txOut] = await Promise.all([
    runTool(idUsuario, 'gerar_insights_personalizados', {}),
    runTool(idUsuario, 'listar_transacoes_recentes', { limit: 5 }),
  ]);
  executed.push({ toolName: 'gerar_insights_personalizados', args: {}, result: insightOut.result });
  executed.push({ toolName: 'listar_transacoes_recentes', args: { limit: 5 }, result: txOut.result });

  return {
    reply: formatInsightsReply(insightOut.result.payload),
    executed,
    dataMutated,
  };
}

function buildSystemContextPrompt(ctxData: Awaited<ReturnType<typeof generateContextualInsightsData>>): string {
  const metasResumo =
    ctxData.metasAnalise.length > 0
      ? ctxData.metasAnalise
          .map((m) => `"${m.titulo}" (${formatBRL(m.valorAtual)}/${formatBRL(m.valorAlvo)}, falta ${formatBRL(m.restante)})`)
          .join('; ')
      : 'Nenhuma meta ativa';
  const contasResumo =
    ctxData.contas.length > 0
      ? ctxData.contas.map((c) => `${c.nome} (${c.tipo}: ${formatBRL(c.saldo)})`).join('; ')
      : 'Nenhuma conta';

  return (
    `Você é o Gerente Financeiro FinAI (português BR). Você tem acesso completo de leitura e escrita a todo o sistema via ferramentas SQL.\n` +
    `Contexto em tempo real do usuário (${ctxData.nome}):\n` +
    `- Perfil de investidor: ${ctxData.perfilInvestidor} | Renda estimada: ${formatBRL(ctxData.rendaEstimada)}\n` +
    `- Saldo livre em contas: ${formatBRL(ctxData.consolidated.saldoLivre)} | Ganhos: ${formatBRL(ctxData.consolidated.totalGanhos)} | Gastos: ${formatBRL(ctxData.consolidated.totalGastos)}\n` +
    `- Contas: ${contasResumo}\n` +
    `- Objetivos/Metas: ${metasResumo}\n` +
    `Regras: Sempre execute as ferramentas apropriadas para registrar entradas/saídas, criar/atualizar/excluir metas, gerenciar contas ou gerar insights baseados nesses objetivos e dados reais.`
  );
}

export async function processUserChatMessage(
  idUsuario: number,
  content: string,
  options?: { isAudio?: boolean; audioDurationSeconds?: number }
) {
  const startTime = Date.now();
  const { idSessao } = await ensureSessionForUser(idUsuario);

  const seqRes = await query('SELECT COALESCE(MAX(sequencia), 0) AS max_seq FROM ia_mensagem WHERE id_sessao = $1', [
    idSessao,
  ]);
  const userSeq = Number(seqRes.rows[0].max_seq) + 1;

  const userMsgIns = await query(
    `INSERT INTO ia_mensagem (id_sessao, id_modelo, sequencia, papel, conteudo, tokens_entrada, tokens_saida, latencia_ms)
     VALUES ($1, 1, $2, 'usuario', $3, $4, 0, 0)
     RETURNING *`,
    [idSessao, userSeq, content.trim(), Math.ceil(content.length / 4)]
  );
  const userMsgRow = userMsgIns.rows[0];

  let replyText = '';
  let executed: Array<{ toolName: string; args: any; result: any }> = [];
  let dataMutated = false;

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (apiKey) {
    try {
      const ctxData = await generateContextualInsightsData(idUsuario);
      const ai = new GoogleGenAI({ apiKey });
      const first = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: `${buildSystemContextPrompt(ctxData)}\n\nMensagem do usuário: ${content}`,
        config: {
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        },
      });

      const fnCalls = first.functionCalls || [];
      if (fnCalls.length > 0) {
        const toolResponses: any[] = [];
        for (const call of fnCalls) {
          const out = await runTool(idUsuario, String(call.name), (call.args as any) || {});
          executed.push({ toolName: String(call.name), args: call.args || {}, result: out.result });
          if (out.dataMutated) dataMutated = true;
          toolResponses.push({ name: call.name, response: out.result.payload });
        }

        const followUp = await ai.models.generateContent({
          model: 'gemini-2.5-flash',
          contents: [
            { role: 'user', parts: [{ text: `${buildSystemContextPrompt(ctxData)}\n\nMensagem: ${content}` }] },
            { role: 'model', parts: fnCalls.map((fc) => ({ functionCall: fc })) },
            {
              role: 'user',
              parts: toolResponses.map((tr) => ({
                functionResponse: { name: tr.name, response: { result: tr.response } },
              })),
            },
          ],
        });
        replyText = followUp.text || '';
      } else {
        replyText = first.text || '';
      }
    } catch (geminiErr) {
      console.warn('Gemini fallback triggered:', geminiErr);
    }
  }

  if (!replyText) {
    const det = await runDeterministicAgent(idUsuario, content);
    replyText = det.reply;
    executed = det.executed;
    dataMutated = det.dataMutated;
  }

  const latencyMs = Math.max(10, Date.now() - startTime);
  const agentSeq = userSeq + 1;

  const agentMsgIns = await query(
    `INSERT INTO ia_mensagem (id_sessao, id_modelo, sequencia, papel, conteudo, tokens_entrada, tokens_saida, latencia_ms)
     VALUES ($1, 1, $2, 'agente', $3, $4, $5, $6)
     RETURNING *`,
    [idSessao, agentSeq, replyText, Math.ceil(content.length / 4), Math.ceil(replyText.length / 4), latencyMs]
  );
  const agentMsgRow = agentMsgIns.rows[0];

  let interactiveCard: ChatMessageDTO['interactiveCard'];
  const toolInvocations: ToolRecord[] = [];

  for (const item of executed) {
    await query(
      `INSERT INTO ia_chamada_ferramenta (id_mensagem, ferramenta, argumentos, resultado, status, duracao_ms)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 'sucesso'::status_chamada, $5)`,
      [
        agentMsgRow.id_mensagem,
        item.toolName,
        JSON.stringify(item.args || {}),
        JSON.stringify(item.result || {}),
        Math.max(1, Number(item.result?.durationMs || 5)),
      ]
    );

    if (!interactiveCard && item.result?.interactiveCard) {
      interactiveCard = item.result.interactiveCard;
    }

    toolInvocations.push({
      toolName: item.toolName,
      status: 'success',
      resultSummary: item.result?.summary,
      data: item.result?.payload,
    });
  }

  const userMessage: ChatMessageDTO = {
    id: String(userMsgRow.id_mensagem),
    sender: 'user',
    content: String(userMsgRow.conteudo),
    timestamp: toIsoDateTime(userMsgRow.criado_em),
    ...(options?.isAudio ? { isAudio: true, audioDurationSeconds: options.audioDurationSeconds } : {}),
  };

  const assistantMessage: ChatMessageDTO = {
    id: String(agentMsgRow.id_mensagem),
    sender: 'gerente',
    content: String(agentMsgRow.conteudo),
    timestamp: toIsoDateTime(agentMsgRow.criado_em),
    ...(toolInvocations.length > 0 ? { toolInvocations } : {}),
    ...(interactiveCard ? { interactiveCard } : {}),
  };

  return { userMessage, assistantMessage, dataMutated };
}
