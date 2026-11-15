import { Router, Request, Response } from 'express';
import { CPF_ENCRYPTION_KEY, CPF_HMAC_KEY, query, withTransaction } from '../config/db';
import { normalizeCepDigits, normalizeCpfDigits, toPessoaEntity } from '../adapters/legacyMapper';
import { getUserSnapshot } from '../services/userService';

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
        message: 'E-mail ou senha incorretos. Use a conta demo ou cadastre-se no onboarding.',
      });
    }

    const row = found.rows[0];
    if (!password || !row.password_match) {
      return res.status(401).json({
        success: false,
        message: 'E-mail ou senha incorretos. Use a conta demo ou cadastre-se no onboarding.',
      });
    }

    await query('UPDATE usuario SET ultimo_login_em = now() WHERE id_usuario = $1', [row.id_usuario]);
    await query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
       VALUES ($1, 'usuario', 'login', 'usuario', $1, $2::jsonb)`,
      [row.id_usuario, JSON.stringify({ email: row.email })]
    );

    const snapshot = await getUserSnapshot(Number(row.id_usuario));
    return res.json({
      success: true,
      token: `finai-session-${row.uuid}`,
      pessoa: toPessoaEntity(row),
      ...snapshot,
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return res.status(500).json({ success: false, message: 'Erro interno no login.' });
  }
});

router.post('/register', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim();
    const password = String(body.password || '123456');
    const phone = String(body.phone || '11999999999');
    const rawCpf = normalizeCpfDigits(body.cpf);
    const cpfToStore = rawCpf || String(Date.now()).padStart(11, '9').slice(-11);
    const incomeMonthlyEstimated = Number(body.incomeMonthlyEstimated ?? 5000);
    const initialBalance = Number(body.initialBalance ?? 1000);
    const primaryGoal = body.primaryGoal;

    if (!name || !email || !email.includes('@') || password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Nome, e-mail válido e senha (mín. 6 caracteres) são obrigatórios.',
      });
    }

    const existing = await query('SELECT id_usuario FROM usuario WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Já existe uma conta cadastrada com este e-mail.',
      });
    }

    const newUserId = await withTransaction(async (client) => {
      const avatarUrl = `https://api.dicebear.com/7.x/bottts/svg?seed=${encodeURIComponent(name)}`;
      const uRes = await client.query(
        `INSERT INTO usuario (email, senha_hash, nome, cpf_criptografado, cpf_hash, foto_url, email_verificado_em, ativo, ultimo_login_em)
         VALUES ($1, crypt($2, gen_salt('bf')), $3, pgp_sym_encrypt($4, $5), encode(hmac($4, $6, 'sha256'), 'hex'), $7, now(), true, now())
         RETURNING id_usuario`,
        [email, password, name, cpfToStore, CPF_ENCRYPTION_KEY, CPF_HMAC_KEY, avatarUrl]
      );
      const userId = Number(uRes.rows[0].id_usuario);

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
        [userId, Number.isFinite(incomeMonthlyEstimated) ? incomeMonthlyEstimated : 5000]
      );

      const cleanedPhone = phone.replace(/\D/g, '');
      const ddd = cleanedPhone.length >= 10 ? parseInt(cleanedPhone.slice(0, 2), 10) : 11;
      const num = cleanedPhone.length >= 10 ? cleanedPhone.slice(2, 17) : (cleanedPhone || '999999999');
      await client.query(
        `INSERT INTO telefone (id_usuario, codigo_pais, ddd, numero, tipo, principal, verificado)
         VALUES ($1, 55, $2, $3, 'celular', true, false)`,
        [userId, ddd, num]
      );

      await client.query(
        `INSERT INTO endereco (id_usuario, cep, logradouro, numero, bairro, cidade, uf, pais, principal)
         VALUES ($1, $2, 'Centro', 'S/N', 'Centro', 'São Paulo', 'SP', 'BR', true)`,
        [userId, normalizeCepDigits('01001000')]
      );

      await client.query(
        `INSERT INTO conta (id_usuario, nome, tipo, instituicao, saldo_inicial, moeda, limite_credito, cor, ativa)
         VALUES ($1, 'Conta Corrente Principal', 'corrente', 'FinAI Bank', $2, 'BRL', 5000, '#03bb85', true)`,
        [userId, Number.isFinite(initialBalance) ? initialBalance : 1000]
      );

      if (primaryGoal && primaryGoal.title) {
        const targetAmount = Math.max(100, Number(primaryGoal.targetAmount) || 10000);
        const months = Math.max(1, Number(primaryGoal.targetMonths) || 12);
        const currentVal = initialBalance > 0 ? Math.min(initialBalance, targetAmount * 0.1) : 0;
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
      ...snapshot,
    });
  } catch (err: any) {
    console.error('Register error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao registrar usuário.' });
  }
});

export default router;
