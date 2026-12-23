// Remuneração variável do JM-Scale: contas puras, sem Firebase nem tela,
// para dar para testar fora do navegador.
//
// Regras (Felipe, 18/12/2026):
// - A meta de cada mês fica no contrato e é registrada antes do mês começar.
//   Por isso o primeiro mês da variável é o seguinte ao da data do contrato
//   (Felipe, 23/12/2026).
// - A apuração do mês é feita até o dia 5 do mês seguinte e a cobrança vence
//   no dia 10 do mês seguinte. Os dois dias são padrão e editáveis por contrato.
// - O valor apurado conta como faturamento do MÊS DE REFERÊNCIA (o mês do
//   faturamento do cliente). O que foi pago conta no caixa do mês em que o
//   dinheiro entrou.
// - Contrato com implantação (entrada + parcelas) continua contando como
//   faturamento no mês da assinatura (dataContrato).

export const SCALE_DIA_APURACAO_PADRAO = 5;
export const SCALE_DIA_VENCIMENTO_PADRAO = 10;

// Devolve o texto do erro, ou "" se os dias estão bons. Até 28 para existir
// em todo mês, igual ao vencimento das parcelas.
export function validarDiasVariavel(diaApuracao, diaVencimento) {
  const ok = (d) => Number.isInteger(d) && d >= 1 && d <= 28;
  if (!ok(diaApuracao)) return "O dia da apuração da variável precisa ser de 1 a 28.";
  if (!ok(diaVencimento)) return "O dia do vencimento da variável precisa ser de 1 a 28.";
  if (diaVencimento < diaApuracao) return "O vencimento da variável não pode vir antes da apuração.";
  return "";
}

export function diasVariavel(contrato) {
  return {
    apuracao: Number(contrato && contrato.scaleDiaApuracao) || SCALE_DIA_APURACAO_PADRAO,
    vencimento: Number(contrato && contrato.scaleDiaVencimento) || SCALE_DIA_VENCIMENTO_PADRAO
  };
}

// "2026-11" + 1 = "2026-12"; aceita negativo.
export function somarMeses(mesRef, n) {
  const [y, m] = mesRef.split("-").map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

export function dataNoMes(mesRef, dia) {
  return `${mesRef}-${String(dia).padStart(2, "0")}`;
}

// Prazo de apuração e vencimento da variável de um mês de referência.
export function prazosVariavel(contrato, mesRef) {
  const dias = diasVariavel(contrato);
  const seguinte = somarMeses(mesRef, 1);
  return { apuracao: dataNoMes(seguinte, dias.apuracao), vencimento: dataNoMes(seguinte, dias.vencimento) };
}

// Meses com variável: começa no mês seguinte ao da data do contrato e vai
// por tantos meses quanto a vigência.
export function mesesDoContrato(dataContrato, vigenciaMeses) {
  if (!dataContrato) return [];
  const inicio = somarMeses(dataContrato.slice(0, 7), 1);
  const n = Number(vigenciaMeses) || 12;
  return Array.from({ length: n }, (_, i) => somarMeses(inicio, i));
}

// Percentual da faixa atingida (0 abaixo da primeira). Sem arredondar o
// atingimento: 69,99% da meta fica na faixa de 50%, não na de 70%.
export function pctDaFaixa(faixas, atingimento) {
  const ordenadas = (faixas || []).slice().sort((a, b) => a.min - b.min);
  let pct = 0;
  for (const f of ordenadas) if (atingimento >= f.min) pct = f.pct;
  return pct;
}

const centavos = (n) => Math.round(n * 100) / 100;

export function calcularVariavel(faixas, meta, faturamento) {
  if (!(meta > 0)) return null;
  const fat = Math.max(0, Number(faturamento) || 0);
  const atingimento = (fat / meta) * 100;
  const pct = pctDaFaixa(faixas, atingimento);
  return { meta, faturamento: fat, atingimento, pct, devido: centavos((fat * pct) / 100) };
}

// Depois de (re)apurar, acerta as cobranças do mês. O que já foi pago fica
// como está; o resto do devido fica numa cobrança só, em aberto.
// parcelas: as do contrato e mês, sem as canceladas.
// Devolve { erro } ou { atualizar: {id, valor}, excluir: [ids], criar: valor }.
export function planoAjusteVariavel(devido, parcelas) {
  const pagas = parcelas.filter((p) => p.status === "realizado");
  const abertas = parcelas.filter((p) => p.status === "esperado")
    .sort((a, b) => (a.vencimento || "").localeCompare(b.vencimento || ""));
  const pago = centavos(pagas.reduce((s, p) => s + (Number(p.valor) || 0), 0));
  if (devido < pago) {
    return { erro: "recebido_maior_que_devido", pago };
  }
  const resto = centavos(devido - pago);
  const plano = { atualizar: null, excluir: [], criar: 0 };
  if (resto > 0 && abertas.length) {
    plano.atualizar = { id: abertas[0].id, valor: resto };
    plano.excluir = abertas.slice(1).map((p) => p.id);
  } else {
    plano.excluir = abertas.map((p) => p.id);
    if (resto > 0) plano.criar = resto;
  }
  return plano;
}

// Recebimento de parte de uma cobrança: devolve { erro } ou { resto }.
export function planoRecebimento(valorCobranca, valorRecebido) {
  const v = centavos(Number(valorRecebido) || 0);
  if (!(v > 0)) return { erro: "Informe o valor recebido." };
  if (v > centavos(valorCobranca)) return { erro: "O valor recebido é maior que o valor em aberto desta cobrança." };
  return { recebido: v, resto: centavos(valorCobranca - v) };
}

// Faturamento da variável no mês de referência: soma do devido apurado.
export function faturamentoVariavelDoMes(contratos, mesRef) {
  return contratos.reduce((s, c) => {
    const ap = c.scaleApuracoes && c.scaleApuracoes[mesRef];
    return s + (ap ? Number(ap.devido) || 0 : 0);
  }, 0);
}

const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
export function rotuloMes(mesRef) {
  const [y, m] = mesRef.split("-").map(Number);
  return `${MESES[m - 1]}/${y}`;
}
export function rotuloMesCurto(mesRef) {
  const [y, m] = mesRef.split("-").map(Number);
  return `${MESES[m - 1].slice(0, 3)}/${String(y).slice(2)}`;
}
