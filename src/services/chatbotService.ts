import { GoogleGenAI, Type, FunctionDeclaration } from '@google/genai';
import { query } from '../config/db';
import { toIsoDateTime } from '../adapters/legacyMapper';
import {
  createTransactionRecord,
  getFinancialMetrics,
  listCategorias,
  listContas,
  listEnrichedTransactions,
  listMetas,
  listOrcamentosWithSpent,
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
       VALUES ($1, 1, 'geral', 1, '{"tom": "consultivo_estrategico"}'::jsonb, true)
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
       VALUES ($1, 1, 1, 'agente', $2, 0, 32, 100)`,
      [
        idSessao,
        `Olá, ${userName}! Sou seu Gerente FinAI conectado ao banco PostgreSQL. Como posso ajudar com suas finanças hoje?`,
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

async function runTool(
  idUsuario: number,
  toolName: string,
  args: Record<string, any>
): Promise<{ result: any; dataMutated: boolean }> {
  const start = Date.now();

  if (toolName === 'consultar_metricas_consolidadas') {
    const [metrics, contas, metas] = await Promise.all([
      getFinancialMetrics(idUsuario),
      listContas(idUsuario),
      listMetas(idUsuario),
    ]);
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `Ganhos: ${formatBRL(metrics.consolidated.totalGanhos)} | Gastos: ${formatBRL(metrics.consolidated.totalGastos)}`,
        payload: {
          consolidated: metrics.consolidated,
          topExpenses: metrics.expensePieData.slice(0, 3),
          contasCount: contas.length,
          metasCount: metas.length,
        },
        interactiveCard: {
          type: 'chart_summary' as const,
          title: 'Resumo Financeiro (PostgreSQL)',
          subtitle: `${contas.length} contas ativas · ${metas.length} metas`,
          amount: metrics.consolidated.saldoLiquido,
          category: 'Fluxo de Caixa',
          badge: `Livre: ${formatBRL(metrics.consolidated.saldoLivre)}`,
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
    const descricao = String(args.descricao || 'Lançamento via Gerente IA').trim();
    const categorias = await listCategorias(idUsuario);
    let idCategoria = args.idCategoria ? Number(args.idCategoria) : undefined;

    if (!idCategoria) {
      const lower = descricao.toLowerCase();
      const matched = categorias.find((c) => lower.includes(c.NOME.toLowerCase()));
      if (matched) idCategoria = matched.ID_CATEGORIA;
      else if (lower.match(/almo|jantar|uber eats|ifood|restaurante|mercado|supermercado|cafe|café|padaria/)) idCategoria = 1;
      else if (lower.match(/uber|99|gasolina|combust|onibus|metro|estacion/)) idCategoria = 3;
      else if (lower.match(/aluguel|condomin|luz|agua|energia|internet/)) idCategoria = 2;
      else if (lower.match(/salario|salário|freela|bonus|receb/)) idCategoria = 8;
      else idCategoria = tipo === 'receita' ? 8 : 10;
    }

    const created = await createTransactionRecord({
      idUsuario,
      idConta: args.idConta ? Number(args.idConta) : undefined,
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
        summary: `${tipo === 'receita' ? 'Receita' : 'Despesa'} de ${formatBRL(valor)} gravada no PostgreSQL (#${created.id_renda})`,
        payload: created,
        interactiveCard: {
          type: 'transaction' as const,
          title: created.DESCRICAO || 'Lançamento Registrado',
          subtitle: `${created.contaNome} · ${created.DATA_TRANSACAO}`,
          amount: created.tipo === 'E' ? created.Valor : -created.Valor,
          category: created.categoriaNome,
          badge: 'Salvo no PostgreSQL',
        },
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
    const metas = await listMetas(idUsuario);
    const metrics = await getFinancialMetrics(idUsuario);
    const aporteMensal = Math.max(200, Number(args.aporteMensal) || Math.round(metrics.consolidated.saldoLiquido * 0.5) || 1000);
    const simulacoes = metas.map((m) => {
      const restante = Math.max(0, m.VALOR_ALVO - m.VALOR_ATUAL);
      const meses = restante > 0 ? Math.ceil(restante / aporteMensal) : 0;
      return {
        titulo: m.TITULO,
        valorAtual: m.VALOR_ATUAL,
        valorAlvo: m.VALOR_ALVO,
        restante,
        mesesEstimados: meses,
      };
    });

    const primeira = simulacoes[0];
    return {
      dataMutated: false,
      result: {
        durationMs: Date.now() - start,
        summary: `${simulacoes.length} metas simuladas com aporte de ${formatBRL(aporteMensal)}/mês`,
        payload: { aporteMensal, simulacoes },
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

  throw new Error(`Ferramenta desconhecida: ${toolName}`);
}

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'consultar_metricas_consolidadas',
    description: 'Consulta ganhos totais, gastos totais, saldo líquido, saldo livre e resumo das contas/metas no PostgreSQL.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'listar_transacoes_recentes',
    description: 'Lista as transações financeiras mais recentes do usuário no PostgreSQL.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        limit: { type: Type.NUMBER, description: 'Quantidade de transações (padrão 5)' },
        tipo: { type: Type.STRING, description: 'Filtro opcional: E (receita) ou S (despesa)' },
      },
    },
  },
  {
    name: 'criar_transacao_manual',
    description: 'Cria e persiste uma nova transação (despesa ou receita) no PostgreSQL atualizando o saldo da conta.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tipo: { type: Type.STRING, description: 'receita ou despesa' },
        valor: { type: Type.NUMBER, description: 'Valor positivo em reais' },
        descricao: { type: Type.STRING, description: 'Descrição curta da transação' },
        formaPagamento: { type: Type.STRING, description: 'pix, credito, debito, dinheiro, boleto' },
      },
      required: ['tipo', 'valor', 'descricao'],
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
];

function parseAmountFromText(text: string): number | null {
  const match = text.match(/R?\$?\s*(\d+(?:[.,]\d{1,2})?)/i);
  if (!match) return null;
  const num = parseFloat(match[1].replace(',', '.'));
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function runDeterministicAgent(idUsuario: number, userText: string) {
  const lower = userText.toLowerCase();
  const executed: Array<{ toolName: string; args: any; result: any }> = [];
  let dataMutated = false;

  const isRegisterIntent =
    /(registr|lanc|lanç|adicion|inser|gastei|paguei|recebi|comprei|cadastre)/.test(lower) &&
    parseAmountFromText(userText) !== null;

  if (isRegisterIntent) {
    const valor = parseAmountFromText(userText) || 50;
    const isReceita = /(recebi|sal[áa]rio|freela|ganhei|entrada|renda|pix recebido)/.test(lower);
    const cleanedDesc = userText
      .replace(/^(por favor|oi|olá|finai|gerente)?[\s,]*(registre|registra|lance|lança|adicione|adiciona|cadastre|insira|um|uma|nova|novo)?\s*/i, '')
      .replace(/r\$\s*\d+(?:[.,]\d{1,2})?/i, '')
      .replace(/\b(no valor de|de|reais)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    const args = {
      tipo: isReceita ? 'receita' : 'despesa',
      valor,
      descricao: cleanedDesc ? cleanedDesc.slice(0, 80) : isReceita ? 'Entrada via Gerente IA' : 'Despesa via Gerente IA',
      formaPagamento: lower.includes('crédito') || lower.includes('credito') ? 'credito' : 'pix',
    };
    const out = await runTool(idUsuario, 'criar_transacao_manual', args);
    executed.push({ toolName: 'criar_transacao_manual', args, result: out.result });
    dataMutated = out.dataMutated;

    const metricsOut = await runTool(idUsuario, 'consultar_metricas_consolidadas', {});
    executed.push({ toolName: 'consultar_metricas_consolidadas', args: {}, result: metricsOut.result });

    const m = metricsOut.result.payload.consolidated;
    const reply =
      `Registrei sua ${args.tipo === 'receita' ? 'entrada' : 'despesa'} de **${formatBRL(valor)}** ("${args.descricao}") diretamente no PostgreSQL.\n\n` +
      `Seu panorama atualizado: Ganhos de **${formatBRL(m.totalGanhos)}**, Gastos de **${formatBRL(m.totalGastos)}** e Saldo Líquido de **${formatBRL(m.saldoLiquido)}**.`;

    return { reply, executed, dataMutated };
  }

  if (/(orçamento|orcamento|limite|estour|categoria)/.test(lower)) {
    const budOut = await runTool(idUsuario, 'analisar_orcamentos', {});
    executed.push({ toolName: 'analisar_orcamentos', args: {}, result: budOut.result });
    const rows: any[] = budOut.result.payload;
    const lines = rows.map(
      (r) => `- **${r.categoria}**: ${formatBRL(r.gasto)} / ${formatBRL(r.limite)} (${r.percentualUtilizado}% · ${r.alerta})`
    );
    const reply =
      rows.length > 0
        ? `Aqui está a auditoria dos seus **orçamentos mensais** consultados no banco relacional:\n\n${lines.join('\n')}`
        : 'Você ainda não possui orçamentos mensais cadastrados.';
    return { reply, executed, dataMutated };
  }

  if (/(meta|objetivo|reserva|simul|viagem|carro|quanto tempo)/.test(lower)) {
    const goalOut = await runTool(idUsuario, 'simular_meta_tempo', {});
    executed.push({ toolName: 'simular_meta_tempo', args: {}, result: goalOut.result });
    const { aporteMensal, simulacoes } = goalOut.result.payload;
    const lines = simulacoes.map(
      (s: any) =>
        `- **${s.titulo}**: ${formatBRL(s.valorAtual)} de ${formatBRL(s.valorAlvo)} (faltam ${formatBRL(s.restante)} · ~${s.mesesEstimados} meses)`
    );
    const reply =
      simulacoes.length > 0
        ? `Simulei suas **metas financeiras** com base em um aporte mensal de **${formatBRL(aporteMensal)}**:\n\n${lines.join('\n')}`
        : 'Você não tem metas ativas no momento. Crie uma na aba Perfil & Metas!';
    return { reply, executed, dataMutated };
  }

  if (/(transaç|transac|extrato|últimas|ultimas|lista|compra)/.test(lower)) {
    const txOut = await runTool(idUsuario, 'listar_transacoes_recentes', { limit: 5 });
    executed.push({ toolName: 'listar_transacoes_recentes', args: { limit: 5 }, result: txOut.result });
    const list: any[] = txOut.result.payload;
    const lines = list.map(
      (t) => `- **${t.descricao}** (${t.categoria}) — ${t.tipo === 'Entrada' ? '+' : '-'}${formatBRL(t.valor)} em ${t.data}`
    );
    const reply = `Consultei suas **${list.length} transações mais recentes** no PostgreSQL:\n\n${lines.join('\n')}`;
    return { reply, executed, dataMutated };
  }

  // Default: consolidated metrics + recent transactions
  const [mOut, tOut] = await Promise.all([
    runTool(idUsuario, 'consultar_metricas_consolidadas', {}),
    runTool(idUsuario, 'listar_transacoes_recentes', { limit: 3 }),
  ]);
  executed.push({ toolName: 'consultar_metricas_consolidadas', args: {}, result: mOut.result });
  executed.push({ toolName: 'listar_transacoes_recentes', args: { limit: 3 }, result: tOut.result });

  const c = mOut.result.payload.consolidated;
  const top = mOut.result.payload.topExpenses || [];
  const topLine =
    top.length > 0
      ? `\n\nMaiores categorias de despesa: ${top.map((x: any) => `${x.name} (${formatBRL(x.value)})`).join(', ')}.`
      : '';

  const reply =
    `Aqui está seu **diagnóstico em tempo real** no banco FINai:\n` +
    `- **Ganhos Totais:** ${formatBRL(c.totalGanhos)}\n` +
    `- **Gastos Totais:** ${formatBRL(c.totalGastos)}\n` +
    `- **Saldo Líquido:** ${formatBRL(c.saldoLiquido)}\n` +
    `- **Saldo Livre em Contas:** ${formatBRL(c.saldoLivre)}` +
    `${topLine}\n\nPosso registrar lançamentos, auditar orçamentos ou simular suas metas se desejar!`;

  return { reply, executed, dataMutated };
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
      const ai = new GoogleGenAI({ apiKey });
      const first = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: `Você é o Gerente Financeiro FinAI (português BR). Use as ferramentas SQL para responder com dados reais do usuário ${idUsuario}. Pergunta: ${content}`,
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
            { role: 'user', parts: [{ text: content }] },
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
