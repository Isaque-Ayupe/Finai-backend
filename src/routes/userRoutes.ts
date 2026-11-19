import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { CPF_ENCRYPTION_KEY, CPF_HMAC_KEY, extractUserId, query } from '../config/db';
import {
  normalizeCepDigits,
  normalizeCpfDigits,
  normalizePaisCode,
  normalizeUf,
  toLocalEntity,
  toPerfilEntity,
  toPessoaEntity,
  toTelefoneEntity,
} from '../adapters/legacyMapper';
import { getUserSnapshot } from '../services/userService';

const AVATARS_DIR = path.resolve(process.cwd(), 'uploads', 'avatars');
fs.mkdirSync(AVATARS_DIR, { recursive: true });

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']);
const avatarStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    fs.mkdirSync(AVATARS_DIR, { recursive: true });
    cb(null, AVATARS_DIR);
  },
  filename: (req, file, cb) => {
    const userId = (req as any).userId || 'user';
    const ext = path.extname(file.originalname || '').toLowerCase() || '.png';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? ext : '.png';
    cb(null, `avatar-${userId}-${Date.now()}${safeExt}`);
  },
});

const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_MIME.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Formato de imagem inválido. Envie PNG, JPG, WEBP ou GIF.'));
    }
  },
});

const router = Router();

router.post('/avatar', (req: Request, res: Response) => {
  uploadAvatar.single('avatar')(req, res, async (uploadErr: any) => {
    try {
      if (uploadErr) {
        return res.status(400).json({ success: false, message: uploadErr.message || 'Erro ao processar upload.' });
      }
      const userId = extractUserId(req);
      if (!req.file) {
        return res.status(400).json({ success: false, message: 'Nenhum arquivo de imagem enviado (campo "avatar").' });
      }
      const relativeUrl = `/uploads/avatars/${req.file.filename}`;
      await query(
        `UPDATE usuario SET foto_url = $2, atualizado_em = now() WHERE id_usuario = $1 AND excluido_em IS NULL`,
        [userId, relativeUrl]
      );
      return res.json({ success: true, foto_url: relativeUrl, avatarUrl: relativeUrl });
    } catch (err: any) {
      console.error('POST /api/user/avatar error:', err);
      return res.status(500).json({ success: false, message: 'Erro ao salvar foto de perfil.' });
    }
  });
});

router.get('/', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const snapshot = await getUserSnapshot(userId);
    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
    }
    return res.json({ success: true, ...snapshot });
  } catch (err: any) {
    console.error('GET /api/user error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao buscar dados do usuário.' });
  }
});

router.put('/pessoa', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};
    const nome = body.Nome ?? body.nome ?? body.name;
    const email = body.Email ?? body.email;
    const rawCpf = body.CPF ?? body.cpf;
    const fotoUrl = body.FOTO_URL ?? body.foto_url ?? body.avatarUrl;

    if (email !== undefined) {
      const cleanEmail = String(email).trim();
      if (!cleanEmail.includes('@')) {
        return res.status(400).json({ success: false, message: 'E-mail inválido.' });
      }
      const dup = await query(
        'SELECT id_usuario FROM usuario WHERE email = $1 AND id_usuario <> $2 LIMIT 1',
        [cleanEmail, userId]
      );
      if (dup.rows.length > 0) {
        return res.status(409).json({ success: false, message: 'Este e-mail já está em uso.' });
      }
    }

    const cpfDigits = rawCpf !== undefined ? normalizeCpfDigits(rawCpf) : '';
    const fotoProvided = fotoUrl !== undefined;
    const cleanFoto = fotoProvided && fotoUrl ? String(fotoUrl).trim() : null;

    const updated = await query(
      `UPDATE usuario
       SET nome = COALESCE($2, nome),
           email = COALESCE($3, email),
           foto_url = CASE WHEN $4::boolean THEN $5 ELSE foto_url END,
           cpf_criptografado = CASE WHEN $6 <> '' THEN pgp_sym_encrypt($6, $7) ELSE cpf_criptografado END,
           cpf_hash = CASE WHEN $6 <> '' THEN encode(hmac($6, $8, 'sha256'), 'hex') ELSE cpf_hash END,
           atualizado_em = now()
       WHERE id_usuario = $1 AND excluido_em IS NULL
       RETURNING *, pgp_sym_decrypt(cpf_criptografado, $7) AS cpf_decrypted`,
      [
        userId,
        nome !== undefined ? String(nome).trim() : null,
        email !== undefined ? String(email).trim() : null,
        fotoProvided,
        cleanFoto,
        cpfDigits,
        CPF_ENCRYPTION_KEY,
        CPF_HMAC_KEY,
      ]
    );

    if (updated.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
    }

    await query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
       VALUES ($1, 'usuario', 'atualizar', 'usuario', $1, $2::jsonb)`,
      [userId, JSON.stringify({ nome: updated.rows[0].nome, email: updated.rows[0].email })]
    );

    return res.json({ success: true, pessoa: toPessoaEntity(updated.rows[0]) });
  } catch (err: any) {
    console.error('PUT /api/user/pessoa error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar dados pessoais.' });
  }
});

router.put('/perfil', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};
    const rawPerfil = String(body.PERFIL ?? body.perfil_investidor ?? body.riskProfile ?? '').toLowerCase();
    const validPerfil = ['conservador', 'moderado', 'arrojado'].includes(rawPerfil) ? rawPerfil : null;
    const rawRenda = body.RENDA_MENSAL_ESTIMADA ?? body.renda_mensal_estimada ?? body.incomeMonthlyEstimated;
    const renda = rawRenda !== undefined && rawRenda !== null ? Number(rawRenda) : null;

    if (renda !== null && (!Number.isFinite(renda) || renda < 0)) {
      return res.status(400).json({ success: false, message: 'Renda mensal estimada inválida.' });
    }

    const resUpsert = await query(
      `INSERT INTO perfil_financeiro (id_usuario, perfil_investidor, renda_mensal_estimada, respondido_em)
       VALUES ($1, COALESCE($2::tipo_perfil_investidor, 'moderado'), $3, now())
       ON CONFLICT (id_usuario) DO UPDATE
       SET perfil_investidor = COALESCE($2::tipo_perfil_investidor, perfil_financeiro.perfil_investidor),
           renda_mensal_estimada = COALESCE($3, perfil_financeiro.renda_mensal_estimada),
           respondido_em = now()
       RETURNING *`,
      [userId, validPerfil, renda]
    );

    return res.json({ success: true, perfil: toPerfilEntity(resUpsert.rows[0]) });
  } catch (err: any) {
    console.error('PUT /api/user/perfil error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar perfil financeiro.' });
  }
});

router.put('/telefone', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};
    const rawPhone = String(body.TELEFONE ?? body.numero ?? '').replace(/\D/g, '');
    const dddParsed = body.DDD !== undefined ? Number(body.DDD) : null;
    const ddd = dddParsed && Number.isInteger(dddParsed) && dddParsed >= 10 && dddParsed <= 99 ? dddParsed : 11;

    const rawTipo = String(body.TIPO ?? body.tipo ?? 'celular').toLowerCase();
    const mappedTipo =
      rawTipo === 'whatsapp' || rawTipo === 'celular'
        ? 'celular'
        : rawTipo === 'residencial' || rawTipo === 'comercial'
        ? rawTipo
        : 'celular';

    const existing = await query(
      'SELECT * FROM telefone WHERE id_usuario = $1 AND excluido_em IS NULL ORDER BY principal DESC, id_telefone ASC LIMIT 1',
      [userId]
    );

    let row;
    if (existing.rows.length > 0) {
      const current = existing.rows[0];
      const upd = await query(
        `UPDATE telefone
         SET ddd = COALESCE($2, ddd),
             numero = COALESCE($3, numero),
             tipo = $4::tipo_telefone
         WHERE id_telefone = $1
         RETURNING *`,
        [current.id_telefone, body.DDD !== undefined ? ddd : null, rawPhone || null, mappedTipo]
      );
      row = upd.rows[0];
    } else {
      const ins = await query(
        `INSERT INTO telefone (id_usuario, codigo_pais, ddd, numero, tipo, principal, verificado)
         VALUES ($1, 55, $2, $3, $4::tipo_telefone, true, false)
         RETURNING *`,
        [userId, ddd, rawPhone || '999999999', mappedTipo]
      );
      row = ins.rows[0];
    }

    return res.json({ success: true, telefone: toTelefoneEntity(row) });
  } catch (err: any) {
    console.error('PUT /api/user/telefone error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar telefone.' });
  }
});

router.put('/local', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const body = req.body || {};

    const cep = body.CEP !== undefined ? normalizeCepDigits(body.CEP) : null;
    const logradouro = body.LOGRADOURO ?? body.logradouro ?? null;
    const numero = body.NUMERO ?? body.numero ?? null;
    const bairro = body.BAIRRO ?? body.bairro ?? null;
    const complemento = body.COMPLEMENTO ?? body.complemento ?? null;
    const cidade = body.CIDADE ?? body.cidade ?? null;
    const uf = body.ESTADO !== undefined || body.uf !== undefined ? normalizeUf(body.ESTADO ?? body.uf) : null;
    const pais = body.PAIS !== undefined || body.pais !== undefined ? normalizePaisCode(body.PAIS ?? body.pais) : null;

    const existing = await query(
      'SELECT * FROM endereco WHERE id_usuario = $1 AND excluido_em IS NULL ORDER BY principal DESC, id_endereco ASC LIMIT 1',
      [userId]
    );

    let row;
    if (existing.rows.length > 0) {
      const current = existing.rows[0];
      const upd = await query(
        `UPDATE endereco
         SET cep = COALESCE($2, cep),
             logradouro = COALESCE($3, logradouro),
             numero = COALESCE($4, numero),
             bairro = COALESCE($5, bairro),
             complemento = COALESCE($6, complemento),
             cidade = COALESCE($7, cidade),
             uf = COALESCE($8, uf),
             pais = COALESCE($9, pais)
         WHERE id_endereco = $1
         RETURNING *`,
        [
          current.id_endereco,
          cep,
          logradouro !== null ? String(logradouro) : null,
          numero !== null ? String(numero) : null,
          bairro !== null ? String(bairro) : null,
          complemento !== null ? String(complemento) : null,
          cidade !== null ? String(cidade) : null,
          uf,
          pais,
        ]
      );
      row = upd.rows[0];
    } else {
      if (!cidade || !String(cidade).trim() || !uf) {
        return res.status(400).json({
          success: false,
          message: 'Cidade e UF são obrigatórios para cadastrar um novo endereço.',
        });
      }
      const ins = await query(
        `INSERT INTO endereco (id_usuario, cep, logradouro, numero, bairro, complemento, cidade, uf, pais, principal)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)
         RETURNING *`,
        [
          userId,
          cep,
          logradouro !== null ? String(logradouro) : null,
          numero !== null ? String(numero) : null,
          bairro !== null ? String(bairro) : null,
          complemento !== null ? String(complemento) : null,
          cidade !== null ? String(cidade) : null,
          uf,
          pais || 'BR',
        ]
      );
      row = ins.rows[0];
    }

    return res.json({ success: true, local: toLocalEntity(row) });
  } catch (err: any) {
    console.error('PUT /api/user/local error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao atualizar endereço.' });
  }
});

router.put('/password', async (req: Request, res: Response) => {
  try {
    const userId = extractUserId(req);
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'A nova senha deve ter pelo menos 6 caracteres.',
      });
    }

    const userRes = await query(
      `SELECT id_usuario, (senha_hash = crypt($2, senha_hash)) AS match
       FROM usuario
       WHERE id_usuario = $1 AND excluido_em IS NULL`,
      [userId, currentPassword]
    );

    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Usuário não encontrado.' });
    }

    if (currentPassword && !userRes.rows[0].match) {
      return res.status(401).json({ success: false, message: 'Senha atual incorreta.' });
    }

    await query(
      `UPDATE usuario SET senha_hash = crypt($2, gen_salt('bf')), atualizado_em = now() WHERE id_usuario = $1`,
      [userId, newPassword]
    );

    await query(
      `INSERT INTO log_auditoria (id_usuario, ator, acao, entidade, id_entidade, dados_depois)
       VALUES ($1, 'usuario', 'atualizar', 'usuario_senha', $1, '{"altered": true}'::jsonb)`,
      [userId]
    );

    return res.json({ success: true, message: 'Senha atualizada com sucesso.' });
  } catch (err: any) {
    console.error('PUT /api/user/password error:', err);
    return res.status(500).json({ success: false, message: 'Erro ao alterar senha.' });
  }
});

export default router;
