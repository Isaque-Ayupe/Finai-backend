import { Router, Request, Response } from 'express';
import { CPF_ENCRYPTION_KEY, CPF_HMAC_KEY, query, withTransaction } from '../config/db';
import { normalizeCepDigits, normalizeCpfDigits, normalizeUf, toPessoaEntity } from '../adapters/legacyMapper';
import { getUserSnapshot } from '../services/userService';
import { extractBearerToken, generateSessionToken, hashSessionToken } from '../middleware/auth';

const VALID_CONTA_TIPOS = new Set(['corrente', 'poupanca', 'cartao_credito', 'carteira', 'investimento']);

function computeNextIncomeDate(incomeDay: number): string {
  const now = new Date();
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth();
  const today = now.getUTCDate();
  if (today > incomeDay) {
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  const lastDayOfMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const clampedDay = Math.min(incomeDay, lastDayOfMonth);
  return new Date(Date.UTC(year, month, clampedDay)).toISOString().split('T')[0];
}

const router = Router();

router.post('/login', async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim();
    const password = String(req.body?.password || '');

    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, message: 'Por favor, insira um e-mail válido.' });
    }

    const found = await query(
      `SELECT u.*,
              pgp_sym_decrypt(u.cpf_criptografado, $2) AS cpf_decrypted,
              (u.senha_hash = crypt($3, u.senha_hash)) AS password_match
       FROM usuario u
       WHERE u.email = $1 AND u.excluido_em IS NULL AND u.ativo = true
       LIMIT 1`,
      [email, CPF_ENCRYPTION_KEY, password]
    );

    if (found.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'E-mail ou senha incorretos.',
      });
    }

    const row = found.rows[0];
    if (!password || !row.password_match) {
      return res.status(401).json({
        success: false,
        message: 'E-mail ou senha incorretos.',
      });
    }

    const token = generateSessionToken();
    const tokenHash = hashSessionToken(token);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
    const ip = req.ip || null;

    await query(
      `INSERT INTO sessao_login (id_usuario, refresh_token_hash, ip, user_agent, expira_em)
       VALUES ($1, $2, $3::inet, $4, now() + interval '7 days')`,
      [row.id_usuario, tokenHash, ip, userAgent]
    );

    await query('UPDATE usuario SET ultimo_login_em = now() WHERE id_usuario = $1', [row.id_usuario]);
    await query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
       VALUES ($1, 'usuario', 'login', 'usuario', $1, $2::jsonb)`,
      [row.id_usuario, JSON.stringify({ email: row.email })]
    );

    const snapshot = await getUserSnapshot(Number(row.id_usuario));
    return res.json({
      success: true,
      token,
      pessoa: toPessoaEntity(row),
      ...snapshot,
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return res.status(500).json({ success: false, message: 'Erro interno no login.' });
  }
});

router.post('/logout', async (req: Request, res: Response) => {
  try {
    const token = extractBearerToken(req);
    if (token) {
      const tokenHash = hashSessionToken(token);
      await query(
        'UPDATE sessao_login SET revogada_em = now() WHERE refresh_token_hash = $1 AND revogada_em IS NULL',
        [tokenHash]
      );
    }
    return res.json({ success: true });
  } catch (err: any) {
    console.error('Logout error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao encerrar sessão.' });
  }
});

router.post('/register', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const password = String(body.password || '123456');
    const phone = String(body.phone || '').trim();
    const rawCpf = normalizeCpfDigits(body.cpf);
    const cpfToStore = rawCpf && !/^0{11}$/.test(rawCpf) ? rawCpf : null;

    const rawIncome = body.incomeMonthlyEstimated ?? body.rendaMensalEstimada;
    const incomeMonthlyEstimated = rawIncome !== undefined && rawIncome !== null && rawIncome !== '' ? Number(rawIncome) : 0;
    const rawIncomeDay = Number(body.incomeDay ?? body.diaRenda ?? 1);
    const incomeDay = Number.isInteger(rawIncomeDay) && rawIncomeDay >= 1 && rawIncomeDay <= 31 ? rawIncomeDay : 1;

    const rawAccounts: any[] =
      Array.isArray(body.accounts) && body.accounts.length > 0
        ? body.accounts
        : body.account || body.conta || body.accountName || body.contaNome
        ? [body.account ?? body.conta ?? body]
        : [];

    const accountsToCreate = rawAccounts.map((acc) => {
      const nome = String(acc?.nome ?? acc?.name ?? acc?.accountName ?? acc?.contaNome ?? '').trim();
      const rawTipo = String(acc?.tipo ?? acc?.type ?? acc?.accountType ?? acc?.contaTipo ?? 'corrente').trim();
      const tipo = VALID_CONTA_TIPOS.has(rawTipo) ? rawTipo : 'corrente';
      const rawBalance = acc?.saldoInicial ?? acc?.saldo_inicial ?? acc?.saldo ?? acc?.balance ?? body.initialBalance ?? 0;
      const saldoInicial = Number.isFinite(Number(rawBalance)) ? Number(rawBalance) : 0;
      const cor = String(acc?.cor ?? acc?.color ?? acc?.accountColor ?? acc?.contaCor ?? '#03bb85').trim() || '#03bb85';
      const instituicao = String(acc?.instituicao ?? acc?.accountInstitution ?? 'FinAI Bank').trim() || 'FinAI Bank';
      return { nome, tipo, saldoInicial, cor, instituicao };
    });

    const locInput = body.local ?? body.location ?? {};
    const cidade = String(locInput.cidade ?? locInput.city ?? body.cidade ?? body.city ?? '').trim();
    const ufRaw = String(locInput.uf ?? locInput.estado ?? locInput.state ?? body.uf ?? body.estado ?? body.state ?? '').trim();
    const cepDigits = String(locInput.cep ?? body.cep ?? '').replace(/\D/g, '');
    const logradouro = String(locInput.logradouro ?? locInput.address ?? body.logradouro ?? body.address ?? '').trim();
    const numero = String(locInput.numero ?? body.numero ?? '').trim();
    const bairro = String(locInput.bairro ?? body.bairro ?? '').trim();
    const complemento = String(locInput.complemento ?? body.complemento ?? '').trim();

    const primaryGoal = body.primaryGoal;

    if (!name || !email || !email.includes('@') || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Nome, e-mail válido e senha (mín. 6 caracteres) são obrigatórios.',
      });
    }

    if (accountsToCreate.length === 0 || accountsToCreate.some((a) => !a.nome)) {
      return res.status(400).json({
        success: false,
        message: 'Pelo menos uma conta inicial com nome válido é obrigatória.',
      });
    }

    const existing = await query('SELECT id_usuario FROM usuario WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Já existe uma conta cadastrada com este e-mail.',
      });
    }

    const sessionToken = generateSessionToken();
    const sessionTokenHash = hashSessionToken(sessionToken);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300) || null;
    const ip = req.ip || null;

    const newUserId = await withTransaction(async (client) => {
      const avatarUrl = body.foto_url ? String(body.foto_url).trim() : null;
      const uRes = await client.query(
        `INSERT INTO usuario (email, senha_hash, nome, cpf_criptografado, cpf_hash, foto_url, email_verificado_em, ativo, ultimo_login_em)
         VALUES (
           $1,
           crypt($2, gen_salt('bf')),
           $3,
           CASE WHEN $4::text IS NULL THEN NULL ELSE pgp_sym_encrypt($4, $5) END,
           CASE WHEN $4::text IS NULL THEN NULL ELSE encode(hmac($4, $6, 'sha256'), 'hex') END,
           $7,
           now(),
           true,
           now()
         )
         RETURNING id_usuario`,
        [email, password, name, cpfToStore, CPF_ENCRYPTION_KEY, CPF_HMAC_KEY, avatarUrl]
      );
      const userId = Number(uRes.rows[0].id_usuario);

      await client.query(
        `INSERT INTO sessao_login (id_usuario, refresh_token_hash, ip, user_agent, expira_em)
         VALUES ($1, $2, $3::inet, $4, now() + interval '7 days')`,
        [userId, sessionTokenHash, ip, userAgent]
      );

      await client.query(
        `INSERT INTO usuario_configuracao (id_usuario, moeda_principal, fuso_horario, idioma)
         VALUES ($1, 'BRL', 'America/Sao_Paulo', 'pt-BR')`,
        [userId]
      );
      await client.query(
        `INSERT INTO usuario_moeda (id_usuario, codigo_moeda) VALUES ($1, 'BRL')`,
        [userId]
      );
      await client.query(
        `INSERT INTO perfil_financeiro (id_usuario, perfil_investidor, renda_mensal_estimada)
         VALUES ($1, 'moderado', $2)`,
        [userId, Number.isFinite(incomeMonthlyEstimated) && incomeMonthlyEstimated > 0 ? incomeMonthlyEstimated : 0]
      );

      if (phone) {
        const cleanedPhone = phone.replace(/\D/g, '');
        if (cleanedPhone.length >= 8) {
          const ddd = cleanedPhone.length >= 10 ? parseInt(cleanedPhone.slice(0, 2), 10) : 11;
          const num = cleanedPhone.length >= 10 ? cleanedPhone.slice(2, 17) : cleanedPhone;
          await client.query(
            `INSERT INTO telefone (id_usuario, codigo_pais, ddd, numero, tipo, principal, verificado)
             VALUES ($1, 55, $2, $3, 'celular', true, false)`,
            [userId, ddd, num]
          );
        }
      }

      if (cidade || ufRaw || cepDigits || logradouro) {
        await client.query(
          `INSERT INTO endereco (id_usuario, cep, logradouro, numero, bairro, complemento, cidade, uf, pais, principal)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'BR', true)`,
          [
            userId,
            cepDigits ? normalizeCepDigits(cepDigits) : null,
            logradouro || null,
            numero || null,
            bairro || null,
            complemento || null,
            cidade || 'Não informada',
            ufRaw ? normalizeUf(ufRaw) : 'SP',
          ]
        );
      }

      const createdAccountIds: number[] = [];
      for (const acc of accountsToCreate) {
        const contaRes = await client.query(
          `INSERT INTO conta (id_usuario, nome, tipo, instituicao, saldo_inicial, moeda, limite_credito, cor, ativa)
           VALUES ($1, $2, $3::tipo_conta, $4, $5, 'BRL', 5000, $6, true)
           RETURNING id_conta`,
          [userId, acc.nome.slice(0, 120), acc.tipo, acc.instituicao.slice(0, 120), acc.saldoInicial, acc.cor]
        );
        createdAccountIds.push(Number(contaRes.rows[0].id_conta));
      }
      const idContaPrincipal = createdAccountIds[0];

      if (Number.isFinite(incomeMonthlyEstimated) && incomeMonthlyEstimated > 0) {
        const todayStr = new Date().toISOString().split('T')[0];
        const nextOcc = computeNextIncomeDate(incomeDay);
        const recRes = await client.query(
          `INSERT INTO recorrencia (
             id_usuario, id_conta, id_categoria, tipo, descricao, valor, moeda,
             frequencia, intervalo, dia_referencia, data_inicio, proxima_ocorrencia, ativa
           ) VALUES ($1, $2, 8, 'receita', 'Renda Mensal Programada', $3, 'BRL', 'mensal', 1, $4, $5, $6, true)
           RETURNING id_recorrencia`,
          [userId, idContaPrincipal, incomeMonthlyEstimated, incomeDay, todayStr, nextOcc]
        );
        const idRecorrencia = Number(recRes.rows[0].id_recorrencia);
        await client.query(
          `INSERT INTO transacao (
             id_usuario, id_conta, id_categoria, id_recorrencia, tipo, valor, moeda, valor_conta,
             data_competencia, descricao, forma_pagamento, status, origem
           ) VALUES ($1, $2, 8, $3, 'receita', $4, 'BRL', $4, $5, 'Renda Mensal Programada', 'pix', 'pendente', 'manual')`,
          [userId, idContaPrincipal, idRecorrencia, incomeMonthlyEstimated, nextOcc]
        );
      }

      if (primaryGoal && primaryGoal.title) {
        const targetAmount = Math.max(100, Number(primaryGoal.targetAmount) || 10000);
        const months = Math.max(1, Number(primaryGoal.targetMonths) || 12);
        const currentVal = 0;
        const startDate = new Date();
        const endDate = new Date(Date.now() + months * 30 * 86400000);
        await client.query(
          `INSERT INTO meta (id_usuario, id_categoria, titulo, descricao, valor_alvo, valor_atual, moeda, data_inicio, data_alvo, status)
           VALUES ($1, 7, $2, $3, $4, $5, 'BRL', $6, $7, 'ativa')`,
          [
            userId,
            String(primaryGoal.title).slice(0, 150),
            String(primaryGoal.notes || 'Meta criada no Onboarding').slice(0, 500),
            targetAmount,
            currentVal,
            startDate.toISOString().split('T')[0],
            endDate.toISOString().split('T')[0],
          ]
        );
      }

      const agenteRes = await client.query(
        `INSERT INTO ia_agente (id_usuario, id_modelo, tipo, versao_prompt, configuracao, ativo)
         VALUES ($1, 1, 'geral', 1, '{"tom": "consultivo"}'::jsonb, true)
         RETURNING id_agente`,
        [userId]
      );
      const agenteId = Number(agenteRes.rows[0].id_agente);
      const sessaoRes = await client.query(
        `INSERT INTO ia_sessao (id_agente, canal, resumo) VALUES ($1, 'web', 'Sessão inicial Onboarding FinAI') RETURNING id_sessao`,
        [agenteId]
      );
      const sessaoId = Number(sessaoRes.rows[0].id_sessao);
      await client.query(
        `INSERT INTO ia_mensagem (id_sessao, id_modelo, sequencia, papel, conteudo, tokens_entrada, tokens_saida)
         VALUES ($1, 1, 1, 'agente', $2, 0, 28)`,
        [
          sessaoId,
          `Olá, ${name}! Sua conta FinAI está conectada ao PostgreSQL. Como posso ajudar você a conquistar suas metas hoje?`,
        ]
      );

      return userId;
    });

    const snapshot = await getUserSnapshot(newUserId);
    return res.status(201).json({
      success: true,
      token: sessionToken,
      ...snapshot,
    });
  } catch (err: any) {
    console.error('Register error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao registrar usuário.' });
  }
});

export default router;
