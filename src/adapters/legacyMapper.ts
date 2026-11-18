export function formatCpf(rawCpf: string | null | undefined): string {
  if (!rawCpf) return '';
  const digits = String(rawCpf).replace(/\D/g, '');
  if (!digits || /^0{11}$/.test(digits)) return '';
  if (digits.length !== 11) return rawCpf;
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
  const temCartaoCredito = Boolean(
    row.tem_cartao_credito ?? row.temCartaoCredito ?? row.TEM_CARTAO_CREDITO ?? false
  );
  const temCartaoDebito = Boolean(
    row.tem_cartao_debito ?? row.temCartaoDebito ?? row.TEM_CARTAO_DEBITO ?? true
  );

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
    temCartaoCredito,
    temCartaoDebito,
    TEM_CARTAO_CREDITO: temCartaoCredito,
    TEM_CARTAO_DEBITO: temCartaoDebito,
    tem_cartao_credito: temCartaoCredito,
    tem_cartao_debito: temCartaoDebito,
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

export function toRecorrenciaEntity(row: any) {
  return {
    ID_RECORRENCIA: Number(row.id_recorrencia),
    ID_PESSOA: Number(row.id_usuario),
    ID_CONTA: Number(row.id_conta),
    ID_CATEGORIA: row.id_categoria != null ? Number(row.id_categoria) : null,
    TIPO: row.tipo,
    DESCRICAO: row.descricao || null,
    VALOR: Number(row.valor),
    MOEDA: String(row.moeda || 'BRL').trim(),
    FREQUENCIA: row.frequencia,
    INTERVALO: Number(row.intervalo || 1),
    DIA_REFERENCIA: row.dia_referencia != null ? Number(row.dia_referencia) : null,
    DATA_INICIO: toIsoDate(row.data_inicio),
    DATA_FIM: row.data_fim ? toIsoDate(row.data_fim) : null,
    PROXIMA_OCORRENCIA: row.proxima_ocorrencia ? toIsoDate(row.proxima_ocorrencia) : null,
    ATIVA: Boolean(row.ativa),
    CRIADO_EM: toIsoDateTime(row.criado_em),
    contaNome: row.conta_nome || undefined,
    categoriaNome: row.categoria_nome || undefined,
  };
}

export function toParcelamentoEntity(row: any) {
  return {
    idParcelamento: Number(row.id_parcelamento),
    ID_PARCELAMENTO: Number(row.id_parcelamento),
    idUsuario: Number(row.id_usuario),
    ID_PESSOA: Number(row.id_usuario),
    idConta: Number(row.id_conta),
    ID_CONTA: Number(row.id_conta),
    descricao: row.descricao || null,
    DESCRICAO: row.descricao || null,
    valorTotal: Number(row.valor_total),
    VALOR_TOTAL: Number(row.valor_total),
    valorEntrada: Number(row.valor_entrada || 0),
    VALOR_ENTRADA: Number(row.valor_entrada || 0),
    valorParcela: Number(row.valor_parcela || 0),
    VALOR_PARCELA: Number(row.valor_parcela || 0),
    totalParcelas: Number(row.total_parcelas),
    TOTAL_PARCELAS: Number(row.total_parcelas),
    dataPrimeiraParcela: row.data_primeira_parcela ? toIsoDate(row.data_primeira_parcela) : null,
    DATA_PRIMEIRA_PARCELA: row.data_primeira_parcela ? toIsoDate(row.data_primeira_parcela) : null,
    ativa: Boolean(row.ativa),
    criadoEm: toIsoDateTime(row.criado_em),
    contaNome: row.conta_nome || undefined,
    contaCor: row.conta_cor || undefined,
    contaInstituicao: row.conta_instituicao || undefined,
    contaTemCartaoCredito:
      row.conta_tem_cartao_credito !== undefined ? Boolean(row.conta_tem_cartao_credito) : undefined,
    conta: row.conta_nome
      ? {
          idConta: Number(row.id_conta),
          nome: row.conta_nome,
          cor: row.conta_cor || '#03bb85',
          instituicao: row.conta_instituicao || null,
          temCartaoCredito: Boolean(row.conta_tem_cartao_credito),
        }
      : undefined,
    parcelasPagas: row.parcelas_pagas !== undefined ? Number(row.parcelas_pagas) : undefined,
    parcelasRestantes: row.parcelas_restantes !== undefined ? Number(row.parcelas_restantes) : undefined,
    valorPago: row.valor_pago !== undefined ? Number(row.valor_pago) : undefined,
    proximaParcelaData: row.proxima_parcela_data ? toIsoDate(row.proxima_parcela_data) : null,
  };
}
