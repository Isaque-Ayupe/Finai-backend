import { GoogleGenAI, Type, FunctionDeclaration } from '@google/genai';
import { query } from '../config/db';
import { toIsoDateTime } from '../adapters/legacyMapper';
import {
  createContaRecord,
  createMetaRecord,
  createParcelamentoRecord,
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
  listParcelamentos,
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
    .replace(/r\$\s*(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/gi, '')
    .replace(/\b(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(reais|pila|brl)?\b/gi, '')
    .replace(/\b(registrar|registre|registra|lan[çc]ar|lan[çc]e|lan[çc]a|adicionar|adicione|adiciona|cadastrar|cadastre|cadastra|inserir|insira|anotar|anote|colocar|coloque)\b/gi, '')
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
    .replace(/^\s*(de|da|do|para|pra|com)\s+/i, '')
    .replace(/^\s*(de|da|do|para|pra|com)\s+/i, '')
    .replace(/^\s*(no|na|em)\s+/i, (match) => match.trim() + ' ')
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

export async function listUserSessions(idUsuario: number) {
  const { idAgente } = await ensureSessionForUser(idUsuario);
  const res = await query(
    `SELECT 
       s.id_sessao,
       s.uuid,
       s.canal,
       s.iniciada_em,
       COALESCE(NULLIF(s.resumo, ''), 'Nova Conversa') AS resumo,
       (SELECT COUNT(*) FROM ia_mensagem m WHERE m.id_sessao = s.id_sessao) AS message_count,
       (SELECT m.conteudo FROM ia_mensagem m WHERE m.id_sessao = s.id_sessao ORDER BY m.sequencia DESC, m.id_mensagem DESC LIMIT 1) AS last_message,
       (SELECT m.criado_em FROM ia_mensagem m WHERE m.id_sessao = s.id_sessao ORDER BY m.sequencia DESC, m.id_mensagem DESC LIMIT 1) AS last_message_at
     FROM ia_sessao s
     WHERE s.id_agente = $1
     ORDER BY COALESCE(
       (SELECT m.criado_em FROM ia_mensagem m WHERE m.id_sessao = s.id_sessao ORDER BY m.sequencia DESC, m.id_mensagem DESC LIMIT 1),
       s.iniciada_em
     ) DESC`,
    [idAgente]
  );
  return res.rows.map((r) => ({
    id_sessao: Number(r.id_sessao),
    uuid: r.uuid,
    canal: r.canal,
    iniciada_em: toIsoDateTime(r.iniciada_em),
    resumo: r.resumo,
    message_count: Number(r.message_count || 0),
    last_message: r.last_message || '',
    last_message_at: r.last_message_at ? toIsoDateTime(r.last_message_at) : toIsoDateTime(r.iniciada_em),
  }));
}

export async function createUserSession(idUsuario: number, title?: string) {
  const { idAgente } = await ensureSessionForUser(idUsuario);
  const uRes = await query('SELECT nome FROM usuario WHERE id_usuario = $1', [idUsuario]);
  const userName = uRes.rows[0]?.nome || 'Cliente';
  const sessionTitle = title || 'Nova Conversa';

  const sRes = await query(
    `INSERT INTO ia_sessao (id_agente, canal, resumo) VALUES ($1, 'web', $2) RETURNING id_sessao, uuid, iniciada_em, resumo`,
    [idAgente, sessionTitle]
  );
  const newId = Number(sRes.rows[0].id_sessao);

  const initialMsg = `Olá, ${userName}! Sou seu Gerente Financeiro FinAI. Como posso te ajudar com seus lançamentos, metas ou planejamento financeiro nesta conversa?`;
  await query(
    `INSERT INTO ia_mensagem (id_sessao, id_modelo, sequencia, papel, conteudo, tokens_entrada, tokens_saida, latencia_ms)
     VALUES ($1, 1, 1, 'agente', $2, 0, 40, 100)`,
    [newId, initialMsg]
  );

  return {
    id_sessao: newId,
    uuid: sRes.rows[0].uuid,
    canal: 'web',
    iniciada_em: toIsoDateTime(sRes.rows[0].iniciada_em),
    resumo: sessionTitle,
    message_count: 1,
    last_message: initialMsg,
    last_message_at: toIsoDateTime(sRes.rows[0].iniciada_em),
  };
}

export async function deleteUserSession(idUsuario: number, idSessao: number) {
  const { idAgente } = await ensureSessionForUser(idUsuario);
  await query(`DELETE FROM ia_sessao WHERE id_sessao = $1 AND id_agente = $2`, [idSessao, idAgente]);
  await ensureSessionForUser(idUsuario);
  return true;
}

export async function ensureSessionForUser(idUsuario: number, requestedSessionId?: number): Promise<{ idAgente: number; idSessao: number }> {
  let agRes = await query(
    `SELECT id_agente FROM ia_agente WHERE id_usuario = $1 AND ativo = true ORDER BY id_agente ASC LIMIT 1`,
    [idUsuario]
  );
  let idAgente: number;
  if (agRes.rows.length === 0) {
    const ins = await query(
      `INSERT INTO ia_agente (id_usuario, id_modelo, tipo, versao_prompt, configuracao, ativo)
       VALUES ($1, 1, 'geral', 2, '{"tom": "consultivo_estrategico", "escopo": "completo"}'::jsonb, true)
       RETURNING id_agente`,
      [idUsuario]
    );
    idAgente = Number(ins.rows[0].id_agente);
  } else {
    idAgente = Number(agRes.rows[0].id_agente);
  }

  if (requestedSessionId) {
    const sCheck = await query(
      `SELECT id_sessao FROM ia_sessao WHERE id_sessao = $1 AND id_agente = $2`,
      [requestedSessionId, idAgente]
    );
    if (sCheck.rows.length > 0) {
      return { idAgente, idSessao: Number(sCheck.rows[0].id_sessao) };
    }
  }

  const sRes = await query(
    `SELECT id_sessao FROM ia_sessao WHERE id_agente = $1 ORDER BY iniciada_em DESC LIMIT 1`,
    [idAgente]
  );
  if (sRes.rows.length > 0) {
    return { idAgente, idSessao: Number(sRes.rows[0].id_sessao) };
  }

  const uRes = await query('SELECT nome FROM usuario WHERE id_usuario = $1', [idUsuario]);
  const userName = uRes.rows[0]?.nome || 'Cliente';
  const newSess = await query(
    `INSERT INTO ia_sessao (id_agente, canal, resumo) VALUES ($1, 'web', 'Primeira Conversa') RETURNING id_sessao`,
    [idAgente]
  );
  const idSessao = Number(newSess.rows[0].id_sessao);
  await query(
    `INSERT INTO ia_mensagem (id_sessao, id_modelo, sequencia, papel, conteudo, tokens_entrada, tokens_saida, latencia_ms)
     VALUES ($1, 1, 1, 'agente', $2, 0, 40, 100)`,
    [
      idSessao,
      `Olá, ${userName}! Sou seu Gerente Financeiro FinAI. Como posso te ajudar com seus lançamentos, metas ou planejamento financeiro hoje?`,
    ]
  );
  return { idAgente, idSessao };
}

export async function getChatHistory(idUsuario: number, requestedSessionId?: number): Promise<ChatMessageDTO[]> {
  const { idSessao } = await ensureSessionForUser(idUsuario, requestedSessionId);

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
          title: 'Panorama Financeiro',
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
        summary: `${txs.length} transações consultadas`,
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
        summary: `${tipo === 'receita' ? 'Entrada' : 'Saída'} de ${formatBRL(valor)} registrada com sucesso`,
        payload: created,
        interactiveCard: {
          type: 'transaction' as const,
          title: created.DESCRICAO || 'Lançamento Registrado',
          subtitle: `${created.contaNome} · ${created.DATA_TRANSACAO}`,
          amount: created.tipo === 'E' ? created.Valor : -created.Valor,
          category: created.categoriaNome,
          badge: tipo === 'receita' ? 'Entrada Confirmada' : 'Saída Confirmada',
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
          ? `Transação #${deleted.id_renda} (${deleted.DESCRICAO}) excluída com sucesso`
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
        summary: `Meta "${meta.TITULO}" (${formatBRL(meta.VALOR_ALVO)}) criada com sucesso`,
        payload: meta,
        interactiveCard: {
          type: 'goal' as const,
          title: meta.TITULO,
          subtitle: meta.DATA_ALVO ? `Alvo até ${meta.DATA_ALVO}` : 'Meta Ativa',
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

  if (toolName === 'listar_parcelamentos') {
    const parcelamentos = await listParcelamentos(idUsuario);
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `${parcelamentos.length} parcelamentos ativos encontrados`,
        payload: parcelamentos.map((p) => ({
          idParcelamento: p.idParcelamento,
          descricao: p.descricao,
          valorTotal: p.valorTotal,
          valorEntrada: p.valorEntrada,
          valorParcela: p.valorParcela,
          totalParcelas: p.totalParcelas,
          parcelasPagas: p.parcelasPagas,
          parcelasRestantes: p.parcelasRestantes,
          contaNome: p.contaNome,
        })),
      },
    };
  }

  if (toolName === 'criar_parcelamento') {
    const contas = await listContas(idUsuario);
    let targetContaId = args.idConta ? Number(args.idConta) : undefined;
    if (!targetContaId && args.contaNome) {
      const q = String(args.contaNome).toLowerCase();
      const match = contas.find(
        (c) => c.NOME.toLowerCase().includes(q) || (c.INSTITUICAO || '').toLowerCase().includes(q)
      );
      targetContaId = match?.ID_CONTA;
    }
    if (!targetContaId && contas.length > 0) {
      targetContaId = contas[0].ID_CONTA;
    }
    if (!targetContaId) {
      throw new Error('Nenhuma conta ativa encontrada para vincular o parcelamento.');
    }

    const resParc = await createParcelamentoRecord(idUsuario, {
      descricao: String(args.descricao || 'Compra Parcelada'),
      valorTotal: Number(args.valorTotal || 0),
      totalParcelas: Number(args.totalParcelas || 2),
      valorEntrada: args.valorEntrada !== undefined ? Number(args.valorEntrada) : 0,
      idConta: targetContaId,
      dataPrimeiraParcela: args.dataPrimeiraParcela ? String(args.dataPrimeiraParcela) : undefined,
      ator: 'agente',
    });
    const p = resParc.parcelamento;
    return {
      dataMutated: true,
      result: {
        durationMs: Date.now() - start,
        summary: `Parcelamento "${p.descricao}" criado: ${p.totalParcelas}x de ${formatBRL(p.valorParcela)} (Total ${formatBRL(p.valorTotal)})`,
        payload: p,
        interactiveCard: {
          type: 'transaction' as const,
          title: `Parcelamento: ${p.descricao}`,
          subtitle: `${p.totalParcelas}x de ${formatBRL(p.valorParcela)}${p.valorEntrada > 0 ? ` · Entrada ${formatBRL(p.valorEntrada)}` : ''}`,
          amount: p.valorTotal,
          category: 'Parcelamento',
          badge: `${p.totalParcelas}x`,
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
        prazoMeses: { type: Type.NUMBER, description: 'Prazo desejado em meses (opcional, usado apenas se dataAlvo não for informada)' },
        dataAlvo: {
          type: Type.STRING,
          description:
            'Data alvo exata no formato YYYY-MM-DD conforme solicitado pelo usuário (ex: julho de 2028 -> 2028-07-01 ou 2028-07-31). Nunca inventar outra data.',
        },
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
  {
    name: 'listar_parcelamentos',
    description: 'Lista os parcelamentos ativos do usuário no PostgreSQL, com parcelas pagas, restantes e valor da parcela.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'criar_parcelamento',
    description: 'Cria um novo parcelamento no PostgreSQL gerando as parcelas mensais pendentes (e entrada confirmada, se houver).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        descricao: { type: Type.STRING, description: 'Descrição da compra ou dívida parcelada' },
        valorTotal: { type: Type.NUMBER, description: 'Valor total do parcelamento em BRL' },
        totalParcelas: { type: Type.NUMBER, description: 'Quantidade de parcelas (mínimo 2)' },
        valorEntrada: { type: Type.NUMBER, description: 'Valor opcional de entrada paga à vista' },
        contaNome: { type: Type.STRING, description: 'Nome opcional da conta ou cartão' },
        idConta: { type: Type.NUMBER, description: 'ID opcional da conta financeira' },
        dataPrimeiraParcela: { type: Type.STRING, description: 'Data opcional da primeira parcela (YYYY-MM-DD)' },
      },
      required: ['descricao', 'valorTotal', 'totalParcelas'],
    },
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
  const isParcelamentoWord = /(parcela|parcelamento|parcelad|\d+\s*x\b|\d+\s*vezes)/.test(lower);

  // 0. Parcelamentos via chat (listar ou criar)
  if (isParcelamentoWord && !isDeleteVerb) {
    const instMatch = userText.match(/(\d+)\s*(?:x|vezes|parcelas?)\b/i);
    const totalParcelas = instMatch ? parseInt(instMatch[1], 10) : 0;
    const valorTotal = parseAmountFromText(userText);

    if (valorTotal && valorTotal > 0 && totalParcelas >= 2) {
      const entradaMatch = userText.match(/entrada\s+(?:de\s+)?(?:r\$\s*)?(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)/i);
      const valorEntrada = entradaMatch ? normalizePtBrToken(entradaMatch[1]) : 0;
      const descricao =
        userText
          .replace(/r\$\s*\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?/gi, '')
          .replace(/\b\d+\s*(?:x|vezes|parcelas?)\b/gi, '')
          .replace(/entrada\s+(?:de\s+)?\d+(?:[.,]\d{1,2})?/gi, '')
          .replace(/\b(cri[ae]r?|registr[ae]r?|lan[çc][ae]r?|adicion[ae]r?|um|uma|novo|parcelamento|compra|parcelad[ao]|no valor total de|valor total|de|em|sem entrada|com|reais)\b/gi, ' ')
          .replace(/\s+/g, ' ')
          .trim() || 'Compra Parcelada';

      const out = await runTool(idUsuario, 'criar_parcelamento', {
        descricao: descricao.slice(0, 120),
        valorTotal,
        totalParcelas,
        valorEntrada,
      });
      executed.push({
        toolName: 'criar_parcelamento',
        args: { descricao, valorTotal, totalParcelas, valorEntrada },
        result: out.result,
      });
      dataMutated = out.dataMutated;
      const p = out.result.payload;
      return {
        reply: `Parcelamento **${p.descricao}** registrado: **${p.totalParcelas}x de ${formatBRL(p.valorParcela)}** (Total ${formatBRL(p.valorTotal)}).`,
        executed,
        dataMutated,
      };
    }

    if (/(list|mostr|ver|quais|consult|exib|meus)/.test(lower)) {
      const out = await runTool(idUsuario, 'listar_parcelamentos', {});
      executed.push({ toolName: 'listar_parcelamentos', args: {}, result: out.result });
      const lista = out.result.payload || [];
      const reply =
        lista.length > 0
          ? `Você possui **${lista.length}** parcelamento(s) ativo(s):\n` +
            lista
              .map(
                (p: any) =>
                  `- **${p.descricao}**: ${p.parcelasPagas}/${p.totalParcelas} pagas · ${formatBRL(p.valorParcela)}/mês (Total ${formatBRL(p.valorTotal)})`
              )
              .join('\n')
          : 'Você não possui parcelamentos ativos no momento.';
      return { reply, executed, dataMutated: false };
    }
  }

  // 1. Excluir conta via chat
  if (isDeleteVerb && isAccountWord && !isGoalWord && !isTxWord) {
    const cleanedName = userText
      .replace(/\b(exclu[ai]|apag[ua]e|remov[ae]|delet[ae]|a|o|conta|cart[aã]o|por favor)\b/gi, '')
      .trim();
    const out = await runTool(idUsuario, 'excluir_conta_financeira', { nomeBusca: cleanedName });
    executed.push({ toolName: 'excluir_conta_financeira', args: { nomeBusca: cleanedName }, result: out.result });
    dataMutated = out.dataMutated;
    const reply = out.dataMutated
      ? `Pronto! Excluí a conta **${out.result.payload.NOME}** com sucesso.`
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
      reply: `Conta **${out.result.payload.NOME}** (${tipo}) criada com sucesso com saldo inicial de **${formatBRL(saldoInicial)}**.`,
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
      ? `Excluí a transação **${out.result.payload.DESCRICAO}** (${formatBRL(out.result.payload.Valor)}) e atualizei o saldo da conta.`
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
          ? `Meta **${out.result.payload.TITULO}** removida com sucesso.`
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
          `${alreadyExists ? `Analisei sua meta **${titulo}**` : `Criei a meta **${titulo}** (**${formatBRL(amount)}**)`}!\n\n` +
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
        ? `Aqui está o panorama dos seus **orçamentos mensais**:\n\n${lines.join('\n')}`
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
      reply: `Consultei suas **${list.length} transações mais recentes**:\n\n${lines.join('\n')}`,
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

function getSaoPauloDateInfo(): { isoDate: string; monthYearPtBr: string } {
  const now = new Date();
  const isoDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const monthYearPtBr = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    month: 'long',
    year: 'numeric',
  }).format(now);
  return { isoDate, monthYearPtBr };
}

function buildConversationalSystemPrompt(ctxData: Awaited<ReturnType<typeof generateContextualInsightsData>>): string {
  const { isoDate, monthYearPtBr } = getSaoPauloDateInfo();
  const c = ctxData.consolidated;
  const metasResumo =
    ctxData.metasAnalise.length > 0
      ? ctxData.metasAnalise
          .map(
            (m) =>
              `• Meta "${m.titulo}": Acumulado ${formatBRL(m.valorAtual)} de ${formatBRL(m.valorAlvo)} (${m.percentual}% concluído). Faltam ${formatBRL(m.restante)}. ` +
              (m.cobertoPorSaldoLivre
                ? 'O saldo livre atual já cobre o valor restante!'
                : `Com aporte estimado de ${formatBRL(ctxData.capacidadeAporteBase)}/mês, faltam cerca de ${m.mesesEstimados} meses.`)
          )
          .join('\n')
      : 'Nenhuma meta cadastrada no momento.';

  const contasResumo =
    ctxData.contas.length > 0
      ? ctxData.contas.map((ct) => `• ${ct.nome} (${ct.tipo}): saldo ${formatBRL(ct.saldo)}`).join('\n')
      : 'Nenhuma conta cadastrada.';

  const topGastos =
    ctxData.topExpenses.length > 0
      ? ctxData.topExpenses.map((t) => `• ${t.name}: ${formatBRL(t.value)}`).join('\n')
      : 'Nenhum gasto recente registrado.';

  return (
    `Você é o Gerente Financeiro FinAI, um especialista consultivo, empático, altamente qualificado e humano.\n` +
    `Você está conversando diretamente com seu cliente ${ctxData.nome}.\n` +
    `DATA ATUAL DO SISTEMA (America/Sao_Paulo): ${isoDate} (${monthYearPtBr}).\n\n` +
    `DADOS FINANCEIROS EM TEMPO REAL DE ${ctxData.nome.toUpperCase()}:\n` +
    `- Perfil de investidor: ${ctxData.perfilInvestidor} (Renda mensal estimada: ${formatBRL(ctxData.rendaEstimada)})\n` +
    `- Saldo livre / disponível em contas: ${formatBRL(c.saldoLivre)}\n` +
    `- Entradas totais: ${formatBRL(c.totalGanhos)} | Saídas totais: ${formatBRL(c.totalGastos)} | Saldo líquido: ${formatBRL(c.saldoLiquido)}\n` +
    `- Capacidade de poupança sugerida: ${formatBRL(ctxData.capacidadeAporteBase)}/mês\n` +
    `- Contas bancárias:\n${contasResumo}\n` +
    `- Metas financeiras e objetivos:\n${metasResumo}\n` +
    `- Maiores despesas:\n${topGastos}\n` +
    `- Recomendação para perfil ${ctxData.perfilInvestidor}: ${ctxData.recomendacaoPerfil}\n\n` +
    `DIRETRIZES FUNDAMENTAIS:\n` +
    `1. Converse de forma acolhedora, humana e consultiva, como um verdadeiro assessor de finanças que conhece o cliente de perto.\n` +
    `2. NUNCA responda em formato de relatório frio ou despejo de tópicos estáticos (evite fórmulas engessadas como "Insights Estratégicos para..."). Fale diretamente com ${ctxData.nome}.\n` +
    `3. Quando o usuário fizer uma pergunta (ex: "quanto falta para atingir minha meta?"), responda de forma direta e calorosa, apresentando os valores reais da meta dele, quanto já tem guardado, quanto falta em reais e em percentual, calculando o tempo restante ou valor faltante e dando um conselho prático ou encorajador.\n` +
    `4. NUNCA mencione termos técnicos, como "PostgreSQL", "banco de dados", "SQL", "tabelas", "entidades" ou desenvolvimento. A experiência deve ser 100% de um assistente financeiro premium.\n` +
    `5. Seja claro, conciso, amigável e use formatação Markdown elegante (negrito em valores, listas quando útil).\n` +
    `6. Ao criar metas com data ou mês/ano especificado pelo usuário (ex: "julho de 2028"), preencha o parâmetro dataAlvo da ferramenta criar_meta_financeira exatamente no formato YYYY-MM-DD (ex: "2028-07-01" ou "2028-07-31"), nunca invente outra data.`
  );
}

function generateConversationalFallback(
  content: string,
  ctxData: Awaited<ReturnType<typeof generateContextualInsightsData>>
): string {
  const lower = content.toLowerCase();
  const c = ctxData.consolidated;

  if (/(meta|objetivo|quanto falta|falta|casa|carro|viagem)/.test(lower)) {
    if (ctxData.metasAnalise.length === 0) {
      return `Olá, ${ctxData.nome}! Você ainda não possui metas cadastradas. Que tal definirmos uma? Basta me dizer qual é o seu objetivo e o valor desejado (por exemplo: "Criar meta de R$ 10.000 para reserva") que eu organizo tudo para você!`;
    }
    const m = ctxData.metasAnalise[0];
    const mesesTexto = m.cobertoPorSaldoLivre
      ? `Uma ótima notícia: o seu saldo livre atual (${formatBRL(c.saldoLivre)}) já é suficiente para cobrir o restante desta meta imediatamente!`
      : `Mantendo um aporte mensal de cerca de ${formatBRL(ctxData.capacidadeAporteBase)}, estimamos que você alcance o objetivo em aproximadamente ${m.mesesEstimados} meses.`;

    return `${ctxData.nome}, analisando a sua meta **"${m.titulo}"**, você já guardou **${formatBRL(m.valorAtual)}** do total de **${formatBRL(m.valorAlvo)}** (você já concluiu **${m.percentual}%** da jornada!).\n\n` +
      `Ainda faltam **${formatBRL(m.restante)}** para você atingir esse objetivo.\n\n` +
      `${mesesTexto}\n\n` +
      `Seu saldo disponível hoje em contas é de **${formatBRL(c.saldoLivre)}**. Se quiser, posso te sugerir estratégias de corte em gastos ou otimização de aportes para acelerar esse prazo!`;
  }

  return `Olá, ${ctxData.nome}! Analisei seu panorama financeiro atual: seu saldo disponível em contas é de **${formatBRL(c.saldoLivre)}**, com um saldo líquido de **${formatBRL(c.saldoLiquido)}** no período.\n\n` +
    (ctxData.metasAnalise.length > 0
      ? `Na sua meta principal (**${ctxData.metasAnalise[0].titulo}**), você já concluiu **${ctxData.metasAnalise[0].percentual}%** (faltando ${formatBRL(ctxData.metasAnalise[0].restante)}).\n\n`
      : '') +
    `Como posso te ajudar hoje? Posso registrar despesas e receitas, recalcular metas ou te orientar no planejamento financeiro!`;
}

export async function processUserChatMessage(
  idUsuario: number,
  content: string,
  options?: { isAudio?: boolean; audioDurationSeconds?: number; sessionId?: number }
) {
  const startTime = Date.now();
  const { idSessao } = await ensureSessionForUser(idUsuario, options?.sessionId);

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

  // Auto-update session title if it's default
  try {
    const curSess = await query('SELECT resumo FROM ia_sessao WHERE id_sessao = $1', [idSessao]);
    const currentTitle = curSess.rows[0]?.resumo || '';
    if (
      !currentTitle ||
      currentTitle === 'Nova Conversa' ||
      currentTitle === 'Primeira Conversa' ||
      currentTitle === 'Sessão FinAI'
    ) {
      const rawTopic = content
        .replace(/^(por favor|oi|ol[áa]|finai|gerente|e[ií])[\s,]*/gi, '')
        .trim()
        .slice(0, 32);
      const newTitle = rawTopic ? rawTopic.charAt(0).toUpperCase() + rawTopic.slice(1) : 'Conversa Financeira';
      await query('UPDATE ia_sessao SET resumo = $1 WHERE id_sessao = $2', [newTitle, idSessao]);
    }
  } catch (err) {
    console.warn('Failed to update session title:', err);
  }

  let replyText = '';
  let interactiveCard: ChatMessageDTO['interactiveCard'];
  const toolInvocations: ToolRecord[] = [];
  let dataMutated = false;

  // RULE: Se for registro de transação (entrada/saída), utiliza a ferramenta do back end. Se não, joga para o modelo responder.
  const amount = parseAmountFromText(content);
  const lower = content.toLowerCase();
  const isReceita = /(entrada|recebi|sal[áa]rio|freela|freelance|ganhei|entrou|receita|renda|b[ôo]nus|bonus|reembols|depositaram|pix recebido)/.test(lower);
  const isDespesa = /(sa[íi]da|gastei|paguei|comprei|despesa|gasto|d[ée]bito|fatura|boleto|almo[çc]|jantar|caf[ée]|padaria|mercado|uber|99|farm[áa]cia|conta de)/.test(lower);
  const hasRegisterVerb = /(registr|lanc|lan[çc]|adicion|inser|anot|coloc|cadastr)/.test(lower);
  const isSimulationOrQuery = /(simul|rendendo|selic|cdi|juros|ao ano|quanto|saldo|extrato|meta|meta de)/.test(lower);
  const isParcelamentoIntent = /(parcela|parcelamento|parcelad|\d+\s*x\b|\d+\s*vezes)/.test(lower);

  const isTransactionRegistration = amount !== null && !isSimulationOrQuery && !isParcelamentoIntent && (isReceita || isDespesa || hasRegisterVerb);

  if (isTransactionRegistration) {
    // 1. FAST PATH: Transaction Registration via backend tool
    let tipo: 'receita' | 'despesa';
    if (/(sa[íi]da|despesa|gastei|paguei|comprei)/.test(lower) && !/(entrada|receita|ganhei|recebi)/.test(lower)) {
      tipo = 'despesa';
    } else if (/(entrada|receita|ganhei|recebi|sal[áa]rio)/.test(lower) && !/(sa[íi]da|despesa|gastei|paguei)/.test(lower)) {
      tipo = 'receita';
    } else if (/(sa[íi]da|despesa)/.test(lower)) {
      tipo = 'despesa';
    } else if (/(entrada|receita)/.test(lower)) {
      tipo = 'receita';
    } else {
      tipo = isReceita ? 'receita' : 'despesa';
    }

    const targetAcc = await resolveAccountForUser(idUsuario, content);
    const descricao = extractCleanDescription(content, tipo, targetAcc?.NOME);

    const args = {
      tipo,
      valor: amount,
      descricao,
      contaNome: targetAcc?.NOME,
      idConta: targetAcc?.ID_CONTA,
      formaPagamento: lower.includes('crédito') || lower.includes('credito') ? 'credito' : lower.includes('débito') || lower.includes('debito') ? 'debito' : 'pix',
    };

    const out = await runTool(idUsuario, 'criar_transacao_manual', args);
    dataMutated = out.dataMutated;
    const created = out.result.payload;

    const metricsOut = await runTool(idUsuario, 'consultar_metricas_consolidadas', {});
    const m = metricsOut.result.payload.consolidated;

    const statusBadge = tipo === 'receita' ? 'Entrada Confirmada' : 'Saída Confirmada';

    replyText =
      `Registrei sua **${tipo === 'receita' ? 'entrada' : 'saída'}** de **${formatBRL(amount)}** ("${created.DESCRICAO}") na conta **${created.contaNome}** (${created.categoriaNome}).\n\n` +
      `Panorama atualizado:\n` +
      `- **Entradas:** ${formatBRL(m.totalGanhos)}\n` +
      `- **Saídas:** ${formatBRL(m.totalGastos)}\n` +
      `- **Saldo Disponível:** ${formatBRL(m.saldoLivre)}`;

    interactiveCard = {
      type: 'transaction',
      title: created.DESCRICAO || 'Lançamento Registrado',
      subtitle: `${created.contaNome} · ${created.DATA_TRANSACAO}`,
      amount: created.tipo === 'E' ? created.Valor : -created.Valor,
      category: created.categoriaNome,
      badge: statusBadge,
    };

    toolInvocations.push({
      toolName: 'criar_transacao_manual',
      status: 'success',
      resultSummary: `${statusBadge}: ${formatBRL(amount)} ("${created.DESCRICAO}")`,
      data: created,
    });
  } else {
    // 2. CONVERSATIONAL PATH: Call LLM with full real-time user context and conversation history
    const ctxData = await generateContextualInsightsData(idUsuario);
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();

    // Check if goal simulation card is helpful
    if (/(meta|objetivo|casa|carro|viagem|quanto falta)/.test(lower) && ctxData.metasAnalise.length > 0) {
      const topMeta = ctxData.metasAnalise[0];
      interactiveCard = {
        type: 'goal',
        title: topMeta.titulo,
        subtitle: `Alvo: ${formatBRL(topMeta.valorAlvo)} · Acumulado: ${formatBRL(topMeta.valorAtual)}`,
        amount: topMeta.valorAtual,
        category: 'Progresso da Meta',
        badge: `${topMeta.percentual}% concluído`,
      };
    }

    if (apiKey) {
      try {
        const pastMessagesRes = await query(
          `SELECT papel, conteudo FROM ia_mensagem WHERE id_sessao = $1 AND id_mensagem < $2 ORDER BY sequencia ASC LIMIT 6`,
          [idSessao, userMsgRow.id_mensagem]
        );
        const conversationHistory = pastMessagesRes.rows
          .map((r) => `${r.papel === 'usuario' ? 'Usuário' : 'Gerente'}: ${r.conteudo}`)
          .join('\n');

        const systemPrompt = buildConversationalSystemPrompt(ctxData);
        const promptWithHistory =
          `${systemPrompt}\n\n` +
          (conversationHistory ? `HISTÓRICO DA CONVERSA RECENTE:\n${conversationHistory}\n\n` : '') +
          `Mensagem atual do usuário: "${content}"\n\nResponda agora diretamente a ${ctxData.nome}:`;

        const ai = new GoogleGenAI({ apiKey });
        const callGeminiWithTimeout = async (model: string, contentsPayload: any) => {
          return Promise.race([
            ai.models.generateContent({
              model,
              contents: contentsPayload,
              config: {
                tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
              },
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Timeout de resposta do modelo')), 20000)
            ),
          ]);
        };

        const callWithRetry = async (model: string, contentsPayload: any) => {
          const maxAttempts = 3;
          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
              return await callGeminiWithTimeout(model, contentsPayload);
            } catch (err: any) {
              const msg = String(err?.message || '');
              const status = Number(err?.status || err?.code || 0);
              const isTransient =
                status === 429 ||
                status === 503 ||
                /\b(429|503|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded)\b/i.test(msg);
              if (!isTransient || attempt === maxAttempts) {
                throw err;
              }
              await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
            }
          }
          return null;
        };

        for (const modelName of ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-3-flash-preview', 'gemini-2.5-flash']) {
          try {
            const genRes = (await callWithRetry(modelName, promptWithHistory)) as any;
            if (genRes?.functionCalls && genRes.functionCalls.length > 0) {
              const summaries: string[] = [];
              for (const fc of genRes.functionCalls) {
                try {
                  const { result, dataMutated: toolMutated } = await runTool(idUsuario, fc.name, fc.args || {});
                  if (toolMutated) dataMutated = true;
                  toolInvocations.push({
                    toolName: fc.name,
                    status: 'success',
                    resultSummary: result.summary,
                    data: result.payload,
                  });
                  if (result.interactiveCard) {
                    interactiveCard = result.interactiveCard;
                  }
                  summaries.push(result.summary);
                } catch (toolErr: any) {
                  toolInvocations.push({
                    toolName: fc.name,
                    status: 'error',
                    resultSummary: toolErr?.message || 'Erro ao executar ferramenta',
                  });
                  summaries.push(toolErr?.message || 'Erro ao executar ferramenta');
                }
              }
              replyText = genRes.text?.trim() || summaries.join('\n');
              break;
            }
            if (genRes?.text) {
              replyText = genRes.text.trim();
              break;
            }
          } catch (geminiErr: any) {
            console.warn(`Gemini model ${modelName} attempt:`, geminiErr.message?.slice(0, 120));
          }
        }
      } catch (err) {
        console.warn('Gemini chat error:', err);
      }
    }

    // Deterministic & warm consultative fallback if model offline
    if (!replyText) {
      const det = await runDeterministicAgent(idUsuario, content);
      if (det.executed.length > 0) {
        replyText = det.reply;
        if (det.dataMutated) dataMutated = true;
        for (const item of det.executed) {
          toolInvocations.push({
            toolName: item.toolName,
            status: 'success',
            resultSummary: item.result?.summary,
            data: item.result?.payload,
          });
          if (item.result?.interactiveCard) {
            interactiveCard = item.result.interactiveCard;
          }
        }
      } else {
        replyText = generateConversationalFallback(content, ctxData);
      }
    }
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

  if (toolInvocations.length > 0) {
    for (const tool of toolInvocations) {
      try {
        await query(
          `INSERT INTO ia_chamada_ferramenta (id_mensagem, ferramenta, argumentos, resultado, status, duracao_ms)
           VALUES ($1, $2, $3, $4, 'sucesso', $5)`,
          [
            agentMsgRow.id_mensagem,
            tool.toolName,
            JSON.stringify(tool.data ? { idUsuario, valor: amount } : {}),
            JSON.stringify({
              summary: tool.resultSummary,
              payload: tool.data,
              interactiveCard,
            }),
            latencyMs,
          ]
        );
      } catch (callErr) {
        console.warn('Failed to persist ia_chamada_ferramenta:', callErr);
      }
    }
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
