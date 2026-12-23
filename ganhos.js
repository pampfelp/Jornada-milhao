// Ganho do Funil de Agendamento (pedido do Felipe, 23/12/2026): liga cada
// contrato ao lead que o trouxe. Contas puras, sem Firebase nem tela.
//
// O ganho é deduzido do contrato, nunca gravado no lead: contrato antigo
// entra sozinho, e cancelar o contrato devolve o card para a etapa em que
// ele estava.

/**
 * contratos: só os ativos, já com { id, clienteId, oportunidadeId, data }.
 * leads: { id, clienteId, criado } ("yyyy-MM-dd").
 * Cada contrato conta em um lead só:
 *  1. o lead da oportunidade em que o contrato foi fechado; senão
 *  2. o lead mais recente do mesmo cliente criado até a data do contrato.
 * Quem já era cliente antes de virar lead fica de fora do funil.
 * Devolve { porLead: Map(leadId -> [ids dos contratos]), fora: [ids] }.
 */
export function ligarContratosAosLeads(contratos, leads, oportunidades) {
  const idsLeads = new Set(leads.map((l) => l.id));
  const leadDaOportunidade = new Map(oportunidades.filter((o) => o.agendamentoId).map((o) => [o.id, o.agendamentoId]));
  const porLead = new Map();
  const fora = [];
  for (const c of contratos) {
    let leadId = c.oportunidadeId ? leadDaOportunidade.get(c.oportunidadeId) : null;
    if (!idsLeads.has(leadId)) {
      const candidatos = c.clienteId ? leads.filter((l) => l.clienteId === c.clienteId && l.criado <= c.data) : [];
      leadId = candidatos.sort((a, b) => b.criado.localeCompare(a.criado))[0]?.id;
    }
    if (!leadId) { fora.push(c.id); continue; }
    if (!porLead.has(leadId)) porLead.set(leadId, []);
    porLead.get(leadId).push(c.id);
  }
  return { porLead, fora };
}

/**
 * Faturamento de um contrato no período ("" = sem limite), com a régua do
 * Painel: valor total na data do contrato e variável apurada no mês de
 * referência. A variável só entra se o mês inteiro couber no período.
 */
export function faturamentoNoPeriodo(contrato, data, de, ate, comVariavel) {
  const doContrato = (!de || data >= de) && (!ate || data <= ate);
  let total = doContrato ? Number(contrato.valorTotal) || 0 : 0;
  let temVariavel = false;
  if (comVariavel) {
    for (const [mes, ap] of Object.entries(contrato.scaleApuracoes || {})) {
      if ((de && `${mes}-01` < de) || (ate && `${mes}-28` > ate)) continue;
      total += Number(ap && ap.devido) || 0;
      temVariavel = true;
    }
  }
  return { conta: doContrato || temVariavel, total: Math.round(total * 100) / 100 };
}
