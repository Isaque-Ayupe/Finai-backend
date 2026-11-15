export function formatCpf(rawCpf: string | null | undefined): string {
  const digits = String(rawCpf || '').replace(/\D/g, '');
  if (digits.length !== 11) return rawCpf || '000.000.000-00';
  return digits.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
}

export function normalizeCpfDigits(rawCpf: string | null | undefined): string {
  const digits = String(rawCpf || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.padStart(11, '0').slice(0, 11);
}

export function formatPhone(rawNum: string | null | undefined): string {
  const digits = String(rawNum || '').replace(/\D/g, '');
  if (digits.length === 9) return `${digits.slice(0, 5)}-${digits.slice(5)}`;
  if (digits.length === 8) return `${digits.slice(0, 4)}-${digits.slice(4)}`;
  return digits || String(rawNum || '');
}

export function formatCep(rawCep: string | null | undefined): string {
  const digits = String(rawCep || '').replace(/\D/g, '');
  if (digits.length === 8) return `${digits.slice(0, 5)}-${digits.slice(5)}`;
  return rawCep || '00000-000';
}

export function normalizeCepDigits(rawCep: string | null | undefined): string {
  const digits = String(rawCep || '').replace(/\D/g, '');
  return (digits || '01001000').padEnd(8, '0').slice(0, 8);
}

export function normalizeUf(rawUf: string | null | undefined): string {
  const clean = String(rawUf || 'SP').trim().toUpperCase().replace(/[^A-Z]/g, '');
  return (clean || 'SP').padEnd(2, 'X').slice(0, 2);
}

export function normalizePaisCode(rawPais: string | null | undefined): string {
  const clean = String(rawPais || 'BR').trim();
  if (clean.toLowerCase() === 'brasil' || clean.toLowerCase() === 'brazil') return 'BR';
  return (clean.toUpperCase().replace(/[^A-Z]/g, '') || 'BR').slice(0, 2);
}

export function toIsoDate(val: any): string {
  if (!val) return new Date().toISOString().split('T')[0];
  if (val instanceof Date) return val.toISOString().split('T')[0];
  return String(val).slice(0, 10);
}

export function toIsoDateTime(val: any): string {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  return new Date(val).toISOString();
}

export function toPessoaEntity(row: any) {
  return {
    ID_PESSOA: Number(row.id_usuario),
    Email: String(row.email),
    Senha: '',
    Nome: String(row.nome),
    CPF: formatCpf(row.cpf_decrypted ?? row.cpf),
    FOTO_URL: row.foto_url || null,
    EMAIL_VERIFICADO: Boolean(row.email_verificado_em),
    ATIVO: Boolean(row.ativo),
    CRIADO_EM: toIsoDateTime(row.criado_em),
    ATUALIZADO_EM: row.atualizado_em ? toIsoDateTime(row.atualizado_em) : null,
  };
}

export function toPerfilEntity(row: any) {
  return {
    ID_PERFIL: Number(row.id_perfil),
    ID_PESSOA: Number(row.id_usuario),
    PERFIL: row.perfil_investidor as 'conservador' | 'moderado' | 'arrojado',
    RENDA_MENSAL_ESTIMADA: row.renda_mensal_estimada != null ? Number(row.renda_mensal_estimada) : null,
    CRIADO_EM: toIsoDateTime(row.criado_em),
  };
}

export function toTelefoneEntity(row: any) {
  return {
    ID_TELEFONE: Number(row.id_telefone),
    ID_PESSOA: Number(row.id_usuario),
    DDD: Number(row.ddd),
    TELEFONE: formatPhone(row.numero),
    TIPO: row.tipo === 'celular' ? 'whatsapp' : row.tipo,
    PRINCIPAL: Boolean(row.principal),
    VERIFICADO: Boolean(row.verificado),
  };
}

export function toLocalEntity(row: any) {
  return {
    ID_LOCAL: Number(row.id_endereco),
    ID_PESSOA: Number(row.id_usuario),
    CEP: formatCep(row.cep),
    LOGRADOURO: row.logradouro || null,
    NUMERO: row.numero || null,
    BAIRRO: row.bairro || null,
    COMPLEMENTO: row.complemento || null,
    CIDADE: String(row.cidade),
    ESTADO: String(row.uf),
    PAIS: row.pais === 'BR' ? 'Brasil' : String(row.pais),
  };
}

export function toContaEntity(row: any) {
  return {
    ID_CONTA: Number(row.id_conta),
    ID_PESSOA: Number(row.id_usuario),
    NOME: String(row.nome),
    TIPO_CONTA: row.tipo,
    INSTITUICAO: row.instituicao || null,
    SALDO_INICIAL: Number(row.saldo_inicial),
    MOEDA: String(row.moeda || 'BRL').trim(),
    LIMITE_CREDITO: row.limite_credito != null ? Number(row.limite_credito) : null,
    DIA_FECHAMENTO_FATURA: row.dia_fechamento_fatura != null ? Number(row.dia_fechamento_fatura) : null,
    DIA_VENCIMENTO_FATURA: row.dia_vencimento_fatura != null ? Number(row.dia_vencimento_fatura) : null,
    COR: row.cor ? String(row.cor).trim() : '#03bb85',
    ATIVA: Boolean(row.ativa),
    CRIADO_EM: toIsoDateTime(row.criado_em),
  };
}

export function toCategoriaEntity(row: any) {
  return {
    ID_CATEGORIA: Number(row.id_categoria),
    ID_PESSOA: row.id_usuario != null ? Number(row.id_usuario) : null,
    ID_CATEGORIA_PAI: row.id_categoria_pai != null ? Number(row.id_categoria_pai) : null,
    NOME: String(row.nome),
    TIPO: (row.tipo === 'receita' ? 'E' : 'S') as 'E' | 'S',
    ICONE: row.icone || null,
    COR: row.cor ? String(row.cor).trim() : null,
    ATIVA: Boolean(row.ativa),
  };
}

export function toStatusLegacy(status: string): 'C' | 'P' | 'X' {
  if (status === 'pendente') return 'P';
  if (status === 'cancelada') return 'X';
  return 'C';
}

export function toStatusV2(status: string | undefined): 'confirmada' | 'pendente' | 'cancelada' {
  if (status === 'P' || status === 'pendente') return 'pendente';
  if (status === 'X' || status === 'cancelada') return 'cancelada';
  return 'confirmada';
}

export function toEnrichedTransaction(row: any, anexos: any[] = []) {
  return {
    id_renda: Number(row.id_transacao),
    ID_PESSOA: Number(row.id_usuario),
    ID_CONTA: Number(row.id_conta),
    ID_CATEGORIA: Number(row.id_categoria || 10),
    ID_RECORRENCIA: row.id_recorrencia != null ? Number(row.id_recorrencia) : null,
    Valor: Number(row.valor),
    MOEDA: String(row.moeda || 'BRL').trim(),
    tipo: (row.tipo === 'receita' ? 'E' : 'S') as 'E' | 'S',
    DATA_TRANSACAO: toIsoDate(row.data_competencia),
    DESCRICAO: row.descricao || null,
    FORMA_PAGAMENTO: row.forma_pagamento || 'pix',
    STATUS: toStatusLegacy(row.status),
    CRIADO_EM: toIsoDateTime(row.criado_em),
    ATUALIZADO_EM: row.atualizado_em ? toIsoDateTime(row.atualizado_em) : null,
    categoriaNome: row.categoria_nome || 'Outros',
    categoriaCor: row.categoria_cor ? String(row.categoria_cor).trim() : '#94a3b8',
    categoriaIcone: row.categoria_icone || 'Tag',
    contaNome: row.conta_nome || 'Conta Principal',
    contaTipo: row.conta_tipo || 'corrente',
    anexos: anexos.map((a) => ({
      ID_ANEXO: Number(a.id_anexo),
      id_renda: Number(a.id_transacao),
      URL_ARQUIVO: String(a.url_arquivo),
      TIPO_ARQUIVO: a.tipo_mime || null,
      CRIADO_EM: toIsoDateTime(a.criado_em),
    })),
  };
}

export function toOrcamentoEntity(row: any) {
  const dateStr = toIsoDate(row.competencia);
  const [anoStr, mesStr] = dateStr.split('-');
  return {
    ID_ORCAMENTO: Number(row.id_orcamento),
    ID_PESSOA: Number(row.id_usuario),
    ID_CATEGORIA: Number(row.id_categoria),
    VALOR_LIMITE: Number(row.valor_limite),
    MES: Number(mesStr),
    ANO: Number(anoStr),
    CRIADO_EM: toIsoDateTime(row.criado_em),
  };
}

export function toMetaEntity(row: any) {
  let status: 'A' | 'C' | 'X' = 'A';
  if (row.status === 'concluida') status = 'C';
  else if (row.status === 'abandonada') status = 'X';

  return {
    ID_META: Number(row.id_meta),
    ID_PESSOA: Number(row.id_usuario),
    ID_CATEGORIA: row.id_categoria != null ? Number(row.id_categoria) : null,
    TITULO: String(row.titulo),
    DESCRICAO: row.descricao || null,
    VALOR_ALVO: Number(row.valor_alvo),
    VALOR_ATUAL: Number(row.valor_atual),
    DATA_INICIO: toIsoDate(row.data_inicio),
    DATA_ALVO: row.data_alvo ? toIsoDate(row.data_alvo) : null,
    STATUS: status,
    CRIADO_EM: toIsoDateTime(row.criado_em),
  };
}

export function toNotificacaoEntity(row: any) {
  return {
    ID_NOTIFICACAO: Number(row.id_notificacao),
    ID_PESSOA: Number(row.id_usuario),
    ID_AGENTE: row.id_agente != null ? Number(row.id_agente) : null,
    TIPO: row.tipo,
    MENSAGEM: String(row.mensagem),
    LIDA: Boolean(row.lida_em),
    CRIADO_EM: toIsoDateTime(row.criado_em),
  };
}
