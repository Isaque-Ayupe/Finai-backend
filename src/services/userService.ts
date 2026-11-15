import { CPF_ENCRYPTION_KEY, query } from '../config/db';
import {
  toContaEntity,
  toLocalEntity,
  toMetaEntity,
  toPerfilEntity,
  toPessoaEntity,
  toTelefoneEntity,
} from '../adapters/legacyMapper';

export async function getUserSnapshot(idUsuario: number) {
  const userRes = await query(
    `SELECT u.*, pgp_sym_decrypt(u.cpf_criptografado, $2) AS cpf_decrypted
     FROM usuario u
     WHERE u.id_usuario = $1 AND u.excluido_em IS NULL`,
    [idUsuario, CPF_ENCRYPTION_KEY]
  );

  if (userRes.rows.length === 0) {
    return null;
  }

  const pessoa = toPessoaEntity(userRes.rows[0]);

  const [perfilRes, telRes, locRes, contasRes, metasRes] = await Promise.all([
    query('SELECT * FROM perfil_financeiro WHERE id_usuario = $1 LIMIT 1', [idUsuario]),
    query(
      'SELECT * FROM telefone WHERE id_usuario = $1 AND excluido_em IS NULL ORDER BY principal DESC, id_telefone ASC LIMIT 1',
      [idUsuario]
    ),
    query(
      'SELECT * FROM endereco WHERE id_usuario = $1 AND excluido_em IS NULL ORDER BY principal DESC, id_endereco ASC LIMIT 1',
      [idUsuario]
    ),
    query(
      'SELECT * FROM conta WHERE id_usuario = $1 AND ativa = true AND excluido_em IS NULL ORDER BY id_conta ASC',
      [idUsuario]
    ),
    query(
      "SELECT * FROM meta WHERE id_usuario = $1 AND status <> 'abandonada' ORDER BY id_meta ASC",
      [idUsuario]
    ),
  ]);

  const perfil = perfilRes.rows[0]
    ? toPerfilEntity(perfilRes.rows[0])
    : {
        ID_PERFIL: 1,
        ID_PESSOA: idUsuario,
        PERFIL: 'moderado' as const,
        RENDA_MENSAL_ESTIMADA: 8500.0,
        CRIADO_EM: new Date().toISOString(),
      };

  const telefone = telRes.rows[0]
    ? toTelefoneEntity(telRes.rows[0])
    : {
        ID_TELEFONE: 1,
        ID_PESSOA: idUsuario,
        DDD: 11,
        TELEFONE: '98452-1920',
        TIPO: 'whatsapp' as const,
        PRINCIPAL: true,
        VERIFICADO: true,
      };

  const local = locRes.rows[0]
    ? toLocalEntity(locRes.rows[0])
    : {
        ID_LOCAL: 1,
        ID_PESSOA: idUsuario,
        CEP: '01310-100',
        LOGRADOURO: 'Avenida Paulista',
        NUMERO: '1500',
        BAIRRO: 'Bela Vista',
        COMPLEMENTO: 'Apt 142',
        CIDADE: 'São Paulo',
        ESTADO: 'SP',
        PAIS: 'Brasil',
      };

  const contas = contasRes.rows.map(toContaEntity);
  const metas = metasRes.rows.map(toMetaEntity);

  const totalInvested = contas
    .filter((c) => c.TIPO_CONTA === 'investimento')
    .reduce((sum, c) => sum + c.SALDO_INICIAL, 0);
  const availableBalance = contas.reduce((sum, c) => sum + Math.max(0, c.SALDO_INICIAL), 0);

  const userData = {
    id: String(pessoa.ID_PESSOA),
    name: pessoa.Nome,
    email: pessoa.Email,
    cpf: pessoa.CPF,
    phone: `+55 (${telefone.DDD}) ${telefone.TELEFONE}`,
    address: `${local.LOGRADOURO || ''}${local.NUMERO ? `, ${local.NUMERO}` : ''}`,
    city: local.CIDADE,
    state: local.ESTADO,
    avatarUrl: pessoa.FOTO_URL || '',
    tier: 'Pro FinAI' as const,
    incomeMonthlyEstimated: perfil.RENDA_MENSAL_ESTIMADA || 8500.0,
    savingsGoalMonthly: 2500.0,
    riskProfile: perfil.PERFIL,
    totalInvested,
    availableBalance,
    createdAt: pessoa.CRIADO_EM.split('T')[0],
    connectedCards: contas.map((c) => ({
      id: String(c.ID_CONTA),
      bankName: c.NOME,
      cardType: c.TIPO_CONTA === 'cartao_credito' ? ('Crédito' as const) : ('Corrente' as const),
      last4: '8821',
      brand: 'Mastercard' as const,
      limit: c.LIMITE_CREDITO || 10000,
      currentInvoice: c.SALDO_INICIAL,
      dueDay: c.DIA_VENCIMENTO_FATURA || 10,
      color: c.COR || '#03bb85',
    })),
    preferences: {
      audioAutoplay: true,
      speechRate: 1.0,
      emailAlerts: true,
      whatsappSummaries: false,
      currency: 'BRL (R$)',
      darkMode: false,
    },
  };

  return { pessoa, perfil, telefone, local, contas, metas, userData };
}
