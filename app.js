// Jornada do Milhão — lógica do app. Firestore em tempo real (onSnapshot),
// sem Cloud Functions. Ver README.md para as decisões tomadas nas perguntas
// em aberto do plano original (plano_financeiro_funil.md).

import { db, auth, firebaseApp, APPS_SCRIPT_PROXY_URL } from "./firebase-init.js";
import { getMessaging, getToken, isSupported } from "https://www.gstatic.com/firebasejs/12.16.0/firebase-messaging.js";
import {
  collection, addDoc, updateDoc, deleteDoc, doc, setDoc, getDocs, getDocsFromServer,
  onSnapshot, query, orderBy, serverTimestamp, Timestamp, runTransaction, writeBatch, increment
} from "https://www.gstatic.com/firebasejs/12.16.0/firebase-firestore.js";
import {
  AUTH, PAPEIS, SENHA_PRIMEIRO_ACESSO, iniciarAuth, mensagemErroAuth, podeVer, isAdmin, papelAtual, AREAS_CONCEDIVEIS, areasDoPapel, sessaoLiberada,
  login, logout, enviarResetSenha, alterarMinhaSenha,
  bootstrapNecessario, criarPrimeiroAdmin, garantirBootstrapFechado,
  assinarUsuarios, criarUsuario, atualizarUsuario, removerVinculoUsuario,
} from "./auth.js";
import {
  SCALE_DIA_APURACAO_PADRAO, SCALE_DIA_VENCIMENTO_PADRAO, validarDiasVariavel, diasVariavel, somarMeses, prazosVariavel,
  mesesDoContrato, calcularVariavel, planoAjusteVariavel, planoRecebimento, faturamentoVariavelDoMes, rotuloMes, rotuloMesCurto
} from "./variavel.js?v=20261223g";
import { ligarContratosAosLeads, faturamentoNoPeriodo } from "./ganhos.js?v=20261223g";
import {
  CANAIS, SEQUENCIAS, etapaPedeContato, sequenciaDaEtapa, sequenciaDoCard, chaveDaContagem, contatosFeitos, totalDePassos, referenciaDaSequencia, montarContato,
  rotuloDoContato, faltaPreencher, proximaData, quandoFalar, situacaoDoLembrete, etapaDepoisDoContato, somarDias, diaPorExtenso, telefoneWa
} from "./contatos.js?v=20261228b";

const STATE = {
  clientes: [],
  agendamentos: [], // com o ganho já aplicado (aplicarGanhos)
  agendamentosGravados: [], // como estão no banco
  contratosForaDoFunil: [],
  etapasAgendamento: [],
  etapasVenda: [],
  oportunidades: [],
  contratos: [],
  parcelas: [],
  despesas: [],
  despesasRecorrentes: [],
  entradas: [],
  etapasAdmin: [],
  cardsAdmin: [],
  tarefas: [],
  rotinas: [],
  etapasTarefa: [],
  filtroTarefas: "minhas", // ou "todas"
  filtroProduto: "todos", // ou um id de PRODUTOS — barra do topo, vale pra todas as telas com produto
  // Espelho leve de usuarios/{uid} -> nome (uid -> nome), lido por
  // qualquer um que veja Tarefas — ver diretorioNomes em firestore.rules
  // pro porquê. Mantido em dia só pelo admin (iniciarListenerUsuarios).
  diretorioNomes: {},
  usuarios: [],
  config: {},
  periodoFinanceiro: new Date().toISOString().slice(0, 7),
  periodoDespesasDe: primeiroDiaMes(),
  periodoDespesasAte: ultimoDiaMes(),
  periodoEntradasDe: primeiroDiaMes(),
  periodoEntradasAte: ultimoDiaMes(),
  buscaDespesas: "",
  buscaContratos: "",
  filtroSituacaoContratos: "todos", // "ativos" | "inativos"
  filtroAssinaturaContratos: "todas", // "assinado" | "aguardando" | "recusado" | "sem_envio"
  buscaClientes: "",
  // Kanban (padrão) ou lista, e o recorte de período, por funil —
  // independentes entre os 3 (agendamento/vendas/administrativo).
  funilView: { agendamento: "kanban", vendas: "kanban", administrativo: "kanban" },
  funilPeriodoPreset: { agendamento: "tudo", vendas: "tudo", administrativo: "tudo", tarefas: "tudo" },
  funilPeriodoCustom: {
    agendamento: { de: "", ate: "" }, vendas: { de: "", ate: "" }, administrativo: { de: "", ate: "" }, tarefas: { de: "", ate: "" }
  },
  // Busca por funil, no mesmo padrão de Contratos/Clientes/Despesas. Filtra
  // as DUAS visões ao mesmo tempo (Kanban e Lista) porque as duas saem do
  // mesmo array de cards — ver filtrarCardsFunil.
  buscaFunil: { agendamento: "", vendas: "", administrativo: "" },
  // Ordenação da visão em Lista, por funil. "campo" é a coluna e "desc" a
  // direção. O padrão (criado em, mais recente primeiro) é o de sempre.
  ordemLista: {
    agendamento: { campo: "createdAt", desc: true },
    vendas: { campo: "createdAt", desc: true },
    administrativo: { campo: "createdAt", desc: true }
  }
};

let pendingContratoOportunidadeId = null;
let pendingContratoEtapaFechamentoId = null;
// Resolve() da Promise de confirmarAcao() em aberto — ver definição da
// função mais abaixo, perto de abrirModal/fecharModal.
let pendingConfirmResolve = null;
// Callback pra "voltar" quando o modal-detalhe foi trocado pela ficha do
// cliente (acesso rápido a partir de parcela/contrato/card do funil) —
// fechar a ficha do cliente por qualquer caminho (Fechar, Esc, clique
// fora) reabre de onde veio, em vez de só sumir. Ver abrirDetalhe/
// abrirDetalheCliente/fecharModal.
let pendingDetalheAoFechar = null;
// Perda é genérica pros dois funis que têm etapa marcada como "perda"
// (Agendamento e Vendas) — guarda qual coleção/id está pendente.
let pendingPerda = null; // { colecao: "agendamentos"|"oportunidades", id }
let pendingEtapaAgendamentoId = null;
let pendingEtapaVendaId = null;
let pendingEtapaAdminId = null;
let pendingEtapaTarefaId = null;
let pendingClienteId = null;
let pendingTarefaId = null;
let pendingRotinaId = null;
// Quando o cadastro de cliente é aberto "por cima" de outro modal (via
// "+ Criar cliente" no combobox, ou "Editar cliente" dentro do
// Agendamento/Vendas), guarda o que fazer depois de salvar: qual callback
// chamar com o cliente resultante, e quais modais reabrir por cima dos
// quais ele foi empilhado.
let pendingClienteRetornoCallback = null;
let pendingClienteRetornoModais = [];
let pendingDespesaId = null;
let pendingRecorrenteId = null;
let pendingParcelaId = null;
let pendingContratoStatusId = null;
let pendingAgendamentoEditId = null;
let pendingOportunidadeEditId = null;
let pendingCardAdminId = null;
let pendingEntradaId = null;
let pendingMarcarPago = null; // { tipo: "parcela"|"despesa"|"entrada", id }
// Quando arrastar pra uma etapa "entraFunilVendas" sem telefone, o modal
// de edição abre pedindo o telefone; isso guarda pra onde o card deveria
// ter ido, pra completar o movimento só depois de salvar com telefone.
let pendingAgendamentoMoveEtapa = null;
let lancandoRecorrentes = false;

/* ══════════════ HELPERS ══════════════ */

// Produtos vendidos pelo mesmo sistema (desde 2026-10-19). Lead/cliente e
// contrato guardam o id em "produto"; registro sem o campo é de antes do
// Fast Start existir, portanto Jornada do Milhão.
const PRODUTOS = { jornada: "Jornada do Milhão", fast_start: "Fast Start" };
function produtoDe(registro) {
  return (registro && registro.produto) || "jornada";
}
// O card do funil não guarda produto: Agendamento e Vendas herdam do
// cliente (como a Origem), Administrativo herda do contrato que o criou.
function produtoDoCard(card, funil) {
  if (funil === "administrativo") return produtoDe(STATE.contratos.find((c) => c.id === card.contratoId));
  return produtoDe(STATE.clientes.find((c) => c.id === card.clienteId));
}
function passaFiltroProduto(produto) {
  return STATE.filtroProduto === "todos" || produto === STATE.filtroProduto;
}

// Taxa da maquininha por faixa de parcelas (Visa e Mastercard iguais —
// tabela passada pelo Felipe em 2026-10-19). Venda no cartão entra no
// caixa como UM recebimento, já líquido da taxa; o contrato continua
// mostrando o valor cheio que o cliente paga.
const TAXAS_CARTAO = [
  { ate: 1, pct: 2.83 },
  { ate: 6, pct: 4.03 },
  { ate: 12, pct: 7.79 },
  { ate: 18, pct: 8.29 }
];
function taxaCartao(numParcelas) {
  const faixa = TAXAS_CARTAO.find((t) => numParcelas <= t.ate) || TAXAS_CARTAO[TAXAS_CARTAO.length - 1];
  return faixa.pct;
}
function valorLiquidoCartao(valorTotal, numParcelas) {
  return Math.round(valorTotal * (1 - taxaCartao(numParcelas) / 100) * 100) / 100;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function fmtMoeda(n) {
  return (Number(n) || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function parseMoeda(str) {
  if (typeof str === "number") return str;
  if (!str) return 0;
  let s = String(str).trim().replace(/[R$\s]/g, "");
  if (s.includes(",") && s.includes(".")) s = s.replace(/\./g, "").replace(",", ".");
  else if (s.includes(",")) s = s.replace(",", ".");
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

// Datas de negócio (vencimento, prazo, agendamento) são guardadas como
// string "yyyy-MM-dd" — mais simples de comparar/somar do que Timestamp,
// e evita fuso-horário mexendo com "dia certo" de vencimento.
function fmtData(dataStr) {
  if (!dataStr) return "—";
  const partes = String(dataStr).split("-");
  if (partes.length < 3) return "—";
  return `${partes[2]}/${partes[1]}/${partes[0]}`;
}

// Contratos gerados antes do campo "dataContrato" existir não têm esse
// campo — cai pra data de "dataGeracao" (o timestamp de quando foi
// lançado) só como fallback de exibição/ordenação, nunca escrito de volta
// sozinho (só quando alguém salva pelo modal de edição).
function dataContratoDe(c) {
  if (c.dataContrato) return c.dataContrato;
  if (c.dataGeracao && c.dataGeracao.toDate) return c.dataGeracao.toDate().toISOString().slice(0, 10);
  return "";
}

// Parcela de contrato (entrada ou número) ou cobrança da variável do JM-Scale.
function rotuloParcela(p) {
  if (p.tipo === "variavel") return `Variável ${p.mesReferencia ? rotuloMesCurto(p.mesReferencia) : ""}`.trim();
  return p.numero === 0 ? "Entrada" : `Parcela ${p.numero}`;
}

function fmtDataHora(timestamp) {
  if (!timestamp) return "—";
  const d = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
  if (isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("pt-BR") + " " + d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

// NUNCA usar toISOString() aqui — ela converte pra UTC, e o Brasil é UTC-3:
// entre ~21h e 23h59 (horário local), a data em UTC já virou amanhã, então
// "hoje" ficaria adiantado em 1 dia bem nas últimas horas de cada dia
// (afeta toda comparação de vencimento/"a pagar hoje" feita com essa
// função). Usa os getters locais, mesmo padrão de primeiroDiaMes() abaixo.
function hojeStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// "yyyy-MM-dd" local de um Timestamp do Firestore — mesmo cuidado de fuso
// do hojeStr() (nunca toISOString/UTC), usado pra filtrar por data de
// criação sem o bug clássico de virar o dia errado perto da meia-noite.
function dataLocalDeTimestamp(ts) {
  if (!ts) return "";
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  if (isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function primeiroDiaMes() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}
function ultimoDiaMes() {
  const d = new Date();
  const fim = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return fim.toISOString().slice(0, 10);
}

function addDias(dataStr, dias) {
  const d = new Date(dataStr + "T12:00:00");
  d.setDate(d.getDate() + Number(dias || 0));
  return d.toISOString().slice(0, 10);
}

function diasNoMes(ano, mes) {
  return new Date(ano, mes, 0).getDate();
}

// ══════════════ SLA (verde/amarelo/vermelho) — comum aos 3 funis ══════════════
// Cada etapa configura, opcionalmente, um limite pra virar amarelo e um pra
// virar vermelho, contados a partir do momento em que o card ENTROU na
// etapa atual (dataEntrouEtapa), em horas ou dias (slaUnidade). Sem limite
// configurado, o card fica sempre "verde" (sem badge de alerta).
function calcularStatusSla(dataEntrouEtapa, etapaCfg) {
  if (!etapaCfg || !dataEntrouEtapa) return null;

  // Etapas de perda, ganho ou fechamento não têm prazo/SLA
  if (etapaCfg.perda || etapaCfg.ganho || etapaCfg.fechamento) return null;

  // Se ambos os limites estão zerados/nulos, não há SLA a ser cobrado
  if (!etapaCfg.slaVermelho && !etapaCfg.slaAmarelo) return null;

  const d = dataEntrouEtapa.toDate ? dataEntrouEtapa.toDate() : new Date(dataEntrouEtapa);
  if (isNaN(d.getTime())) return null;
  const unidadeMs = etapaCfg.slaUnidade === "horas" ? 3600000 : 86400000;
  const decorrido = (Date.now() - d.getTime()) / unidadeMs;
  
  let cor = "verde";
  if (etapaCfg.slaVermelho > 0 && decorrido >= etapaCfg.slaVermelho) cor = "vermelho";
  else if (etapaCfg.slaAmarelo > 0 && decorrido >= etapaCfg.slaAmarelo) cor = "amarelo";
  
  return { cor, decorrido, unidade: etapaCfg.slaUnidade === "horas" ? "h" : "d" };
}

function renderBadgeSla(dataEntrouEtapa, etapaCfg) {
  const sla = calcularStatusSla(dataEntrouEtapa, etapaCfg);
  if (!sla) return "";
  const valor = sla.decorrido < 1 ? "<1" : String(Math.floor(sla.decorrido));
  return `<span class="sla-badge sla-${sla.cor}">${valor}${sla.unidade}</span>`;
}

// Atividade registrada (conversa, ligação) zera o prazo sem apagar a data
// real de entrada na etapa: o prazo conta do mais recente dos dois.
function inicioPrazo(c) {
  const ms = (t) => (t?.toMillis ? t.toMillis() : 0);
  return ms(c.ultimaAtividadeEm) > ms(c.dataEntrouEtapa) ? c.ultimaAtividadeEm : c.dataEntrouEtapa;
}

// Nos 3 funis, o card tocado por último (atividade ou criação) fica no topo
// da coluna. createdAt pendente (card recém-criado, ainda sem resposta do
// servidor) conta como agora.
function ordenarPorUltimoToque(cards) {
  const toque = (c) => (c.ultimaAtividadeEm?.toMillis?.() || 0) || (c.createdAt ? c.createdAt.toMillis?.() || 0 : Date.now());
  return cards.slice().sort((a, b) => toque(b) - toque(a));
}

function renderContadorContatos(c) {
  const n = c.qtdAtividades || 0;
  return n ? `<span class="kcard-contatos" title="${n} contato(s) registrado(s)">${n}</span>` : "";
}

function mostrarToast(msg, tipo) {
  const el = document.getElementById("toast-erro");
  document.querySelector("#toast-erro .toast-title").textContent = tipo === "erro" ? "Aviso" : "Pronto";
  el.classList.toggle("erro", tipo === "erro");
  document.getElementById("toast-msg").textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(mostrarToast._t);
  mostrarToast._t = setTimeout(() => el.classList.add("hidden"), 6000);
}
function mostrarErro(msg) { mostrarToast(msg, "erro"); }

function abrirModal(id) { document.getElementById(id).classList.add("active"); }
function fecharModal(id) {
  document.getElementById(id).classList.remove("active");
  // Fechar o modal de confirmação por QUALQUER caminho (Cancelar, X, Esc,
  // clique fora) sem passar pelo botão "Confirmar" conta como negar — sem
  // isso a Promise de confirmarAcao() nunca resolveria nesses casos.
  if (id === "modal-confirmar-acao" && pendingConfirmResolve) {
    const resolve = pendingConfirmResolve;
    pendingConfirmResolve = null;
    resolve(false);
  }
  if (id === "modal-detalhe" && pendingDetalheAoFechar) {
    const voltar = pendingDetalheAoFechar;
    pendingDetalheAoFechar = null;
    voltar();
  }
}

document.querySelectorAll("[data-fechar-modal]").forEach((btn) => {
  btn.addEventListener("click", () => fecharModal(btn.dataset.fecharModal));
});

// Clique fora do card (no fundo escuro) fecha o modal — e[.target] só é o
// próprio overlay quando o clique não atingiu nenhum filho (modal-box),
// então não precisa checar "cliquei dentro por engano".
document.querySelectorAll(".modal-overlay").forEach((overlay) => {
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) fecharModal(overlay.id);
  });
});

// Esc fecha o modal visualmente "de cima" — como todos os overlays têm o
// mesmo z-index, quem está por cima é sempre o último em ordem no DOM
// entre os `.active` (é assim que o CSS já empilha visualmente, ex.:
// "Editar cliente" aberto por cima de um Agendamento).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const abertos = document.querySelectorAll(".modal-overlay.active");
  if (!abertos.length) return;
  fecharModal(abertos[abertos.length - 1].id);
});

// Substitui confirm()/alert() nativos do navegador (nunca usar esses —
// quebram o visual e não dá pra estilizar). Uso: `if (!(await
// confirmarAcao("Excluir?"))) return;` dentro de uma função async.
// opcoes.textoConfirmar (padrão "Excluir") e opcoes.destrutivo (padrão
// true → botão vermelho; false → botão dourado padrão, pra ações que não
// destroem nada, tipo desfazer um "marcar como pago").
function confirmarAcao(mensagem, opcoes = {}) {
  return new Promise((resolve) => {
    pendingConfirmResolve = resolve;
    document.getElementById("mcf-mensagem").textContent = mensagem;
    const btnConfirmar = document.getElementById("mcf-btn-confirmar");
    btnConfirmar.textContent = opcoes.textoConfirmar || "Excluir";
    btnConfirmar.className = opcoes.destrutivo === false ? "btn btn-primary" : "btn btn-danger";
    abrirModal("modal-confirmar-acao");
  });
}
document.getElementById("mcf-btn-confirmar").addEventListener("click", () => {
  const resolve = pendingConfirmResolve;
  pendingConfirmResolve = null;
  fecharModal("modal-confirmar-acao");
  if (resolve) resolve(true);
});

// Modal de "lista por trás do número" — todo KPI que é uma contagem/soma de
// registros pode virar clicável (classe "clicavel" no ".value") e abrir
// isto com as linhas exatas daquele recorte, em vez do número ficar opaco.
// Um componente só, reaproveitado por Despesas/Entradas/Contratos/Clientes
// — cada tela monta as linhas já formatadas (abrirListaModal não conhece
// nenhuma estrutura de dados específica) e guarda em CACHE_LISTA_KPI pra
// o onclick inline (construído junto com o HTML do KPI) só precisar
// referenciar uma chave, sem serializar array em atributo HTML.
const CACHE_LISTA_KPI = {};
function abrirListaModal({ titulo, subtitulo, colunas, linhas }) {
  document.getElementById("ml-titulo").textContent = titulo || "Detalhes";
  document.getElementById("ml-subtitulo").textContent = subtitulo || "";
  document.getElementById("ml-thead").innerHTML = `<tr>${(colunas || []).map((c) => `<th>${esc(c)}</th>`).join("")}</tr>`;
  document.getElementById("ml-tbody").innerHTML = (linhas || []).length
    ? linhas.map((linha) => `<tr>${linha.map((v) => `<td>${v}</td>`).join("")}</tr>`).join("")
    : `<tr><td colspan="${(colunas || []).length || 1}"><div class="empty">Nenhum registro nesse recorte.</div></td></tr>`;
  abrirModal("modal-lista");
}
function abrirListaKpi(chave) {
  const dados = CACHE_LISTA_KPI[chave];
  if (dados) abrirListaModal(dados);
}

// Modal de detalhe genérico — toda linha de tabela e todo card de kanban
// abre isto primeiro (só leitura). "onEditar"/"onExcluir" ficam atrás dos
// botões de editar/excluir lá dentro; passar null esconde o botão correspondente
// (usado por entidades sem edição, ex: cardAdmin sem link pra excluir
// direto). "campos" é um array de [label, valorHtmlJaEscapado]. "cliente"
// (opcional) é { nome, onClick } — acesso rápido ao cadastro do cliente:
// aparece como primeiro campo, "Cliente", com o nome clicável (mesmo
// mecanismo de closure de onEditar/onExcluir, não string de onclick, pra
// não precisar serializar a função).
//
// "etapaSelect" (opcional) — { atual, opcoes: [{id,nome}], onMudar(novaEtapa) }
// — troca a etapa direto no painel, sem precisar do formulário de edição
// (design-system regra 6: ação de uso frequente vive fora do modal de
// edição). Some fora dos 3 funis, onde não faz sentido.
//
// "atividades" (opcional) — { itens: array|null, onNova() } — seção de
// Conversa/Ligação registrada sem mudar de etapa (funil-crm regra 3).
// itens null = ainda carregando (a busca é assíncrona; abre o modal na
// hora com os campos síncronos e preenche isto depois, sem re-esperar
// pela rede pra mostrar o resto).
let detalheAtual = null;
// Incrementado a cada abrirDetalheX(id) — invalida a busca assíncrona de
// atividades de um detalhe que já foi trocado por outro antes dela voltar
// (sem isso, o detalhe errado podia "pipocar" por cima do que está aberto
// agora, com dado de um card que não é mais o que está na tela).
let detalheTicket = 0;
// Ticket do detalhe em que a pessoa abriu o grupo: ele se redesenha quando as
// atividades chegam e não pode fechar sozinho. Outro card começa recolhido.
let grupoAberto = -1;
function abrirDetalhe({ titulo, campos, onEditar, onExcluir, cliente, etapaSelect, atividades, contato }) {
  document.getElementById("mdt-titulo").textContent = titulo;
  const campoHtml = ([label, valor]) => (
    `<div class="detalhe-campo"><span class="detalhe-label">${esc(label)}</span><span class="detalhe-valor">${valor}</span></div>`
  );
  // Item { titulo, resumo, conta, campos } vira um grupo recolhido, com seta.
  const camposHtml = campos.map((c) => Array.isArray(c) ? campoHtml(c) : `<details class="detalhe-grupo" ${grupoAberto === detalheTicket ? "open" : ""}>
    <summary><span class="detalhe-grupo-txt"><span class="detalhe-label">${esc(c.titulo)} · ${esc(c.conta)}</span><span class="detalhe-valor">${esc(c.resumo)}</span></span>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></summary>
    <div class="detalhe-corpo">${c.campos.map(campoHtml).join("")}</div></details>`);
  if (etapaSelect) {
    const opcoesHtml = etapaSelect.opcoes.map((o) => `<option value="${esc(o.id)}" ${o.id === etapaSelect.atual ? "selected" : ""}>${esc(o.nome)}</option>`).join("");
    camposHtml.unshift(`<div class="detalhe-campo"><span class="detalhe-label">Etapa</span><span class="detalhe-valor"><select id="mdt-etapa-select" class="etapa-rapida">${opcoesHtml}</select></span></div>`);
  }
  if (cliente) {
    camposHtml.unshift(`<div class="detalhe-campo"><span class="detalhe-label">Cliente</span><span class="detalhe-valor"><button type="button" class="link-btn" id="mdt-cliente-link">${esc(cliente.nome || "Ver cliente")}</button></span></div>`);
  }
  // "contato" (opcional): { html, ligar() }, logo abaixo de Cliente e Etapa.
  if (contato) camposHtml.splice((cliente ? 1 : 0) + (etapaSelect ? 1 : 0), 0, `<div class="detalhe-contato" id="mdt-contato">${contato.html}</div>`);
  let corpoHtml = camposHtml.join("");
  if (atividades) {
    corpoHtml += `<div class="detalhe-secao">
      <div class="detalhe-secao-head"><h3>Atividades</h3><button type="button" class="btn-small" id="mdt-btn-atividade">+ Registrar</button></div>
      ${renderListaAtividades(atividades.itens)}
    </div>`;
  }
  document.getElementById("mdt-corpo").innerHTML = corpoHtml;
  const grupo = document.querySelector("#mdt-corpo .detalhe-grupo");
  if (grupo) grupo.addEventListener("toggle", () => { grupoAberto = grupo.open ? detalheTicket : -1; });
  detalheAtual = { onEditar, onExcluir };
  document.getElementById("mdt-btn-editar").style.display = onEditar ? "" : "none";
  document.getElementById("mdt-btn-excluir").style.display = onExcluir ? "" : "none";
  if (cliente) document.getElementById("mdt-cliente-link").addEventListener("click", cliente.onClick);
  if (etapaSelect) document.getElementById("mdt-etapa-select").addEventListener("change", (e) => etapaSelect.onMudar(e.target.value));
  if (atividades) document.getElementById("mdt-btn-atividade").addEventListener("click", atividades.onNova);
  if (contato) contato.ligar();
  abrirModal("modal-detalhe");
}
document.getElementById("mdt-btn-editar").addEventListener("click", () => {
  if (detalheAtual && detalheAtual.onEditar) {
    pendingDetalheAoFechar = null; // editar avança pra outro modal, não é "voltar"
    fecharModal("modal-detalhe");
    detalheAtual.onEditar();
  }
});
document.getElementById("mdt-btn-excluir").addEventListener("click", () => {
  if (detalheAtual && detalheAtual.onExcluir) {
    pendingDetalheAoFechar = null;
    fecharModal("modal-detalhe");
    detalheAtual.onExcluir();
  }
});

async function chamarAppsScript(action, payload) {
  if (!APPS_SCRIPT_PROXY_URL || APPS_SCRIPT_PROXY_URL.includes("COLE_AQUI")) {
    throw new Error("Configure APPS_SCRIPT_PROXY_URL em firebase-init.js (implante o Code.gs primeiro).");
  }
  const resp = await fetch(APPS_SCRIPT_PROXY_URL, {
    method: "POST",
    body: JSON.stringify({ action, ...payload })
  }).then((r) => r.json());
  if (!resp.ok) throw new Error(resp.erro || "Falha na chamada ao Apps Script.");
  return resp;
}

async function encontrarOuCriarCliente(nome, telefone) {
  nome = (nome || "").trim();
  if (!nome) throw new Error("Informe o nome do cliente.");
  const existente = STATE.clientes.find((c) => c.nome.trim().toLowerCase() === nome.toLowerCase());
  if (existente) return existente;
  const ref = await addDoc(collection(db, "clientes"), {
    nome, telefone: telefone || "", email: "", origem: "", observacoes: "", createdAt: serverTimestamp()
  });
  return { id: ref.id, nome, telefone: telefone || "" };
}

// Combobox de cliente: campo de texto que filtra a lista de clientes já
// cadastrados enquanto digita (sem digitar nada, mostra todos). Só aceita
// prosseguir com um cliente clicado na lista — digitar um nome sem
// selecionar nada não conta como seleção, evitando cadastro por engano.
// Se o nome digitado não bate com nenhum cliente existente, aparece uma
// opção "+ Criar cliente" que cadastra na hora.
function criarComboCliente(inputId, dropdownId, onSelecionar) {
  const input = document.getElementById(inputId);
  const dropdown = document.getElementById(dropdownId);
  const api = { clienteSelecionado: null };

  function renderOpcoes(filtro) {
    const termo = filtro.trim().toLowerCase();
    const encontrados = termo ? STATE.clientes.filter((c) => c.nome.toLowerCase().includes(termo)) : STATE.clientes;
    const existeExato = STATE.clientes.some((c) => c.nome.trim().toLowerCase() === termo);
    let html = encontrados.slice(0, 30).map((c) => (
      `<div class="combo-item" data-id="${esc(c.id)}">${esc(c.nome)}${c.telefone ? ` <span class="combo-item-sub">${esc(c.telefone)}</span>` : ""}</div>`
    )).join("");
    if (termo && !existeExato) {
      html += `<div class="combo-item combo-item-criar" data-criar="1">+ Criar cliente "${esc(filtro.trim())}"</div>`;
    }
    dropdown.innerHTML = html || `<div class="combo-vazio">${termo ? "Nenhum cliente encontrado." : "Nenhum cliente cadastrado ainda."}</div>`;
    dropdown.classList.add("active");
  }

  input.addEventListener("input", () => { api.clienteSelecionado = null; renderOpcoes(input.value); });
  input.addEventListener("focus", () => renderOpcoes(input.value));
  document.addEventListener("click", (e) => {
    if (e.target !== input && !dropdown.contains(e.target)) dropdown.classList.remove("active");
  });
  dropdown.addEventListener("click", async (e) => {
    const itemCriar = e.target.closest("[data-criar]");
    const item = e.target.closest(".combo-item[data-id]");
    if (itemCriar) {
      const nome = input.value.trim();
      if (!nome) return;
      dropdown.classList.remove("active");
      // Abre o cadastro completo do cliente (nome pré-preenchido) em vez
      // de criar na hora só com o nome — contato (telefone/e-mail) e o
      // resto dos dados são preenchidos ali, não neste combobox. Tudo bem
      // deixar em branco por enquanto; só o nome é obrigatório.
      abrirClienteEmbutido((clienteCriado) => {
        if (!clienteCriado) return;
        api.clienteSelecionado = clienteCriado;
        input.value = clienteCriado.nome;
        if (onSelecionar) onSelecionar(clienteCriado);
      }, { nomeInicial: nome });
    } else if (item) {
      const c = STATE.clientes.find((x) => x.id === item.dataset.id);
      if (c) {
        api.clienteSelecionado = c; input.value = c.nome; dropdown.classList.remove("active");
        if (onSelecionar) onSelecionar(c);
      }
    }
  });

  api.reset = () => { api.clienteSelecionado = null; input.value = ""; dropdown.classList.remove("active"); dropdown.innerHTML = ""; };
  // Preenche a seleção programaticamente (ex: reabrir o gerador de
  // contrato já com o cliente da oportunidade que foi arrastada) — não é
  // uma escolha do usuário, mas o valor já é confiável nesses casos.
  api.selecionar = (cliente) => { api.clienteSelecionado = cliente; input.value = cliente ? cliente.nome : ""; };
  return api;
}

const comboAgendamento = criarComboCliente("ma-cliente-busca", "ma-cliente-dropdown", (cliente) => atualizarContatoAgendamento(cliente));
const comboOportunidade = criarComboCliente("mo-cliente-busca", "mo-cliente-dropdown", (cliente) => atualizarContatoOportunidade(cliente));
const comboContrato = criarComboCliente("mct-cliente-busca", "mct-cliente-dropdown", (cliente) => preencherCamposFaltantesContrato(cliente.id));

// Combobox de descrição da despesa: filtra os Custos Recorrentes (molde,
// com id — escolher um liga a despesa a ele) e as descrições já usadas em
// despesas avulsas (só texto, sem molde) enquanto digita. Texto livre
// continua aceito — não é obrigatório escolher da lista, só ajuda a não
// digitar "Salario" numa vez e "Salário" na outra. Local, filtra em cima do
// que já está em STATE (não é busca na internet nem autocomplete do
// navegador — pedido explícito dele em 2026-09-29).
function criarComboDescricaoDespesa(inputId, dropdownId, campos) {
  const input = document.getElementById(inputId);
  const dropdown = document.getElementById(dropdownId);
  const api = { origemAtual: null };

  function fontes() {
    const vistos = new Set();
    const itens = [];
    STATE.despesasRecorrentes.forEach((r) => {
      vistos.add(r.descricao.trim().toLowerCase());
      itens.push({ descricao: r.descricao, recorrente: r });
    });
    STATE.despesas.forEach((d) => {
      const chave = (d.descricao || "").trim().toLowerCase();
      if (!chave || vistos.has(chave)) return;
      vistos.add(chave);
      itens.push({ descricao: d.descricao, recorrente: null });
    });
    return itens.sort((a, b) => a.descricao.localeCompare(b.descricao));
  }

  // Preenche categoria/tipo/valor/chave PIX a partir do molde — só quando o
  // texto bate exatamente com um recorrente cadastrado, seja por clique ou
  // por ter digitado o nome inteiro. Não muda a data nem o que já foi
  // ajustado manualmente fora desses campos.
  function aplicarOrigem(recorrente) {
    api.origemAtual = recorrente ? recorrente.id : null;
    if (recorrente && campos) {
      if (campos.categoria) document.getElementById(campos.categoria).value = recorrente.categoria || "";
      if (campos.tipo) document.getElementById(campos.tipo).value = recorrente.tipo || "despesa";
      if (campos.valor) document.getElementById(campos.valor).value = String(recorrente.valor || "").replace(".", ",");
      if (campos.chavePix) document.getElementById(campos.chavePix).value = recorrente.chavePix || "";
    }
  }

  function renderOpcoes(filtro) {
    const termo = filtro.trim().toLowerCase();
    const todos = fontes();
    const encontrados = termo ? todos.filter((it) => it.descricao.toLowerCase().includes(termo)) : todos;
    dropdown.innerHTML = encontrados.slice(0, 30).map((it) => (
      `<div class="combo-item" data-descricao="${esc(it.descricao)}">${esc(it.descricao)}${it.recorrente ? ' <span class="combo-item-sub">Recorrente</span>' : ""}</div>`
    )).join("") || `<div class="combo-vazio">${termo ? "Nada parecido lançado antes — segue com esse texto." : "Nenhuma despesa lançada ainda."}</div>`;
    dropdown.classList.add("active");

    // Digitar o nome inteiro de um recorrente (sem clicar) já liga a
    // despesa a ele — é o "muda durante o preenchimento" pedido por ele.
    const exato = todos.find((it) => it.descricao.trim().toLowerCase() === termo);
    aplicarOrigem(exato ? exato.recorrente : null);
  }

  input.addEventListener("input", () => renderOpcoes(input.value));
  input.addEventListener("focus", () => renderOpcoes(input.value));
  document.addEventListener("click", (e) => {
    if (e.target !== input && !dropdown.contains(e.target)) dropdown.classList.remove("active");
  });
  dropdown.addEventListener("click", (e) => {
    const item = e.target.closest(".combo-item[data-descricao]");
    if (!item) return;
    const escolhida = item.dataset.descricao;
    input.value = escolhida;
    const achado = fontes().find((it) => it.descricao === escolhida);
    aplicarOrigem(achado ? achado.recorrente : null);
    dropdown.classList.remove("active");
  });

  // Ao abrir o modal pra editar uma despesa já ligada a um recorrente, ou
  // pro estado inicial de uma nova, sem passar pelo digitar/clicar.
  api.selecionar = (descricao, origemRecorrenteId) => {
    input.value = descricao || "";
    api.origemAtual = origemRecorrenteId || null;
  };
  return api;
}
const comboDescricaoDespesa = criarComboDescricaoDespesa("md-descricao", "md-descricao-dropdown",
  { categoria: "md-categoria", tipo: "md-tipo", valor: "md-valor", chavePix: "md-chavepix" });

// Nível de interesse do lead/oportunidade — escala fixa de 5 pontos
// (nunca emoji — regra do segundo-cerebro), tratada como "tag" visual nos
// cards e tabelas (não é uma lista que cresce, então não entra na regra de
// combobox filtrável — é um seletor de 5 botões fixos, tipo avaliação por
// estrelas, com o número servindo de "rótulo" e o tooltip carregando o
// significado qualitativo).
const NIVEL_INTERESSE = {
  1: { label: "Muito desinteressado" },
  2: { label: "Interesse moderadamente baixo" },
  3: { label: "Interesse médio" },
  4: { label: "Interesse moderadamente alto" },
  5: { label: "Muito interessado" }
};
function labelNivelInteresse(n) { return n && NIVEL_INTERESSE[n] ? `${n} — ${NIVEL_INTERESSE[n].label}` : "—"; }

function criarPickerNivelInteresse(containerId) {
  const el = document.getElementById(containerId);
  el.innerHTML = Object.keys(NIVEL_INTERESSE).map((n) => (
    `<button type="button" class="nivel-btn" data-nivel="${n}" title="${esc(NIVEL_INTERESSE[n].label)}">${n}</button>`
  )).join("");
  const api = { valor: null };
  function marcar() {
    el.querySelectorAll(".nivel-btn").forEach((b) => b.classList.toggle("selected", Number(b.dataset.nivel) === api.valor));
  }
  el.querySelectorAll(".nivel-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const n = Number(btn.dataset.nivel);
      api.valor = api.valor === n ? null : n; // clicar de novo no mesmo desmarca
      marcar();
    });
  });
  api.set = (n) => { api.valor = n || null; marcar(); };
  return api;
}
const pickerNivelAgendamento = criarPickerNivelInteresse("ma-nivel-interesse");
const pickerNivelOportunidade = criarPickerNivelInteresse("mo-nivel-interesse");

// Pickers genéricos pros campos de qualificação do cliente — mesmo
// princípio do nível de interesse acima (conjunto fixo e pequeno de
// opções, não uma lista que cresce, então botões em vez de combobox).
function criarPickerOpcaoUnica(containerId, opcoes) {
  const el = document.getElementById(containerId);
  el.innerHTML = opcoes.map((o) => (
    `<button type="button" class="nivel-btn nivel-btn-texto" data-valor="${esc(o.valor)}" title="${esc(o.titulo || o.rotulo)}">${esc(o.rotulo)}</button>`
  )).join("");
  const api = { valor: null };
  function marcar() {
    el.querySelectorAll(".nivel-btn").forEach((b) => b.classList.toggle("selected", b.dataset.valor === api.valor));
  }
  el.querySelectorAll(".nivel-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = btn.dataset.valor;
      api.valor = api.valor === v ? null : v; // clicar de novo no mesmo desmarca
      marcar();
    });
  });
  api.set = (v) => { api.valor = (v == null || v === "") ? null : String(v); marcar(); };
  return api;
}
function criarCheckboxGroup(containerId, opcoes) {
  const el = document.getElementById(containerId);
  el.innerHTML = opcoes.map((o, i) => (
    `<label class="checkbox-field"><input type="checkbox" id="${containerId}-${i}" data-valor="${esc(o)}"> ${esc(o)}</label>`
  )).join("");
  return {
    getSelecionados: () => [...el.querySelectorAll("input[type=checkbox]:checked")].map((c) => c.dataset.valor),
    setSelecionados: (lista) => {
      const set = new Set(lista || []);
      el.querySelectorAll("input[type=checkbox]").forEach((c) => { c.checked = set.has(c.dataset.valor); });
    }
  };
}

const OPCOES_ESTABELECIMENTO = [
  { valor: "ponto_fixo", rotulo: "Ponto fixo" },
  { valor: "remoto_online", rotulo: "Remoto/Online" }
];
const OPCOES_COMPROMETIMENTO = Array.from({ length: 11 }, (_, n) => ({ valor: String(n), rotulo: String(n) }));
const OPCOES_ONDE_TRAVA = [
  "Margem caindo, mesmo vendendo",
  "Não consigo escalar as vendas mesmo tendo equipe",
  "Minha operação não comporta crescer mais",
  "Falta de previsibilidade - mês bom, mês ruim",
  "Gestão de time comercial",
  "Dificuldade em contratar e remunerar time comercial",
  "Dificuldade para contratar, treinar e desenvolver vendedores",
  "As vendas dependem de mim",
  "Perco propostas por preço e desconto"
];
const LABEL_TIME_COMERCIAL = { "0_1": "0 a 1 vendedores", ate_2: "Até 2 vendedores", ate_3: "Até 3 vendedores", equipe: "Equipe comercial" };
const LABEL_FATURAMENTO = {
  menos_500k: "Menos de R$ 500.000,00",
  "500k_800k": "Entre R$ 500.000,00 e R$ 800.000,00",
  "800k_1_2mi": "Entre R$ 800.000,00 e R$ 1,2 milhão",
  "1_2mi_2mi": "Entre R$ 1,2 milhão e R$ 2 milhões",
  acima_2mi: "Acima de R$ 2 milhões"
};
// Faturamento por mês (formulário do Tally) ou nos últimos 6 meses
// (YayForms): qualquer um dos dois satisfaz a qualificação.
const LABEL_FATURAMENTO_MENSAL = {
  ate_150k: "Abaixo de R$ 150 mil",
  "150k_300k": "De R$ 150 mil a menos de R$ 300 mil",
  "300k_700k": "De R$ 300 mil a R$ 700 mil",
  acima_700k: "Acima de R$ 700 mil"
};
const LABEL_ESTABELECIMENTO = { ponto_fixo: "Ponto fixo", remoto_online: "Remoto/Online" };

// Qualificação vive no LEAD (agendamento), não no cadastro do cliente —
// um mesmo cliente pode ter mais de um lead ao longo do tempo, e essas
// respostas são específicas de cada conversa de qualificação.
const pickerEstabelecimento = criarPickerOpcaoUnica("ma-estabelecimento", OPCOES_ESTABELECIMENTO);
const pickerComprometimento = criarPickerOpcaoUnica("ma-comprometimento", OPCOES_COMPROMETIMENTO);
const checkboxOndeTrava = criarCheckboxGroup("ma-onde-trava", OPCOES_ONDE_TRAVA);

// Máscara de CPF/CNPJ — detecta pela quantidade de dígitos digitados (até
// 11 = CPF, 12+ = CNPJ) e reformata a cada tecla.
function aplicarMascaraCpfCnpj(valor) {
  const digitos = String(valor || "").replace(/\D/g, "").slice(0, 14);
  if (digitos.length <= 11) {
    return digitos
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d)/, "$1.$2")
      .replace(/(\d{3})(\d{1,2})$/, "$1-$2");
  }
  return digitos
    .replace(/(\d{2})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1/$2")
    .replace(/(\d{4})(\d{1,2})$/, "$1-$2");
}
function wireMascaraCpfCnpj(inputId) {
  document.getElementById(inputId).addEventListener("input", (e) => {
    e.target.value = aplicarMascaraCpfCnpj(e.target.value);
  });
}
wireMascaraCpfCnpj("mc-cpfcnpj");
wireMascaraCpfCnpj("mc-representante-cpf");

// Máscara de telefone — 10 dígitos (DDD + fixo) vira (00) 0000-0000, 11
// dígitos (DDD + celular) vira (00) 00000-0000.
function aplicarMascaraTelefone(valor) {
  const digitos = String(valor || "").replace(/\D/g, "").slice(0, 11);
  if (digitos.length <= 10) {
    return digitos
      .replace(/(\d{2})(\d)/, "($1) $2")
      .replace(/(\d{4})(\d{1,4})$/, "$1-$2");
  }
  return digitos
    .replace(/(\d{2})(\d)/, "($1) $2")
    .replace(/(\d{5})(\d{1,4})$/, "$1-$2");
}
function wireMascaraTelefone(inputId) {
  document.getElementById(inputId).addEventListener("input", (e) => {
    e.target.value = aplicarMascaraTelefone(e.target.value);
  });
}
wireMascaraTelefone("mc-telefone");
wireMascaraTelefone("mct-telefone");
wireMascaraTelefone("mu-telefone");

// Mostra os campos de representante legal só quando o CPF/CNPJ digitado
// tiver mais de 11 dígitos (ou seja, é um CNPJ) — cliente pessoa física
// não tem "representante", é qualificado direto no contrato. Retorna a
// função de atualização pra poder ser chamada de novo depois de um
// preenchimento programático (que não dispara o evento "input").
function wireBlocoRepresentante(cpfCnpjInputId, blocoId) {
  const input = document.getElementById(cpfCnpjInputId);
  const bloco = document.getElementById(blocoId);
  const atualizar = () => { bloco.style.display = apenasDigitos(input.value).length > 11 ? "flex" : "none"; };
  input.addEventListener("input", atualizar);
  atualizar();
  return atualizar;
}
const atualizarBlocoRepresentanteCliente = wireBlocoRepresentante("mc-cpfcnpj", "mc-bloco-representante");

// Busca de endereço com sugestões — usa a API pública do Nominatim
// (OpenStreetMap), gratuita e sem chave/cartão de crédito. O Google
// Places faria a mesma coisa, mas exige criar um projeto no Google Cloud
// com faturamento ativado mesmo pra usar a cota grátis — não é um
// requisito razoável só pra sugestão de endereço. Nunca bloqueia: o campo
// continua um texto livre, a sugestão é só um atalho.
function criarBuscaEndereco(inputId, dropdownId) {
  const input = document.getElementById(inputId);
  const dropdown = document.getElementById(dropdownId);
  let debounceTimer = null;

  async function buscar(termo) {
    if (!termo || termo.trim().length < 4) { dropdown.classList.remove("active"); return; }
    dropdown.innerHTML = `<div class="combo-vazio">Buscando...</div>`;
    dropdown.classList.add("active");
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&addressdetails=0&limit=6&countrycodes=br&q=${encodeURIComponent(termo)}`;
      const resp = await fetch(url, { headers: { "Accept-Language": "pt-BR" } });
      const resultados = await resp.json();
      if (!Array.isArray(resultados) || !resultados.length) {
        dropdown.innerHTML = `<div class="combo-vazio">Nenhum endereço encontrado — pode digitar manualmente.</div>`;
        return;
      }
      dropdown.innerHTML = resultados.map((r, i) => `<div class="combo-item" data-i="${i}">${esc(r.display_name)}</div>`).join("");
      dropdown.querySelectorAll(".combo-item").forEach((item) => {
        item.addEventListener("click", () => {
          input.value = resultados[Number(item.dataset.i)].display_name;
          dropdown.classList.remove("active");
        });
      });
    } catch (err) {
      dropdown.innerHTML = `<div class="combo-vazio">Erro ao buscar — pode digitar manualmente.</div>`;
    }
  }

  input.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    const termo = input.value;
    debounceTimer = setTimeout(() => buscar(termo), 450);
  });
  document.addEventListener("click", (e) => {
    if (e.target !== input && !dropdown.contains(e.target)) dropdown.classList.remove("active");
  });
}
criarBuscaEndereco("mc-endereco-busca", "mc-endereco-dropdown");

/* ══════════════ NAVEGAÇÃO ══════════════ */

let calendariosCarregados = false;
document.querySelectorAll(".sidebar a[data-view]").forEach((a) => {
  a.addEventListener("click", () => {
    document.querySelectorAll(".sidebar a[data-view]").forEach((x) => x.classList.remove("active"));
    a.classList.add("active");
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    document.getElementById("view-" + a.dataset.view).classList.add("active");
    atualizarAvisoFiltroProduto();
    fecharMenuMobile();
    if (a.dataset.view === "contratos") atualizarStatusAssinaturas();
    if (a.dataset.view === "config" && !calendariosCarregados) {
      calendariosCarregados = true;
      carregarListaCalendarios();
    }
  });
});
// Filtro global de produto (barra no topo de todas as telas). A escolha
// fica no navegador de quem usa, só por conveniência — não é dado do
// negócio, então não vai pro Firestore.
const TELAS_SEM_PRODUTO = ["entradas", "despesas", "recorrentes", "tarefas", "config", "variavel"];
function atualizarAvisoFiltroProduto() {
  const ativa = document.querySelector(".view.active");
  const tela = ativa ? ativa.id.replace("view-", "") : "";
  document.getElementById("filtro-produto-aviso").textContent =
    STATE.filtroProduto !== "todos" && TELAS_SEM_PRODUTO.includes(tela) ? "Esta tela não separa por produto: mostra tudo." : "";
}
function marcarFiltroProduto(produto) {
  STATE.filtroProduto = PRODUTOS[produto] ? produto : "todos";
  document.querySelectorAll("#filtro-produto .view-toggle-btn").forEach((b) => b.classList.toggle("active", b.dataset.produto === STATE.filtroProduto));
  atualizarAvisoFiltroProduto();
}
document.querySelectorAll("#filtro-produto .view-toggle-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    marcarFiltroProduto(btn.dataset.produto);
    try { localStorage.setItem("jm-filtro-produto", STATE.filtroProduto); } catch (err) { /* navegador sem storage: só não lembra */ }
    renderKanbanAgendamento();
    renderKanbanVendas();
    renderKanbanAdministrativo();
    renderTabelaContratos();
    renderTabelaClientes();
    renderFinanceiro();
  });
});
try { marcarFiltroProduto(localStorage.getItem("jm-filtro-produto") || "todos"); } catch (err) { marcarFiltroProduto("todos"); }

function fecharMenuMobile() {
  document.getElementById("sidebar").classList.remove("mobile-open");
  document.getElementById("sidebar-backdrop").classList.remove("active");
}
document.getElementById("btn-abrir-menu").addEventListener("click", () => {
  document.getElementById("sidebar").classList.add("mobile-open");
  document.getElementById("sidebar-backdrop").classList.add("active");
});
document.getElementById("sidebar-backdrop").addEventListener("click", fecharMenuMobile);

// Os 3 funis moram numa tela só — o toggle troca qual painel/kanban fica
// visível, sem recarregar nada (os 3 já têm listener próprio rodando).
function selecionarFunil(funil) {
  document.querySelectorAll(".funil-toggle-btn").forEach((b) => b.classList.toggle("active", b.dataset.funil === funil));
  document.querySelectorAll(".funil-pane").forEach((p) => p.classList.toggle("active", p.id === "pane-" + funil));
  localStorage.setItem("jm_funil_ativo", funil);
}
document.querySelectorAll(".funil-toggle-btn").forEach((btn) => {
  btn.addEventListener("click", () => selecionarFunil(btn.dataset.funil));
});
selecionarFunil(localStorage.getItem("jm_funil_ativo") || "agendamento");

/* ══════════════ KANBAN — motor genérico (Pointer Events: mouse + toque) ══════════════
   Reaproveita cards e colunas pros 3 funis (agendamento/vendas/administrativo).
   HTML5 draggable nativo não dispara em toque no iOS/Android — por isso o
   arraste é feito na mão com pointerdown/pointermove/pointerup, com um
   "long press" antes de iniciar o arraste no toque (pra não brigar com o
   scroll vertical da coluna). */
let kbState = null;
let kbLongPress = null;
let kbGlobalReady = false;
let kbLastDragEnd = 0;
const KB_LONGPRESS_MS = 380, KB_LONGPRESS_TOL = 10;
let kbAutoScrollRAF = null, kbAutoScrollWrap = null, kbAutoScrollDir = 0, kbAutoScrollVel = 0;
const KB_AUTOSCROLL_ZONE = 56, KB_AUTOSCROLL_MAXVEL = 16;

function kbHighlightColUnder(x, y) {
  const el = document.elementFromPoint(x, y);
  const col = el ? el.closest(".kanban-col") : null;
  document.querySelectorAll(".kanban-col.kanban-col-dragover").forEach((c) => { if (c !== col) c.classList.remove("kanban-col-dragover"); });
  if (col) col.classList.add("kanban-col-dragover");
  return col;
}
function kbStopAutoScroll() {
  kbAutoScrollDir = 0;
  if (kbAutoScrollRAF) { cancelAnimationFrame(kbAutoScrollRAF); kbAutoScrollRAF = null; }
}
function kbAutoScrollStep() {
  if (!kbAutoScrollDir || !kbState || !kbState.dragging) { kbAutoScrollRAF = null; return; }
  kbAutoScrollWrap.scrollLeft += kbAutoScrollDir * kbAutoScrollVel;
  kbHighlightColUnder(kbState.lastX, kbState.lastY);
  kbAutoScrollRAF = requestAnimationFrame(kbAutoScrollStep);
}
function kbUpdateAutoScroll(wrap, clientX) {
  const rect = wrap.getBoundingClientRect();
  const distL = clientX - rect.left, distR = rect.right - clientX;
  let dir = 0, vel = 0;
  if (distL < KB_AUTOSCROLL_ZONE && wrap.scrollLeft > 0) { dir = -1; vel = KB_AUTOSCROLL_MAXVEL * (1 - Math.max(distL, 0) / KB_AUTOSCROLL_ZONE); }
  else if (distR < KB_AUTOSCROLL_ZONE && wrap.scrollLeft < wrap.scrollWidth - wrap.clientWidth - 1) { dir = 1; vel = KB_AUTOSCROLL_MAXVEL * (1 - Math.max(distR, 0) / KB_AUTOSCROLL_ZONE); }
  kbAutoScrollWrap = wrap; kbAutoScrollDir = dir; kbAutoScrollVel = Math.max(vel, 3);
  if (dir === 0) { kbStopAutoScroll(); return; }
  if (!kbAutoScrollRAF) kbAutoScrollRAF = requestAnimationFrame(kbAutoScrollStep);
}
function kbCancelLongPress() {
  if (kbLongPress) { clearTimeout(kbLongPress.timer); kbLongPress = null; }
}
function kbStartDrag(card, id, wrap, pointerId, clientX, clientY, offsetX, offsetY, width) {
  kbState = { card, id, wrap, pointerId, startX: clientX, startY: clientY, offsetX, offsetY, width, dragging: true, ghost: null, lastX: clientX, lastY: clientY };
  card.classList.add("kcard-dragging");
  try { card.setPointerCapture(pointerId); } catch (e) {}
  const ghost = card.cloneNode(true);
  ghost.classList.add("kcard-ghost");
  ghost.style.width = width + "px";
  document.body.appendChild(ghost);
  ghost.style.left = (clientX - offsetX) + "px";
  ghost.style.top = (clientY - offsetY) + "px";
  kbState.ghost = ghost;
  kbHighlightColUnder(clientX, clientY);
}
function kbOnPointerMove(e) {
  if (kbLongPress && kbLongPress.pointerId === e.pointerId) {
    const dx = e.clientX - kbLongPress.startX, dy = e.clientY - kbLongPress.startY;
    if (Math.abs(dx) > KB_LONGPRESS_TOL || Math.abs(dy) > KB_LONGPRESS_TOL) kbCancelLongPress();
    return;
  }
  const st = kbState;
  if (!st || st.pointerId !== e.pointerId) return;
  if (!st.dragging) {
    const dx = e.clientX - st.startX, dy = e.clientY - st.startY;
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    st.dragging = true;
    st.card.classList.add("kcard-dragging");
    try { st.card.setPointerCapture(st.pointerId); } catch (err) {}
    const ghost = st.card.cloneNode(true);
    ghost.classList.add("kcard-ghost");
    ghost.style.width = st.width + "px";
    document.body.appendChild(ghost);
    st.ghost = ghost;
  }
  e.preventDefault();
  st.lastX = e.clientX; st.lastY = e.clientY;
  st.ghost.style.left = (e.clientX - st.offsetX) + "px";
  st.ghost.style.top = (e.clientY - st.offsetY) + "px";
  kbHighlightColUnder(e.clientX, e.clientY);
  kbUpdateAutoScroll(st.wrap, e.clientX);
}
function kbOnPointerUp(e) {
  if (kbLongPress && kbLongPress.pointerId === e.pointerId) {
    // pointerup chegou antes do long-press disparar o arraste — no toque,
    // isso é um toque rápido (clique), não uma tentativa de arrastar.
    const lp = kbLongPress;
    kbCancelLongPress();
    onCardClick(lp.wrap.dataset.funil, lp.id);
    return;
  }
  const st = kbState;
  if (!st || st.pointerId !== e.pointerId) return;
  kbState = null;
  kbStopAutoScroll();
  if (!st.dragging) {
    // Mouse: pointerdown sem mover o suficiente pra virar arraste = clique.
    onCardClick(st.wrap.dataset.funil, st.id);
    return;
  }
  const elUnder = document.elementFromPoint(e.clientX, e.clientY);
  const colFinal = elUnder ? elUnder.closest(".kanban-col") : null;
  document.querySelectorAll(".kanban-col.kanban-col-dragover").forEach((c) => c.classList.remove("kanban-col-dragover"));
  st.card.classList.remove("kcard-dragging");
  kbLastDragEnd = Date.now();
  if (st.ghost && st.ghost.parentNode) st.ghost.parentNode.removeChild(st.ghost);
  if (colFinal) {
    const novaEtapa = colFinal.getAttribute("data-etapa");
    const funil = st.wrap.dataset.funil;
    if (novaEtapa) onMoveCard(funil, st.id, novaEtapa);
  }
}
function ativarDragKanban(wrap) {
  if (!kbGlobalReady) {
    kbGlobalReady = true;
    document.addEventListener("pointermove", kbOnPointerMove, { passive: false });
    document.addEventListener("pointerup", kbOnPointerUp);
    document.addEventListener("pointercancel", kbOnPointerUp);
  }
  wrap.querySelectorAll(".kanban-card").forEach((card) => {
    card.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.target.closest("[data-kcard-action]")) return;
      const rect = card.getBoundingClientRect();
      const id = card.getAttribute("data-id");
      const offsetX = e.clientX - rect.left, offsetY = e.clientY - rect.top;
      if (e.pointerType === "mouse") {
        kbState = { card, id, wrap, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, offsetX, offsetY, width: rect.width, dragging: false, ghost: null };
        return;
      }
      kbCancelLongPress();
      const pointerId = e.pointerId, clientX = e.clientX, clientY = e.clientY;
      kbLongPress = {
        pointerId, startX: clientX, startY: clientY, card, wrap, id,
        timer: setTimeout(() => {
          kbLongPress = null;
          kbStartDrag(card, id, wrap, pointerId, clientX, clientY, offsetX, offsetY, rect.width);
        }, KB_LONGPRESS_MS)
      };
    });
  });
}

// Toggle Kanban/Lista + filtro de período, comum aos 3 funis. "Lista" é uma
// tabela achatada (sem colunas por etapa) — útil quando tem muito card e
// arrastar deixa de ser prático; o período filtra por data de CRIAÇÃO do
// card (mesmo campo/mesmo cuidado de fuso do Relatório do Funil).
function periodoPresetParaRange(preset, custom) {
  const hoje = hojeStr();
  if (preset === "hoje") return { de: hoje, ate: hoje };
  if (preset === "7dias") return { de: addDias(hoje, -6), ate: hoje };
  if (preset === "15dias") return { de: addDias(hoje, -14), ate: hoje };
  if (preset === "mes") return { de: primeiroDiaMes(), ate: ultimoDiaMes() };
  if (preset === "personalizado") return { de: custom.de || "", ate: custom.ate || "" };
  return { de: "", ate: "" }; // "tudo"
}
function filtrarCardsPorPeriodoFunil(cards, funil) {
  const { de, ate } = periodoPresetParaRange(STATE.funilPeriodoPreset[funil], STATE.funilPeriodoCustom[funil]);
  if (!de && !ate) return cards;
  return cards.filter((c) => {
    const data = dataLocalDeTimestamp(c.createdAt);
    return (!de || data >= de) && (!ate || data <= ate);
  });
}

// Busca sem acento e sem caixa: quem digita "joao" acha "João", que é o
// caso real de quem procura um lead com o telefone tocando.
function normalizarBusca(texto) {
  return String(texto || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/**
 * Período + busca, na mesma passada, devolvendo os DOIS recortes de
 * propósito:
 *
 * - "visiveis" (período + busca) alimenta Kanban e Lista juntos, senão o
 *   contador da coluna do Kanban discordaria da lista logo ao lado.
 * - "doPeriodo" (só período) alimenta os KPIs, porque KPI mostra o total
 *   real do recorte e busca é procura passageira — se o KPI caísse pra 1
 *   enquanto se digita o nome de um lead, ele não serviria pra nada
 *   (design-system regra 7).
 *
 * "textoDoCard" é a única parte que cada funil precisa dizer: o resto do
 * filtro é igual pros três.
 */
function filtrarCardsFunil(cards, funil, etapasRaw, textoDoCard) {
  // O produto entra junto com o período (antes da busca): os KPIs do
  // funil mostram só o produto escolhido na barra do topo.
  const doPeriodo = filtrarCardsPorPeriodoFunil(cards, funil).filter((c) => passaFiltroProduto(produtoDoCard(c, funil)));
  const termo = normalizarBusca(STATE.buscaFunil[funil]).trim();
  if (!termo) return { doPeriodo, visiveis: doPeriodo };
  const visiveis = doPeriodo.filter((c) => {
    const etapaCfg = etapasRaw.find((e) => e.id === c.etapa);
    const alvo = [textoDoCard(c), etapaCfg ? etapaCfg.nome : "", fmtData(dataLocalDeTimestamp(c.createdAt))].join(" ");
    return normalizarBusca(alvo).includes(termo);
  });
  return { doPeriodo, visiveis };
}

/**
 * KPIs de topo dos funis (crença 17: toda tela de listagem mostra os
 * próprios números). Os três funis usam esta função pra que "atrasados"
 * signifique a MESMA coisa nos três — SLA vermelho, calculado pela mesma
 * função que pinta a bolinha do card, nunca uma segunda régua.
 */
function kpisFunil(cards, etapasRaw, extras) {
  const atrasados = cards.filter((c) => {
    const sla = calcularStatusSla(inicioPrazo(c), etapasRaw.find((e) => e.id === c.etapa));
    return sla && sla.cor === "vermelho";
  }).length;
  return [...extras, { tag: "Atrasados", num: String(atrasados), sub: "no vermelho do SLA" }]
    .map((k) => `<div class="funil-kpi"><div class="tag">${esc(k.tag)}</div><div class="num">${k.num}</div>${k.sub ? `<div class="sub">${esc(k.sub)}</div>` : ""}</div>`)
    .join("");
}
/**
 * Ordena a lista pelo campo escolhido no cabeçalho. Só os campos que a
 * tabela mostra, e sempre com um critério de desempate estável (data de
 * criação), senão duas linhas iguais trocam de lugar a cada render e a
 * tela "pisca" sozinha.
 */
function ordenarLinhasFunil(cards, funil, etapasRaw) {
  const { campo, desc } = STATE.ordemLista[funil];
  const criadoEm = (c) => c.createdAt?.seconds || 0;
  // Card sem data de entrada na etapa não tem SLA nenhum (a coluna mostra
  // "—"). Ele vai pro fim nas DUAS direções: sem isso, o primeiro clique em
  // SLA, que deveria trazer o mais atrasado, traria justamente as linhas que
  // não têm atraso pra mostrar.
  const semDado = (c) => campo === "sla" && !(inicioPrazo(c)?.toDate ? inicioPrazo(c).toDate() : null);
  const chave = (c) => {
    if (campo === "cliente") return normalizarBusca(c.clienteNome || "");
    if (campo === "etapa") {
      const e = etapasRaw.find((x) => x.id === c.etapa);
      // Por ORDEM da etapa, não por nome: o funil tem uma sequência, e
      // ordenar alfabeticamente embaralharia essa sequência.
      return e ? e.ordem : 9999;
    }
    if (campo === "sla") {
      // Tempo PARADO na etapa, não a data de entrada. Assim "maior primeiro"
      // (que é o primeiro clique) quer dizer "mais atrasado primeiro", que é
      // o que se espera de uma coluna de SLA.
      const d = inicioPrazo(c).toDate ? inicioPrazo(c).toDate() : new Date(inicioPrazo(c));
      return Date.now() - d.getTime();
    }
    return criadoEm(c);
  };
  return cards.slice().sort((a, b) => {
    const va = semDado(a), vb = semDado(b);
    if (va !== vb) return va ? 1 : -1;
    if (va && vb) return criadoEm(b) - criadoEm(a);
    const ka = chave(a), kb = chave(b);
    if (ka < kb) return desc ? 1 : -1;
    if (ka > kb) return desc ? -1 : 1;
    return criadoEm(b) - criadoEm(a);
  });
}

// Seletor de etapa direto na linha — design-system regra 6 (ação de uso
// frequente vive fora do modal) e crença 16: no Kanban, arrastar já é o
// controle direto; na Lista não existia NENHUM jeito de mover um card, e
// esta é a lacuna que ele fecha. Chama a MESMA onMoveCard do arrastar, de
// propósito: as automações (Agendado → Google Agenda, fechamento →
// contrato, perda → motivo) moram lá dentro, e um caminho paralelo as
// pularia caladas.
function etapaSelecionavel(funil, cardId, etapaAtualId, etapasRaw) {
  const opcoes = [...etapasRaw].sort((a, b) => a.ordem - b.ordem)
    .map((e) => `<option value="${esc(e.id)}" ${e.id === etapaAtualId ? "selected" : ""}>${esc(e.nome)}</option>`).join("");
  return `<select class="etapa-rapida-linha" onclick="event.stopPropagation();" onchange="event.stopPropagation();window.__jm.onMoveCard('${funil}','${esc(cardId)}',this.value)">${opcoes}</select>`;
}

function renderListaFunil(funil, cards, etapasRaw, getEtapaFn, detalheFn) {
  const linhas = ordenarLinhasFunil(cards, funil, etapasRaw);
  const { campo, desc } = STATE.ordemLista[funil];
  document.querySelectorAll(`#lista-${funil} th[data-ordenar]`).forEach((th) => {
    const ativo = th.dataset.ordenar === campo;
    th.classList.toggle("ordenado", ativo);
    th.classList.toggle("ordenado-asc", ativo && !desc);
  });
  document.getElementById(`lista-${funil}-corpo`).innerHTML = linhas.length ? linhas.map((c) => {
    const etapaCfg = etapasRaw.find((e) => e.id === getEtapaFn(c));
    return `<tr class="linha-clicavel" onclick="window.__jm.onCardClick('${funil}','${esc(c.id)}')">
      <td>${esc(c.clienteNome || "—")}${c.nivelInteresse ? ` <span class="kcard-nivel" title="${esc(labelNivelInteresse(c.nivelInteresse))}">${c.nivelInteresse}</span>` : ""}${c.formCompleto ? ` <span class="kcard-tag-yay" title="Respondeu o formulário YayForms até o fim">Yay completo</span>` : ""}${c.tallyResponseId ? ` <span class="kcard-tag-yay kcard-tag-tally" title="Respondeu o formulário do Tally até o fim">Tally completo</span>` : ""}</td>
      <td>${etapaSelecionavel(funil, c.id, getEtapaFn(c), etapasRaw)}</td>
      <td>${detalheFn(c)}</td>
      <td>${renderBadgeSla(inicioPrazo(c), etapaCfg) || "—"}</td>
      <td>${fmtData(dataLocalDeTimestamp(c.createdAt))}</td>
    </tr>`;
  }).join("") : `<tr><td colspan="5"><div class="empty">Nenhum card nesse recorte.</div></td></tr>`;
}

/**
 * Telefone com um clique pra copiar. O stopPropagation não é detalhe: o
 * telefone vive dentro de uma linha/card que abre o detalhe ao ser clicado,
 * e sem isso copiar o número abriria o cadastro por cima.
 */
function telefoneCopiavel(telefone) {
  if (!telefone) return "—";
  return `<span class="tel-copiar" title="Clique para copiar" onclick="event.stopPropagation();window.__jm.copiarTelefone('${esc(telefone)}',this)">${esc(telefone)}</span>`;
}
function copiarTelefone(telefone, el) {
  navigator.clipboard.writeText(telefone).then(() => {
    mostrarToast("Telefone copiado.");
    if (el) { el.classList.add("copiado"); setTimeout(() => el.classList.remove("copiado"), 900); }
  }).catch(() => mostrarErro("Não foi possível copiar. Copie manualmente: " + telefone));
}
// Liga o par de botões Kanban/Lista e o grupo de período pra um funil —
// chamado uma vez por funil, na carga do módulo (os elementos já existem
// no HTML, e re-renderizar só troca o conteúdo dos containers, nunca os
// wrappers). "aoMudar" é o próprio renderKanbanX(), que já sabe montar as
// duas visões a partir do STATE atual.
function wireToggleFunil(funil, aoMudar) {
  const grupoView = document.getElementById(`view-toggle-${funil}`);
  grupoView.querySelectorAll(".view-toggle-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      grupoView.querySelectorAll(".view-toggle-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      STATE.funilView[funil] = btn.dataset.view;
      document.getElementById(`kanban-${funil}`).style.display = btn.dataset.view === "kanban" ? "" : "none";
      document.getElementById(`lista-${funil}`).style.display = btn.dataset.view === "lista" ? "" : "none";
    });
  });
  const grupoPeriodo = document.getElementById(`periodo-toggle-${funil}`);
  const custom = document.getElementById(`periodo-custom-${funil}`);
  grupoPeriodo.querySelectorAll(".periodo-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      grupoPeriodo.querySelectorAll(".periodo-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      STATE.funilPeriodoPreset[funil] = btn.dataset.periodo;
      custom.style.display = btn.dataset.periodo === "personalizado" ? "flex" : "none";
      aoMudar();
    });
  });
  custom.querySelector(".pf-de").addEventListener("change", (e) => {
    STATE.funilPeriodoCustom[funil].de = e.target.value || "";
    aoMudar();
  });
  custom.querySelector(".pf-ate").addEventListener("change", (e) => {
    STATE.funilPeriodoCustom[funil].ate = e.target.value || "";
    aoMudar();
  });

  document.getElementById(`busca-${funil}`).addEventListener("input", (e) => {
    STATE.buscaFunil[funil] = e.target.value || "";
    aoMudar();
  });

  document.querySelectorAll(`#lista-${funil} th[data-ordenar]`).forEach((th) => {
    th.addEventListener("click", () => {
      const atual = STATE.ordemLista[funil];
      // Clicar de novo na mesma coluna inverte; coluna nova começa
      // decrescente, que é o que quase sempre se quer ver primeiro.
      STATE.ordemLista[funil] = atual.campo === th.dataset.ordenar
        ? { campo: atual.campo, desc: !atual.desc }
        : { campo: th.dataset.ordenar, desc: true };
      aoMudar();
    });
  });
}

function renderKanban(wrapId, funilKey, colunas, cards, getEtapaFn, renderCardContentFn) {
  const wrap = document.getElementById(wrapId);
  wrap.dataset.funil = funilKey;
  const porEtapa = {};
  colunas.forEach((c) => { porEtapa[c.id] = []; });
  cards.forEach((c) => {
    const e = getEtapaFn(c);
    if (!porEtapa[e]) porEtapa[e] = [];
    porEtapa[e].push(c);
  });
  wrap.innerHTML = colunas.map((col) => {
    const lista = porEtapa[col.id] || [];
    const cardsHtml = lista.length
      ? lista.map((c) => `<div class="kanban-card" data-id="${esc(c.id)}">${renderCardContentFn(c)}</div>`).join("")
      : `<div class="kanban-col-empty">Vazio.</div>`;
    return `<div class="kanban-col" data-etapa="${esc(col.id)}">
      <div class="kanban-col-head"><div class="kc-top"><span class="kc-dot"></span><div class="kc-nome">${esc(col.nome)}</div></div><div class="kc-sub">${lista.length} card(s)</div></div>
      <div class="kanban-col-body" data-etapa="${esc(col.id)}">${cardsHtml}</div>
    </div>`;
  }).join("");
  ativarDragKanban(wrap);
}

function onMoveCard(funil, cardId, novaEtapa) {
  if (funil === "agendamento") moverAgendamento(cardId, novaEtapa);
  else if (funil === "vendas") moverOportunidade(cardId, novaEtapa);
  else if (funil === "administrativo") moverCardAdmin(cardId, novaEtapa);
  else if (funil === "tarefas") moverTarefa(cardId, novaEtapa);
}

function onCardClick(funil, cardId) {
  if (funil === "agendamento") abrirDetalheAgendamento(cardId);
  else if (funil === "vendas") abrirDetalheOportunidade(cardId);
  else if (funil === "administrativo") abrirDetalheCardAdmin(cardId);
  else if (funil === "tarefas") editarTarefa(cardId);
}

/* ══════════════ PRÓXIMO CONTATO (mensagem pronta e lembrete) ══════════════
   Textos, contagem e datas moram em contatos.js; aqui é só a tela e a
   gravação. No card ficam três campos: contatosSeq (em que contato parou),
   proximoContatoData ("yyyy-MM-dd" local) e proximoContatoHora (opcional). */

function etapaCfgDoCard(colecao, card) {
  return (colecao === "agendamentos" ? STATE.etapasAgendamento : STATE.etapasVenda).find((e) => e.id === card.etapa);
}
function cardDoFunil(colecao, id) { return STATE[colecao].find((x) => x.id === id); }
function abrirCardDoFunil(colecao, id) {
  if (colecao === "agendamentos") abrirDetalheAgendamento(id); else abrirDetalheOportunidade(id);
}
function clienteDoCard(card) { return STATE.clientes.find((c) => c.id === card.clienteId); }
function telefoneDoCard(card) { return telefoneWa(card.telefone) || telefoneWa(clienteDoCard(card)?.telefone); }

// Lead saiu de Agendado (Reagendar, por exemplo) e a oportunidade ainda tem a
// data velha: quem lembra é o card do Agendamento, até remarcar.
function esperandoRemarcar(colecao, card, etapaCfg) {
  if (colecao !== "oportunidades" || !card.agendamentoId || sequenciaDaEtapa(colecao, etapaCfg) !== "reuniao") return false;
  const ag = STATE.agendamentos.find((a) => a.id === card.agendamentoId);
  return !!ag && etapaPedeContato(etapaCfgDoCard("agendamentos", ag));
}
function quandoDoCard(colecao, card, etapaCfg) {
  return esperandoRemarcar(colecao, card, etapaCfg) ? null : quandoFalar(colecao, card, etapaCfg, hojeStr());
}

function textoQuandoFalar(q) {
  const hoje = hojeStr();
  if (!q) return "Sem data marcada";
  const hora = q.hora ? `, às ${q.hora}` : "";
  if (q.data < hoje) return `Atrasado, era ${diaPorExtenso(q.data)}`;
  return (q.data === hoje ? "Hoje" : diaPorExtenso(q.data)) + hora;
}
function renderQuandoNoCard(colecao, card, etapaCfg) {
  const q = quandoDoCard(colecao, card, etapaCfg);
  return q ? `<div class="sublabel kcard-falar${q.data < hojeStr() ? " atrasado" : ""}">Falar: ${esc(textoQuandoFalar(q))}</div>` : "";
}

// O que está digitado na seção. Fica fora do HTML porque o detalhe se
// redesenha quando as atividades chegam, e o texto não pode se perder.
let contatoAberto = null;
let contatoEnviando = false;

// No card fica só o resumo; o botão abre o formulário (formularioContato).
function secaoContato(colecao, id) {
  const card = cardDoFunil(colecao, id);
  const etapaCfg = card && etapaCfgDoCard(colecao, card);
  if (colecao === "agendamentos" && etapaCfg?.entraFunilVendas) {
    const op = STATE.oportunidades.find((o) => o.agendamentoId === id);
    return op ? {
      html: `<p class="hint">A conversa deste cliente continua no Funil de Vendas.</p><div class="contato-acoes"><button type="button" class="btn" id="mdt-ct-vendas">Abrir o card de Vendas</button></div>`,
      ligar: () => document.getElementById("mdt-ct-vendas").addEventListener("click", () => abrirDetalheOportunidade(op.id))
    } : null;
  }
  if (!etapaPedeContato(etapaCfg)) return null;
  const quando = quandoDoCard(colecao, card, etapaCfg);
  return {
    html: `<div class="contato-resumo"><div><h3>Próximo contato</h3>
        <span class="contato-quando${quando && quando.data < hojeStr() ? " atrasado" : ""}">${esc(textoQuandoFalar(quando))}</span>
        <span class="contato-passo">${esc(contatoDaVez({ colecao, card, etapaCfg }).rotulo)}</span></div>
      <button type="button" class="btn btn-primary" id="mdt-ct-abrir">Fazer contato</button></div>`,
    ligar: () => document.getElementById("mdt-ct-abrir").addEventListener("click", () => abrirFormularioContato(colecao, id))
  };
}

function abrirFormularioContato(colecao, id) {
  const form = formularioContato(colecao, id);
  if (!form) return;
  document.getElementById("mct-nome-contato").textContent = cardDoFunil(colecao, id).clienteNome;
  document.getElementById("mct-corpo-contato").innerHTML = form.html;
  form.ligar();
  abrirModal("modal-contato");
}

function formularioContato(colecao, id) {
  const card = cardDoFunil(colecao, id);
  const etapaCfg = card && etapaCfgDoCard(colecao, card);
  if (!etapaPedeContato(etapaCfg)) return null;

  const seq = sequenciaDoCard(colecao, card, etapaCfg, hojeStr());
  const feitos = contatosFeitos(seq, card);
  const acabou = seq === "cadencia" && feitos >= totalDePassos(seq);
  if (!contatoAberto || contatoAberto.ticket !== detalheTicket) {
    contatoAberto = { ticket: detalheTicket, colecao, id, n: acabou ? feitos : feitos + 1, v: null, texto: null, assunto: null, data: null, hora: null };
  }
  const ab = contatoAberto;
  const jornada = produtoDe(clienteDoCard(card)) === "jornada";
  const contato = montarContato(seq, ab.n, card, { hoje: hojeStr(), jornada });
  const email = card.email || clienteDoCard(card)?.email || "";
  // E-mail ou Instagram: sem e-mail no cadastro, já abre no Instagram.
  if (ab.v === null) ab.v = !email && contato.variantes[0].canal === "email" && contato.variantes[1] ? 1 : 0;
  const v = contato.variantes[ab.v] || contato.variantes[0];
  if (ab.texto === null) { ab.texto = v.texto; ab.assunto = v.assunto; }

  const quando = quandoDoCard(colecao, card, etapaCfg);
  if (ab.data === null) { ab.data = quando ? quando.data : ""; ab.hora = quando ? quando.hora : ""; }

  const ultimo = Math.max(totalDePassos(seq), feitos + (acabou ? 0 : 1), ab.n);
  const opcoes = Array.from({ length: ultimo }, (_, i) => i + 1)
    .map((n) => `<option value="${n}" ${n === ab.n ? "selected" : ""}>${esc(rotuloDoContato(seq, n))}${n <= feitos ? " (feito)" : ""}</option>`).join("");
  const precisaTelefone = ["whatsapp", "audio", "ligacao"].includes(v.canal);
  const semDestino = precisaTelefone && !telefoneDoCard(card) ? "Sem telefone válido no cadastro. Corrija em Editar cliente para enviar."
    : v.canal === "email" && !email ? "Sem e-mail no cadastro. Use o Instagram ou complete o cadastro." : "";
  const avisos = [
    acabou ? "Os 7 contatos já foram feitos." : "",
    v.venceu ? "O texto deste contato falava das vagas de janeiro, que fecharam em 31/12. Escreva a mensagem abaixo." : "",
    !v.venceu && !v.texto ? (jornada ? (totalDePassos(seq) ? "As mensagens prontas desta etapa já foram usadas. Escreva abaixo ou mude o cliente de etapa." : "Esta etapa ainda não tem mensagem pronta. Escreva abaixo.") : "Cliente do Fast Start: o roteiro pronto é do JM-Scale. Escreva abaixo.") : "",
    semDestino, contato.dica
  ].filter(Boolean);

  return {
    html: `
      <div class="row contato-linha">
        <div class="field"><label for="mdt-ct-data">Falar em</label><input type="date" id="mdt-ct-data" min="${hojeStr()}" value="${esc(ab.data)}"></div>
        <div class="field"><label for="mdt-ct-hora">Hora (opcional)</label><input type="time" id="mdt-ct-hora" value="${esc(ab.hora)}"></div>
        <button type="button" class="btn" id="mdt-ct-salvar-data">Salvar data</button>
      </div>
      <div class="row contato-linha">
        <div class="field"><label for="mdt-ct-n">Mensagem</label><select id="mdt-ct-n">${opcoes}</select></div>
        ${contato.variantes.length > 1 ? `<div class="field"><label for="mdt-ct-v">Versão</label><select id="mdt-ct-v">${contato.variantes.map((x, i) => `<option value="${i}" ${x === v ? "selected" : ""}>${esc(x.nome || "Padrão")}</option>`).join("")}</select></div>` : ""}
      </div>
      ${avisos.map((a) => `<p class="hint">${esc(a)}</p>`).join("")}
      ${v.canal === "email" ? `<div class="field"><label for="mdt-ct-assunto">Assunto</label><input type="text" id="mdt-ct-assunto" value="${esc(ab.assunto)}"></div>` : ""}
      <div class="field"><label for="mdt-ct-texto">${v.canal === "ligacao" ? "O que falar" : v.canal === "audio" ? "O que gravar" : "Texto"}</label><textarea id="mdt-ct-texto" rows="7">${esc(ab.texto)}</textarea></div>
      <div class="contato-acoes">
        <button type="button" class="btn contato-fechar" id="mdt-ct-fechar">Fechar</button>
        ${acabou ? `<button type="button" class="btn btn-danger" id="mdt-ct-perdido">Marcar como perdido</button>` : ""}
        <button type="button" class="btn" id="mdt-ct-copiar">Copiar texto</button>
        <button type="button" class="btn btn-primary" id="mdt-ct-enviar" ${semDestino ? "disabled" : ""}>${esc(CANAIS[v.canal].botao)}</button>
      </div>`,
    ligar: () => {
      const el = (x) => document.getElementById("mdt-ct-" + x);
      const redesenhar = () => {
        const s = formularioContato(colecao, id);
        const caixa = document.getElementById("mct-corpo-contato");
        if (s) { caixa.innerHTML = s.html; s.ligar(); }
      };
      el("fechar").addEventListener("click", () => fecharModal("modal-contato"));
      el("texto").addEventListener("input", (e) => { ab.texto = e.target.value; });
      el("assunto")?.addEventListener("input", (e) => { ab.assunto = e.target.value; });
      el("data").addEventListener("input", (e) => { ab.data = e.target.value; ab.dataEditada = true; });
      el("hora").addEventListener("input", (e) => { ab.hora = e.target.value; ab.dataEditada = true; });
      el("n").addEventListener("change", (e) => { ab.n = Number(e.target.value); ab.v = ab.texto = ab.assunto = null; redesenhar(); el("n").focus(); });
      el("v")?.addEventListener("change", (e) => { ab.v = Number(e.target.value); ab.texto = ab.assunto = null; redesenhar(); el("v").focus(); });
      el("salvar-data").addEventListener("click", () => salvarProximoContato(colecao, id, el("data").value, el("hora").value, () => { fecharModal("modal-contato"); abrirCardDoFunil(colecao, id); }));
      el("copiar").addEventListener("click", () => navigator.clipboard.writeText(ab.texto)
        .then(() => mostrarToast("Texto copiado.")).catch(() => mostrarErro("Não foi possível copiar. Selecione o texto e copie.")));
      el("enviar").addEventListener("click", () => enviarContato(colecao, id, seq, v, email));
      el("perdido")?.addEventListener("click", () => {
        fecharModal("modal-contato");
        fecharModal("modal-detalhe");
        const perdido = (colecao === "agendamentos" ? STATE.etapasAgendamento : STATE.etapasVenda).find((e) => e.perda);
        if (!perdido) { mostrarErro("Etapa de perda não encontrada."); return; }
        onMoveCard(colecao === "agendamentos" ? "agendamento" : "vendas", id, perdido.id);
        document.getElementById("mp-motivo").value = SEQUENCIAS[seq].motivoFim;
      });
    }
  };
}

// Quem resolveu o cliente hoje, para o avanço da aba Lembretes/Supervisão.
function carimboDeFeito() {
  return { dia: hojeStr(), hora: horaAgora(), nome: AUTH.usuario?.nome || "" };
}
function horaAgora() { return new Date().toTimeString().slice(0, 5); }

async function salvarProximoContato(colecao, id, data, hora, aoSalvar) {
  if (data && data < hojeStr()) { mostrarErro("Escolha uma data de hoje em diante."); return false; }
  // Como na Solar Green, marcar outro dia também tira o cliente dos pendentes.
  const eraDeHoje = data > hojeStr() && ["pendente", "depois"].includes(situacaoDoCard(colecao, cardDoFunil(colecao, id)));
  try {
    await updateDoc(doc(db, colecao, id), {
      proximoContatoData: data || "", proximoContatoHora: data ? hora || "" : "", updatedAt: serverTimestamp(),
      ...(eraDeHoje ? { lembreteFeito: carimboDeFeito() } : {})
    });
    mostrarToast(data ? `Próximo contato: ${textoQuandoFalar({ data, hora })}.` : "Data do próximo contato retirada.");
    if (aoSalvar) aoSalvar();
    return true;
  } catch (err) { mostrarErro("Não foi possível salvar a data: " + err.message); return false; }
}

// dados: o que está digitado no card; da aba Lembretes, o texto pronto.
function enviarContato(colecao, id, seq, v, email, dados = contatoAberto) {
  const card = cardDoFunil(colecao, id);
  if (contatoEnviando || !card) return;
  const { n, texto, assunto } = dados;
  // Data digitada e ainda não salva vale no lugar da automática.
  const dataEscolhida = dados.dataEditada ? dados.data : "";
  if (dataEscolhida && dataEscolhida < hojeStr()) { mostrarErro("Escolha uma data de hoje em diante."); return; }
  // Ligação e áudio são falados: quem fala completa na hora.
  if (v.canal !== "ligacao" && v.canal !== "audio") {
    if (!texto.trim()) { mostrarErro("Escreva a mensagem antes de enviar."); return; }
    const falta = faltaPreencher(`${v.canal === "email" ? assunto : ""}\n${texto}`);
    if (falta.length) { mostrarErro(`Falta preencher na mensagem: ${falta.join(", ")}.`); return; }
  }
  contatoEnviando = true;

  // Abre antes de qualquer espera, senão o navegador bloqueia a janela.
  const tel = telefoneDoCard(card);
  if (v.canal === "whatsapp") window.open(`https://wa.me/${tel}?text=${encodeURIComponent(texto)}`, "_blank", "noopener");
  else if (v.canal === "audio") window.open(`https://wa.me/${tel}`, "_blank", "noopener");
  else if (v.canal === "email") window.location.href = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(assunto)}&body=${encodeURIComponent(texto.replace(/\n/g, "\r\n"))}`;
  else if (v.canal === "instagram") navigator.clipboard.writeText(texto).catch(() => mostrarErro("Não foi possível copiar. Selecione o texto e copie."));

  // Fecha já, sem esperar a gravação: o que foi digitado continua guardado e
  // volta ao abrir de novo, se ela falhar.
  fecharModal("modal-contato");

  const proxima = dataEscolhida || proximaData(seq, n, hojeStr());
  const nota = rotuloDoContato(seq, n).split(":")[0] + `: ${CANAIS[v.canal].nome}${v.nome && v.nome !== CANAIS[v.canal].nome ? ` (${v.nome})` : ""}.`;
  // Lead novo que recebeu contato passa para Tentativa de Contato na mesma
  // gravação do registro: os dois vão juntos ou nenhum vai.
  const destino = colecao === "agendamentos" ? etapaDepoisDoContato(etapaCfgDoCard(colecao, card), STATE.etapasAgendamento) : null;
  const gravacao = (async () => {
    const mudanca = destino ? { etapa: destino.id, dataEntrouEtapa: serverTimestamp(), ...(await proximaTransicao(colecao, card, destino.id)) } : {};
    await registrarAtividade(colecao, id, v.canal === "ligacao" ? "Ligação" : "Tentativa de Contato", nota, {
      [`contatosSeq.${chaveDaContagem(seq)}`]: { n, ref: referenciaDaSequencia(seq, card) },
      proximoContatoData: proxima, proximoContatoHora: dataEscolhida ? dados.hora || "" : "",
      lembreteFeito: carimboDeFeito(), ...mudanca
    });
  })();
  const meuTicket = detalheTicket;
  gravacao.then(() => {
    mostrarToast(`Contato registrado${destino ? ` e card movido para ${destino.nome}` : ""}.${proxima ? ` Próximo: ${diaPorExtenso(proxima)}.` : ""}`);
    // Só redesenha se a pessoa ainda está neste card.
    if (dados === contatoAberto && meuTicket === detalheTicket && document.getElementById("modal-detalhe").classList.contains("active")) abrirCardDoFunil(colecao, id);
  }).catch((err) => mostrarErro("O contato não foi registrado: " + err.message));
  // Sem internet a gravação fica na fila e só termina quando ela volta: a
  // trava do duplo clique não pode esperar por isso.
  Promise.race([gravacao.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]).then(() => { contatoEnviando = false; });
}

// Ao mudar de etapa, pergunta quando falar de novo se o card ficou sem data.
// Em Retomar e Reagendar pergunta sempre: a data é a que a pessoa pediu.
let pendingProximoContato = null;
function pedirProximoContato(colecao, id, etapaId) {
  const card = cardDoFunil(colecao, id);
  const etapaCfg = card && etapaCfgDoCard(colecao, { etapa: etapaId });
  if (!etapaPedeContato(etapaCfg)) return;
  const seq = sequenciaDaEtapa(colecao, etapaCfg);
  const jaTem = card.proximoContatoData && card.proximoContatoData >= hojeStr();
  if (seq === "reuniao" || (jaTem && seq !== "retomar" && seq !== "reagendar")) return;
  pendingProximoContato = { colecao, id };
  document.getElementById("mpc-texto").textContent = `${card.clienteNome} foi para ${etapaCfg.nome}. Quando falar de novo?`;
  document.getElementById("mpc-data").min = hojeStr();
  document.getElementById("mpc-data").value = jaTem ? card.proximoContatoData : somarDias(hojeStr(), 1);
  document.getElementById("mpc-hora").value = jaTem ? card.proximoContatoHora || "" : "";
  abrirModal("modal-proximo-contato");
}
document.getElementById("btn-salvar-proximo-contato").addEventListener("click", async () => {
  if (!pendingProximoContato) return;
  const { colecao, id } = pendingProximoContato;
  const data = document.getElementById("mpc-data").value;
  if (!data) { mostrarErro("Escolha a data."); return; }
  pendingProximoContato = null; // duplo clique
  if (await salvarProximoContato(colecao, id, data, document.getElementById("mpc-hora").value)) fecharModal("modal-proximo-contato");
  else pendingProximoContato = { colecao, id };
});

// Card pedido pela notificação (?card=agendamentos_<id>) ou a lista do dia
// (?chamar=1): abre assim que os dados chegarem.
const pedidoDaNotificacao = new URLSearchParams(location.search);
let cardAoCarregar = /^(agendamentos|oportunidades)_([A-Za-z0-9_-]+)$/.exec(pedidoDaNotificacao.get("card") || "");
let listaAoCarregar = pedidoDaNotificacao.get("chamar") === "1";
function abrirPedidoDaNotificacao() {
  if (!cardAoCarregar && !listaAoCarregar) return;
  if (!sessaoLiberada() || !podeVer("funis")) return;
  if (cardAoCarregar && !cardDoFunil(cardAoCarregar[1], cardAoCarregar[2])) return;
  const pedido = cardAoCarregar;
  cardAoCarregar = null; listaAoCarregar = false;
  history.replaceState(null, "", location.pathname);
  if (!pedido) { abrirLembretes(); return; }
  document.querySelector('.sidebar a[data-view="funis"]')?.click();
  abrirCardDoFunil(pedido[1], pedido[2]);
}

/* ── Aba Lembretes (SDR) ou Supervisão (gestão) ──
   Mesmo desenho da Solar Green: botão no topo de qualquer tela, avanço do dia
   e Enviar mensagem em cada cliente. O lead não tem dono, então a lista é uma
   só para a equipe; a gestão vê também quem fez cada contato. */
const LEMBRETES_LINHAS = 8;
const lembretesAbertos = {};
const lemb = (id) => document.getElementById("lemb-" + id);

function situacaoDoCard(colecao, card) {
  if (!card) return null;
  const etapaCfg = etapaCfgDoCard(colecao, card);
  if (esperandoRemarcar(colecao, card, etapaCfg)) return null;
  return situacaoDoLembrete(card, etapaCfg, quandoDoCard(colecao, card, etapaCfg), hojeStr(), horaAgora());
}

function lembretesDeHoje() {
  const itens = [];
  ["agendamentos", "oportunidades"].forEach((colecao) => STATE[colecao].forEach((card) => {
    const situacao = situacaoDoCard(colecao, card);
    if (!situacao) return;
    const etapaCfg = etapaCfgDoCard(colecao, card);
    itens.push({ colecao, card, etapaCfg, situacao, quando: quandoDoCard(colecao, card, etapaCfg) });
  }));
  // Pendentes primeiro: com data (o mais atrasado antes), depois o lote.
  const grupo = { pendente: 0, depois: 1, feito: 2 };
  const chave = (i) => i.situacao === "feito" ? i.card.lembreteFeito?.hora || "" : i.quando ? i.quando.data + (i.quando.hora || "00:00") : "9999";
  const criado = (i) => i.card.createdAt?.toMillis?.() || 0;
  return itens.sort((a, b) => grupo[a.situacao] - grupo[b.situacao] || chave(a).localeCompare(chave(b)) || criado(b) - criado(a));
}

// O contato da vez: vai direto pro WhatsApp quando o texto está pronto; nos
// outros casos (ligação, áudio, e-mail, falta preencher) abre o formulário.
function contatoDaVez({ colecao, card, etapaCfg }) {
  const seq = sequenciaDoCard(colecao, card, etapaCfg, hojeStr());
  const n = contatosFeitos(seq, card) + 1;
  if (seq === "cadencia" && n > totalDePassos(seq)) return { rotulo: "7 contatos feitos", botao: "Ver opções" };
  const v = montarContato(seq, n, card, { hoje: hojeStr(), jornada: produtoDe(clienteDoCard(card)) === "jornada" }).variantes[0];
  const pronto = v.canal === "whatsapp" && telefoneDoCard(card) && v.texto.trim() && !faltaPreencher(v.texto).length;
  return {
    seq, n, v, pronto: !!pronto, rotulo: rotuloDoContato(seq, n),
    botao: pronto ? "Enviar mensagem" : { ligacao: "Ligar", audio: "Gravar áudio" }[v.canal] || "Ver mensagem"
  };
}

function linhaDoLembrete(i) {
  const feito = i.situacao === "feito", f = i.card.lembreteFeito?.dia === hojeStr() ? i.card.lembreteFeito : null;
  const vez = feito ? null : contatoDaVez(i);
  const atrasado = !feito && i.quando && i.quando.data < hojeStr();
  const partes = feito ? [i.etapaCfg?.nome, f?.nome] : [i.quando ? textoQuandoFalar(i.quando) : "", i.etapaCfg.nome, vez.rotulo];
  const alvo = `data-colecao="${i.colecao}" data-id="${esc(i.card.id)}"`;
  return `<div class="lemb-cli"><button type="button" class="lemb-quem" data-lemb="abrir" ${alvo} title="Abrir o card"><b>${esc(i.card.clienteNome)}</b><span class="${atrasado ? "atrasado" : ""}">${esc(partes.filter(Boolean).join(" · "))}</span></button>
    ${feito ? `<span class="lemb-feito">Feito${f?.hora ? ` ${esc(f.hora)}` : ""}</span>` : `<button type="button" class="lemb-acao" data-lemb="${vez.pronto ? "enviar" : "formulario"}" ${alvo}>${esc(vez.botao)}</button>`}</div>`;
}

function blocoDeLembretes(titulo, itens, chave, fechado) {
  const conta = (s) => itens.filter((i) => i.situacao === s).length;
  const feitos = conta("feito"), pendentes = conta("pendente"), depois = conta("depois");
  const plural = (n, um) => `${n} ${um}${n === 1 ? "" : "s"}`;
  const vis = lembretesAbertos[chave] ? itens : fechado ? [] : itens.slice(0, LEMBRETES_LINHAS);
  const verMais = fechado ? (lembretesAbertos[chave] ? "Esconder os clientes" : "Ver os clientes")
    : itens.length > LEMBRETES_LINHAS ? (lembretesAbertos[chave] ? "Mostrar menos" : `Ver todos os ${itens.length}`) : "";
  return `<div class="lemb-bloco"><div class="lemb-topo"><span class="lemb-nome">${esc(titulo)}</span><span class="lemb-num">${plural(itens.length, "cliente")}</span></div>
    ${fechado ? "" : `<div class="lemb-barra"><i style="width:${Math.round(100 * feitos / itens.length)}%"></i></div>`}
    <div class="lemb-leg"><span class="lemb-feito">${plural(feitos, "feito")}</span>${fechado ? "" : ` · <span class="lemb-pend">${plural(pendentes, "pendente")}</span>${depois ? ` · <span class="lemb-depois">${depois} mais tarde</span>` : ""}`}</div>
    ${vis.length ? `<div class="lemb-lista">${vis.map(linhaDoLembrete).join("")}</div>` : ""}
    ${verMais ? `<button type="button" class="lemb-ver" data-ver="${esc(chave)}">${verMais}</button>` : ""}</div>`;
}

function renderLembretes() {
  const vale = sessaoLiberada() && podeVer("funis");
  lemb("btn").classList.toggle("hidden", !vale);
  if (!vale) { fecharLembretes(); return; }
  const gestao = isAdmin() || papelAtual() === "gerente";
  const rotulo = gestao ? "Supervisão" : "Lembretes";
  const itens = lembretesDeHoje();
  const pendentes = itens.filter((i) => i.situacao === "pendente").length;
  lemb("rotulo").textContent = rotulo;
  lemb("titulo").textContent = `${rotulo} · hoje`;
  lemb("badge").textContent = pendentes > 99 ? "99+" : String(pendentes);
  lemb("badge").classList.toggle("hidden", !pendentes);
  lemb("btn").setAttribute("aria-label", `${rotulo}: ${pendentes} pendente${pendentes === 1 ? "" : "s"}`);
  if (lemb("painel").classList.contains("active")) {
    let html = itens.length ? blocoDeLembretes("Clientes de hoje", itens, "todos") : `<div class="lemb-vazio">Nenhum cliente para chamar hoje.</div>`;
    if (gestao) {
      const porPessoa = new Map();
      itens.forEach((i) => {
        const nome = i.situacao === "feito" && i.card.lembreteFeito?.dia === hojeStr() && i.card.lembreteFeito.nome;
        if (nome) porPessoa.set(nome, [...(porPessoa.get(nome) || []), i]);
      });
      html += [...porPessoa].sort(([a], [b]) => a.localeCompare(b)).map(([nome, lista]) => blocoDeLembretes(nome, lista, "pessoa:" + nome, true)).join("");
    }
    lemb("conteudo").innerHTML = html;
    lemb("hora").textContent = `Atualizado ${horaAgora()}`;
  }
  abrirPedidoDaNotificacao();
}
function abrirLembretes() {
  lemb("painel").classList.add("active");
  lemb("btn").setAttribute("aria-expanded", "true");
  renderLembretes();
}
function fecharLembretes() {
  lemb("painel").classList.remove("active");
  lemb("btn").setAttribute("aria-expanded", "false");
}

lemb("btn").addEventListener("click", () => { if (lemb("painel").classList.contains("active")) fecharLembretes(); else abrirLembretes(); });
lemb("painel").addEventListener("click", (e) => {
  const ver = e.target.closest("[data-ver]");
  if (ver) { lembretesAbertos[ver.dataset.ver] = !lembretesAbertos[ver.dataset.ver]; renderLembretes(); return; }
  const alvo = e.target.closest("[data-lemb]");
  if (!alvo) return;
  const { colecao, id } = alvo.dataset;
  const card = cardDoFunil(colecao, id);
  if (!card) return;
  if (alvo.dataset.lemb === "enviar") {
    // Conferido de novo: outra pessoa pode ter feito este contato agora.
    const vez = contatoDaVez({ colecao, card, etapaCfg: etapaCfgDoCard(colecao, card) });
    if (vez.pronto) { enviarContato(colecao, id, vez.seq, vez.v, "", { n: vez.n, texto: vez.v.texto, assunto: "" }); return; }
  }
  fecharLembretes();
  abrirCardDoFunil(colecao, id);
  if (alvo.dataset.lemb !== "abrir") abrirFormularioContato(colecao, id);
});
// O painel se redesenha no clique: o alvo some da página e não conta como fora.
document.addEventListener("click", (e) => { if (e.target.isConnected && !lemb("painel").contains(e.target) && !lemb("btn").contains(e.target)) fecharLembretes(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && lemb("painel").classList.contains("active")) { fecharLembretes(); lemb("btn").focus(); } });
setInterval(renderLembretes, 60000); // "mais tarde" vira pendente e o dia vira com a tela aberta

/* ══════════════ FUNIL DE AGENDAMENTO ══════════════ */

// Ganho: lead com contrato ativo aparece na etapa de ganho, venha a venda do
// Funil de Vendas ou de um contrato criado direto. É deduzido na tela
// (ganhos.js); no banco o lead continua na etapa em que estava, guardada
// aqui em etapaGravada.
function aplicarGanhos() {
  const etapaGanho = STATE.etapasAgendamento.find((e) => e.ganho);
  if (!etapaGanho) { STATE.agendamentos = STATE.agendamentosGravados; STATE.contratosForaDoFunil = []; return; }
  const ativos = STATE.contratos.filter((c) => statusContrato(c) !== "cancelado");
  const { porLead, fora } = ligarContratosAosLeads(
    ativos.map((c) => ({ id: c.id, clienteId: c.clienteId, oportunidadeId: c.oportunidadeId, data: dataContratoDe(c) })),
    STATE.agendamentosGravados.map((a) => ({ id: a.id, clienteId: a.clienteId, criado: dataLocalDeTimestamp(a.createdAt) || "" })),
    STATE.oportunidades
  );
  const porId = new Map(ativos.map((c) => [c.id, c]));
  STATE.contratosForaDoFunil = fora.map((id) => porId.get(id));
  STATE.agendamentos = STATE.agendamentosGravados.map((a) => porLead.has(a.id)
    ? { ...a, etapa: etapaGanho.id, etapaGravada: a.etapa, contratosGanhos: porLead.get(a.id).map((id) => porId.get(id)) }
    : a);
}
// A variável apurada é do financeiro: quem não vê essa área enxerga só o
// valor do contrato, como na tela de Contratos.
function faturamentoDoContrato(c, de, ate) {
  return faturamentoNoPeriodo(c, dataContratoDe(c), de, ate, podeVer("financeiro"));
}
function textoValorGanho(contratos) {
  const total = contratos.reduce((s, c) => s + faturamentoDoContrato(c, "", "").total, 0);
  return !total && contratos.some(ehContratoScale) ? "Só variável" : fmtMoeda(total);
}

// A etapa de ganho nasce sozinha, antes da de perda, na primeira vez que
// alguém da gestão abre o sistema. Uma etapa já criada à mão com esse nome é
// aproveitada em vez de duplicada.
let garantindoEtapaGanho = false;
async function garantirEtapaGanho(doServidor) {
  const etapas = STATE.etapasAgendamento;
  if (garantindoEtapaGanho || !doServidor || !podeVer("config") || !etapas.length || etapas.some((e) => e.ganho)) return;
  garantindoEtapaGanho = true;
  try {
    const existente = etapas.find((e) => ["ganho", "ganhos"].includes(normalizarBusca(e.nome).trim()));
    if (existente) { await updateDoc(doc(db, "etapasAgendamentoConfig", existente.id), { ganho: true }); return; }
    const perda = etapas.find((e) => e.perda);
    const ordem = perda ? perda.ordem : Math.max(...etapas.map((e) => e.ordem)) + 1;
    const batch = writeBatch(db);
    batch.set(doc(db, "etapasAgendamentoConfig", "ganho"), {
      nome: "Ganho", ordem, ganho: true, entraFunilVendas: false, exigeContato: false, exigeQualificacao: false, perda: false,
      slaUnidade: "dias", slaAmarelo: 0, slaVermelho: 0
    });
    etapas.filter((e) => e.ordem >= ordem).forEach((e) => batch.update(doc(db, "etapasAgendamentoConfig", e.id), { ordem: e.ordem + 1 }));
    await batch.commit();
  } catch (err) { console.warn("[etapas] não foi possível criar a etapa de ganho:", err.message); }
  finally { garantindoEtapaGanho = false; }
}

function renderCardAgendamento(a) {
  const etapaCfg = STATE.etapasAgendamento.find((e) => e.id === a.etapa);
  return `${renderContadorContatos(a)}
    <div class="kcard-nome">${esc(a.clienteNome)}${a.nivelInteresse ? ` <span class="kcard-nivel" title="${esc(labelNivelInteresse(a.nivelInteresse))}">${a.nivelInteresse}</span>` : ""}${a.formCompleto ? ` <span class="kcard-tag-yay" title="Respondeu o formulário YayForms até o fim">Yay completo</span>` : ""}${a.tallyResponseId ? ` <span class="kcard-tag-yay kcard-tag-tally" title="Respondeu o formulário do Tally até o fim">Tally completo</span>` : ""}</div>
    <div class="kcard-sub">${esc(a.telefone || "")}</div>
    <div class="kcard-foot">
      <span class="kcard-prazo">${a.data ? `${fmtData(a.data)} ${esc(a.hora || "")}` : ""}</span>
      ${a.contratosGanhos ? `<span class="kcard-valor">${textoValorGanho(a.contratosGanhos)}</span>` : renderBadgeSla(inicioPrazo(a), etapaCfg)}
    </div>
    ${renderQuandoNoCard("agendamentos", a, etapaCfg)}
    ${a.motivoPerda && !a.contratosGanhos ? `<div class="sublabel" style="margin-top:6px;">Motivo: ${esc(a.motivoPerda)}</div>` : ""}
  `;
}

function colunasAgendamento() {
  return [...STATE.etapasAgendamento].sort((a, b) => a.ordem - b.ordem).map((e) => ({ id: e.id, nome: e.nome }));
}

function renderKanbanAgendamento() {
  aplicarGanhos();
  renderLembretes();
  const { doPeriodo, visiveis } = filtrarCardsFunil(STATE.agendamentos, "agendamento", STATE.etapasAgendamento,
    (a) => [a.clienteNome, a.telefone, a.email, a.instagram, a.observacoes, a.motivoPerda].join(" "));
  renderKanban("kanban-agendamento", "agendamento", colunasAgendamento(), ordenarPorUltimoToque(visiveis), (a) => a.etapa, renderCardAgendamento);
  renderListaFunil("agendamento", visiveis, STATE.etapasAgendamento, (a) => a.etapa,
    (a) => `${a.contratosGanhos ? `${textoValorGanho(a.contratosGanhos)} · ` : ""}${telefoneCopiavel(a.telefone)}${a.data ? ` · ${fmtData(a.data)} ${esc(a.hora || "")}` : ""}`);

  // Faturamento pela data do contrato, como no Painel (o resto da tela filtra
  // pela criação do lead), separado entre quem veio do funil e quem não veio.
  const { de, ate } = periodoPresetParaRange(STATE.funilPeriodoPreset.agendamento, STATE.funilPeriodoCustom.agendamento);
  const somarContratos = (pares, chave, titulo) => {
    const itens = pares.filter(({ c }) => passaFiltroProduto(produtoDe(c)))
      .map((p) => ({ ...p, f: faturamentoDoContrato(p.c, de, ate) })).filter((p) => p.f.conta)
      .sort((a, b) => dataContratoDe(b.c).localeCompare(dataContratoDe(a.c)));
    const total = itens.reduce((s, p) => s + p.f.total, 0);
    CACHE_LISTA_KPI[chave] = {
      titulo, subtitulo: `${itens.length} contrato(s), ${fmtMoeda(total)}`,
      colunas: ["Cliente", "Data do contrato", "Valor", "Origem do cliente", "Virou lead em"],
      linhas: itens.map(({ c, a, f }) => [esc(c.clienteNome || "—"), fmtData(dataContratoDe(c)), fmtMoeda(f.total),
        esc(STATE.clientes.find((x) => x.id === c.clienteId)?.origem || "—"), a ? fmtData(dataLocalDeTimestamp(a.createdAt)) : "—"])
    };
    return { n: itens.length, num: `<span class="clicavel" onclick="window.__jm.abrirListaKpi('${chave}')">${fmtMoeda(total)}</span>` };
  };
  const doFunil = somarContratos(STATE.agendamentos.flatMap((a) => (a.contratosGanhos || []).map((c) => ({ c, a }))), "ganhosDoFunil", "Faturamento do funil de Agendamento");
  const deFora = somarContratos(STATE.contratosForaDoFunil.map((c) => ({ c })), "contratosForaDoFunil", "Contratos que não vieram do Agendamento");

  const comAgenda = doPeriodo.filter((a) => !!a.data).length;
  document.getElementById("agendamento-kpis").innerHTML = kpisFunil(doPeriodo, STATE.etapasAgendamento, [
    { tag: "Leads no período", num: String(doPeriodo.length), sub: "sem contar a busca" },
    { tag: "Com data marcada", num: String(comAgenda), sub: "reunião já agendada" },
    { tag: "Faturamento do funil", num: doFunil.num, sub: `${doFunil.n} contrato(s) no período, de leads daqui` },
    { tag: "Fora do funil", num: deFora.num, sub: `${deFora.n} contrato(s) no período, sem lead antes` }
  ]);
}
wireToggleFunil("agendamento", renderKanbanAgendamento);

// Duas travas independentes por etapa (configuráveis em Configurações →
// Funil de Agendamento), porque "Reagendar" precisa da mesma exigência de
// contato que "Agendado" sem disparar a automação de Vendas/Agenda
// (só "entraFunilVendas" dispara isso, e só "Agendado" tem essa flag por
// padrão):
//   exigeContato        → telefone, e-mail e origem (cadastro do cliente)
//                         e data/hora (do agendamento) precisam existir.
//   exigeQualificacao   → dados de qualificação DO LEAD (Instagram,
//                         estabelecimento, time comercial, faturamento,
//                         onde trava, comprometimento, nível de
//                         interesse) precisam existir — ficam no
//                         agendamento, não no cadastro do cliente, porque
//                         um mesmo cliente pode ter mais de um lead ao
//                         longo do tempo com respostas diferentes.
// Nenhuma das duas trava a etapa de perda (checada antes, abaixo).
// Respostas da qualificação no detalhe do card: resumo numa linha e tudo ao
// tocar na seta. São os 7 itens que a etapa pode exigir (abaixo).
function grupoQualificacao(x) {
  const travas = Array.isArray(x.ondeTrava) ? x.ondeTrava : [];
  const mensal = LABEL_FATURAMENTO_MENSAL[x.faturamentoMensal], seisMeses = LABEL_FATURAMENTO[x.faturamento6meses];
  const respondidos = [x.instagram, x.estabelecimento, x.timeComercial, mensal || seisMeses, travas.length, x.comprometimento != null, x.nivelInteresse != null].filter(Boolean).length;
  const resumo = [
    LABEL_ESTABELECIMENTO[x.estabelecimento], LABEL_TIME_COMERCIAL[x.timeComercial],
    mensal ? `${mensal} por mês` : seisMeses ? `${seisMeses} em 6 meses` : "",
    x.nivelInteresse ? `Interesse ${x.nivelInteresse}` : ""
  ].filter(Boolean).join(" · ");
  return {
    titulo: "Qualificação", conta: `${respondidos} de 7 respondidos`,
    resumo: resumo || (respondidos ? "Toque para ver as respostas" : "Nenhuma resposta ainda"),
    campos: [
      ["Instagram da empresa", esc(x.instagram || "—")],
      ["Estabelecimento", esc(LABEL_ESTABELECIMENTO[x.estabelecimento] || "—")],
      ["Time comercial", esc(LABEL_TIME_COMERCIAL[x.timeComercial] || "—")],
      ["Faturamento por mês", esc(mensal || "—")],
      ["Faturamento (últimos 6 meses)", esc(seisMeses || "—")],
      ["Onde a empresa trava", travas.length ? esc(travas.join("; ")) : "—"],
      ["Comprometimento (0 a 10)", x.comprometimento != null ? `${x.comprometimento}/10` : "—"],
      ["Nível de interesse", esc(labelNivelInteresse(x.nivelInteresse))]
    ]
  };
}

function requisitosFaltantesEtapa(etapaCfg, cliente, ag) {
  const faltando = [];
  if (!etapaCfg) return faltando;
  if (etapaCfg.exigeContato) {
    if (!cliente?.telefone) faltando.push("telefone");
    if (!cliente?.email) faltando.push("e-mail");
    if (!cliente?.origem) faltando.push("origem do lead");
    if (!ag?.data) faltando.push("data/hora do agendamento");
  }
  if (etapaCfg.exigeQualificacao) {
    if (!ag?.instagram) faltando.push("Instagram da empresa");
    if (!ag?.estabelecimento) faltando.push("estabelecimento (ponto fixo/remoto)");
    if (!ag?.timeComercial) faltando.push("time comercial");
    if (!ag?.faturamento6meses && !ag?.faturamentoMensal) faltando.push("faturamento (por mês ou dos últimos 6 meses)");
    if (!(Array.isArray(ag?.ondeTrava) && ag.ondeTrava.length)) faltando.push("onde a empresa trava");
    if (ag?.comprometimento == null) faltando.push("nível de comprometimento (0 a 10)");
    if (ag?.nivelInteresse == null) faltando.push("nível de interesse");
  }
  return faltando;
}

async function moverAgendamento(id, novaEtapa) {
  const ag = STATE.agendamentos.find((a) => a.id === id);
  if (!ag || ag.etapa === novaEtapa) return;
  const etapaCfg = STATE.etapasAgendamento.find((e) => e.id === novaEtapa);

  // O ganho vem do contrato: não se entra nem se sai dele arrastando.
  if (ag.contratosGanhos || (etapaCfg && etapaCfg.ganho)) {
    mostrarErro(ag.contratosGanhos
      ? "Este cliente tem contrato ativo, por isso fica no ganho. Ele só sai daqui se o contrato for cancelado."
      : "O card entra no ganho sozinho quando o contrato do cliente é criado. Feche a venda no Funil de Vendas ou crie o contrato em Contratos.");
    renderKanbanAgendamento();
    return;
  }

  if (etapaCfg && etapaCfg.perda) {
    pendingPerda = { colecao: "agendamentos", id };
    document.getElementById("mp-motivo").value = "";
    abrirModal("modal-perda");
    // Desfaz visualmente uma troca ainda não confirmada (ex: o seletor da
    // Lista já mudou de valor antes de saber que isto ia abrir um modal em
    // vez de mover direto) — se confirmar, o onSnapshot corrige de novo
    // com o valor real assim que a escrita voltar.
    renderKanbanAgendamento();
    return;
  }

  // Contato e data vêm do CADASTRO DO CLIENTE / do próprio agendamento, não
  // de um campo digitado aqui — contato só se edita na ficha do cliente,
  // via "Editar cliente" dentro do modal do lead. Sem tudo preenchido,
  // abre o modal pedindo antes de completar o movimento; em qualquer
  // etapa sem essas exigências o card transita livre, sem pedir nada.
  const clienteDoLead = STATE.clientes.find((c) => c.id === ag.clienteId);
  const faltando = requisitosFaltantesEtapa(etapaCfg, clienteDoLead, ag);
  if (faltando.length) {
    mostrarErro(`Pra mover pra "${etapaCfg.nome}", ainda falta: ${faltando.join(", ")}.`);
    pendingAgendamentoMoveEtapa = novaEtapa;
    editarAgendamento(id, { confirmarAgendamento: !!etapaCfg.exigeContato, viaGateMovimento: true });
    renderKanbanAgendamento();
    return;
  }

  try {
    const { etapasPassadas, transicoes } = await proximaTransicao("agendamentos", ag, novaEtapa);
    await updateDoc(doc(db, "agendamentos", id), {
      etapa: novaEtapa, dataEntrouEtapa: serverTimestamp(), updatedAt: serverTimestamp(), etapasPassadas, transicoes
    });
    if (etapaCfg && etapaCfg.entraFunilVendas) await processarAgendamentoAgendado(id, { ...ag, etapa: novaEtapa });
    pedirProximoContato("agendamentos", id, novaEtapa);
  } catch (err) { mostrarErro("Não foi possível mover: " + err.message); renderKanbanAgendamento(); }
}

// Mostra o contato do cliente selecionado no lead (só leitura — editar
// contato é sempre pela ficha do cliente, nunca aqui) e liga/desliga o
// botão "Editar cliente" conforme tem alguém selecionado ou não.
function atualizarContatoAgendamento(cliente) {
  const el = document.getElementById("ma-contato-cliente");
  const btn = document.getElementById("ma-btn-editar-cliente");
  if (!cliente) { el.textContent = "Selecione um cliente."; btn.disabled = true; return; }
  btn.disabled = false;
  el.textContent = `Tel: ${cliente.telefone || "não cadastrado"} · E-mail: ${cliente.email || "não cadastrado"} · Origem: ${cliente.origem || "não cadastrada"} · Produto: ${PRODUTOS[produtoDe(cliente)]}`;
}

// Só a etapa marcada "entra automaticamente no Funil de Vendas" (por
// padrão, só "Agendado") dispara isso — o card já entra como novo lead e
// o evento já vai pra Agenda, sem precisar de botão manual. É a ÚNICA
// automação do funil de Agendamento; todas as outras etapas são só pra
// acompanhamento manual (arrastar livremente). Chamado tanto na criação
// (se a 1ª etapa já tiver a flag) quanto ao arrastar um card pra essa
// etapa. As duas metades (criar oportunidade / lançar na Agenda) são
// independentes: uma falhar não deve impedir a outra, e os flags
// "convertido"/"enviadoAgenda" evitam duplicar em re-execuções.
// Reunião remarcada: a oportunidade já existe e precisa da data nova, senão a
// confirmação e o lembrete saem com a antiga. O Code.gs (agdAplicar_) faz o
// mesmo no autoagendamento.
async function atualizarDataDaReuniao(agendamentoId, data, hora) {
  const abertas = STATE.oportunidades.filter((o) => o.agendamentoId === agendamentoId && !o.perdida && !o.fechada
    && data && (o.data !== data || (o.hora || "") !== (hora || "")));
  try {
    for (const o of abertas) await updateDoc(doc(db, "oportunidades", o.id), { data, hora: hora || "", updatedAt: serverTimestamp() });
  } catch (err) { mostrarErro("A data nova não chegou no Funil de Vendas: " + err.message); }
}

// Leva a data nova para o evento que já existe na Google Agenda (as regras
// ficam em acaoRemarcarEventoAgenda_, no Code.gs). Em segundo plano, porque
// demora alguns segundos. Duas remarcações seguidas do mesmo lead vão em fila,
// com o evento que a primeira devolveu: sem isso, clicar duas vezes criaria
// dois eventos e dois convites.
const remarcacoesNaAgenda = new Map();
function remarcarNaAgenda(agendamentoId, dados) {
  const ag = STATE.agendamentos.find((a) => a.id === agendamentoId);
  if (!ag || !ag.enviadoAgenda || !dados.data || dados.data < hojeStr()) return;
  const enviar = async (ultimoEvento) => {
    const eventoAtual = ultimoEvento || ag.googleEventId || null;
    try {
      const resp = await chamarAppsScript("remarcarEventoAgenda", {
        calendarId: STATE.config.calendarioAgendaId || undefined, googleEventId: eventoAtual,
        clienteNome: dados.clienteNome || ag.clienteNome, clienteEmail: dados.email || "", observacoes: dados.observacoes || "",
        inicio: `${dados.data}T${dados.hora || "09:00"}:00`
      });
      if (resp.googleEventId && resp.googleEventId !== eventoAtual) {
        await updateDoc(doc(db, "agendamentos", agendamentoId), { googleEventId: resp.googleEventId });
      }
      mostrarToast("Reunião atualizada na Google Agenda.");
      return resp.googleEventId || eventoAtual;
    } catch (err) {
      mostrarErro("A data mudou no sistema, mas não na Google Agenda: " + err.message);
      return eventoAtual;
    }
  };
  remarcacoesNaAgenda.set(agendamentoId, (remarcacoesNaAgenda.get(agendamentoId) || Promise.resolve(null)).then(enviar));
}

async function processarAgendamentoAgendado(agendamentoId, dados) {
  if (dados.convertido) await atualizarDataDaReuniao(agendamentoId, dados.data, dados.hora);
  if (dados.enviadoAgenda) remarcarNaAgenda(agendamentoId, dados);
  if (!dados.convertido) {
    const primeiraEtapaVenda = [...STATE.etapasVenda].sort((a, b) => a.ordem - b.ordem)[0];
    if (!primeiraEtapaVenda) {
      mostrarErro("Cadastre ao menos uma etapa do Funil de Vendas em Configurações — o agendamento foi salvo, mas ainda não virou oportunidade.");
    } else {
      try {
        await addDoc(collection(db, "oportunidades"), {
          clienteId: dados.clienteId || null, clienteNome: dados.clienteNome, telefone: dados.telefone || "",
          email: dados.email || "", nivelInteresse: dados.nivelInteresse || null,
          instagram: dados.instagram || "", estabelecimento: dados.estabelecimento || null,
          timeComercial: dados.timeComercial || null, faturamento6meses: dados.faturamento6meses || null,
          faturamentoMensal: dados.faturamentoMensal || null,
          ondeTrava: Array.isArray(dados.ondeTrava) ? dados.ondeTrava : [], comprometimento: dados.comprometimento != null ? dados.comprometimento : null,
          data: dados.data || "", hora: dados.hora || "",
          agendamentoId, etapa: primeiraEtapaVenda.id, valorProposto: 0, observacoes: dados.observacoes || "",
          perdida: false, motivoPerda: "", fechada: false,
          dataEntrouEtapa: serverTimestamp(), createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
          etapasPassadas: [primeiraEtapaVenda.id], transicoes: [{ etapa: primeiraEtapaVenda.id, em: Timestamp.now() }]
        });
        await updateDoc(doc(db, "agendamentos", agendamentoId), { convertido: true });
      } catch (err) { mostrarErro("Não foi possível criar a oportunidade: " + err.message); }
    }
  }
  if (!dados.enviadoAgenda) {
    try {
      const calendarId = STATE.config.calendarioAgendaId || undefined;
      // Assume que o fuso do navegador de quem usa o sistema é o mesmo do
      // projeto Apps Script (Brasil) — sem isso, "hora" pode cair errado
      // na Agenda. Ver README se algum dia isso passar a ser um problema.
      const inicioISO = `${dados.data}T${dados.hora || "09:00"}:00`;
      const resp = await chamarAppsScript("criarEventoAgenda", {
        calendarId, clienteNome: dados.clienteNome, clienteEmail: dados.email || "", observacoes: dados.observacoes || "", inicio: inicioISO
      });
      await updateDoc(doc(db, "agendamentos", agendamentoId), { enviadoAgenda: true, googleEventId: resp.googleEventId || null });
    } catch (err) {
      mostrarErro("Agendamento salvo, mas não foi possível criar o evento na Agenda: " + err.message);
    }
  }
  // Pasta + planilha de diagnóstico no Drive. Em segundo plano: o card não
  // espera, e o botão aparece no cadastro quando o Firestore atualizar.
  if (!dados.pastaDriveId) {
    chamarAppsScript("criarPastaCliente", { agendamentoId }).catch((err) => {
      mostrarErro("Agendamento salvo, mas não foi possível criar a pasta no Drive: " + err.message);
    });
  }
}

// Botão de acesso à pasta do cliente. O link vem do Apps Script; só vira
// <a> se for do Google Drive.
function botaoPastaDrive(url, agendamentoId) {
  if (!/^https:\/\/drive\.google\.com\//.test(url || "")) {
    if (!agendamentoId) return "—";
    return `<button type="button" class="btn-small" data-criar-pasta="${esc(agendamentoId)}">Criar pasta no Drive</button>`;
  }
  return `<a class="btn-small" href="${esc(url)}" target="_blank" rel="noopener">Abrir pasta no Drive</a>`;
}

// Cria a pasta de quem já estava agendado antes da integração (ou cuja
// criação falhou). O Apps Script é idempotente: clicar de novo não duplica.
document.addEventListener("click", async (ev) => {
  const btn = ev.target.closest("[data-criar-pasta]");
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = "Criando...";
  try {
    const resp = await chamarAppsScript("criarPastaCliente", { agendamentoId: btn.dataset.criarPasta });
    btn.parentElement.innerHTML = botaoPastaDrive(resp.pastaUrl);
    mostrarToast("Pasta criada no Drive.");
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "Criar pasta no Drive";
    mostrarErro("Não foi possível criar a pasta no Drive: " + err.message);
  }
});

// Exclusão em cascata do histórico E das atividades — sem isso, os
// subdocumentos ficam órfãos no Firestore pra sempre (as regras já
// permitem apagar as duas subcoleções especificamente por causa disso).
// Compartilhada pelos 3 funis.
async function excluirComHistorico(colecao, id) {
  const [historicoSnap, atividadesSnap] = await Promise.all([
    getDocs(collection(db, colecao, id, "historico")),
    getDocs(collection(db, colecao, id, "atividades"))
  ]);
  for (const d of historicoSnap.docs) await deleteDoc(d.ref);
  for (const d of atividadesSnap.docs) await deleteDoc(d.ref);
  await deleteDoc(doc(db, colecao, id));
}

/**
 * Transição de etapa vira DOIS ARRAYS no próprio documento do card —
 * `etapasPassadas` (idempotente, só "passou aqui? sim") e `transicoes`
 * (timestamp de CADA transição real, nunca deduplicado) — em vez de um
 * evento na subcoleção `historico`. Funil-crm regra 4: "última
 * movimentação" tem que ler daqui, nunca de um log separado; regra 1: o
 * relatório usa `transicoes` pra calcular o tempo médio REAL de cada
 * etapa (ver calcularAnaliseFunil), em vez de reabrir N subcoleções a
 * cada abertura do relatório.
 *
 * `historico` continua existindo só como o log antigo, escrito até esta
 * mudança — não se escreve mais nele daqui pra frente (evitaria o mesmo
 * dado em dois lugares, antecipação C1). Ele só é lido de novo, uma única
 * vez por card, por `migrarTransicoesDoHistorico` abaixo.
 */

// Só LEITURA + cálculo — reconstrói os arrays novos a partir do histórico
// antigo, sem inventar nada que não esteja lá (antecipação F5). Quem
// chama decide se e quando grava de volta.
async function migrarTransicoesDoHistorico(colecaoNome, card) {
  try {
    const snap = await getDocs(collection(db, colecaoNome, card.id, "historico"));
    const eventos = snap.docs.map((d) => d.data())
      .filter((h) => h.tipo === "mudanca_etapa" && h.para)
      .sort((a, b) => (a.timestamp?.toMillis?.() || 0) - (b.timestamp?.toMillis?.() || 0));
    // A etapa em que o card NASCEU nunca teve um evento de mudança próprio
    // (só as mudanças seguintes foram gravadas) — sem isso, o tempo médio
    // da 1ª etapa de todo card antigo ficaria sempre vazio, não por não
    // existir, mas por a migração não saber de onde começar. createdAt é
    // dado real, não inventado.
    const etapaInicial = eventos.length ? eventos[0].de : card.etapa;
    const transicoes = [];
    if (etapaInicial && card.createdAt) transicoes.push({ etapa: etapaInicial, em: card.createdAt });
    eventos.forEach((h) => transicoes.push({ etapa: h.para, em: h.timestamp, ...(h.motivoPerda ? { motivo: h.motivoPerda } : {}) }));
    const vistos = new Set([card.etapa, ...(etapaInicial ? [etapaInicial] : [])]);
    eventos.forEach((h) => vistos.add(h.para));
    return { etapasPassadas: [...vistos], transicoes };
  } catch (err) {
    console.warn(`[funil] não foi possível ler o histórico de ${colecaoNome}/${card.id}:`, err.message);
    return { etapasPassadas: [card.etapa], transicoes: [] };
  }
}

// Os arrays do card já existem? Usa direto. Se não, migra (só leitura).
async function transicoesAtuais(colecaoNome, card) {
  return Array.isArray(card.transicoes)
    ? { etapasPassadas: card.etapasPassadas || [card.etapa], transicoes: card.transicoes }
    : migrarTransicoesDoHistorico(colecaoNome, card);
}

// Usado pelo RELATÓRIO: além de calcular, grava a migração de volta no
// card (fire-and-forget — o relatório não trava esperando a escrita),
// pra próxima abertura não pagar a leitura do historico de novo.
async function garantirTransicoes(colecaoNome, card) {
  if (card.contratosGanhos) {
    // O ganho existe só na tela: a migração lê e grava a etapa do banco, e a
    // entrada no ganho (data do contrato) soma depois, só para o relatório.
    const { contratosGanhos, etapaGravada, ...resto } = card;
    const dados = await garantirTransicoes(colecaoNome, { ...resto, etapa: etapaGravada });
    const primeira = contratosGanhos.map(dataContratoDe).sort()[0];
    const ultima = Math.max(0, ...dados.transicoes.map((t) => t.em?.toMillis?.() || 0));
    const em = Timestamp.fromMillis(Math.max(ultima, new Date(`${primeira}T12:00:00`).getTime() || 0));
    return { etapasPassadas: [...dados.etapasPassadas, card.etapa], transicoes: [...dados.transicoes, { etapa: card.etapa, em }] };
  }
  const dados = await transicoesAtuais(colecaoNome, card);
  if (!Array.isArray(card.transicoes)) {
    updateDoc(doc(db, colecaoNome, card.id), dados).catch((err) =>
      console.warn(`[funil] não foi possível gravar a migração de ${colecaoNome}/${card.id}:`, err.message));
  }
  return dados;
}

// Usado ao MOVER: junta a migração (se precisar) com o registro da nova
// transição, pro chamador escrever tudo numa única updateDoc.
async function proximaTransicao(colecaoNome, card, novaEtapa, extra) {
  const base = await transicoesAtuais(colecaoNome, card);
  const etapasPassadas = base.etapasPassadas.includes(novaEtapa) ? base.etapasPassadas : [...base.etapasPassadas, novaEtapa];
  const transicoes = [...base.transicoes, { etapa: novaEtapa, em: Timestamp.now(), ...(extra || {}) }];
  return { etapasPassadas, transicoes };
}

// Conversa/ligação registrada sem mudar de etapa (funil-crm regra 3).
// Nunca conta como transição — vive na própria subcoleção `atividades`.
const TIPOS_ATIVIDADE = ["Conversa no WhatsApp", "Ligação"];
// Junto com a atividade, o card ganha a hora do contato (zera o prazo e sobe
// na coluna) e +1 no contador. Timestamp.now(), e não serverTimestamp(),
// pra o card subir na hora, sem esperar o servidor (crença 11).
async function registrarAtividade(colecaoNome, cardId, tipo, nota, extras) {
  const agora = Timestamp.now();
  const batch = writeBatch(db);
  batch.set(doc(collection(db, colecaoNome, cardId, "atividades")), { tipo, nota: nota || "", criadoEm: agora });
  batch.update(doc(db, colecaoNome, cardId), { ultimaAtividadeEm: agora, qtdAtividades: increment(1), updatedAt: serverTimestamp(), ...(extras || {}) });
  await batch.commit();
}
async function buscarAtividades(colecaoNome, cardId) {
  try {
    const snap = await getDocs(collection(db, colecaoNome, cardId, "atividades"));
    return snap.docs.map((d) => d.data()).sort((a, b) => (b.criadoEm?.toMillis?.() || 0) - (a.criadoEm?.toMillis?.() || 0));
  } catch (err) { return []; }
}
function renderListaAtividades(atividades) {
  if (atividades === null) return `<p class="hint" style="margin-top:8px;">Carregando…</p>`;
  if (!atividades.length) return `<p class="hint" style="margin-top:8px;">Nenhuma atividade registrada ainda.</p>`;
  return `<div style="margin-top:8px;">${atividades.map((a) => `
    <div style="padding:8px 0;border-bottom:1px solid var(--line);">
      <div style="display:flex;justify-content:space-between;gap:8px;font-size:12.5px;">
        <strong>${esc(a.tipo)}</strong>
        <span style="color:var(--ink-faint);white-space:nowrap;">${esc(fmtDataHora(a.criadoEm))}</span>
      </div>
      ${a.nota ? `<div style="font-size:12.5px;color:var(--ink-soft);margin-top:3px;">${esc(a.nota)}</div>` : ""}
    </div>`).join("")}</div>`;
}

// Modal compartilhado pelos 3 funis pra registrar a atividade — quem abre
// passa a coleção/id do card e o que fazer depois de salvar (normalmente,
// reabrir o mesmo detalhe pra a lista de atividades aparecer atualizada).
let pendingAtividade = null;
function abrirModalAtividade(colecaoNome, cardId, aoSalvar) {
  document.getElementById("mat-tipo").value = TIPOS_ATIVIDADE[0];
  document.getElementById("mat-nota").value = "";
  pendingAtividade = { colecaoNome, cardId, aoSalvar };
  abrirModal("modal-atividade");
}
document.getElementById("btn-salvar-atividade").addEventListener("click", async () => {
  if (!pendingAtividade) return;
  const { colecaoNome, cardId, aoSalvar } = pendingAtividade;
  const tipo = document.getElementById("mat-tipo").value;
  const nota = document.getElementById("mat-nota").value.trim();
  // Sem isso, duplo clique grava duas atividades e soma 2 no contador.
  pendingAtividade = null;
  try {
    await registrarAtividade(colecaoNome, cardId, tipo, nota);
    fecharModal("modal-atividade");
    mostrarToast("Atividade registrada.");
    if (aoSalvar) aoSalvar();
  } catch (err) {
    pendingAtividade = { colecaoNome, cardId, aoSalvar };
    mostrarErro(err.message);
  }
});

async function excluirAgendamento(id) {
  if (!(await confirmarAcao("Excluir este agendamento?"))) return;
  try { await excluirComHistorico("agendamentos", id); } catch (err) { mostrarErro(err.message); }
}

// Qualificação vive no LEAD, não no cliente — um mesmo cliente pode gerar
// mais de um lead ao longo do tempo, cada um com suas próprias respostas.
function resetCamposQualificacaoAgendamento() {
  document.getElementById("ma-instagram").value = "";
  pickerEstabelecimento.set(null);
  document.getElementById("ma-time-comercial").value = "";
  document.getElementById("ma-faturamento").value = "";
  document.getElementById("ma-faturamento-mensal").value = "";
  checkboxOndeTrava.setSelecionados([]);
  pickerComprometimento.set(null);
}
function preencherCamposQualificacaoAgendamento(a) {
  document.getElementById("ma-instagram").value = a.instagram || "";
  pickerEstabelecimento.set(a.estabelecimento || null);
  document.getElementById("ma-time-comercial").value = a.timeComercial || "";
  document.getElementById("ma-faturamento").value = a.faturamento6meses || "";
  document.getElementById("ma-faturamento-mensal").value = a.faturamentoMensal || "";
  checkboxOndeTrava.setSelecionados(Array.isArray(a.ondeTrava) ? a.ondeTrava : []);
  pickerComprometimento.set(a.comprometimento != null ? String(a.comprometimento) : null);
}

document.getElementById("btn-novo-agendamento").addEventListener("click", () => {
  pendingAgendamentoEditId = null;
  pendingAgendamentoMoveEtapa = null;
  document.getElementById("modal-agendamento-titulo").textContent = "Novo lead";
  comboAgendamento.reset();
  atualizarContatoAgendamento(null);
  document.getElementById("ma-data").value = "";
  document.getElementById("ma-hora").value = "";
  document.getElementById("ma-obs").value = "";
  pickerNivelAgendamento.set(null);
  resetCamposQualificacaoAgendamento();
  document.getElementById("ma-campos-agendamento").style.display = "none";
  abrirModal("modal-agendamento");
});
document.getElementById("ma-btn-editar-cliente").addEventListener("click", () => {
  const cliente = comboAgendamento.clienteSelecionado;
  if (!cliente || !cliente.id) { mostrarErro("Selecione (ou crie) um cliente antes de editar o contato."); return; }
  abrirClienteEmbutido((clienteAtualizado) => {
    if (!clienteAtualizado) return;
    comboAgendamento.selecionar(clienteAtualizado);
    atualizarContatoAgendamento(clienteAtualizado);
  }, { clienteId: cliente.id });
});
// opts.confirmarAgendamento: chamado pelo gate de mover pra "Agendado" —
// nesse caso o bloco de data/hora aparece e fica implícito que é pra
// preencher agora. Fora disso (editar um lead comum, ou o "Editar cliente" do modal de
// detalhe) o bloco só aparece se o lead já tiver data salva.
function editarAgendamento(id, opts = {}) {
  const a = STATE.agendamentos.find((x) => x.id === id);
  if (!a) return;
  pendingAgendamentoEditId = id;
  // "viaGateMovimento" (setado só pelo gate de mover etapa, não pelo "Editar cliente" de
  // edição normal) é quem decide se um pendingAgendamentoMoveEtapa já
  // setado deve ser preservado — não dá pra usar "confirmarAgendamento"
  // pra isso, porque uma etapa pode exigir qualificação sem exigir
  // contato (confirmarAgendamento fica false, mas o movimento continua
  // pendente).
  if (!opts.viaGateMovimento) pendingAgendamentoMoveEtapa = null;
  document.getElementById("modal-agendamento-titulo").textContent = opts.confirmarAgendamento
    ? `Confirmar agendamento — ${a.clienteNome}`
    : `Editar lead — ${a.clienteNome}`;
  const clienteDoLead = STATE.clientes.find((c) => c.id === a.clienteId)
    || { id: a.clienteId || null, nome: a.clienteNome, telefone: a.telefone || "", email: a.email || "" };
  comboAgendamento.selecionar(clienteDoLead);
  atualizarContatoAgendamento(clienteDoLead);
  document.getElementById("ma-data").value = a.data || (opts.confirmarAgendamento ? hojeStr() : "");
  document.getElementById("ma-hora").value = a.hora || "";
  document.getElementById("ma-obs").value = a.observacoes || "";
  pickerNivelAgendamento.set(a.nivelInteresse || null);
  preencherCamposQualificacaoAgendamento(a);
  document.getElementById("ma-campos-agendamento").style.display = (opts.confirmarAgendamento || a.data) ? "" : "none";
  abrirModal("modal-agendamento");
}
function lerCamposQualificacaoAgendamento() {
  return {
    instagram: document.getElementById("ma-instagram").value.trim(),
    estabelecimento: pickerEstabelecimento.valor,
    timeComercial: document.getElementById("ma-time-comercial").value,
    faturamento6meses: document.getElementById("ma-faturamento").value,
    faturamentoMensal: document.getElementById("ma-faturamento-mensal").value,
    ondeTrava: checkboxOndeTrava.getSelecionados(),
    comprometimento: pickerComprometimento.valor != null ? Number(pickerComprometimento.valor) : null
  };
}
document.getElementById("btn-salvar-agendamento").addEventListener("click", async () => {
  const cliente = comboAgendamento.clienteSelecionado;
  if (!cliente) { mostrarErro("Selecione um cliente da lista, ou clique em \"+ Criar cliente\" pra cadastrar um novo."); return; }
  const qualificacao = lerCamposQualificacaoAgendamento();

  if (pendingAgendamentoEditId) {
    const dataEditada = document.getElementById("ma-data").value || "";
    const nivelEditado = pickerNivelAgendamento.valor;
    if (pendingAgendamentoMoveEtapa) {
      const etapaAlvo = STATE.etapasAgendamento.find((e) => e.id === pendingAgendamentoMoveEtapa);
      const faltando = requisitosFaltantesEtapa(etapaAlvo, cliente, { data: dataEditada, nivelInteresse: nivelEditado, ...qualificacao });
      if (faltando.length) { mostrarErro(`Ainda falta: ${faltando.join(", ")} — clique em "Editar cliente" se for algo do cadastro.`); return; }
    }
    try {
      const agendamentoOriginal = STATE.agendamentos.find((a) => a.id === pendingAgendamentoEditId);
      await updateDoc(doc(db, "agendamentos", pendingAgendamentoEditId), {
        clienteId: cliente.id, clienteNome: cliente.nome,
        telefone: cliente.telefone || "",
        email: cliente.email || "",
        nivelInteresse: nivelEditado,
        ...qualificacao,
        data: dataEditada,
        hora: document.getElementById("ma-hora").value || "",
        observacoes: document.getElementById("ma-obs").value.trim(),
        updatedAt: serverTimestamp()
      });
      // Se a edição foi disparada por uma tentativa de arrastar pra uma
      // etapa que exigia telefone, completa o movimento agora que ele foi
      // preenchido — sem isso o card ficaria só editado, sem nunca chegar
      // na etapa que o usuário arrastou.
      const confirmandoAgendamento = !!pendingAgendamentoMoveEtapa;
      if (pendingAgendamentoMoveEtapa) {
        const novaEtapa = pendingAgendamentoMoveEtapa;
        pendingAgendamentoMoveEtapa = null;
        const etapaCfg = STATE.etapasAgendamento.find((e) => e.id === novaEtapa);
        await updateDoc(doc(db, "agendamentos", pendingAgendamentoEditId), { etapa: novaEtapa, dataEntrouEtapa: serverTimestamp() });
        await addDoc(collection(db, "agendamentos", pendingAgendamentoEditId, "historico"), {
          tipo: "mudanca_etapa", de: agendamentoOriginal ? agendamentoOriginal.etapa : null, para: novaEtapa, timestamp: serverTimestamp()
        });
        if (etapaCfg && etapaCfg.entraFunilVendas) {
          await processarAgendamentoAgendado(pendingAgendamentoEditId, {
            clienteId: cliente.id, clienteNome: cliente.nome, telefone: cliente.telefone || "", email: cliente.email || "", nivelInteresse: nivelEditado,
            ...qualificacao,
            data: document.getElementById("ma-data").value, hora: document.getElementById("ma-hora").value,
            observacoes: document.getElementById("ma-obs").value.trim(),
            convertido: agendamentoOriginal ? agendamentoOriginal.convertido : false,
            enviadoAgenda: agendamentoOriginal ? agendamentoOriginal.enviadoAgenda : false
          });
        }
        pedirProximoContato("agendamentos", pendingAgendamentoEditId, novaEtapa);
      } else if (STATE.etapasAgendamento.find((e) => e.id === agendamentoOriginal?.etapa)?.entraFunilVendas) {
        // Só trocou a data de um card que já está em Agendado.
        // O id vem do original: num clique duplo, o outro clique pode já ter
        // zerado pendingAgendamentoEditId.
        const horaEditada = document.getElementById("ma-hora").value || "";
        await atualizarDataDaReuniao(agendamentoOriginal.id, dataEditada, horaEditada);
        if (dataEditada !== (agendamentoOriginal.data || "") || horaEditada !== (agendamentoOriginal.hora || "")) {
          remarcarNaAgenda(agendamentoOriginal.id, {
            clienteNome: cliente.nome, email: cliente.email || "", observacoes: document.getElementById("ma-obs").value.trim(), data: dataEditada, hora: horaEditada
          });
        }
      }
      fecharModal("modal-agendamento");
      pendingAgendamentoEditId = null;
      mostrarToast(confirmandoAgendamento ? "Agendamento confirmado." : "Lead atualizado.");
    } catch (err) { mostrarErro(err.message); }
    return;
  }

  const primeiraEtapa = [...STATE.etapasAgendamento].sort((a, b) => a.ordem - b.ordem)[0];
  if (!primeiraEtapa) { mostrarErro("Cadastre ao menos uma etapa do Funil de Agendamento em Configurações."); return; }
  const dataNova = document.getElementById("ma-data").value || "";
  // Normalmente a 1ª etapa é "Novo Lead" (sem exigências), então um lead
  // novo não pede nada — só se alguém configurar o funil pra já nascer
  // direto numa etapa com exigeContato/exigeQualificacao.
  const faltandoCriacao = requisitosFaltantesEtapa(primeiraEtapa, cliente, { data: dataNova, nivelInteresse: pickerNivelAgendamento.valor, ...qualificacao });
  if (faltandoCriacao.length) { mostrarErro(`Pra criar direto em "${primeiraEtapa.nome}", falta: ${faltandoCriacao.join(", ")}.`); return; }
  const dados = {
    clienteId: cliente.id, clienteNome: cliente.nome,
    telefone: cliente.telefone || "",
    email: cliente.email || "",
    nivelInteresse: pickerNivelAgendamento.valor,
    ...qualificacao,
    data: dataNova,
    hora: document.getElementById("ma-hora").value || "",
    etapa: primeiraEtapa.id, googleEventId: null, convertido: false, enviadoAgenda: false, motivoPerda: "",
    observacoes: document.getElementById("ma-obs").value.trim()
  };
  try {
    const ref = await addDoc(collection(db, "agendamentos"), {
      ...dados, dataEntrouEtapa: serverTimestamp(), createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      etapasPassadas: [primeiraEtapa.id], transicoes: [{ etapa: primeiraEtapa.id, em: Timestamp.now() }]
    });
    fecharModal("modal-agendamento");
    mostrarToast("Lead criado.");
    if (primeiraEtapa.entraFunilVendas) await processarAgendamentoAgendado(ref.id, dados);
  } catch (err) { mostrarErro(err.message); }
});

function abrirDetalheAgendamento(id) {
  const a = STATE.agendamentos.find((x) => x.id === id);
  if (!a) return;
  const clienteDoLead = STATE.clientes.find((c) => c.id === a.clienteId);
  const meuTicket = ++detalheTicket;
  const render = (atividades) => {
    if (meuTicket !== detalheTicket) return; // outro detalhe foi aberto enquanto isto carregava
    abrirDetalhe({
      titulo: a.clienteNome,
      etapaSelect: {
        atual: a.etapa, opcoes: colunasAgendamento(),
        onMudar: (novaEtapa) => { fecharModal("modal-detalhe"); onMoveCard("agendamento", id, novaEtapa); }
      },
      campos: [
        ...(a.contratosGanhos || []).map((c) => ["Contrato fechado", `${textoValorGanho([c])}, de ${fmtData(dataContratoDe(c))} <button type="button" class="btn-small" style="margin-left:8px;" onclick="window.__jm.abrirDetalheContrato('${c.id}')">Abrir contrato</button>`]),
        ["Origem do lead", esc((clienteDoLead && clienteDoLead.origem) || "—")],
        ["Telefone", esc(a.telefone || "—")],
        ["E-mail", esc(a.email || "—")],
        grupoQualificacao(a),
        ["Data", esc(fmtData(a.data))],
        ["Hora", esc(a.hora || "—")],
        ["Observações", esc(a.observacoes || "—")],
        ["Já virou oportunidade?", a.convertido ? "Sim" : "Não"],
        ["Evento criado na Agenda?", a.enviadoAgenda ? "Sim" : "Não"],
        ["Pasta no Google Drive", botaoPastaDrive(a.pastaDriveUrl, (a.convertido || STATE.etapasAgendamento.find((e) => e.id === a.etapa)?.entraFunilVendas) ? id : null)],
        ...(a.motivoPerda ? [["Motivo da perda", esc(a.motivoPerda)]] : [])
      ],
      onEditar: () => editarAgendamento(id),
      onExcluir: () => excluirAgendamento(id),
      cliente: a.clienteId ? { nome: a.clienteNome, onClick: () => abrirDetalheCliente(a.clienteId, () => abrirDetalheAgendamento(id)) } : null,
      contato: secaoContato("agendamentos", id),
      atividades: { itens: atividades, onNova: () => abrirModalAtividade("agendamentos", id, () => abrirDetalheAgendamento(id)) }
    });
  };
  render(null); // abre na hora com o que já está em STATE; atividades chegam depois
  buscarAtividades("agendamentos", id).then(render);
}

/* ══════════════ FUNIL DE VENDAS ══════════════ */

function colunasVendas() {
  return [...STATE.etapasVenda].sort((a, b) => a.ordem - b.ordem).map((e) => ({ id: e.id, nome: e.nome }));
}

function renderCardOportunidade(o) {
  const etapaCfg = STATE.etapasVenda.find((e) => e.id === o.etapa);
  return `${renderContadorContatos(o)}
    <div class="kcard-nome">${esc(o.clienteNome)}${o.nivelInteresse ? ` <span class="kcard-nivel" title="${esc(labelNivelInteresse(o.nivelInteresse))}">${o.nivelInteresse}</span>` : ""}</div>
    <div class="kcard-sub">${esc(o.telefone || "")}${o.data ? ` · ${fmtData(o.data)} ${esc(o.hora || "")}` : ""}</div>
    <div class="kcard-foot">
      <span class="kcard-valor">${fmtMoeda(o.valorProposto)}</span>
      ${renderBadgeSla(inicioPrazo(o), etapaCfg)}
    </div>
    ${renderQuandoNoCard("oportunidades", o, etapaCfg)}
    ${o.perdida && o.motivoPerda ? `<div class="sublabel" style="margin-top:6px;">Motivo: ${esc(o.motivoPerda)}</div>` : ""}
  `;
}

function renderKanbanVendas() {
  renderLembretes();
  const { doPeriodo, visiveis } = filtrarCardsFunil(STATE.oportunidades, "vendas", STATE.etapasVenda,
    (o) => [o.clienteNome, o.telefone, o.email, o.instagram, o.observacoes, o.motivoPerda].join(" "));
  renderKanban("kanban-vendas", "vendas", colunasVendas(), ordenarPorUltimoToque(visiveis), (o) => o.etapa, renderCardOportunidade);
  renderListaFunil("vendas", visiveis, STATE.etapasVenda, (o) => o.etapa,
    (o) => `${fmtMoeda(o.valorProposto)} · ${telefoneCopiavel(o.telefone)}`);

  const ativas = doPeriodo.filter((o) => !o.perdida);
  const valorTotal = ativas.reduce((s, o) => s + (Number(o.valorProposto) || 0), 0);
  document.getElementById("vendas-kpis").innerHTML = kpisFunil(doPeriodo, STATE.etapasVenda, [
    { tag: "Oportunidades ativas", num: String(ativas.length), sub: "sem contar as perdidas" },
    { tag: "Valor em negociação", num: fmtMoeda(valorTotal), sub: "soma das ativas" }
  ]);
}
wireToggleFunil("vendas", renderKanbanVendas);

async function moverOportunidade(id, novaEtapa) {
  const op = STATE.oportunidades.find((o) => o.id === id);
  if (!op || op.etapa === novaEtapa) return;
  const etapaCfg = STATE.etapasVenda.find((e) => e.id === novaEtapa);

  if (etapaCfg && etapaCfg.perda) {
    pendingPerda = { colecao: "oportunidades", id };
    document.getElementById("mp-motivo").value = "";
    abrirModal("modal-perda");
    renderKanbanVendas(); // ver comentário equivalente em moverAgendamento
    return;
  }

  if (etapaCfg && etapaCfg.fechamento) {
    pendingContratoOportunidadeId = id;
    pendingContratoEtapaFechamentoId = novaEtapa;
    comboContrato.selecionar({ id: op.clienteId || null, nome: op.clienteNome, telefone: op.telefone || "" });
    // Preenche primeiro pelo cadastro do cliente, depois sobrepõe com o
    // que já estava na oportunidade (mais recente/específico) — sem essa
    // ordem, o telefone/e-mail que vieram do agendamento seriam apagados
    // se o cadastro do cliente ainda estivesse em branco.
    preencherCamposFaltantesContrato(op.clienteId);
    document.getElementById("mct-telefone").value = op.telefone || document.getElementById("mct-telefone").value;
    document.getElementById("mct-email").value = op.email || document.getElementById("mct-email").value;
    document.getElementById("mct-valor").value = op.valorProposto ? String(op.valorProposto).replace(".", ",") : "";
    document.getElementById("mct-forma").value = "avista";
    document.getElementById("mct-tipo-contrato").value = "padrao";
    limparCamposScale();
    aplicarTipoContrato();
    document.getElementById("mct-data-contrato").value = hojeStr();
    document.getElementById("mct-primeiraparcela").value = hojeStr();
    document.getElementById("mct-linha-parcelamento").style.display = "none";
    atualizarPreviewParcelas();
    abrirModal("modal-contrato");
    renderKanbanVendas();
    return;
  }

  try {
    const { etapasPassadas, transicoes } = await proximaTransicao("oportunidades", op, novaEtapa);
    await updateDoc(doc(db, "oportunidades", id), {
      etapa: novaEtapa, dataEntrouEtapa: serverTimestamp(), updatedAt: serverTimestamp(), etapasPassadas, transicoes
    });
    pedirProximoContato("oportunidades", id, novaEtapa);
  } catch (err) { mostrarErro("Não foi possível mover: " + err.message); renderKanbanVendas(); }
}

async function excluirOportunidade(id) {
  if (!(await confirmarAcao("Excluir esta oportunidade?"))) return;
  try { await excluirComHistorico("oportunidades", id); } catch (err) { mostrarErro(err.message); }
}

// Compartilhado entre Agendamento e Vendas — qualquer etapa marcada como
// "perda" (Perdido, em ambos os funis) passa por aqui antes de mover de
// verdade, pra registrar o motivo.
document.getElementById("btn-confirmar-perda").addEventListener("click", async () => {
  if (!pendingPerda) return;
  const { colecao, id } = pendingPerda;
  const motivo = document.getElementById("mp-motivo").value.trim();
  const cardAtual = (colecao === "agendamentos" ? STATE.agendamentos : STATE.oportunidades).find((x) => x.id === id);
  const novaEtapa = colecao === "agendamentos"
    ? STATE.etapasAgendamento.find((e) => e.perda)
    : STATE.etapasVenda.find((e) => e.perda);
  if (!novaEtapa || !cardAtual) { mostrarErro("Etapa de perda não encontrada."); return; }
  try {
    const { etapasPassadas, transicoes } = await proximaTransicao(colecao, cardAtual, novaEtapa.id, motivo ? { motivo } : null);
    const patch = { etapa: novaEtapa.id, motivoPerda: motivo, dataEntrouEtapa: serverTimestamp(), updatedAt: serverTimestamp(), etapasPassadas, transicoes };
    if (colecao === "oportunidades") patch.perdida = true;
    await updateDoc(doc(db, colecao, id), patch);
    fecharModal("modal-perda");
    pendingPerda = null;
  } catch (err) { mostrarErro(err.message); }
});

// Mesma lógica da versão de Agendamento (ver atualizarContatoAgendamento)
// — contato do cliente é só leitura aqui, edição sempre pela ficha dele.
function atualizarContatoOportunidade(cliente) {
  const el = document.getElementById("mo-contato-cliente");
  const btn = document.getElementById("mo-btn-editar-cliente");
  if (!cliente) { el.textContent = "Selecione um cliente."; btn.disabled = true; return; }
  btn.disabled = false;
  el.textContent = `Tel: ${cliente.telefone || "não cadastrado"} · E-mail: ${cliente.email || "não cadastrado"} · Produto: ${PRODUTOS[produtoDe(cliente)]}`;
}
document.getElementById("btn-nova-oportunidade").addEventListener("click", () => {
  pendingOportunidadeEditId = null;
  document.getElementById("modal-oportunidade-titulo").textContent = "Nova oportunidade";
  comboOportunidade.reset();
  atualizarContatoOportunidade(null);
  document.getElementById("mo-valor").value = "";
  document.getElementById("mo-data").value = "";
  document.getElementById("mo-hora").value = "";
  document.getElementById("mo-obs").value = "";
  pickerNivelOportunidade.set(null);
  abrirModal("modal-oportunidade");
});
document.getElementById("mo-btn-editar-cliente").addEventListener("click", () => {
  const cliente = comboOportunidade.clienteSelecionado;
  if (!cliente || !cliente.id) { mostrarErro("Selecione (ou crie) um cliente antes de editar o contato."); return; }
  abrirClienteEmbutido((clienteAtualizado) => {
    if (!clienteAtualizado) return;
    comboOportunidade.selecionar(clienteAtualizado);
    atualizarContatoOportunidade(clienteAtualizado);
  }, { clienteId: cliente.id });
});
function editarOportunidade(id) {
  const o = STATE.oportunidades.find((x) => x.id === id);
  if (!o) return;
  pendingOportunidadeEditId = id;
  document.getElementById("modal-oportunidade-titulo").textContent = `Editar oportunidade — ${o.clienteNome}`;
  const clienteDaOp = STATE.clientes.find((c) => c.id === o.clienteId)
    || { id: o.clienteId || null, nome: o.clienteNome, telefone: o.telefone || "", email: o.email || "" };
  comboOportunidade.selecionar(clienteDaOp);
  atualizarContatoOportunidade(clienteDaOp);
  document.getElementById("mo-valor").value = o.valorProposto ? String(o.valorProposto).replace(".", ",") : "";
  document.getElementById("mo-data").value = o.data || "";
  document.getElementById("mo-hora").value = o.hora || "";
  document.getElementById("mo-obs").value = o.observacoes || "";
  pickerNivelOportunidade.set(o.nivelInteresse || null);
  abrirModal("modal-oportunidade");
}
document.getElementById("btn-salvar-oportunidade").addEventListener("click", async () => {
  const cliente = comboOportunidade.clienteSelecionado;
  if (!cliente) { mostrarErro("Selecione um cliente da lista, ou clique em \"+ Criar cliente\" pra cadastrar um novo."); return; }

  if (pendingOportunidadeEditId) {
    const original = STATE.oportunidades.find((o) => o.id === pendingOportunidadeEditId);
    const data = document.getElementById("mo-data").value || "", hora = document.getElementById("mo-hora").value || "";
    try {
      await updateDoc(doc(db, "oportunidades", pendingOportunidadeEditId), {
        clienteId: cliente.id, clienteNome: cliente.nome,
        telefone: cliente.telefone || "",
        email: cliente.email || "",
        nivelInteresse: pickerNivelOportunidade.valor,
        valorProposto: parseMoeda(document.getElementById("mo-valor").value),
        data, hora,
        observacoes: document.getElementById("mo-obs").value.trim(),
        updatedAt: serverTimestamp()
      });
      if (original && original.agendamentoId && (data !== (original.data || "") || hora !== (original.hora || ""))) {
        remarcarNaAgenda(original.agendamentoId, { clienteNome: cliente.nome, email: cliente.email || "", observacoes: document.getElementById("mo-obs").value.trim(), data, hora });
      }
      fecharModal("modal-oportunidade");
      pendingOportunidadeEditId = null;
      mostrarToast("Oportunidade atualizada.");
    } catch (err) { mostrarErro(err.message); }
    return;
  }

  const primeiraEtapa = [...STATE.etapasVenda].sort((a, b) => a.ordem - b.ordem)[0];
  if (!primeiraEtapa) { mostrarErro("Cadastre ao menos uma etapa do Funil de Vendas em Configurações."); return; }
  try {
    await addDoc(collection(db, "oportunidades"), {
      clienteId: cliente.id, clienteNome: cliente.nome,
      telefone: cliente.telefone || "",
      email: cliente.email || "",
      nivelInteresse: pickerNivelOportunidade.valor,
      agendamentoId: null, etapa: primeiraEtapa.id,
      valorProposto: parseMoeda(document.getElementById("mo-valor").value),
      data: document.getElementById("mo-data").value || "",
      hora: document.getElementById("mo-hora").value || "",
      observacoes: document.getElementById("mo-obs").value.trim(),
      perdida: false, motivoPerda: "", fechada: false,
      dataEntrouEtapa: serverTimestamp(), createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
      etapasPassadas: [primeiraEtapa.id], transicoes: [{ etapa: primeiraEtapa.id, em: Timestamp.now() }]
    });
    fecharModal("modal-oportunidade");
    mostrarToast("Oportunidade criada.");
  } catch (err) { mostrarErro(err.message); }
});

function abrirDetalheOportunidade(id) {
  const o = STATE.oportunidades.find((x) => x.id === id);
  if (!o) return;
  const meuTicket = ++detalheTicket;
  const render = (atividades) => {
    if (meuTicket !== detalheTicket) return;
    abrirDetalhe({
    titulo: o.clienteNome,
    etapaSelect: {
      atual: o.etapa, opcoes: colunasVendas(),
      onMudar: (novaEtapa) => { fecharModal("modal-detalhe"); onMoveCard("vendas", id, novaEtapa); }
    },
    campos: [
      ["Telefone", esc(o.telefone || "—")],
      ["E-mail", esc(o.email || "—")],
      grupoQualificacao(o),
      ["Data do agendamento", esc(fmtData(o.data))],
      ["Hora do agendamento", esc(o.hora || "—")],
      ["Valor proposto", esc(fmtMoeda(o.valorProposto))],
      ["Observações", esc(o.observacoes || "—")],
      ["Pasta no Google Drive", botaoPastaDrive(o.pastaDriveUrl || STATE.agendamentos.find((x) => x.id === o.agendamentoId)?.pastaDriveUrl, o.agendamentoId)],
      ["Fechada?", o.fechada ? "Sim" : "Não"],
      ...(o.motivoPerda ? [["Motivo da perda", esc(o.motivoPerda)]] : [])
    ],
    onEditar: () => editarOportunidade(id),
    onExcluir: () => excluirOportunidade(id),
    cliente: o.clienteId ? { nome: o.clienteNome, onClick: () => abrirDetalheCliente(o.clienteId, () => abrirDetalheOportunidade(id)) } : null,
    contato: secaoContato("oportunidades", id),
    atividades: { itens: atividades, onNova: () => abrirModalAtividade("oportunidades", id, () => abrirDetalheOportunidade(id)) }
    });
  };
  render(null);
  buscarAtividades("oportunidades", id).then(render);
}

/* ══════════════ GERADOR DE CONTRATO ══════════════ */

function apenasDigitos(s) {
  return String(s || "").replace(/\D/g, "");
}

// Número por extenso em português — usado nos textos do contrato em PDF,
// que seguem o padrão jurídico de escrever valores entre parênteses (ex:
// "R$ 4.000,00 (quatro mil reais)"). Cobre de 0 a 999.999.999, o
// suficiente pra qualquer valor de contrato realista.
const EXTENSO_UNIDADES = ["", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove"];
const EXTENSO_DEZ_A_DEZENOVE = ["dez", "onze", "doze", "treze", "catorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove"];
const EXTENSO_DEZENAS = ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
const EXTENSO_CENTENAS = ["", "cento", "duzentos", "trezentos", "quatrocentos", "quinhentos", "seiscentos", "setecentos", "oitocentos", "novecentos"];
const MESES_NOME_EXTENSO = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

function extensoAte999(n) {
  if (n === 0) return "";
  if (n === 100) return "cem";
  const partes = [];
  const centena = Math.floor(n / 100);
  const resto = n % 100;
  if (centena) partes.push(EXTENSO_CENTENAS[centena]);
  if (resto) {
    if (resto < 10) partes.push(EXTENSO_UNIDADES[resto]);
    else if (resto < 20) partes.push(EXTENSO_DEZ_A_DEZENOVE[resto - 10]);
    else {
      const dezena = Math.floor(resto / 10), unidade = resto % 10;
      partes.push(EXTENSO_DEZENAS[dezena] + (unidade ? " e " + EXTENSO_UNIDADES[unidade] : ""));
    }
  }
  return partes.join(" e ");
}
function numeroInteiroExtenso(n) {
  if (n === 0) return "zero";
  const milhoes = Math.floor(n / 1000000);
  const milhares = Math.floor((n % 1000000) / 1000);
  const centenas = n % 1000;
  const partes = [];
  if (milhoes) partes.push(extensoAte999(milhoes) + (milhoes === 1 ? " milhão" : " milhões"));
  if (milhares) partes.push(milhares === 1 ? "mil" : extensoAte999(milhares) + " mil");
  if (centenas) partes.push(extensoAte999(centenas));
  // O "e" antes do último grupo só entra quando ele é centena redonda ou
  // menor que 100 ("dois mil e quinhentos", "mil e vinte"); nos outros
  // casos é vírgula ("quatro mil, novecentos e noventa e sete").
  const ultimo = centenas || milhares;
  const juntaComE = ultimo < 100 || ultimo % 100 === 0;
  return partes.length > 1
    ? partes.slice(0, -1).join(", ") + (juntaComE ? " e " : ", ") + partes[partes.length - 1]
    : partes[0];
}
function valorExtenso(valor) {
  const inteiro = Math.floor(Math.abs(valor) + 1e-9);
  const centavos = Math.round((Math.abs(valor) - inteiro) * 100);
  // "um milhão DE reais" — o "de" só entra quando "milhão/milhões" fica
  // colado direto na moeda (nenhum "mil"/centena no meio, ex: 1.200.000
  // não leva "de": "um milhão e duzentos mil reais").
  const precisaDe = inteiro >= 1000000 && inteiro % 1000000 === 0;
  let texto = `${numeroInteiroExtenso(inteiro)}${precisaDe ? " de " : " "}${inteiro === 1 ? "real" : "reais"}`;
  if (centavos > 0) texto += ` e ${numeroInteiroExtenso(centavos)} ${centavos === 1 ? "centavo" : "centavos"}`;
  return texto;
}
function dataExtenso(dataStr) {
  const [y, m, d] = (dataStr || hojeStr()).split("-").map(Number);
  return `${d} de ${MESES_NOME_EXTENSO[m - 1]} de ${y}`;
}

// Monta o parágrafo de qualificação do CONTRATANTE (cliente) pro contrato
// — varia conforme o CPF/CNPJ tem 11 ou mais de 11 dígitos (mesmo
// critério de aplicarMascaraCpfCnpj). Pessoa jurídica inclui o
// representante legal (se cadastrado); pessoa física é qualificada
// diretamente, sem representante. Já devolve HTML escapado — é inserido
// direto no corpo do PDF (ver montarHtmlContrato), não é mais texto puro
// de um Google Docs.
function construirQualificacaoContratante(cliente) {
  const digitos = apenasDigitos(cliente.cpfCnpj);
  const endereco = esc(cliente.endereco || "endereço não informado");
  if (digitos.length > 11) {
    let texto = `pessoa jurídica de direito privado, inscrita no CNPJ sob o nº ${esc(cliente.cpfCnpj || "—")}, com sede em ${endereco}`;
    if (cliente.representanteNome) {
      texto += `, neste ato representada por ${esc(cliente.representanteNome)}`;
      if (cliente.representanteCpf) texto += `, portador(a) do CPF nº ${esc(cliente.representanteCpf)}`;
    }
    return texto;
  }
  return `pessoa física, portador(a) do CPF nº ${esc(cliente.cpfCnpj || "—")}, residente e domiciliado(a) em ${endereco}`;
}

// A vigência é escolhida no formulário (padrão 6 meses) e não depende da
// forma de pagamento: um contrato de 12 meses pode ter só 3 parcelas.
// Contrato antigo, sem o campo, continua com 6 meses (pedido de 2026-12-07).
const VIGENCIA_PADRAO_MESES = 6;
function prazoContratoTexto(meses) {
  const n = parseInt(meses, 10) || VIGENCIA_PADRAO_MESES;
  return n === 1 ? "1 (um) mês" : `${n} (${numeroInteiroExtenso(n)}) meses`;
}

// Lista (HTML) de cada parcela do contrato — funciona pras 3 formas de
// pagamento: à vista (1 item), entrada + parcelas (rotula a numero=0 como
// "Entrada") e personalizada (cada item já vem com o valor/vencimento
// digitado à mão).
function construirTabelaParcelasHtml(parcelas, forma) {
  return `<ul>${(parcelas || []).map((p) => {
    const rotulo = forma === "avista" ? "Pagamento único" : p.numero === 0 ? "Entrada" : `Parcela ${p.numero}`;
    return `<li>${esc(rotulo)}: ${esc(fmtMoeda(p.valor))} (${esc(valorExtenso(p.valor))}), com vencimento em ${esc(fmtData(p.vencimento))}.</li>`;
  }).join("")}</ul>`;
}

// Monta o contrato inteiro já em HTML, com CSS embutido — pronto pra virar
// PDF direto no Code.gs (Utilities.newBlob(html,...).getAs(
// "application/pdf")), sem passar por nenhum Google Docs modelo. Mesmo
// padrão usado no SolarGreen-ERP (composeMonitoramento/composeManutencao
// + actionEnviarContratoParaAssinatura): o layout inteiro vem só deste
// HTML, sob controle total daqui — elimina de vez a "capa"/formatação
// escondida que um Google Docs editado à mão podia carregar, porque não
// existe mais Google Docs nenhum no meio do caminho.
// "Padrão" (Assessoria Empresarial) é o único tipo até 2026-08-31 — o
// contrato assinado da SOLAR ROOF LTDA (fora do sistema, comparado a
// pedido do Felipe) usou uma consultoria com comissão variável sobre
// faturamento, típica de energia solar. "consultoria_comissao" replica
// esse formato, mas com a numeração de cláusulas corrigida (o PDF de
// referência pulava 3.7 e 7.2/7.3 — sinal de edição manual sem
// renumerar; aqui fica sequencial) e os parâmetros (%, piso, kWp)
// configuráveis no formulário em vez de fixos no texto.
const TIPOS_CONTRATO = {
  padrao: "Padrão — Assessoria Empresarial",
  consultoria_comissao: "Consultoria com comissão variável",
  jm_scale: "Jornada do Milhão JM-Scale"
};
function montarHtmlContrato(cliente, contrato, parcelas, logoFastStart) {
  if (produtoDe(contrato) === "fast_start") return montarHtmlContratoFastStart(cliente, contrato, parcelas, logoFastStart);
  if (contrato.tipoContrato === "jm_scale") return montarHtmlContratoScale(cliente, contrato, parcelas, logoFastStart);
  const ehComissao = contrato.tipoContrato === "consultoria_comissao";
  const dataContrato = contrato.dataContrato || hojeStr();
  const nomeCliente = esc(cliente.nome);
  const valorTotalTexto = esc(fmtMoeda(contrato.valorTotal));
  const valorTotalExtenso = esc(valorExtenso(contrato.valorTotal));
  const formaPagamentoTexto = esc(descricaoFormaPagamento(contrato.formaPagamento, contrato.valorEntrada, contrato.numParcelas));
  const qualificacao = construirQualificacaoContratante(cliente);
  const tabelaParcelas = construirTabelaParcelasHtml(parcelas, contrato.formaPagamento);
  const dataExtensoTexto = esc(dataExtenso(dataContrato));
  const digitos = apenasDigitos(cliente.cpfCnpj);
  const linhaRepresentante = digitos.length > 11 && cliente.representanteNome
    ? `<br>Nome: ${esc(cliente.representanteNome)}`
    : "";
  const contatoCliente = [cliente.telefone && `telefone ${esc(cliente.telefone)}`, cliente.email && `e-mail ${esc(cliente.email)}`].filter(Boolean).join(", ");
  const linhaContatoCliente = ehComissao && contatoCliente ? `, ${contatoCliente}` : "";
  const linhaContatoContratado = ehComissao ? ", e-mail expansao.viegas@gmail.com, telefone (91) 98145-9254" : "";

  const tituloContrato = ehComissao ? "Contrato de Prestação de Serviços de Consultoria" : "Contrato de Prestação de Serviços de Assessoria Empresarial";
  const subtituloPrograma = ehComissao ? `<p style="text-align:center;margin-top:-14px;margin-bottom:18px;">Programa: Jornada do Milhão</p>` : "";
  const introContrato = ehComissao
    ? "Prestação de Serviços Educacionais e de Consultoria"
    : "Prestação de Serviços de Assessoria Empresarial para Potencialização Comercial";

  const objetoDoContrato = ehComissao ? `
<p>1.1 O presente contrato tem por objeto a prestação de serviços educacionais e de consultoria referentes ao programa "Jornada do Milhão", voltado a empresários do setor de energia solar fotovoltaica, com o objetivo de estruturar, escalar e profissionalizar as operações comerciais do CONTRATANTE.</p>
<p>1.2 Os serviços contemplam os seguintes módulos e entregáveis, sendo a execução de inteira responsabilidade do CONTRATANTE:</p>
<h2>Módulo 1 — Fundamentos e Diagnóstico</h2>
<ul>
<li>Sessão de kickoff individual (até 2h) para diagnóstico completo do negócio;</li>
<li>Análise e definição, junto à gestão comercial, do perfil de cliente ideal e dos critérios de qualificação de leads;</li>
<li>Avaliação do modelo comercial vigente e mapeamento de gargalos;</li>
<li>Definição de remuneração, precificação e posicionamento de mercado;</li>
<li>Plano de ação prático personalizado para execução imediata.</li>
</ul>
<h2>Módulo 2 — Estruturação Comercial</h2>
<ul>
<li>Criação e validação de scripts de vendas (diagnóstico, proposta e fechamento);</li>
<li>Estruturação do funil comercial com cadência de prospecção e follow-up.</li>
</ul>
<h2>Módulo 3 — Gestão e Liderança do Time Comercial</h2>
<ul>
<li>Mentoria ao gestor/diretor comercial em práticas de liderança e gestão de resultados;</li>
<li>Construção do planejamento comercial anual com metas e indicadores.</li>
</ul>
<h2>Módulo 4 — Gestão Financeira da Precificação</h2>
<ul>
<li>Análise de compra de equipamentos e formação de preço de kits solares;</li>
<li>Precificação de projetos residenciais.</li>
</ul>
<p>1.3 Os serviços serão prestados de maneira autônoma e independente, sem vínculo empregatício entre as partes, sendo o CONTRATANTE responsável pela execução e implementação das estratégias, bem como pelo cumprimento dos prazos e das metas estabelecidas.</p>
` : `
<p>1.1 O presente contrato tem por objeto a prestação de serviços de assessoria empresarial, com foco comercial e restruturação, no apoio direto ao diretor comercial da empresa para aprimorar estratégias comerciais e alcançar os objetivos estratégicos estabelecidos.</p>
<p>1.2 As atividades a serem desenvolvidas pelo CONTRATADO incluem:</p>
<h2>1.2.1. Análise e Otimização Comercial</h2>
<ul>
<li>Avaliação dos canais de venda e das estratégias comerciais utilizadas;</li>
<li>Diagnóstico da performance da equipe comercial e validação de indicadores de desempenho;</li>
<li>Criação e implementação de dispositivos de análise e verificação de performance;</li>
<li>Implantação de novos canais de aquisição de clientes.</li>
</ul>
<h2>1.2.2. Mentoria e Aconselhamento Estratégico</h2>
<ul>
<li>Mentoria ao diretor/gerente comercial e à equipe em práticas comerciais eficazes;</li>
<li>Construção do planejamento com acompanhamento de indicadores;</li>
<li>Análise de compra de equipamentos, precificação de kits e remuneração de time comercial;</li>
<li>Desenvolvimento de ações estratégicas para aumento de vendas e melhoria de resultados.</li>
</ul>
<p>1.3 Os serviços serão prestados de maneira autônoma e independente, sem vínculo empregatício entre as partes, sendo o CONTRATANTE responsável pela execução e implementação das estratégias, bem como pelo cumprimento dos prazos e das metas estabelecidas.</p>
`;

  // Cláusulas de remuneração variável — só existem no tipo "comissão".
  // Numeradas em sequência depois das 4 já existentes (3.1 a 3.4), pra
  // nunca deixar buraco de numeração como o contrato de referência tinha.
  const comissaoPctTexto = esc(String(contrato.comissaoPct ?? 4).replace(".", ","));
  const comissaoPisoTexto = esc(fmtMoeda(contrato.comissaoPiso ?? 400000));
  const comissaoKwpTexto = esc(String(contrato.comissaoKwp ?? 60).replace(".", ","));
  const comissaoPctExtenso = esc(numeroInteiroExtenso(Math.round(contrato.comissaoPct ?? 4)));
  // Piso 0 = comissão sobre todo o faturamento novo (pedido de 2026-12-07).
  const clausulaPercentual = contrato.comissaoPiso === 0
    ? `<p>3.5 Será devida, ainda, remuneração variável correspondente a ${comissaoPctTexto}% (${comissaoPctExtenso} por cento) incidente sobre o faturamento novo mensal da CONTRATANTE.</p>`
    : `<p>3.5 Será devida, ainda, remuneração variável correspondente a ${comissaoPctTexto}% (${comissaoPctExtenso} por cento) incidente sobre o faturamento novo da CONTRATANTE que exceder o montante de ${comissaoPisoTexto} (${esc(valorExtenso(contrato.comissaoPiso ?? 400000))}) por mês, calculada exclusivamente sobre a parcela do faturamento mensal que ultrapassar esse limite.</p>`;
  const clausulaComissaoExtra = ehComissao ? `
${clausulaPercentual}
<p>3.6 Para os fins desta cláusula, entende-se por "faturamento novo" o faturamento decorrente de vendas e projetos originados, direta ou indiretamente, das estratégias, processos e ações comerciais implementadas no âmbito da consultoria objeto deste contrato.</p>
${contrato.comissaoKwp === 0
  // kWp 0 = sem limite de potência: sobra só a exclusão do CEO (2026-12-07).
  ? `<p>3.7 Ficam excluídos da base de cálculo da remuneração variável os projetos fechados/vendidos diretamente pelo próprio CONTRATANTE, na qualidade de CEO/sócio-administrador da empresa, sem participação da equipe comercial estruturada no âmbito da consultoria.</p>`
  : `<p>3.7 Ficam excluídos da base de cálculo da remuneração variável: a) os projetos com potência instalada superior a ${comissaoKwpTexto} kWp (${esc(numeroInteiroExtenso(Math.round(contrato.comissaoKwp ?? 60)))} quilowatts-pico); e b) os projetos fechados/vendidos diretamente pelo próprio CONTRATANTE, na qualidade de CEO/sócio-administrador da empresa, sem participação da equipe comercial estruturada no âmbito da consultoria.</p>`}
<p>3.8 Somente integrarão a base de cálculo da remuneração variável as vendas efetivamente concretizadas e cujos respectivos valores já tenham sido efetivamente recebidos pela CONTRATANTE dentro do mês de apuração.</p>
<p>3.9 O pagamento da remuneração fixa mensal (item 3.1) será realizado todo dia 20 (vinte) de cada mês. O pagamento da remuneração variável (item 3.5) será realizado todo dia 10 (dez) do mês subsequente ao mês de apuração/referência, mediante prévio fechamento e conferência dos valores apurados entre as partes.</p>
<p>3.10 Uma vez apurada e paga, a remuneração variável não estará sujeita a qualquer tipo de estorno, dedução, glosa ou compensação em razão de erro operacional, atraso operacional, falha de sistema ou de processo interno, sendo de responsabilidade exclusiva da CONTRATANTE conferir e validar os valores apurados previamente ao respectivo pagamento.</p>
<p>3.11 O atraso no pagamento de quaisquer dos valores previstos nesta cláusula sujeitará a CONTRATANTE à incidência de multa de 2% (dois por cento) sobre o valor em atraso, juros de mora de 1% (um por cento) ao mês, calculados pro rata die, e atualização monetária pelo IPCA (ou índice que vier a substituí-lo), sem prejuízo da exigibilidade integral da obrigação principal.</p>
` : "";

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Contrato - ${nomeCliente}</title>
<style>
body{font-family:"Times New Roman",Times,serif;font-size:12.5px;line-height:1.6;color:#111;max-width:760px;margin:0 auto;padding:24px 8px 48px;}
h1{font-size:15px;text-align:center;font-weight:700;margin-bottom:22px;text-transform:uppercase;}
h2{font-size:12.5px;font-weight:700;margin-top:16px;margin-bottom:6px;}
p{margin:0 0 8px;text-align:justify;}
ul{margin:0 0 8px;padding-left:22px;}
li{margin-bottom:3px;text-align:justify;}
.assinaturas{margin-top:56px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:32px;}
.assinatura{width:280px;}
.assinatura-linha{border-top:1px solid #333;margin-top:48px;padding-top:6px;font-size:11px;text-align:center;}
@media print{@page{margin:1.5cm 2cm 2cm;}}
</style></head><body>
<h1>${tituloContrato}</h1>
${subtituloPrograma}

<p><strong>CONTRATANTE:</strong></p>
<p>${nomeCliente}, ${qualificacao}${linhaContatoCliente}.</p>

<p><strong>CONTRATADO:</strong></p>
<p>BENEDITO JOÃO VIEGAS DE MATOS, pessoa física, brasileiro, casado, CPF nº 925.437.152/15, escritório comercial localizado na Rua Municipalidade, Edifício Mirai Offices, sala 216, bairro Umarizal, Belém/PA${linhaContatoContratado}.</p>

<p>As partes acima qualificadas têm entre si justo e contratado o presente instrumento de ${introContrato}, que se regerá pelas cláusulas e condições a seguir:</p>

<h2>1. OBJETO</h2>
${objetoDoContrato}

<h2>2. PRAZO DE VIGÊNCIA</h2>
<p>2.1 O presente contrato terá vigência de ${esc(prazoContratoTexto(contrato.vigenciaMeses))}, contados a partir da data de sua assinatura.</p>
<p>2.2 O contrato poderá ser prorrogado por igual período, mediante acordo entre as partes, formalizado por aditivo contratual.</p>

<h2>3. REMUNERAÇÃO E CONDIÇÕES DE PAGAMENTO</h2>
<p>3.1 Pela prestação dos serviços, a CONTRATANTE pagará ao CONTRATADO o valor total de ${valorTotalTexto} (${valorTotalExtenso}), na forma de ${formaPagamentoTexto}, conforme o detalhamento abaixo:</p>
${tabelaParcelas}
<p>3.2 O CONTRATADO emitirá a nota fiscal correspondente a cada parcela preferencialmente até o dia 15 de cada mês, e o pagamento pela CONTRATANTE deverá ser realizado nas datas de vencimento indicadas acima, via depósito bancário na conta indicada pelo CONTRATADO.</p>
<p>3.3 A prestação do serviço será de forma remota, através de reuniões semanais de preferência com horários fixos estabelecidos entre as partes, tanto para financeiro quanto comercial, e uma reunião de resultado mensal.</p>
<p>3.4 As despesas de deslocamento, hospedagem e alimentação eventualmente necessárias para a prestação dos serviços deverão ser previamente autorizadas pela CONTRATANTE e serão reembolsadas mediante apresentação de comprovantes.</p>
${clausulaComissaoExtra}

<h2>4. OBRIGAÇÕES DAS PARTES</h2>
<h2>4.1. Obrigações do CONTRATADO</h2>
<p>4.1.1 Prestar os serviços contratados com alto grau de excelência técnica, adotando as melhores práticas de mercado em consultoria comercial, observando as diretrizes estratégicas estabelecidas pela CONTRATANTE e mantendo compromisso com a maximização de resultados.</p>
<p>4.1.2 Atuar de forma proativa na identificação de oportunidades de melhoria e inovação nos processos comerciais da CONTRATANTE, sugerindo ações estratégicas baseadas em análise de dados e tendências de mercado.</p>
<p>4.1.3 Manter total confidencialidade sobre quaisquer informações estratégicas, operacionais e comerciais da CONTRATANTE, protegendo o sigilo dos dados a que tiver acesso, inclusive após o término do contrato, salvo mediante autorização expressa.</p>
<p>4.1.4 Apresentar, conforme o requerido, relatórios analíticos e gerenciais periódicos sobre as atividades desenvolvidas, contemplando métricas de desempenho, impactos estratégicos e recomendações para aprimoramento contínuo das operações comerciais da CONTRATANTE.</p>
<p>4.1.5 Disponibilizar suporte consultivo ao diretor comercial e demais profissionais envolvidos, sempre que necessário, garantindo alinhamento contínuo entre as diretrizes estratégicas e a execução prática.</p>
<p>4.1.6 Garantir que os serviços sejam prestados com independência técnica, sem qualquer subordinação hierárquica à CONTRATANTE, resguardando o caráter consultivo e estratégico da prestação de serviços.</p>
<p>4.1.7 Assegurar conformidade com todas as normas regulatórias aplicáveis e com os princípios éticos e de governança corporativa vigentes no mercado, garantindo que suas ações estejam alinhadas às boas práticas empresariais.</p>
<h2>4.2. Obrigações da CONTRATANTE</h2>
<p>4.2.1 Disponibilizar todas as informações, documentos e acessos necessários para que o CONTRATADO possa desenvolver suas atividades de forma eficaz e estratégica, garantindo fluidez na execução dos serviços.</p>
<p>4.2.2 Efetuar os pagamentos devidos nos prazos estabelecidos, conforme as condições acordadas, assegurando a previsibilidade e estabilidade financeira da relação contratual.</p>
<p>4.2.3 Garantir um ambiente colaborativo, permitindo que o CONTRATADO tenha a autonomia necessária para sugerir e implementar melhorias estratégicas no âmbito da consultoria prestada.</p>
<p>4.2.4 Envolver os gestores e profissionais-chave da área comercial nas ações estratégicas e recomendações apresentadas pelo CONTRATADO, assegurando que a consultoria tenha impacto efetivo na performance comercial da empresa.</p>
<p>4.2.5 Manter diálogo contínuo com o CONTRATADO, fornecendo feedbacks e sinalizações estratégicas que possam contribuir para o aperfeiçoamento dos serviços prestados.</p>
<p>4.2.6 Adotar as medidas cabíveis para a implementação das recomendações apresentadas pelo CONTRATADO, desde que compatíveis com os objetivos estratégicos da empresa, garantindo coerência e alinhamento entre a consultoria e a prática empresarial.</p>

<h2>5. CONFIDENCIALIDADE</h2>
<p>5.1 O CONTRATADO reconhece que, no curso da prestação dos serviços objeto deste contrato, poderá ter acesso a informações estratégicas, comerciais, operacionais, financeiras, técnicas e de qualquer outra natureza relacionadas à CONTRATANTE, suas atividades, clientes, fornecedores, parceiros e demais partes interessadas, sejam elas verbais, escritas, eletrônicas ou de qualquer outro meio tangível ou intangível ("Informações Confidenciais").</p>
<p>5.2 O CONTRATADO se compromete a manter absoluto sigilo e confidencialidade sobre todas as Informações Confidenciais obtidas em razão deste contrato, comprometendo-se a:</p>
<ul>
<li>a) Não divulgar, reproduzir, compartilhar ou permitir o acesso de terceiros às Informações Confidenciais, salvo mediante autorização prévia e expressa da CONTRATANTE;</li>
<li>b) Não utilizar as Informações Confidenciais para qualquer fim que não seja estritamente necessário para a execução dos serviços previstos neste contrato;</li>
<li>c) Adotar todas as medidas razoáveis e necessárias para resguardar a integridade e a segurança das Informações Confidenciais, incluindo medidas técnicas, administrativas e jurídicas compatíveis com as melhores práticas de mercado;</li>
<li>d) Garantir que seus funcionários, colaboradores, sócios, consultores, subcontratados ou quaisquer terceiros que, porventura, tenham acesso às Informações Confidenciais, assumam o mesmo compromisso de sigilo e confidencialidade, sendo o CONTRATADO integralmente responsável por eventuais violações cometidas por esses agentes.</li>
</ul>
<p>5.3 As obrigações de confidencialidade previstas nesta cláusula não se aplicarão às informações que:</p>
<ul>
<li>a) Já eram de conhecimento público no momento da divulgação ou se tornarem publicamente disponíveis sem violação deste contrato;</li>
<li>b) Forem comprovadamente desenvolvidas de forma independente pelo CONTRATADO, sem acesso às Informações Confidenciais da CONTRATANTE;</li>
<li>c) Forem legalmente exigidas por determinação judicial, administrativa ou regulatória, hipótese em que o CONTRATADO deverá notificar a CONTRATANTE previamente e cooperar para minimizar a divulgação das informações na extensão permitida pela legislação aplicável.</li>
</ul>
<p>5.4 O dever de confidencialidade permanecerá vigente durante toda a vigência do contrato e pelo prazo de 5 (cinco) anos após sua rescisão ou término, independentemente do motivo.</p>
<p>5.5 Em caso de violação da presente cláusula, a CONTRATANTE poderá adotar todas as medidas legais cabíveis, incluindo, mas não se limitando, à rescisão imediata do contrato e à indenização por perdas e danos diretos e indiretos sofridos.</p>

<h2>6. RESCISÃO</h2>
<p>6.1 O presente contrato poderá ser rescindido por qualquer das partes, a qualquer tempo, mediante notificação prévia, por escrito, com antecedência mínima de 30 (trinta) dias, sem incidência de penalidades, salvo na hipótese de descumprimento de qualquer obrigação contratual.</p>
<p>6.2 O contrato será rescindido de pleno direito, independentemente de qualquer notificação ou interpelação judicial ou extrajudicial, nas seguintes hipóteses:</p>
<ul>
<li>a) Inadimplemento de qualquer obrigação assumida neste contrato por uma das partes, caso a parte adimplente notifique a parte inadimplente, concedendo prazo razoável para a devida regularização, e esta não cumpra a obrigação no prazo estabelecido;</li>
<li>b) Decretação de falência, recuperação judicial ou extrajudicial de qualquer das partes, que comprometa a capacidade de cumprimento do presente contrato;</li>
<li>c) Ocorrência de caso fortuito ou força maior que inviabilize, de forma definitiva, a continuidade da prestação dos serviços e o cumprimento das obrigações contratuais;</li>
<li>d) Qualquer violação de normas legais ou regulatórias aplicáveis que impactem diretamente a execução deste contrato e inviabilizem sua continuidade.</li>
</ul>
<p>6.3 Na hipótese de rescisão antecipada imotivada por qualquer das partes, as obrigações pendentes de execução até a data efetiva da rescisão deverão ser cumpridas integralmente, salvo disposição expressa em contrário entre as partes.</p>

<h2>7. DISPOSIÇÕES GERAIS</h2>
<p>7.1 O CONTRATADO poderá utilizar profissionais terceirizados para a execução dos serviços, desde que previamente autorizados pela CONTRATANTE, permanecendo integralmente responsável pela qualidade, sigilo e cumprimento das obrigações assumidas neste contrato.</p>
<p>7.2 Para dirimir quaisquer questões oriundas deste contrato que não possam ser resolvidas de forma consensual, fica eleito o Foro da Comarca de Belém/PA, com renúncia expressa a qualquer outro, por mais privilegiado que seja.</p>
<p>7.3 O presente contrato poderá ser formalizado e assinado eletronicamente, utilizando-se plataforma reconhecida no mercado que assegure a autenticidade, integridade e validade jurídica do documento, nos termos da legislação aplicável, incluindo, mas não se limitando, à Medida Provisória nº 2.200-2/2001 e ao Código Civil. As assinaturas eletrônicas das partes terão o mesmo valor legal das assinaturas manuscritas.</p>
<p>7.4 E, por estarem justas e contratadas, as partes firmam o presente contrato, que passa a vigorar a partir da data de sua assinatura.</p>

<p>Belém, ${dataExtensoTexto}</p>

<div class="assinaturas">
<div class="assinatura"><div class="assinatura-linha">CONTRATANTE<br>${nomeCliente}${linhaRepresentante}</div></div>
<div class="assinatura"><div class="assinatura-linha">CONTRATADO<br>BENEDITO JOÃO VIEGAS DE MATOS<br>CPF: 925.437.152-15</div></div>
</div>
</body></html>`;
}

// ═══ Contrato JM-Scale (2026-12-17) ═══
// Texto do "Contrato JM Geração Solar.docx" recebido em 2026-12-17, com
// numeração refeita em sequência, gênero das partes uniformizado (o
// CONTRATADO, a CONTRATANTE) e erros de digitação corrigidos. Layout na
// marca da Jornada (preto #0A0A0A, dourado #FED116, Sora + Manrope), no
// mesmo esquema testado do Fast Start: capa, cabeçalho no <thead> que o
// Chromium do Code.gs repete em toda página e rodapé por margin box.
function fmtNumeroBr(n) {
  return String(Math.round(n * 100) / 100).replace(".", ",");
}
// Linhas da tabela de faixas: "Abaixo de 50%" -> 0%, "De 50% a 69,99%" -> 3%...
function faixasScaleTexto(faixas) {
  const ordenadas = [...faixas].sort((a, b) => a.min - b.min);
  const linhas = [{ faixa: `Abaixo de ${fmtNumeroBr(ordenadas[0].min)}%`, pct: "0%" }];
  ordenadas.forEach((f, i) => {
    const proxima = ordenadas[i + 1];
    linhas.push({
      faixa: proxima
        ? `De ${fmtNumeroBr(f.min)}% a ${(proxima.min - 0.01).toFixed(2).replace(".", ",")}%`
        : `${fmtNumeroBr(f.min)}% ou mais`,
      pct: `${fmtNumeroBr(f.pct)}%`
    });
  });
  return linhas;
}
function percentualComExtenso(n) {
  return Number.isInteger(n) ? `${n}% (${numeroInteiroExtenso(n)} por cento)` : `${fmtNumeroBr(n)}%`;
}
// "abril, junho, agosto, novembro" (ou "... e novembro") -> lista de meses.
function listaMarcosScale(texto) {
  return String(texto || "").split(/,|\s+e\s+/).map((s) => s.trim()).filter(Boolean);
}
function juntarComE(itens) {
  return itens.length > 1 ? `${itens.slice(0, -1).join(", ")} e ${itens[itens.length - 1]}` : (itens[0] || "");
}

function montarHtmlContratoScale(cliente, contrato, parcelas, logos) {
  const nomeCliente = esc(cliente.nome);
  const ehPj = apenasDigitos(cliente.cpfCnpj).length > 11;
  const contato = [cliente.telefone && `telefone ${esc(cliente.telefone)}`, cliente.email && `e-mail ${esc(cliente.email)}`].filter(Boolean).join(", ");
  const qualificacao = construirQualificacaoContratante(cliente) + (contato ? `, ${contato}` : "");
  const faixas = (contrato.scaleFaixas && contrato.scaleFaixas.length ? contrato.scaleFaixas : SCALE_FAIXAS_PADRAO).slice().sort((a, b) => a.min - b.min);
  const linhasFaixas = faixasScaleTexto(faixas);
  const pctMaximo = Math.max(...faixas.map((f) => f.pct));
  const marcos = listaMarcosScale(contrato.scaleMarcos);
  const diasVar = diasVariavel(contrato);
  const vigenciaMeses = parseInt(contrato.vigenciaMeses, 10) || VIGENCIA_PADRAO_MESES;
  const img = (src, classe) => src ? `<img class="${classe}" src="${src}" alt="Jornada do Milhão">` : "";
  const bussola = logos && logos.bussola;
  const lettering = logos && logos.lettering;

  const secao = (num, titulo) => `<div class="secao-esp"><table class="secao"><tr><td class="secao-num">${num}</td><td class="secao-tit">${titulo}</td></tr></table></div>`;
  const p = (num, texto) => `<p><span class="n">${num}</span>  ${texto}</p>`;
  const alineas = (itens) => `<div class="alineas">${itens.map(([l, t]) => `<p><span class="n">${l})</span>  ${t}</p>`).join("")}</div>`;
  const lista = (itens) => `<ul class="marcadores">${itens.map((i) => `<li>${i}</li>`).join("")}</ul>`;
  const modulo = (rotulo, itens) => `<table class="modulo"><tr>
    <td class="modulo-rot"><div class="modulo-sup">MÓDULO</div><div class="modulo-nome">${rotulo}</div></td>
    <td class="modulo-cont">${lista(itens)}</td>
  </tr></table>`;
  const entregavel = (letra, titulo, itens) => `<div class="bloco"><h3><span class="n">${letra})</span> ${titulo}</h3>${lista(itens)}</div>`;
  // Numeração da cláusula 3 por contador: o item dos marcos é opcional e
  // não pode deixar buraco na sequência.
  let c3 = 0;
  const p3 = (texto) => p(`3.${++c3}`, texto);

  const rotuloParcela = (pc) => contrato.formaPagamento === "avista" ? "Pagamento único"
    : pc.numero === 0 ? "Entrada" : `${pc.numero}ª parcela`;
  const tabelaOnboarding = `<table class="tabela parcelas"><thead><tr><th>Pagamento</th><th>Vencimento</th><th class="dir">Valor</th></tr></thead><tbody>
${(parcelas || []).map((pc) => `<tr><td>${esc(rotuloParcela(pc))}</td><td>${esc(fmtData(pc.vencimento))}</td><td class="dir"><strong>${esc(fmtMoeda(pc.valor))}</strong><div class="extenso">${esc(valorExtenso(pc.valor))}</div></td></tr>`).join("")}
</tbody></table>`;
  const tabelaFaixas = `<table class="tabela faixas"><thead><tr><th>Atingimento da meta do mês</th><th class="dir">Remuneração (% sobre o faturamento do mês)</th></tr></thead><tbody>
${linhasFaixas.map((l, i) => `<tr class="${i === linhasFaixas.length - 1 ? "topo" : ""}"><td>${esc(l.faixa)}</td><td class="dir pct">${esc(l.pct)}</td></tr>`).join("")}
</tbody></table>`;
  const qtdParcelas = (parcelas || []).length;
  // Sem valor fixo (total zero): some a cláusula do onboarding e o texto
  // deixa de falar em parcela e vencimento.
  const semOnboarding = !(Number(contrato.valorTotal) > 0) || !qtdParcelas;

  const assinaturaContratante = ehPj
    ? `<div class="ass-nome">${nomeCliente}</div>
       ${cliente.representanteNome ? `<div class="ass-info">Representante: ${esc(cliente.representanteNome)}</div>` : ""}
       ${cliente.representanteCpf ? `<div class="ass-info">CPF: ${esc(cliente.representanteCpf)}</div>` : ""}`
    : `<div class="ass-nome">${nomeCliente}</div>
       <div class="ass-info">CPF: ${esc(cliente.cpfCnpj || "—")}</div>`;

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Contrato JM-Scale - ${nomeCliente}</title>
<link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;600;700&family=Sora:wght@600;700;800&display=swap" rel="stylesheet">
<style>
*{-webkit-print-color-adjust:exact;print-color-adjust:exact;box-sizing:border-box;}
@page{size:A4;margin:0 0 20mm 0;
  @bottom-left{content:"JORNADA DO M1LHÃO  \\2022  JM-SCALE";white-space:pre;font-family:Sora,Arial,sans-serif;font-weight:700;font-size:7pt;letter-spacing:1pt;color:#0A0A0A;margin-left:20mm;margin-top:4mm;padding-top:1.6mm;border-top:0.5mm solid #FED116;vertical-align:top;}
  @bottom-right{content:"Página " counter(page) " de " counter(pages);font-family:Manrope,Arial,sans-serif;font-size:7.5pt;color:#6E6E6E;margin-right:20mm;margin-top:4mm;padding-top:1.6mm;border-top:0.5mm solid #FED116;vertical-align:top;}
}
@page capa{margin:0;@bottom-right{content:none;border:none;}@bottom-left{content:none;border:none;}}
body{margin:0;font-family:Manrope,Arial,sans-serif;font-size:9.5pt;line-height:1.6;color:#1A1A1A;text-rendering:geometricPrecision;font-variant-ligatures:none;font-feature-settings:"calt" 0,"liga" 0;}
/* sem calt/liga: a Manrope troca "(c)" por "©" na alínea (c) da 3.8 */
.capa{page:capa;width:210mm;height:297mm;background:#0A0A0A;text-align:center;position:relative;color:#fff;}
.capa-bussola{width:64mm;margin-top:42mm;}
.capa-lettering{display:block;width:92mm;margin:9mm auto 0;}
.capa-linha{width:28mm;height:0.8mm;background:#FED116;margin:11mm auto 8mm;}
.capa-titulo{font-family:Sora,Arial,sans-serif;font-weight:600;font-size:10.5pt;letter-spacing:3pt;color:#fff;margin:0;}
.capa-scale{font-family:Sora,Arial,sans-serif;font-weight:800;font-size:34pt;letter-spacing:2pt;color:#FED116;line-height:1.15;margin:3mm 0 0;}
.capa-sub{color:#B3B3B3;font-size:9.5pt;margin-top:6mm;}
.capa-cliente{position:absolute;left:0;right:0;bottom:22mm;color:#B3B3B3;font-size:8.5pt;letter-spacing:1pt;}
.capa-cliente strong{color:#fff;font-family:Sora,Arial,sans-serif;font-weight:600;letter-spacing:0.5pt;}
.corpo{width:100%;border-collapse:collapse;}
.corpo>thead>tr>td{padding:0;}
.cab{height:17mm;background:#0A0A0A;border-bottom:0.8mm solid #FED116;position:relative;margin-bottom:10mm;}
.cab-logo{position:absolute;left:19mm;top:2mm;height:12.6mm;}
.cab-txt{position:absolute;right:20mm;bottom:3.2mm;color:#FED116;font-family:Sora,Arial,sans-serif;font-weight:700;font-size:7pt;letter-spacing:2pt;line-height:1;}
.corpo>tbody>tr>td{padding:0 20mm;}
p{margin:0 0 7pt;text-align:justify;break-inside:avoid;}
.n{color:#9C7A00;font-weight:700;font-family:Sora,Arial,sans-serif;}
.rotulo{font-family:Sora,Arial,sans-serif;color:#9C7A00;font-weight:700;font-size:7.5pt;letter-spacing:2pt;margin:0 0 3pt;}
h2.titulo{font-family:Sora,Arial,sans-serif;font-size:15pt;font-weight:700;color:#0A0A0A;line-height:1.4;margin:0 0 12pt;}
h3{font-family:Sora,Arial,sans-serif;font-size:9.8pt;font-weight:700;color:#0A0A0A;margin:9pt 0 5pt -2mm;padding-left:3mm;border-left:0.9mm solid #FED116;line-height:1.5;}
.bloco{break-inside:avoid;}
.nova-pagina{break-before:page;}
.secao-esp{margin-top:5mm;padding-top:4mm;}
table.secao{width:100%;border-collapse:collapse;table-layout:fixed;margin:0 0 6mm;}
.secao td{height:10.5mm;padding:0;vertical-align:middle;font-family:Sora,Arial,sans-serif;font-weight:700;}
.secao-num{width:15mm;background:#FED116;color:#0A0A0A;font-size:14pt;font-weight:800;text-align:center;}
.secao-tit{background:#0A0A0A;color:#fff;font-size:11pt;letter-spacing:1.5pt;text-transform:uppercase;padding-left:4.5mm !important;}
ul.marcadores{list-style:none;margin:0 0 8pt;padding:0;}
ul.marcadores li{margin:0 0 3pt;padding-left:5.5mm;position:relative;text-align:justify;}
ul.marcadores li:before{content:"";position:absolute;left:0.8mm;top:2.1mm;width:1.6mm;height:1.6mm;background:#FED116;transform:rotate(45deg);}
table.modulo{width:100%;border-collapse:collapse;table-layout:fixed;margin:0 0 4mm;break-inside:avoid;}
.modulo-rot{width:40mm;background:#0A0A0A;text-align:center;vertical-align:middle;padding:3mm 2mm;}
.modulo-sup{color:#B3B3B3;font-size:6.5pt;letter-spacing:2pt;line-height:1.4;}
.modulo-nome{font-family:Sora,Arial,sans-serif;color:#FED116;font-size:10pt;font-weight:700;text-transform:uppercase;line-height:1.3;}
.modulo-cont{background:#F7F6F2;border-bottom:0.45mm solid #FED116;padding:3.4mm 4.3mm 1.6mm;vertical-align:middle;}
.modulo-cont ul.marcadores{margin:0;}
table.tabela{width:100%;border-collapse:collapse;margin:2mm 0 6mm;break-inside:avoid;font-size:9pt;}
.tabela th{background:#0A0A0A;color:#fff;font-family:Sora,Arial,sans-serif;font-weight:600;font-size:7.8pt;letter-spacing:0.6pt;text-align:left;padding:2.4mm 3.5mm;}
.tabela td{padding:2.3mm 3.5mm;border-bottom:0.3mm solid #E6E3DA;vertical-align:middle;}
.tabela tbody tr:nth-child(even) td{background:#FAFAF8;}
.tabela .dir{text-align:right;}
.tabela td.pct{font-family:Sora,Arial,sans-serif;font-weight:700;font-size:10.5pt;color:#0A0A0A;}
.tabela tr.topo td{background:#FFF8DB !important;font-weight:700;border-bottom:0.6mm solid #FED116;}
.tabela .extenso{color:#6E6E6E;font-size:7.5pt;line-height:1.3;}
table.invest{width:100%;border-collapse:collapse;table-layout:fixed;margin:3mm 0 5mm;break-inside:avoid;}
.invest td{height:20mm;vertical-align:middle;padding:0 4.5mm;}
.invest-esq{width:62mm;background:#0A0A0A;}
.invest-rot{color:#B3B3B3;font-size:7pt;letter-spacing:1.8pt;line-height:1.4;}
.invest-valor{font-family:Sora,Arial,sans-serif;color:#FED116;font-size:18pt;font-weight:800;line-height:1.3;}
.invest-dir{background:#F7F6F2;border-bottom:0.6mm solid #FED116;}
.invest-dest{font-family:Sora,Arial,sans-serif;font-size:10pt;font-weight:700;color:#0A0A0A;line-height:1.4;}
.invest-det{font-size:8.8pt;color:#3A3A3A;line-height:1.45;}
.alineas{margin:0 0 9pt 6mm;}
.alineas p{margin-bottom:5pt;}
.fecho{break-inside:avoid;}
.data{text-align:right;margin:4mm 0 0;}
table.assinaturas{width:100%;border-collapse:collapse;margin-top:24mm;}
.assinaturas td{width:50%;vertical-align:top;text-align:center;font-size:9pt;line-height:1.55;}
.assinaturas td:first-child{padding-right:7mm;}
.assinaturas td:last-child{padding-left:7mm;}
.ass-linha{border-top:0.55mm solid #0A0A0A;padding-top:3.6mm;}
.ass-papel{font-family:Sora,Arial,sans-serif;color:#9C7A00;font-weight:700;font-size:8pt;letter-spacing:1.8pt;}
.ass-nome{color:#0A0A0A;font-weight:700;}
.ass-info{color:#6E6E6E;}
</style></head><body>
<div class="capa">
  ${img(bussola, "capa-bussola")}
  ${img(lettering, "capa-lettering")}
  <div class="capa-linha"></div>
  <div class="capa-titulo">CONTRATO DE PRESTAÇÃO DE SERVIÇOS DE CONSULTORIA</div>
  <div class="capa-scale">JM-SCALE</div>
  <div class="capa-sub">Programa de ${vigenciaMeses} ${vigenciaMeses === 1 ? "mês" : "meses"}  •  Remuneração variável por meta de faturamento</div>
  <div class="capa-cliente">CONTRATANTE  <strong>${nomeCliente}</strong></div>
</div>
<table class="corpo"><thead><tr><td><div class="cab">${img(lettering, "cab-logo")}<div class="cab-txt">JM-SCALE  ·  CONTRATO DE CONSULTORIA</div></div></td></tr></thead><tbody><tr><td>

<div class="rotulo">PROGRAMA JORNADA DO MILHÃO  ·  JM-SCALE</div>
<h2 class="titulo">Contrato de Prestação de Serviços de Consultoria</h2>

<h3>CONTRATANTE</h3>
<p><strong>${nomeCliente}</strong>, ${qualificacao}.</p>

<h3>CONTRATADO</h3>
<p><strong>BENEDITO JOÃO VIEGAS DE MATOS</strong>, pessoa física, brasileiro, casado, CPF nº 925.437.152-15, escritório comercial localizado na Rua Municipalidade, Edifício Mirai Offices, sala 216, bairro Umarizal, Belém/PA, e-mail expansao.viegas@gmail.com, telefone (91) 98145-9254.</p>
<p>As partes acima qualificadas têm entre si justo e contratado o presente instrumento de Prestação de Serviços Educacionais e de Consultoria, que se regerá pelas cláusulas e condições a seguir.</p>

<div class="bloco">${secao("01", "Objeto")}
${p("1.1", "O presente contrato tem por objeto a prestação de serviços educacionais e de consultoria referentes ao programa \"Jornada do Milhão\", voltado a empresários do setor de energia solar fotovoltaica, com o objetivo de estruturar, escalar e profissionalizar as operações comerciais da CONTRATANTE.")}</div>
${p("1.2", "Os serviços contemplam os seguintes módulos e entregáveis, sendo a execução de inteira responsabilidade da CONTRATANTE:")}
${modulo("Comercial", [
  "Estratégia, metas, canais e preço;",
  "Suporte ao recrutamento e à formação de time, treinamento e rotina de gestão do time de vendas;",
  "Acompanhamento do funil de vendas e do CRM."
])}
${modulo("Administrativo e financeiro", [
  "Acompanhamento da DRE;",
  "Controle dos tetos de custo;",
  "Implantação das alavancas de margem."
])}
${modulo("Marketing e marca", [
  "Apoio à geração de demanda;",
  "Posicionamento da marca."
])}
<div class="bloco">${p("1.3", "O CONTRATADO obriga-se a entregar, ao longo da vigência:")}
${entregavel("a", "Proposta de estruturação do time comercial", [
  "Suporte ao recrutamento, seleção e treinamento de vendedores no ritmo das metas.",
  "Definição de meta individual por mês por vendedor.",
  "Formação da líder para assumir a gestão comercial diária, com acompanhamento do CONTRATADO.",
  "Proposta de estrutura de supervisão conforme as fases do plano."
])}</div>
${entregavel("b", "Rotina de gestão comercial", [
  "Implantação de rotina de gestão de vendas, com acompanhamento, que será executada pela CONTRATANTE.",
  "Modelo de acompanhamento comercial: meta acumulada, conversão e rampagem do time.",
  "Acompanhamento de cobrança rotineira das métricas de cada vendedor.",
  "Revisão de fase a cada 2 (dois) meses: verificação do portão (gatilhos para a próxima etapa), contratações e ajustes."
])}
${entregavel("c", "Funil, CRM e geração de demanda", [
  "Ajuste ou implantação da SDR.",
  "Estruturação do CRM com registro de cada etapa do funil.",
  "Suporte na implantação de rotinas de pós-venda e de indicações."
])}
${entregavel("d", "Margem e gestão financeira", [
  "Suporte na implantação da DRE mensal, com fechamento até o dia 10 de cada mês.",
  "Definição e acompanhamento dos tetos de custo por linha da DRE.",
  "Fechamento das alavancas de compras e de precificação."
])}
${entregavel("e", "Relatórios e governança", [
  "Placar comercial semanal e relatório financeiro mensal ao sócio da CONTRATANTE.",
  contrato.scaleNovosCanais ? `Avaliação de novos canais, incluindo ${esc(contrato.scaleNovosCanais)}.` : "Avaliação de novos canais."
])}
${p("1.4", "Os serviços serão prestados de maneira autônoma e independente, sem vínculo empregatício entre as partes, sendo a CONTRATANTE responsável pela execução e implementação das estratégias, bem como pelo cumprimento dos prazos e das metas estabelecidas.")}
${p("1.5", "O CONTRATADO terá liberdade para realizar seu trabalho, mas a adoção das medidas e resultados indicados, bem como a autorização para implantação dos parâmetros, modelos e sugestões resultantes do trabalho, caberá e será de inteira responsabilidade da CONTRATANTE.")}
${p("1.6", "Permanecem também sob responsabilidade exclusiva da CONTRATANTE a operação, as compras, os projetos, a homologação, o pós-venda e a decisão final sobre todos os temas da empresa. O CONTRATADO atua como consultor de gestão e assessor operacional, sem substituir o sócio nas decisões.")}

<div class="bloco">${secao("02", "Prazo de vigência")}
${p("2.1", `O presente contrato terá vigência de ${esc(prazoContratoTexto(vigenciaMeses))}, contados a partir da data de sua assinatura.`)}</div>
${p("2.2", "O contrato poderá ser prorrogado por igual período, mediante acordo entre as partes, formalizado por aditivo contratual.")}

<div class="bloco">${secao("03", "Remuneração e condições de pagamento")}
${p3(`Pela prestação dos serviços, a CONTRATANTE pagará ao CONTRATADO remuneração variável mensal de até ${esc(percentualComExtenso(pctMaximo))} sobre o faturamento do mês, definida pelo percentual de atingimento da meta mensal de faturamento (vendas da CONTRATANTE ao cliente final), conforme direcionador abaixo:`)}
${tabelaFaixas}</div>
${semOnboarding ? "" : `<div class="bloco">${p3("Para o início da operação, fica definido o pagamento inicial de onboarding, conforme os seguintes detalhes:")}
<table class="invest"><tr>
  <td class="invest-esq"><div class="invest-rot">ONBOARDING</div><div class="invest-valor">${esc(fmtMoeda(contrato.valorTotal))}</div></td>
  <td class="invest-dir"><div class="invest-dest">${qtdParcelas === 1 ? "Pagamento único" : `${qtdParcelas} pagamentos`}</div><div class="invest-det">Depois do onboarding, a remuneração é só variável: até ${esc(fmtNumeroBr(pctMaximo))}% do faturamento do mês, conforme a faixa atingida.</div></td>
</tr></table>
${tabelaOnboarding}</div>`}
${p3("Não atingido o portão, as contratações previstas para a fase seguinte ficam suspensas até nova revisão de fase, sem prejuízo da continuidade dos demais serviços.")}
${p3("As metas (apresentadas em reunião online e registrada) são direcionadores do objetivo, não significam imposição de cumprimento obrigatório e nem sujeitam o não atingimento a qualquer penalidade, podendo ser alteradas a qualquer tempo, sem prejuízo a ambas as partes.")}
${marcos.length ? p3(`${marcos.length === 1 ? `É considerado 1 (um) marco principal, sendo ele o mês de ${esc(marcos[0])}` : `São considerados ${marcos.length} (${numeroInteiroExtenso(marcos.length)}) marcos principais, sendo eles os meses de ${esc(juntarComE(marcos))}`}.`) : ""}
${p3(`A faixa é apurada mês a mês, de forma independente, sem compensação entre meses. Não há remuneração variável no mês em que o faturamento ficar abaixo de ${esc(fmtNumeroBr(faixas[0].min))}% da meta.`)}
${p3(`O percentual da faixa incide sobre o faturamento efetivamente realizado no mês, e não sobre o valor da meta. A remuneração é exclusivamente variável durante toda a vigência${semOnboarding ? "" : ", exceto o valor acordado para onboarding"}.`)}
${p3(`<strong>Condições da CONTRATANTE.</strong> O atingimento das metas pressupõe que a CONTRATANTE: (a) entregue a DRE de ${esc(contrato.scaleDrePeriodo || "—")}, o custo dos projetos instalados e o regime tributário antes do início dos serviços; (b) aprove e custeie as contratações nos prazos do plano; (c) mantenha um gestor comercial interno que não seja o sócio; e (d) execute a operação, as compras, os projetos, a homologação e o pós-venda no ritmo das vendas. O descumprimento dessas condições será registrado na revisão de fase e poderá justificar a revisão das metas.`)}
${semOnboarding ? "" : p3("O CONTRATADO emitirá a nota fiscal correspondente a cada parcela do onboarding preferencialmente até o dia 15 de cada mês, e o pagamento pela CONTRATANTE deverá ser realizado nas datas de vencimento indicadas acima, via depósito bancário na conta indicada pelo CONTRATADO.")}
${p3(`A remuneração variável será devida a partir do mês seguinte ao da data deste contrato, por ${esc(prazoContratoTexto(vigenciaMeses))} de apuração, ainda que o último mês se encerre após o término da vigência.`)}
${p3(`A remuneração variável de cada mês será apurada até o dia ${diasVar.apuracao} (${numeroInteiroExtenso(diasVar.apuracao)}) do mês seguinte, com base no faturamento do mês informado pela CONTRATANTE, e deverá ser paga até o dia ${diasVar.vencimento} (${numeroInteiroExtenso(diasVar.vencimento)}) do mesmo mês, via depósito bancário na conta indicada pelo CONTRATADO, que emitirá a nota fiscal correspondente após a apuração.`)}
${p3("A prestação do serviço será de forma remota, através de reuniões semanais de preferência com horários fixos estabelecidos entre as partes, tanto para financeiro quanto comercial, e uma reunião de resultado mensal.")}
${p3("As despesas de deslocamento, hospedagem e alimentação eventualmente necessárias para a prestação dos serviços deverão ser previamente autorizadas pela CONTRATANTE e serão reembolsadas mediante apresentação de comprovantes.")}
${p3("Somente integrarão a base de cálculo da remuneração variável as vendas efetivamente concretizadas e cujos respectivos valores já tenham sido efetivamente recebidos pela CONTRATANTE dentro do mês de apuração.")}
${p3("Uma vez apurada e paga, a remuneração variável não estará sujeita a qualquer tipo de estorno, dedução, glosa ou compensação em razão de erro operacional, atraso operacional, falha de sistema ou de processo interno, sendo de responsabilidade exclusiva da CONTRATANTE conferir e validar os valores apurados previamente ao respectivo pagamento.")}
${p3("O atraso no pagamento de quaisquer dos valores previstos nesta cláusula sujeitará a CONTRATANTE à incidência de multa de 2% (dois por cento) sobre o valor em atraso, juros de mora de 1% (um por cento) ao mês, calculados pro rata die, e atualização monetária pelo IPCA (ou índice que vier a substituí-lo), sem prejuízo da exigibilidade integral da obrigação principal.")}

<div class="bloco">${secao("04", "Obrigações das partes")}
<h3>Obrigações do CONTRATADO</h3>
${p("4.1.1", "Prestar os serviços contratados com alto grau de excelência técnica, adotando as melhores práticas de mercado em consultoria comercial, observando as diretrizes estratégicas estabelecidas pela CONTRATANTE e mantendo compromisso com a maximização de resultados.")}</div>
${p("4.1.2", "Atuar de forma proativa na identificação de oportunidades de melhoria e inovação nos processos comerciais da CONTRATANTE, sugerindo ações estratégicas baseadas em análise de dados e tendências de mercado.")}
${p("4.1.3", "Manter total confidencialidade sobre quaisquer informações estratégicas, operacionais e comerciais da CONTRATANTE, protegendo o sigilo dos dados a que tiver acesso, inclusive após o término do contrato, salvo mediante autorização expressa.")}
${p("4.1.4", "Apresentar, conforme o requerido, relatórios analíticos e gerenciais periódicos sobre as atividades desenvolvidas, contemplando métricas de desempenho, impactos estratégicos e recomendações para aprimoramento contínuo das operações comerciais da CONTRATANTE.")}
${p("4.1.5", "Disponibilizar suporte consultivo ao diretor comercial e demais profissionais envolvidos, sempre que necessário, garantindo alinhamento contínuo entre as diretrizes estratégicas e a execução prática.")}
${p("4.1.6", "Garantir que os serviços sejam prestados com independência técnica, sem qualquer subordinação hierárquica à CONTRATANTE, resguardando o caráter consultivo e estratégico da prestação de serviços.")}
${p("4.1.7", "Assegurar conformidade com todas as normas regulatórias aplicáveis e com os princípios éticos e de governança corporativa vigentes no mercado, garantindo que suas ações estejam alinhadas às boas práticas empresariais.")}
<div class="bloco"><h3>Obrigações da CONTRATANTE</h3>
${p("4.2.1", "Disponibilizar todas as informações, documentos e acessos necessários para que o CONTRATADO possa desenvolver suas atividades de forma eficaz e estratégica, garantindo fluidez na execução dos serviços.")}</div>
${p("4.2.2", "Efetuar os pagamentos devidos nos prazos estabelecidos, conforme as condições acordadas, assegurando a previsibilidade e estabilidade financeira da relação contratual.")}
${p("4.2.3", "Garantir um ambiente colaborativo, permitindo que o CONTRATADO tenha a autonomia necessária para sugerir e implementar melhorias estratégicas no âmbito da consultoria prestada.")}
${p("4.2.4", "Envolver os gestores e profissionais-chave da área comercial nas ações estratégicas e recomendações apresentadas pelo CONTRATADO, assegurando que a consultoria tenha impacto efetivo na performance comercial da empresa.")}
${p("4.2.5", "Manter diálogo contínuo com o CONTRATADO, fornecendo feedbacks e sinalizações estratégicas que possam contribuir para o aperfeiçoamento dos serviços prestados.")}
${p("4.2.6", "Adotar as medidas cabíveis para a implementação das recomendações apresentadas pelo CONTRATADO, desde que compatíveis com os objetivos estratégicos da empresa, garantindo coerência e alinhamento entre a consultoria e a prática empresarial.")}

<div class="bloco">${secao("05", "Confidencialidade")}
${p("5.1", "O CONTRATADO reconhece que, no curso da prestação dos serviços objeto deste contrato, poderá ter acesso a informações estratégicas, comerciais, operacionais, financeiras, técnicas e de qualquer outra natureza relacionadas à CONTRATANTE, suas atividades, clientes, fornecedores, parceiros e demais partes interessadas, sejam elas verbais, escritas, eletrônicas ou de qualquer outro meio tangível ou intangível (\"Informações Confidenciais\").")}</div>
${p("5.2", "O CONTRATADO se compromete a manter absoluto sigilo e confidencialidade sobre todas as Informações Confidenciais obtidas em razão deste contrato, comprometendo-se a:")}
${alineas([
  ["a", "Não divulgar, reproduzir, compartilhar ou permitir o acesso de terceiros às Informações Confidenciais, salvo mediante autorização prévia e expressa da CONTRATANTE;"],
  ["b", "Não utilizar as Informações Confidenciais para qualquer fim que não seja estritamente necessário para a execução dos serviços previstos neste contrato;"],
  ["c", "Adotar todas as medidas razoáveis e necessárias para resguardar a integridade e a segurança das Informações Confidenciais, incluindo medidas técnicas, administrativas e jurídicas compatíveis com as melhores práticas de mercado;"],
  ["d", "Garantir que seus funcionários, colaboradores, sócios, consultores, subcontratados ou quaisquer terceiros que, porventura, tenham acesso às Informações Confidenciais, assumam o mesmo compromisso de sigilo e confidencialidade, sendo o CONTRATADO integralmente responsável por eventuais violações cometidas por esses agentes."]
])}
${p("5.3", "As obrigações de confidencialidade previstas nesta cláusula não se aplicarão às informações que:")}
${alineas([
  ["a", "Já eram de conhecimento público no momento da divulgação ou se tornarem publicamente disponíveis sem violação deste contrato;"],
  ["b", "Forem comprovadamente desenvolvidas de forma independente pelo CONTRATADO, sem acesso às Informações Confidenciais da CONTRATANTE;"],
  ["c", "Forem legalmente exigidas por determinação judicial, administrativa ou regulatória, hipótese em que o CONTRATADO deverá notificar a CONTRATANTE previamente e cooperar para minimizar a divulgação das informações na extensão permitida pela legislação aplicável."]
])}
${p("5.4", "O dever de confidencialidade permanecerá vigente durante toda a vigência do contrato e pelo prazo de 5 (cinco) anos após sua rescisão ou término, independentemente do motivo.")}
${p("5.5", "Em caso de violação da presente cláusula, a CONTRATANTE poderá adotar todas as medidas legais cabíveis, incluindo, mas não se limitando, à rescisão imediata do contrato e à indenização por perdas e danos diretos e indiretos sofridos.")}

<div class="bloco">${secao("06", "Rescisão")}
${p("6.1", "O contrato poderá ser rescindido por qualquer das partes, a qualquer tempo, mediante:")}
${alineas([
  ["a", "notificação prévia, por escrito, com antecedência mínima de 30 (trinta) dias; e"],
  ["b", "pagamento de multa rescisória equivalente à metade do que ainda seria devido até o final do contrato, tomando por base a média dos valores mensais recebidos, em conformidade analógica com o que prevê o art. 603 do Código Civil."]
])}</div>
${p("6.2", "O contrato será rescindido de pleno direito, independentemente de qualquer notificação ou interpelação judicial ou extrajudicial, nas seguintes hipóteses:")}
${alineas([
  ["a", "Inadimplemento de qualquer obrigação assumida neste contrato por uma das partes, caso a parte adimplente notifique a parte inadimplente, concedendo prazo razoável para a devida regularização, e esta não cumpra a obrigação no prazo estabelecido;"],
  ["b", "Decretação de falência, recuperação judicial ou extrajudicial de qualquer das partes, que comprometa a capacidade de cumprimento do presente contrato;"],
  ["c", "Ocorrência de caso fortuito ou força maior que inviabilize, de forma definitiva, a continuidade da prestação dos serviços e o cumprimento das obrigações contratuais;"],
  ["d", "Qualquer violação de normas legais ou regulatórias aplicáveis que impactem diretamente a execução deste contrato e inviabilizem sua continuidade."]
])}
${p("6.3", "Na hipótese de rescisão antecipada imotivada por qualquer das partes, as obrigações pendentes de execução até a data efetiva da rescisão deverão ser cumpridas integralmente, salvo disposição expressa em contrário entre as partes.")}

<div class="bloco">${secao("07", "Disposições gerais")}
${p("7.1", "O CONTRATADO poderá utilizar profissionais terceirizados para a execução dos serviços, desde que previamente autorizados pela CONTRATANTE, permanecendo integralmente responsável pela qualidade, sigilo e cumprimento das obrigações assumidas neste contrato.")}</div>
${p("7.2", "Para dirimir quaisquer questões oriundas deste contrato que não possam ser resolvidas de forma consensual, fica eleito o Foro da Comarca de Belém/PA, com renúncia expressa a qualquer outro, por mais privilegiado que seja.")}
${p("7.3", "O presente contrato poderá ser formalizado e assinado eletronicamente, utilizando-se plataforma reconhecida no mercado que assegure a autenticidade, integridade e validade jurídica do documento, nos termos da legislação aplicável, incluindo, mas não se limitando, à Medida Provisória nº 2.200-2/2001 e ao Código Civil. As assinaturas eletrônicas das partes terão o mesmo valor legal das assinaturas manuscritas.")}

<div class="fecho">
${p("7.4", "E, por estarem justas e contratadas, as partes firmam o presente contrato, que passa a vigorar a partir da data de sua assinatura.")}
<p class="data">Belém/PA, ${esc(dataExtenso(contrato.dataContrato || hojeStr()))}.</p>
<table class="assinaturas"><tr>
  <td><div class="ass-linha"><div class="ass-papel">CONTRATANTE</div>${assinaturaContratante}</div></td>
  <td><div class="ass-linha"><div class="ass-papel">CONTRATADO</div><div class="ass-nome">BENEDITO JOÃO VIEGAS DE MATOS</div><div class="ass-info">CPF: 925.437.152-15</div></div></td>
</tr></table>
</div>

</td></tr></tbody></table>
</body></html>`;
}

// ═══ Contrato Fast Start ═══
// Reproduz o "Contrato Fast Start.docx" (modelo recebido em 2026-10-19):
// capa preta, cabeçalho com logo e rodapé com "Página X de N" em toda
// página. Testado no conversor do Code.gs (Utilities.newBlob(html).getAs
// ("application/pdf")), que é um Chromium: carrega a Poppins do Google
// Fonts, aceita @page com nome e margin boxes, e só imprime cor de fundo
// com print-color-adjust:exact — sem isso a capa e as tarjas saem brancas.
// O cabeçalho é o <thead> da tabela que envolve o texto (o Chromium repete
// o thead em toda página); o número da página é margin box do @page.
// O logo vem como data URI (carregarLogoFastStart) porque o conversor
// não enxerga o servidor local nem precisa depender do site no ar.
const FAST_START_LOGO_URL = "fast-start-logo.png";
const imagensContratoCache = new Map();
async function carregarImagemDataUri(url) {
  if (imagensContratoCache.has(url)) return imagensContratoCache.get(url);
  const blob = await fetch(url).then((r) => r.blob());
  const dataUri = await new Promise((resolve, reject) => {
    const leitor = new FileReader();
    leitor.onload = () => resolve(leitor.result);
    leitor.onerror = reject;
    leitor.readAsDataURL(blob);
  });
  imagensContratoCache.set(url, dataUri);
  return dataUri;
}
function carregarLogoFastStart() {
  return carregarImagemDataUri(FAST_START_LOGO_URL);
}
// Imagens que cada modelo embute no PDF: Fast Start usa o logo do foguete;
// o JM-Scale, a bússola (capa) e o lettering da marca (cabeçalho). Os
// outros modelos da Jornada são só texto.
async function carregarLogosContrato(contrato) {
  if (produtoDe(contrato) === "fast_start") return carregarLogoFastStart();
  if (contrato.tipoContrato === "jm_scale") {
    const [bussola, lettering] = await Promise.all([
      carregarImagemDataUri("logo_bussola.png"),
      carregarImagemDataUri("tipografia_jornada_do_milhao.png")
    ]);
    return { bussola, lettering };
  }
  return null;
}

// Cláusula 3 e quadro "Investimento" do Fast Start. "À vista" é o texto
// literal do modelo; o cartão é redação nova (pedido de 2026-10-19: a
// cláusula segue a forma de pagamento do formulário, que no Fast Start só
// oferece à vista, cartão ou boleto — ver FORMAS_POR_PRODUTO). O boleto
// (2026-12-14) também é redação nova e lista cada vencimento depois da 3.1.
function condicaoPagamentoFastStart(contrato, parcelas) {
  const forma = contrato.formaPagamento;
  const n = contrato.numParcelas || 1;
  const nExtenso = n === 2 ? "duas" : numeroInteiroExtenso(n);
  if (forma === "boleto") {
    const primeira = (parcelas || [])[0];
    return {
      destaque: `${n}x no boleto bancário`,
      detalhe: primeira ? `1º boleto em ${fmtData(primeira.vencimento)}; os demais, mês a mês.` : "Boletos mensais enviados pelo CONTRATADO.",
      clausula: `em ${n} (${nExtenso}) parcelas mensais, pagas por boleto bancário enviado pelo CONTRATADO, conforme o detalhamento abaixo:`
    };
  }
  // Pix parcelado: hoje só entra pelo banco (Direct Solar, 14/12/2026);
  // o formulário do Fast Start não oferece "personalizada".
  if (forma === "personalizada") {
    const lista = parcelas || [];
    const primeira = lista[0], ultima = lista[lista.length - 1];
    return {
      destaque: `${n}x via PIX ou transferência`,
      detalhe: primeira ? `1ª parcela em ${fmtData(primeira.vencimento)}; última em ${fmtData(ultima.vencimento)}.` : "Parcelas via PIX ou transferência bancária.",
      clausula: `em ${n} (${nExtenso}) parcelas, via PIX ou transferência bancária para a conta indicada pelo CONTRATADO, conforme o detalhamento abaixo:`
    };
  }
  if (forma === "cartao") {
    if (n === 1) {
      return {
        destaque: "Cartão de crédito à vista",
        detalhe: "No ato da assinatura, por link de pagamento.",
        clausula: "em pagamento único no cartão de crédito, no ato da assinatura deste contrato, por meio de link de pagamento enviado pelo CONTRATADO."
      };
    }
    return {
      destaque: `${n}x sem juros no cartão de crédito`,
      detalhe: "No ato da assinatura, por link de pagamento.",
      clausula: `em ${n} (${nExtenso}) parcelas sem juros no cartão de crédito, cobradas no ato da assinatura deste contrato por meio de link de pagamento enviado pelo CONTRATADO.`
    };
  }
  return {
    destaque: "Pagamento único",
    detalhe: "No ato da assinatura, via PIX ou transferência bancária.",
    clausula: "em pagamento único, no ato da assinatura deste contrato, via PIX ou transferência bancária para a conta indicada pelo CONTRATADO."
  };
}

function montarHtmlContratoFastStart(cliente, contrato, parcelas, logo) {
  const nomeCliente = esc(cliente.nome);
  const ehPj = apenasDigitos(cliente.cpfCnpj).length > 11;
  const contato = [cliente.email && `e-mail ${esc(cliente.email)}`, cliente.telefone && `telefone ${esc(cliente.telefone)}`].filter(Boolean).join(", ");
  const qualificacao = construirQualificacaoContratante(cliente) + (contato ? `, ${contato}` : "");
  const pagamento = condicaoPagamentoFastStart(contrato, parcelas);
  const valorTotalTexto = esc(fmtMoeda(contrato.valorTotal));
  const logoImg = (classe) => logo ? `<img class="${classe}" src="${logo}" alt="Fast Start">` : "";
  const assinaturaContratante = ehPj
    ? `<div class="ass-nome">Razão social: ${nomeCliente}</div>
       ${cliente.representanteNome ? `<div class="ass-info">Representante: ${esc(cliente.representanteNome)}</div>` : ""}
       ${cliente.representanteCpf ? `<div class="ass-info">CPF: ${esc(cliente.representanteCpf)}</div>` : ""}`
    : `<div class="ass-nome">Nome: ${nomeCliente}</div>
       <div class="ass-info">CPF: ${esc(cliente.cpfCnpj || "—")}</div>`;
  const secao = (num, titulo) => `<div class="secao-esp"><table class="secao"><tr><td class="secao-num">${num}</td><td class="secao-tit">${titulo}</td></tr></table></div>`;
  const p = (num, texto) => `<p><span class="n">${num}</span>  ${texto}</p>`;
  const dia = (num, rotulo, titulo, itens) => `<table class="dia"><tr>
    <td class="dia-rot"><div class="dia-num">${num}</div><div class="dia-nome">${rotulo}</div></td>
    <td class="dia-cont"><div class="dia-tit">${titulo}</div><ul>${itens.map((i) => `<li>${i}</li>`).join("")}</ul></td>
  </tr></table>`;
  const alineas = (itens) => `<div class="alineas">${itens.map(([l, t]) => `<p><span class="n">${l})</span>  ${t}</p>`).join("")}</div>`;

  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>Contrato Fast Start - ${nomeCliente}</title>
<link href="https://fonts.googleapis.com/css2?family=Poppins:wght@400;700&display=swap" rel="stylesheet">
<style>
*{-webkit-print-color-adjust:exact;print-color-adjust:exact;box-sizing:border-box;}
@page{size:A4;margin:0 0 22mm 0;
  @bottom-left{content:"FAST START  \\2022  A primeira aceleradora do solar";white-space:pre;font-family:Poppins,Arial,sans-serif;font-size:7.5pt;color:#6B6258;margin-left:20mm;margin-top:4mm;padding-top:1.6mm;border-top:0.4mm solid #F5B21F;vertical-align:top;}
  @bottom-right{content:"Página " counter(page) " de " counter(pages);font-family:Poppins,Arial,sans-serif;font-size:7.5pt;color:#6B6258;margin-right:20mm;margin-top:4mm;padding-top:1.6mm;border-top:0.4mm solid #F5B21F;vertical-align:top;}
}
@page capa{margin:0;@bottom-right{content:none;border:none;}@bottom-left{content:none;border:none;}}
body{margin:0;font-family:Poppins,Arial,sans-serif;font-size:9.5pt;line-height:1.57;color:#1E1E1E;text-rendering:geometricPrecision;}
.capa{page:capa;width:210mm;height:297mm;background:#160B04;text-align:center;position:relative;z-index:2;}
.capa-logo{width:87mm;margin-top:79mm;}
.capa h1{font-size:18pt;font-weight:700;line-height:1.3;margin:0;}
.capa .t1{color:#fff;margin-top:8.5mm;}
.capa .t2{color:#F5B21F;margin-top:3.6mm;}
.capa-faixa{background:#F5B21F;color:#160B04;font-weight:700;font-size:11pt;line-height:5.7mm;margin:9.5mm 22.9mm 0;}
.capa-sub{color:#D9CFC3;font-size:9.5pt;margin-top:15mm;}
.corpo{width:100%;border-collapse:collapse;}
.corpo>thead>tr>td{padding:0;}
.cab{height:19.4mm;background:#160B04;border-bottom:0.9mm solid #F5B21F;position:relative;margin-bottom:10.4mm;}
.cab-logo{position:absolute;left:20.4mm;top:1.7mm;height:13.6mm;}
.cab-txt{position:absolute;right:20mm;bottom:2.4mm;color:#F5B21F;font-weight:700;font-size:7.5pt;letter-spacing:2pt;line-height:1;}
.corpo>tbody>tr>td{padding:0 20mm;}
p{margin:0 0 7pt;text-align:justify;break-inside:avoid;}
.n{color:#C98A0E;font-weight:700;}
.rotulo{color:#C98A0E;font-weight:700;font-size:8pt;letter-spacing:2pt;margin:0 0 3pt;}
h2.titulo{font-size:15pt;font-weight:700;color:#160B04;line-height:1.45;margin:0 0 12pt;}
h3{font-size:10pt;font-weight:700;color:#160B04;margin:8pt 0 5pt -2mm;padding-left:3.1mm;border-left:0.9mm solid #F5B21F;line-height:1.5;}
.bloco{break-inside:avoid;}
.nova-pagina{break-before:page;}
/* padding no lugar de parte da margem: o Chromium zera a margem de cima
   do bloco que abre página, e o modelo mantém ~4mm abaixo do cabeçalho */
.secao-esp{margin-top:5.5mm;padding-top:4mm;}
table.secao{width:100%;border-collapse:collapse;table-layout:fixed;margin:0 0 6.4mm;}
.secao td{height:11mm;padding:0;vertical-align:middle;font-weight:700;color:#160B04;}
.secao-num{width:15.9mm;background:#160B04;color:#F5B21F !important;font-size:15pt;text-align:center;}
.secao-tit{background:#F5B21F;font-size:12pt;letter-spacing:0.5pt;text-transform:uppercase;padding-left:4mm !important;}
table.dia{width:100%;border-collapse:collapse;table-layout:fixed;margin:0 0 7.2mm;break-inside:avoid;}
.dia-rot{width:33.4mm;background:#160B04;text-align:center;vertical-align:middle;}
.dia-num{color:#fff;font-size:7.5pt;letter-spacing:1pt;line-height:1.4;}
.dia-nome{color:#F5B21F;font-size:15pt;font-weight:700;text-transform:uppercase;line-height:1.4;}
.dia-cont{background:#FDF4E1;border-bottom:0.45mm solid #F5B21F;padding:4mm 4.3mm 3.4mm;vertical-align:top;}
.dia-tit{font-size:10pt;font-weight:700;color:#160B04;line-height:1.5;margin-bottom:4pt;}
.dia-cont ul{list-style:none;margin:0;padding:0;}
.dia-cont li{font-size:9pt;line-height:1.54;margin:0 0 2pt;padding-left:6.3mm;position:relative;}
.dia-cont li:before{content:"\\25BA";color:#C98A0E;font-size:6pt;position:absolute;left:0.6mm;top:0.2mm;}
table.invest{width:100%;border-collapse:collapse;table-layout:fixed;margin:7.2mm 0 6mm;break-inside:avoid;}
.invest td{height:21.4mm;vertical-align:middle;padding:0 4.3mm;}
.invest-esq{width:63.5mm;background:#160B04;}
.invest-rot{color:#fff;font-size:7.5pt;letter-spacing:1.5pt;line-height:1.4;}
.invest-valor{color:#F5B21F;font-size:20pt;font-weight:700;line-height:1.3;}
.invest-dir{background:#F5B21F;color:#160B04;padding-left:5mm !important;}
.invest-dest{font-size:11pt;font-weight:700;line-height:1.4;}
.invest-det{font-size:9pt;line-height:1.4;}
.alineas{margin:0 0 10pt 6.3mm;}
.alineas p{margin-bottom:5pt;}
.fecho{break-inside:avoid;}
.data{text-align:right;margin:4mm 0 0;}
table.assinaturas{width:100%;border-collapse:collapse;margin-top:24mm;}
.assinaturas td{width:50%;vertical-align:top;text-align:center;font-size:9pt;line-height:1.55;}
.assinaturas td:first-child{padding-right:7mm;}
.assinaturas td:last-child{padding-left:7mm;}
.ass-linha{border-top:0.55mm solid #160B04;padding-top:3.6mm;}
.ass-papel{color:#C98A0E;font-weight:700;font-size:8.5pt;letter-spacing:1.5pt;}
.ass-nome{color:#160B04;font-weight:700;}
.ass-info{color:#6B6258;}
</style></head><body>
<div class="capa">
  ${logoImg("capa-logo")}
  <h1 class="t1">CONTRATO DE PRESTAÇÃO DE SERVIÇOS</h1>
  <h1 class="t2">DE ACELERAÇÃO COMERCIAL</h1>
  <div class="capa-faixa">Programa de 3 meses  •  Encontros semanais em grupo</div>
  <div class="capa-sub">Estruturação comercial: do time de vendas às estratégias de fechamento</div>
</div>
<table class="corpo"><thead><tr><td><div class="cab">${logoImg("cab-logo")}<div class="cab-txt">CONTRATO DE ACELERAÇÃO COMERCIAL</div></div></td></tr></thead><tbody><tr><td>

<div class="rotulo">QUALIFICAÇÃO DAS PARTES</div>
<h2 class="titulo">Contrato de Prestação de Serviços de Aceleração Comercial – Fast Start</h2>

<h3>CONTRATANTE</h3>
<p><strong>${nomeCliente}</strong>, ${qualificacao}.</p>

<h3>CONTRATADO</h3>
<p><strong>BENEDITO JOÃO VIEGAS DE MATOS</strong>, pessoa física, brasileiro, casado, CPF nº 925.437.152-15, escritório comercial localizado na Rua Municipalidade, Edifício Mirai Offices, sala 216, bairro Umarizal, Belém/PA.</p>
<p>As partes acima qualificadas têm entre si justo e contratado o presente instrumento de Prestação de Serviços de Aceleração Comercial, denominado <strong>FAST START</strong>, que se regerá pelas cláusulas e condições a seguir.</p>

<div class="bloco">${secao("01", "Objeto")}
${p("1.1", "O presente contrato tem por objeto a participação da CONTRATANTE no programa de aceleração comercial <strong>FAST START</strong>, com duração de 3 (três) meses, voltado à estruturação comercial da empresa, abrangendo desde a construção do time de vendas até a implantação de estratégias comerciais.")}</div>
${p("1.2", "O programa será executado por meio de encontros semanais <strong>em grupo</strong>, realizados de forma remota (online e ao vivo), com a seguinte estrutura:")}
${dia("1.2.1", "Terças", "Recrutamento, Treinamento e Acompanhamento de Novos Vendedores", [
  "Estruturação do processo de recrutamento e seleção de vendedores;",
  "Treinamento e integração (onboarding) de novos vendedores;",
  "Acompanhamento da evolução e da performance dos vendedores contratados."
])}
${dia("1.2.2", "Quintas", "Funil Comercial e Implantação de Estratégias de Vendas", [
  "Construção e análise do funil comercial e de seus indicadores;",
  "Definição e implantação de estratégias de vendas e de canais de aquisição de clientes;",
  "Acompanhamento da execução das estratégias implantadas."
])}
${dia("1.2.3", "Quintas", "Treinamento de Apresentação de Proposta Comercial", [
  "Treinamento da equipe na apresentação de propostas comerciais;",
  "Técnicas de condução de reunião, contorno de objeções e fechamento."
])}
${dia("1.2.4", "Bônus", "Plataforma de Gestão Financeira", [
  "Disponibilização à CONTRATANTE de acesso a uma plataforma de gestão financeira durante a vigência deste contrato, para apoio ao controle financeiro da operação."
])}
${p("1.3", "Os encontros serão realizados em grupo, com a participação de outras empresas também inscritas no programa. Os dias e horários poderão ser ajustados pelo CONTRATADO mediante comunicação prévia aos participantes, preservada a quantidade de encontros prevista.")}
${p("1.4", "Os serviços serão prestados de maneira autônoma e independente, sem vínculo empregatício entre as partes, sendo a CONTRATANTE responsável pela execução e implementação das estratégias apresentadas, bem como pelo cumprimento dos prazos e das metas estabelecidas.")}
${p("1.5", "O CONTRATADO assume obrigação de meio, e não de resultado. O programa não garante faturamento, volume de vendas ou lucro específicos, uma vez que os resultados dependem da dedicação, da execução e das condições de mercado da CONTRATANTE.")}

<div class="bloco">${secao("02", "Prazo de vigência")}
${p("2.1", "O presente contrato terá vigência de 3 (três) meses, contados a partir da data de início do programa, informada pelo CONTRATADO à CONTRATANTE no momento da inscrição.")}</div>
${p("2.2", "O acesso à plataforma de gestão financeira e aos encontros em grupo será mantido durante todo o período de vigência e encerrado automaticamente ao seu término.")}
${p("2.3", "O contrato poderá ser prorrogado ou convertido em outro programa do CONTRATADO, mediante acordo entre as partes, formalizado por aditivo contratual ou novo instrumento.")}

<div class="bloco">${secao("03", "Investimento e condições de pagamento")}
<table class="invest"><tr>
  <td class="invest-esq"><div class="invest-rot">INVESTIMENTO</div><div class="invest-valor">${valorTotalTexto}</div></td>
  <td class="invest-dir"><div class="invest-dest">${esc(pagamento.destaque)}</div><div class="invest-det">${esc(pagamento.detalhe)}</div></td>
</tr></table></div>
${p("3.1", `Pela participação no programa FAST START, a CONTRATANTE pagará ao CONTRATADO o valor total de <strong>${valorTotalTexto} (${esc(valorExtenso(contrato.valorTotal))})</strong>, ${esc(pagamento.clausula)}`)}
${contrato.formaPagamento === "boleto" || contrato.formaPagamento === "personalizada" ? `<div class="alineas">${construirTabelaParcelasHtml(parcelas, contrato.formaPagamento)}</div>` : ""}
${p("3.2", "O acesso aos encontros e à plataforma de gestão financeira será liberado após a confirmação do pagamento.")}
${p("3.3", "A ausência da CONTRATANTE ou de sua equipe em qualquer encontro não gera direito a reposição individual, abatimento ou devolução de valores. Sempre que disponível, a gravação do encontro poderá ser disponibilizada aos participantes.")}

<div class="bloco">${secao("04", "Obrigações das partes")}
<h3>4.1  Obrigações do CONTRATADO</h3>
${p("4.1.1", "Conduzir os encontros semanais em grupo previstos na Cláusula 1, com alto grau de excelência técnica e adotando as melhores práticas de mercado em gestão e estruturação comercial.")}</div>
${p("4.1.2", "Disponibilizar os materiais de apoio, modelos e ferramentas utilizados nos encontros, bem como o acesso à plataforma de gestão financeira durante a vigência do contrato.")}
${p("4.1.3", "Informar com antecedência os dias, horários e links de acesso aos encontros, bem como eventuais alterações de agenda.")}
${p("4.1.4", "Manter confidencialidade sobre as informações estratégicas, operacionais e comerciais da CONTRATANTE, nos termos da Cláusula 6.")}
${p("4.1.5", "Garantir que os serviços sejam prestados com independência técnica, sem qualquer subordinação hierárquica à CONTRATANTE.")}
<div class="bloco"><h3>4.2  Obrigações da CONTRATANTE</h3>
${p("4.2.1", "Efetuar os pagamentos nos prazos e condições estabelecidos.")}</div>
${p("4.2.2", "Participar dos encontros com o gestor responsável e, quando pertinente, com a equipe comercial, garantindo pontualidade e engajamento.")}
${p("4.2.3", "Executar as tarefas, implantações e estratégias definidas nos encontros, sendo responsável pela sua implementação na empresa.")}
${p("4.2.4", "Fornecer as informações e os indicadores comerciais necessários ao acompanhamento do programa.")}
${p("4.2.5", "Manter conduta respeitosa e colaborativa com o CONTRATADO e com os demais participantes do grupo.")}
${p("4.2.6", "Utilizar a plataforma de gestão financeira de acordo com seus termos de uso, sendo vedado o compartilhamento do acesso com terceiros não vinculados à empresa.")}

<div class="bloco">${secao("05", "Propriedade intelectual e uso de imagem")}
${p("5.1", "Todo o conteúdo do programa FAST START – incluindo metodologias, aulas, gravações, apresentações, planilhas, modelos e materiais de apoio – é de propriedade exclusiva do CONTRATADO, sendo concedida à CONTRATANTE apenas licença de uso interno, pessoal e intransferível.")}</div>
${p("5.2", "É vedado à CONTRATANTE gravar, reproduzir, revender, distribuir ou compartilhar o conteúdo do programa com terceiros, sob pena de rescisão imediata e de responder por perdas e danos.")}
${p("5.3", "A CONTRATANTE autoriza a gravação dos encontros em grupo para fins de disponibilização aos participantes. A divulgação de depoimentos, imagem ou resultados da CONTRATANTE em materiais de marketing do CONTRATADO dependerá de autorização prévia e expressa.")}

<div class="bloco">${secao("06", "Confidencialidade")}
${p("6.1", "O CONTRATADO manterá sigilo sobre as informações estratégicas, comerciais, operacionais e financeiras da CONTRATANTE às quais tiver acesso em razão deste contrato (\"Informações Confidenciais\"), não as divulgando nem utilizando para fim diverso da execução do programa.")}</div>
${p("6.2", "Por se tratar de programa em grupo, a CONTRATANTE compromete-se a manter sigilo sobre as informações de outras empresas participantes compartilhadas durante os encontros, não podendo divulgá-las ou utilizá-las em benefício próprio ou de terceiros.")}
${p("6.3", "As obrigações de confidencialidade não se aplicam às informações que:")}
${alineas([
  ["a", "já eram de conhecimento público ou se tornarem públicas sem violação deste contrato;"],
  ["b", "forem comprovadamente desenvolvidas de forma independente, sem uso das Informações Confidenciais;"],
  ["c", "forem exigidas por determinação judicial, administrativa ou regulatória, hipótese em que a parte notificará previamente a outra, na extensão permitida pela lei."]
])}
${p("6.4", "O dever de confidencialidade permanecerá vigente durante o contrato e por 5 (cinco) anos após seu término, independentemente do motivo.")}
${p("6.5", "Em caso de violação desta cláusula, a parte prejudicada poderá adotar as medidas legais cabíveis, incluindo a rescisão imediata do contrato e a indenização por perdas e danos.")}

<div class="bloco nova-pagina">${secao("07", "Rescisão e cancelamento")}
${p("7.1", "A CONTRATANTE poderá desistir do programa em até 7 (sete) dias corridos contados da assinatura deste contrato, com devolução integral dos valores pagos, desde que não tenha participado de nenhum encontro.")}</div>
${p("7.2", "Após esse prazo, ou após a participação em qualquer encontro, por se tratar de programa em grupo com vagas e agenda previamente reservadas, não haverá devolução do valor pago, salvo disposição expressa em contrário entre as partes.")}
${p("7.3", "O contrato será rescindido de pleno direito, independentemente de notificação judicial ou extrajudicial, nas seguintes hipóteses:")}
${alineas([
  ["a", "inadimplemento de qualquer obrigação por uma das partes, não regularizado em prazo razoável após notificação da parte adimplente;"],
  ["b", "violação das cláusulas de propriedade intelectual ou de confidencialidade;"],
  ["c", "conduta desrespeitosa ou prejudicial ao grupo por parte da CONTRATANTE;"],
  ["d", "decretação de falência ou recuperação judicial ou extrajudicial de qualquer das partes que comprometa o cumprimento do contrato;"],
  ["e", "caso fortuito ou força maior que inviabilize, de forma definitiva, a continuidade do programa."]
])}
${p("7.4", "Na hipótese de o CONTRATADO deixar de entregar o programa por motivo a ele imputável, a CONTRATANTE terá direito à devolução proporcional aos encontros não realizados.")}

<div class="bloco">${secao("08", "Disposições gerais")}
${p("8.1", "O CONTRATADO poderá contar com profissionais de sua equipe ou convidados para a condução de encontros, permanecendo integralmente responsável pela qualidade, sigilo e cumprimento das obrigações deste contrato.")}</div>
${p("8.2", "Para dirimir quaisquer questões oriundas deste contrato que não possam ser resolvidas de forma consensual, fica eleito o Foro da Comarca de Belém/PA, com renúncia expressa a qualquer outro, por mais privilegiado que seja.")}
${p("8.3", "O presente contrato poderá ser formalizado e assinado eletronicamente, por plataforma reconhecida no mercado que assegure a autenticidade, a integridade e a validade jurídica do documento, nos termos da Medida Provisória nº 2.200-2/2001, da Lei nº 14.063/2020 e do Código Civil. As assinaturas eletrônicas terão o mesmo valor legal das assinaturas manuscritas.")}

<div class="fecho">
${p("8.4", "E, por estarem justas e contratadas, as partes firmam o presente contrato, que passa a vigorar a partir da data de sua assinatura.")}
<p class="data">Belém/PA, ${esc(dataExtenso(contrato.dataContrato || hojeStr()))}.</p>
<table class="assinaturas"><tr>
  <td><div class="ass-linha"><div class="ass-papel">CONTRATANTE</div>${assinaturaContratante}</div></td>
  <td><div class="ass-linha"><div class="ass-papel">CONTRATADO</div><div class="ass-nome">BENEDITO JOÃO VIEGAS DE MATOS</div><div class="ass-info">CPF: 925.437.152-15</div></div></td>
</tr></table>
</div>

</td></tr></tbody></table>
</body></html>`;
}

function calcularParcelas(valorTotal, forma, valorEntrada, numParcelas, diaVencimento, dataPrimeira, parcelasPersonalizadas) {
  if (forma === "avista") {
    return [{ numero: 1, valor: valorTotal, vencimento: dataPrimeira }];
  }
  // Cartão: a operadora repassa tudo de uma vez, já sem a taxa — vira UM
  // recebimento líquido na data informada, não N parcelas.
  if (forma === "cartao") {
    return [{ numero: 1, valor: valorLiquidoCartao(valorTotal, numParcelas), vencimento: dataPrimeira }];
  }
  if (forma === "personalizada") {
    return (parcelasPersonalizadas || []).map((p, i) => ({ numero: i + 1, valor: p.valor, vencimento: p.vencimento }));
  }
  // Boleto (Fast Start, pedido de 2026-12-14): N boletos iguais, sem
  // entrada; o 1º vence na data informada e os demais no mesmo dia dos
  // meses seguintes (dia 31 vira o último dia do mês curto). O último
  // absorve o arredondamento.
  if (forma === "boleto") {
    const valorParcela = Math.round((valorTotal / numParcelas) * 100) / 100;
    const [y0, m0, d0] = dataPrimeira.split("-").map(Number);
    const parcelas = [];
    for (let i = 0; i < numParcelas; i++) {
      const mesIdx = m0 - 1 + i;
      const y = y0 + Math.floor(mesIdx / 12);
      const m = (mesIdx % 12) + 1;
      const dia = Math.min(d0, diasNoMes(y, m));
      const valor = i === numParcelas - 1 ? Math.round((valorTotal - valorParcela * (numParcelas - 1)) * 100) / 100 : valorParcela;
      parcelas.push({ numero: i + 1, valor, vencimento: `${y}-${String(m).padStart(2, "0")}-${String(dia).padStart(2, "0")}` });
    }
    return parcelas;
  }
  const parcelas = [{ numero: 0, valor: valorEntrada, vencimento: dataPrimeira }];
  const restante = Math.max(valorTotal - valorEntrada, 0);
  const valorParcela = Math.round((restante / numParcelas) * 100) / 100;
  let dataBase = new Date(dataPrimeira + "T12:00:00");
  let somaParcelas = 0;
  for (let i = 1; i <= numParcelas; i++) {
    dataBase.setMonth(dataBase.getMonth() + 1);
    const y = dataBase.getFullYear();
    const m = String(dataBase.getMonth() + 1).padStart(2, "0");
    const dia = String(Math.min(diaVencimento, diasNoMes(y, dataBase.getMonth() + 1))).padStart(2, "0");
    const valor = (i === numParcelas) ? Math.round((restante - somaParcelas) * 100) / 100 : valorParcela;
    somaParcelas += valorParcela;
    parcelas.push({ numero: i, valor, vencimento: `${y}-${m}-${dia}` });
  }
  return parcelas;
}

// "Parcelas personalizadas" — cada linha tem valor e vencimento digitados
// à mão (em vez de calculado por divisão igual), pra casos como "1º mês
// 4.000, 2º mês 4.000, 3º mês 5.000...". O DOM é a única fonte de verdade
// (não existe um array espelho) — cada linha carrega seus próprios inputs.
let parcelaPersonalizadaSeq = 0;
function linhaParcelaPersonalizadaHtml(idx, valor, vencimento) {
  return `
    <div class="row parcela-personalizada-linha" data-idx="${idx}" style="align-items:flex-end;gap:8px;margin-bottom:6px;">
      <div class="field" style="flex:1;"><label>Valor</label><input type="text" inputmode="decimal" class="mpp-valor" placeholder="0,00" value="${valor || ""}"></div>
      <div class="field" style="flex:1;"><label>Vencimento</label><input type="date" class="mpp-vencimento" value="${vencimento || ""}"></div>
      <button type="button" class="btn btn-remover-parcela-personalizada" data-idx="${idx}" style="height:38px;">×</button>
    </div>`;
}
function adicionarParcelaPersonalizada(valor, vencimento) {
  const idx = parcelaPersonalizadaSeq++;
  document.getElementById("mct-parcelas-personalizadas-lista").insertAdjacentHTML("beforeend", linhaParcelaPersonalizadaHtml(idx, valor, vencimento));
  atualizarPreviewParcelas();
}
// Ponto de partida sugerido ao escolher "personalizada" pela 1ª vez —
// Benedito pediu esse padrão específico (2 parcelas de 4.000, 2 de 5.000,
// 2 de 6.000); a pessoa edita valor/vencimento de qualquer linha depois.
const VALORES_PADRAO_PARCELAS_PERSONALIZADAS = [4000, 4000, 5000, 5000, 6000, 6000];
// JM-Scale (2026-12-17): onboarding padrão de 10 mil em 4 x 2.500. Antes
// ele herdava o padrão acima e o total aparecia como 30 mil.
const VALORES_PADRAO_ONBOARDING_SCALE = [2500, 2500, 2500, 2500];
function valoresPadraoParcelasPersonalizadas() {
  const ehScale = document.getElementById("mct-produto").value !== "fast_start" && document.getElementById("mct-tipo-contrato").value === "jm_scale";
  return ehScale ? VALORES_PADRAO_ONBOARDING_SCALE : VALORES_PADRAO_PARCELAS_PERSONALIZADAS;
}
// As linhas ainda são exatamente um dos padrões (ninguém mexeu nos valores)?
function parcelasPersonalizadasSaoPadrao() {
  const valores = lerParcelasPersonalizadasForm().map((p) => p.valor);
  return [VALORES_PADRAO_PARCELAS_PERSONALIZADAS, VALORES_PADRAO_ONBOARDING_SCALE]
    .some((padrao) => padrao.length === valores.length && padrao.every((v, i) => v === valores[i]));
}
// "Valor total" digitado com parcelas personalizadas: divide igual entre as
// linhas que já existem (a última absorve o arredondamento). Os valores de
// cada linha continuam editáveis depois.
function distribuirTotalNasParcelasPersonalizadas(total) {
  if (!document.querySelector("#mct-parcelas-personalizadas-lista .parcela-personalizada-linha")) {
    adicionarParcelaPersonalizada("", proximaDataSugeridaParcelaPersonalizada());
  }
  const campos = [...document.querySelectorAll("#mct-parcelas-personalizadas-lista .mpp-valor")];
  const valorParcela = Math.floor((total / campos.length) * 100) / 100;
  campos.forEach((campo, i) => {
    const valor = i === campos.length - 1 ? Math.round((total - valorParcela * (campos.length - 1)) * 100) / 100 : valorParcela;
    campo.value = total > 0 ? valor.toFixed(2).replace(".", ",") : "";
  });
}
function preencherPadraoParcelasPersonalizadas() {
  valoresPadraoParcelasPersonalizadas().forEach((valor) => {
    adicionarParcelaPersonalizada(String(valor.toFixed(2)).replace(".", ","), proximaDataSugeridaParcelaPersonalizada());
  });
}
function limparParcelasPersonalizadas() {
  document.getElementById("mct-parcelas-personalizadas-lista").innerHTML = "";
  parcelaPersonalizadaSeq = 0;
}
function proximaDataSugeridaParcelaPersonalizada() {
  const linhas = [...document.querySelectorAll("#mct-parcelas-personalizadas-lista .parcela-personalizada-linha")];
  const diaVenc = parseInt(document.getElementById("mct-diavencimento").value, 10) || 10;
  if (!linhas.length) return document.getElementById("mct-primeiraparcela").value || hojeStr();
  const ultimaData = linhas[linhas.length - 1].querySelector(".mpp-vencimento").value || hojeStr();
  const base = new Date(ultimaData + "T12:00:00");
  base.setMonth(base.getMonth() + 1);
  const y = base.getFullYear(), m = String(base.getMonth() + 1).padStart(2, "0");
  const dia = String(Math.min(diaVenc, diasNoMes(y, base.getMonth() + 1))).padStart(2, "0");
  return `${y}-${m}-${dia}`;
}
document.getElementById("btn-add-parcela-personalizada").addEventListener("click", () => {
  adicionarParcelaPersonalizada("", proximaDataSugeridaParcelaPersonalizada());
});
document.getElementById("mct-parcelas-personalizadas-lista").addEventListener("click", (e) => {
  const btn = e.target.closest(".btn-remover-parcela-personalizada");
  if (!btn) return;
  btn.closest(".parcela-personalizada-linha").remove();
  atualizarPreviewParcelas();
});
document.getElementById("mct-parcelas-personalizadas-lista").addEventListener("input", atualizarPreviewParcelas);

function lerParcelasPersonalizadasForm() {
  return [...document.querySelectorAll("#mct-parcelas-personalizadas-lista .parcela-personalizada-linha")].map((linha) => ({
    valor: parseMoeda(linha.querySelector(".mpp-valor").value),
    vencimento: linha.querySelector(".mpp-vencimento").value
  }));
}

function descricaoFormaPagamento(forma, valorEntrada, numParcelas) {
  if (forma === FORMA_SEM_VALOR_FIXO) return "Sem valor fixo (só remuneração variável)";
  if (forma === "avista") return "À vista";
  if (forma === "cartao") return numParcelas > 1 ? `Cartão de crédito em ${numParcelas}x sem juros` : "Cartão de crédito à vista";
  if (forma === "boleto") return `Boleto bancário em ${numParcelas}x`;
  if (forma === "personalizada") return `${numParcelas}x personalizadas`;
  return `Entrada de ${fmtMoeda(valorEntrada)} + ${numParcelas}x`;
}

function lerFormularioContrato() {
  const forma = document.getElementById("mct-forma").value;
  const parcelasPersonalizadas = forma === "personalizada" ? lerParcelasPersonalizadasForm() : [];
  return {
    valorTotal: forma === "personalizada"
      ? parcelasPersonalizadas.reduce((s, p) => s + p.valor, 0)
      : parseMoeda(document.getElementById("mct-valor").value),
    forma,
    valorEntrada: parseMoeda(document.getElementById("mct-entrada").value),
    numParcelas: forma === "personalizada" ? parcelasPersonalizadas.length
      : forma === "cartao" ? (parseInt(document.getElementById("mct-cartao-parcelas").value, 10) || 1)
      : forma === "boleto" ? (parseInt(document.getElementById("mct-boleto-parcelas").value, 10) || 2)
      : (parseInt(document.getElementById("mct-numparcelas").value, 10) || 1),
    diaVencimento: parseInt(document.getElementById("mct-diavencimento").value, 10) || 10,
    dataPrimeira: document.getElementById("mct-primeiraparcela").value || hojeStr(),
    parcelasPersonalizadas,
    produto: document.getElementById("mct-produto").value,
    tipoContrato: document.getElementById("mct-tipo-contrato").value,
    comissaoPct: parseMoeda(document.getElementById("mct-comissao-pct").value) || 4,
    // Vazio = piso padrão; "0" = sem piso (não pode cair no padrão pelo ||).
    comissaoPiso: document.getElementById("mct-comissao-piso").value.trim() === "" ? 400000
      : parseMoeda(document.getElementById("mct-comissao-piso").value),
    vigenciaMeses: parseInt(document.getElementById("mct-vigencia-meses").value, 10) || VIGENCIA_PADRAO_MESES,
    // Vazio = 60 kWp; "0" = sem limite de potência.
    comissaoKwp: document.getElementById("mct-comissao-kwp").value.trim() === "" ? 60
      : parseMoeda(document.getElementById("mct-comissao-kwp").value),
    ...lerCamposScale()
  };
}

// ═══ JM-Scale (2026-12-17) ═══
// Remuneração só variável: % do faturamento do mês conforme a faixa de
// atingimento da meta. Faixa com os dois campos vazios é ignorada; abaixo
// da primeira faixa a remuneração é 0%.
const SCALE_FAIXAS_PADRAO = [{ min: 50, pct: 3 }, { min: 70, pct: 4 }, { min: 85, pct: 5 }];
const SCALE_MARCOS_PADRAO = "abril, junho, agosto, novembro";
function lerCamposScale() {
  const faixas = [1, 2, 3].map((i) => ({
    min: document.getElementById(`mct-scale-min-${i}`).value.trim(),
    pct: document.getElementById(`mct-scale-pct-${i}`).value.trim()
  })).filter((f) => f.min !== "" || f.pct !== "")
    .map((f) => ({ min: parseMoeda(f.min), pct: parseMoeda(f.pct) }));
  return {
    scaleFaixas: faixas,
    scaleMarcos: document.getElementById("mct-scale-marcos").value.trim(),
    scaleDrePeriodo: document.getElementById("mct-scale-dre").value.trim(),
    scaleNovosCanais: document.getElementById("mct-scale-canais").value.trim(),
    scaleDiaApuracao: parseInt(document.getElementById("mct-scale-dia-apuracao").value, 10),
    scaleDiaVencimento: parseInt(document.getElementById("mct-scale-dia-vencimento").value, 10)
  };
}
// Total zero no JM-Scale = sem onboarding: o contrato sai só com os
// percentuais e não gera parcela. Nos outros tipos, zero continua erro.
const FORMA_SEM_VALOR_FIXO = "sem_valor_fixo";
function scaleSemValorFixo(f) {
  return f.produto !== "fast_start" && f.tipoContrato === "jm_scale" && !f.valorTotal;
}
// Devolve o texto do erro, ou "" se as faixas e campos estão bons.
function validarCamposScale(f) {
  const faixas = f.scaleFaixas;
  if (!faixas.length) return "Preencha ao menos uma faixa de remuneração do JM-Scale.";
  for (let i = 0; i < faixas.length; i++) {
    const { min, pct } = faixas[i];
    if (!(min > 0) || !(pct > 0)) return `Faixa ${i + 1} do JM-Scale: preencha o atingimento mínimo e o percentual, os dois maiores que zero.`;
    if (i > 0 && min <= faixas[i - 1].min) return "As faixas do JM-Scale precisam estar em ordem crescente de atingimento da meta.";
  }
  if (!f.scaleDrePeriodo) return "Informe o período da DRE que o cliente entrega antes de começar (ex: julho a novembro de 2026).";
  return validarDiasVariavel(f.scaleDiaApuracao, f.scaleDiaVencimento);
}

function atualizarPreviewParcelas() {
  if (document.getElementById("mct-forma").value === "entrada_parcelas") aplicarPadraoEntradaParcelas();
  // Bloco do cartão aparece aqui (e não só no "change" da forma) porque o
  // fechamento pelo funil e o limpar trocam a forma direto no .value.
  const ehCartao = document.getElementById("mct-forma").value === "cartao";
  const ehBoleto = document.getElementById("mct-forma").value === "boleto";
  document.getElementById("mct-bloco-cartao").style.display = ehCartao ? "flex" : "none";
  document.getElementById("mct-bloco-boleto").style.display = ehBoleto ? "flex" : "none";
  document.getElementById("mct-primeiraparcela-rotulo").textContent = ehCartao ? "Data do recebimento do cartão" : ehBoleto ? "Vencimento do 1º boleto" : "Data da 1ª parcela";
  const f = lerFormularioContrato();
  if (f.forma === "personalizada" && document.activeElement !== document.getElementById("mct-valor")) {
    document.getElementById("mct-valor").value = f.valorTotal ? String(f.valorTotal.toFixed(2)).replace(".", ",") : "";
  }
  if (!f.valorTotal) {
    document.getElementById("mct-preview-parcelas").textContent = scaleSemValorFixo(f)
      ? "Sem valor fixo: o contrato sai só com a remuneração variável, sem cláusula de onboarding e sem parcelas no sistema."
      : "";
    return;
  }
  const parcelas = calcularParcelas(f.valorTotal, f.forma, f.valorEntrada, f.numParcelas, f.diaVencimento, f.dataPrimeira, f.parcelasPersonalizadas);
  let texto;
  if (f.forma === "avista") texto = `À vista: ${fmtMoeda(parcelas[0].valor)} em ${fmtData(parcelas[0].vencimento)}.`;
  else if (f.forma === "personalizada") texto = `${parcelas.length}x personalizadas, total ${fmtMoeda(f.valorTotal)}.`;
  else if (f.forma === "boleto") texto = `${f.numParcelas} boletos de ~${fmtMoeda(parcelas[0].valor)}: o 1º em ${fmtData(parcelas[0].vencimento)}, o último em ${fmtData(parcelas[parcelas.length - 1].vencimento)}.`;
  else if (f.forma === "cartao") texto = `Cliente paga ${fmtMoeda(f.valorTotal)} em ${f.numParcelas}x no cartão. Taxa de ${String(taxaCartao(f.numParcelas)).replace(".", ",")}%: entra ${fmtMoeda(parcelas[0].valor)} no caixa em ${fmtData(parcelas[0].vencimento)}.`;
  else texto = `Entrada de ${fmtMoeda(parcelas[0].valor)} em ${fmtData(parcelas[0].vencimento)} + ${f.numParcelas}x de ~${fmtMoeda(parcelas[1] ? parcelas[1].valor : 0)}, todo dia ${f.diaVencimento}.`;
  document.getElementById("mct-preview-parcelas").textContent = texto;
}
["mct-valor", "mct-forma", "mct-entrada", "mct-numparcelas", "mct-diavencimento", "mct-primeiraparcela"].forEach((id) => {
  document.getElementById(id).addEventListener("input", () => {
    // Editar entrada/nº de parcelas à mão desliga a sugestão automática
    // ANTES de recalcular o preview, senão o 1º caractere digitado seria
    // sobrescrito pelo valor sugerido no mesmo evento.
    if (id === "mct-entrada" || id === "mct-numparcelas") parcelamentoAutoPreenchido = false;
    atualizarPreviewParcelas();
  });
  document.getElementById(id).addEventListener("change", atualizarPreviewParcelas);
});
document.getElementById("mct-valor").addEventListener("input", (e) => {
  if (document.getElementById("mct-forma").value !== "personalizada") return;
  distribuirTotalNasParcelasPersonalizadas(parseMoeda(e.target.value));
  atualizarPreviewParcelas();
});
document.getElementById("mct-valor").addEventListener("blur", () => {
  if (document.getElementById("mct-forma").value === "personalizada") atualizarPreviewParcelas();
});
// Enquanto true, "entrada" e "nº de parcelas" ainda não foram editados à
// mão — o sistema pode continuar sugerindo entrada = 1/6 do valor total e
// 5 parcelas (6 pagamentos iguais no total) sempre que o valor mudar.
// Vira false assim que a pessoa mexe em qualquer um dos dois campos, e aí
// para de sugerir/sobrescrever o que ela já ajustou.
let parcelamentoAutoPreenchido = true;
function aplicarPadraoEntradaParcelas() {
  if (!parcelamentoAutoPreenchido) return;
  const total = parseMoeda(document.getElementById("mct-valor").value);
  document.getElementById("mct-numparcelas").value = 5;
  const entradaSugerida = total > 0 ? Math.round((total / 6) * 100) / 100 : 0;
  document.getElementById("mct-entrada").value = entradaSugerida ? String(entradaSugerida.toFixed(2)).replace(".", ",") : "";
}
document.getElementById("mct-forma").addEventListener("change", (e) => {
  const forma = e.target.value;
  document.getElementById("mct-linha-parcelamento").style.display = forma === "entrada_parcelas" ? "flex" : "none";
  document.getElementById("mct-bloco-personalizadas").style.display = forma === "personalizada" ? "block" : "none";
  document.getElementById("mct-valor").readOnly = false;
  if (forma === "personalizada" && !document.querySelectorAll("#mct-parcelas-personalizadas-lista .parcela-personalizada-linha").length) {
    preencherPadraoParcelasPersonalizadas();
  }
  atualizarPreviewParcelas();
});
// Mostra o bloco de campos do tipo escolhido (comissão ou JM-Scale); no
// Fast Start nenhum dos dois aparece.
function aplicarTipoContrato() {
  const ehFastStart = document.getElementById("mct-produto").value === "fast_start";
  const tipo = document.getElementById("mct-tipo-contrato").value;
  document.getElementById("mct-bloco-comissao").style.display = !ehFastStart && tipo === "consultoria_comissao" ? "block" : "none";
  document.getElementById("mct-bloco-scale").style.display = !ehFastStart && tipo === "jm_scale" ? "block" : "none";
}
function limparCamposScale() {
  SCALE_FAIXAS_PADRAO.forEach((f, i) => {
    document.getElementById(`mct-scale-min-${i + 1}`).value = String(f.min);
    document.getElementById(`mct-scale-pct-${i + 1}`).value = String(f.pct);
  });
  document.getElementById("mct-scale-marcos").value = SCALE_MARCOS_PADRAO;
  document.getElementById("mct-scale-dre").value = "";
  document.getElementById("mct-scale-canais").value = "";
  document.getElementById("mct-scale-dia-apuracao").value = String(SCALE_DIA_APURACAO_PADRAO);
  document.getElementById("mct-scale-dia-vencimento").value = String(SCALE_DIA_VENCIMENTO_PADRAO);
}
document.getElementById("mct-tipo-contrato").addEventListener("change", (e) => {
  // O JM-Scale é de 12 meses; só troca se a vigência ainda estiver no padrão.
  const vigencia = document.getElementById("mct-vigencia-meses");
  if (e.target.value === "jm_scale" && parseInt(vigencia.value, 10) === VIGENCIA_PADRAO_MESES) vigencia.value = 12;
  aplicarTipoContrato();
  const forma = document.getElementById("mct-forma");
  if (forma.value === "personalizada" && parcelasPersonalizadasSaoPadrao()) {
    limparParcelasPersonalizadas();
    preencherPadraoParcelasPersonalizadas();
  } else if (e.target.value === "jm_scale" && !parseMoeda(document.getElementById("mct-valor").value)) {
    forma.value = "personalizada";
    forma.dispatchEvent(new Event("change"));
  }
});

// Preço de tabela do Fast Start (2026-10-19), só pra sugerir no formulário.
const PRECO_FAST_START = 4997;
document.getElementById("mct-cartao-parcelas").innerHTML = Array.from({ length: 18 }, (_, i) => i + 1)
  .map((n) => `<option value="${n}">${n === 1 ? "1x (à vista)" : `${n}x`} — taxa ${String(taxaCartao(n)).replace(".", ",")}%</option>`).join("");
document.getElementById("mct-cartao-parcelas").value = 12;
document.getElementById("mct-cartao-parcelas").addEventListener("change", atualizarPreviewParcelas);
const BOLETO_PARCELAS_PADRAO = 12;
document.getElementById("mct-boleto-parcelas").innerHTML = Array.from({ length: 11 }, (_, i) => i + 2)
  .map((n) => `<option value="${n}">${n}x</option>`).join("");
document.getElementById("mct-boleto-parcelas").value = BOLETO_PARCELAS_PADRAO;
document.getElementById("mct-boleto-parcelas").addEventListener("change", atualizarPreviewParcelas);
// Fast Start tem um modelo só (sem "tipo de contrato") e se vende à vista
// (PIX), no cartão parcelado (decisão dele em 2026-10-19) ou no boleto
// parcelado de 2 a 12x (pedido de 2026-12-14), sem entrada + parcelas.
// Cartão e boleto são só do Fast Start: a cláusula de pagamento da
// Jornada não tem texto para eles.
const FORMAS_POR_PRODUTO = {
  jornada: ["avista", "entrada_parcelas", "personalizada"],
  fast_start: ["avista", "cartao", "boleto"]
};
function aplicarProdutoContrato() {
  const produto = document.getElementById("mct-produto").value;
  const ehFastStart = produto === "fast_start";
  const forma = document.getElementById("mct-forma");
  const valor = document.getElementById("mct-valor");
  document.getElementById("mct-bloco-tipo").style.display = ehFastStart ? "none" : "block";
  document.getElementById("mct-bloco-vigencia").style.display = ehFastStart ? "none" : "block";
  aplicarTipoContrato();
  const permitidas = FORMAS_POR_PRODUTO[produto];
  forma.querySelectorAll("option").forEach((o) => {
    o.hidden = !permitidas.includes(o.value);
    o.disabled = o.hidden;
  });
  if (!permitidas.includes(forma.value)) { forma.value = "avista"; forma.dispatchEvent(new Event("change")); }
  if (ehFastStart && !valor.value) valor.value = PRECO_FAST_START.toFixed(2).replace(".", ",");
  atualizarPreviewParcelas();
}
document.getElementById("mct-produto").addEventListener("change", aplicarProdutoContrato);

function limparFormularioContrato() {
  ["mct-valor", "mct-entrada", "mct-telefone", "mct-email", "mct-cpfcnpj", "mct-endereco-busca", "mct-representante-nome", "mct-representante-cpf", "mct-comissao-pct", "mct-comissao-piso", "mct-comissao-kwp"].forEach((id) => (document.getElementById(id).value = ""));
  atualizarBlocoRepresentanteContrato();
  document.getElementById("mct-tipo-contrato").value = "padrao";
  document.getElementById("mct-vigencia-meses").value = VIGENCIA_PADRAO_MESES;
  limparCamposScale();
  aplicarTipoContrato();
  document.getElementById("mct-produto").value = "jornada";
  document.getElementById("mct-cartao-parcelas").value = 12;
  document.getElementById("mct-boleto-parcelas").value = BOLETO_PARCELAS_PADRAO;
  comboContrato.reset();
  parcelamentoAutoPreenchido = true;
  document.getElementById("mct-numparcelas").value = 1;
  document.getElementById("mct-diavencimento").value = 10;
  document.getElementById("mct-forma").value = "avista";
  document.getElementById("mct-valor").readOnly = false;
  document.getElementById("mct-linha-parcelamento").style.display = "none";
  document.getElementById("mct-bloco-personalizadas").style.display = "none";
  limparParcelasPersonalizadas();
  aplicarProdutoContrato();
  document.getElementById("mct-preview-parcelas").textContent = "";
}

// "todos os dados de todas as tabelas que faltam" pro contrato — telefone,
// CPF/CNPJ e endereço do cliente. Só preenche o que já existe; o que
// faltar fica em branco pra pessoa completar ali mesmo, na hora de gerar
// (e é obrigatório — ver gerarContrato()).
function preencherCamposFaltantesContrato(clienteId) {
  const cliente = STATE.clientes.find((c) => c.id === clienteId);
  document.getElementById("mct-telefone").value = cliente ? (cliente.telefone || "") : "";
  document.getElementById("mct-email").value = cliente ? (cliente.email || "") : "";
  document.getElementById("mct-cpfcnpj").value = cliente ? (cliente.cpfCnpj || "") : "";
  document.getElementById("mct-endereco-busca").value = cliente ? (cliente.endereco || "") : "";
  document.getElementById("mct-representante-nome").value = cliente ? (cliente.representanteNome || "") : "";
  document.getElementById("mct-representante-cpf").value = cliente ? (cliente.representanteCpf || "") : "";
  atualizarBlocoRepresentanteContrato();
  // O produto do lead já vem marcado; dá pra trocar antes de gerar.
  if (cliente) {
    document.getElementById("mct-produto").value = produtoDe(cliente);
    aplicarProdutoContrato();
  }
}
wireMascaraCpfCnpj("mct-cpfcnpj");
wireMascaraCpfCnpj("mct-representante-cpf");
const atualizarBlocoRepresentanteContrato = wireBlocoRepresentante("mct-cpfcnpj", "mct-bloco-representante");
criarBuscaEndereco("mct-endereco-busca", "mct-endereco-dropdown");

document.getElementById("btn-novo-contrato").addEventListener("click", () => {
  pendingContratoOportunidadeId = null;
  pendingContratoEtapaFechamentoId = null;
  limparFormularioContrato();
  document.getElementById("mct-data-contrato").value = hojeStr();
  document.getElementById("mct-primeiraparcela").value = hojeStr();
  document.getElementById("mct-linha-parcelamento").style.display = "none";
  abrirModal("modal-contrato");
});

document.getElementById("btn-gerar-contrato").addEventListener("click", gerarContrato);
async function gerarContrato() {
  const clienteSelecionado = comboContrato.clienteSelecionado;
  if (!clienteSelecionado) { mostrarErro("Selecione um cliente da lista, ou clique em \"+ Criar cliente\" pra cadastrar um novo."); return; }
  const f = lerFormularioContrato();
  const semValorFixo = scaleSemValorFixo(f);
  if (!f.valorTotal && !semValorFixo) { mostrarErro("Informe o valor total."); return; }
  if (f.produto !== "fast_start" && f.tipoContrato === "jm_scale") {
    const erroScale = validarCamposScale(f);
    if (erroScale) { mostrarErro(erroScale); return; }
  }
  // JM-Scale com total zero: contrato só de remuneração variável, sem
  // nenhuma parcela no sistema (pedido de 2026-12-17).
  if (semValorFixo) Object.assign(f, { forma: FORMA_SEM_VALOR_FIXO, numParcelas: 0, valorEntrada: 0, parcelasPersonalizadas: [] });
  if (f.forma === "personalizada" && f.parcelasPersonalizadas.some((p) => !p.valor || !p.vencimento)) {
    mostrarErro("Preencha valor e vencimento de todas as parcelas personalizadas.");
    return;
  }

  // Telefone, CPF/CNPJ e endereço são obrigatórios pra gerar o contrato —
  // o card só sai da etapa de origem depois de passar por aqui.
  const telefoneContrato = document.getElementById("mct-telefone").value.trim();
  const cpfCnpjContrato = document.getElementById("mct-cpfcnpj").value.trim();
  const enderecoContrato = document.getElementById("mct-endereco-busca").value.trim();
  if (!telefoneContrato) { mostrarErro("Telefone é obrigatório pra gerar o contrato."); return; }
  if (!cpfCnpjContrato) { mostrarErro("CPF ou CNPJ é obrigatório pra gerar o contrato."); return; }
  if (!enderecoContrato) { mostrarErro("Endereço é obrigatório pra gerar o contrato."); return; }

  // Cliente pessoa jurídica (CNPJ) precisa de um representante legal
  // qualificado no contrato — pessoa física não (ela mesma assina).
  const representanteNomeContrato = document.getElementById("mct-representante-nome").value.trim();
  const representanteCpfContrato = document.getElementById("mct-representante-cpf").value.trim();
  const clienteEhPj = apenasDigitos(cpfCnpjContrato).length > 11;
  if (clienteEhPj && !representanteNomeContrato) { mostrarErro("Nome do representante legal é obrigatório pra CNPJ."); return; }
  if (clienteEhPj && !representanteCpfContrato) { mostrarErro("CPF do representante legal é obrigatório pra CNPJ."); return; }

  const parcelasCalc = semValorFixo ? [] : calcularParcelas(f.valorTotal, f.forma, f.valorEntrada, f.numParcelas, f.diaVencimento, f.dataPrimeira, f.parcelasPersonalizadas);

  try {
    // Pré-preenchido a partir de uma oportunidade sem clienteId (dado
    // antigo) ainda pode cair aqui sem id — busca/cria pelo nome nesse
    // caso; senão, a seleção do combobox já é confiável.
    const cliente = clienteSelecionado.id ? clienteSelecionado : await encontrarOuCriarCliente(clienteSelecionado.nome, "");

    // "todos os dados que faltam pro contrato" — completa o cadastro do
    // cliente com o que estava em branco (nunca sobrescreve o que já
    // existia).
    const emailContrato = document.getElementById("mct-email").value.trim();
    const clienteAtual = STATE.clientes.find((c) => c.id === cliente.id);
    const patchCliente = {};
    if (telefoneContrato && !(clienteAtual && clienteAtual.telefone)) patchCliente.telefone = telefoneContrato;
    if (emailContrato && !(clienteAtual && clienteAtual.email)) patchCliente.email = emailContrato;
    if (cpfCnpjContrato && !(clienteAtual && clienteAtual.cpfCnpj)) patchCliente.cpfCnpj = cpfCnpjContrato;
    if (enderecoContrato && !(clienteAtual && clienteAtual.endereco)) patchCliente.endereco = enderecoContrato;
    if (representanteNomeContrato && !(clienteAtual && clienteAtual.representanteNome)) patchCliente.representanteNome = representanteNomeContrato;
    if (representanteCpfContrato && !(clienteAtual && clienteAtual.representanteCpf)) patchCliente.representanteCpf = representanteCpfContrato;
    if (Object.keys(patchCliente).length) await updateDoc(doc(db, "clientes", cliente.id), patchCliente);

    // Pro texto do PDF, usa sempre o que está no formulário agora (mais
    // recente que o "cliente" selecionado no combobox, que pode não ter
    // esses campos se acabaram de ser preenchidos aqui pela 1ª vez).
    const clienteParaPdf = {
      nome: cliente.nome, cpfCnpj: cpfCnpjContrato, endereco: enderecoContrato,
      representanteNome: representanteNomeContrato, representanteCpf: representanteCpfContrato,
      telefone: telefoneContrato, email: emailContrato
    };

    // "dataContrato" (data da assinatura, editável) é o que conta pro
    // faturamento do período — "dataGeracao" continua sendo o timestamp
    // real de quando o registro foi lançado no sistema, só pra auditoria.
    // Lançar um contrato antigo hoje não deveria contar como faturamento
    // deste mês.
    const dataContrato = document.getElementById("mct-data-contrato").value || hojeStr();
    const ehFastStart = f.produto === "fast_start";
    const ehComissao = !ehFastStart && f.tipoContrato === "consultoria_comissao";
    const ehScale = !ehFastStart && f.tipoContrato === "jm_scale";
    const camposScale = ehScale
      ? { scaleFaixas: f.scaleFaixas, scaleMarcos: f.scaleMarcos, scaleDrePeriodo: f.scaleDrePeriodo, scaleNovosCanais: f.scaleNovosCanais,
          scaleDiaApuracao: f.scaleDiaApuracao, scaleDiaVencimento: f.scaleDiaVencimento }
      : {};
    const contratoRef = await addDoc(collection(db, "contratos"), {
      oportunidadeId: pendingContratoOportunidadeId || null,
      clienteId: cliente.id, clienteNome: cliente.nome,
      valorTotal: f.valorTotal, formaPagamento: f.forma,
      valorEntrada: f.forma === "entrada_parcelas" ? f.valorEntrada : 0,
      numParcelas: f.forma === "avista" ? 1 : f.numParcelas,
      diaVencimento: f.diaVencimento, dataContrato,
      produto: f.produto,
      tipoContrato: ehFastStart ? null : f.tipoContrato,
      vigenciaMeses: ehFastStart ? null : f.vigenciaMeses,
      ...(ehComissao ? { comissaoPct: f.comissaoPct, comissaoPiso: f.comissaoPiso, comissaoKwp: f.comissaoKwp } : {}),
      ...camposScale,
      // A taxa fica gravada no contrato: se a tabela da maquininha mudar
      // depois, o histórico continua mostrando o que foi cobrado na época.
      ...(f.forma === "cartao" ? { taxaCartaoPct: taxaCartao(f.numParcelas), valorLiquidoCartao: parcelasCalc[0].valor } : {}),
      dataGeracao: serverTimestamp(), pdfUrl: null, pdfFileId: null, status: "ativo"
    });

    for (const p of parcelasCalc) {
      await addDoc(collection(db, "parcelas"), {
        contratoId: contratoRef.id, clienteId: cliente.id, clienteNome: cliente.nome,
        numero: p.numero, valor: p.valor, vencimento: p.vencimento,
        status: "esperado", dataPagamento: null, createdAt: serverTimestamp()
      });
    }

    const primeiraEtapaAdmin = [...STATE.etapasAdmin].sort((a, b) => a.ordem - b.ordem)[0];
    if (primeiraEtapaAdmin) {
      await addDoc(collection(db, "cardsAdmin"), {
        contratoId: contratoRef.id, clienteId: cliente.id, clienteNome: cliente.nome,
        valorTotal: f.valorTotal, etapa: primeiraEtapaAdmin.id,
        dataEntrouEtapa: serverTimestamp(), createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
        etapasPassadas: [primeiraEtapaAdmin.id], transicoes: [{ etapa: primeiraEtapaAdmin.id, em: Timestamp.now() }]
      });
    }

    if (pendingContratoOportunidadeId) {
      const opOrigem = STATE.oportunidades.find((o) => o.id === pendingContratoOportunidadeId);
      const { etapasPassadas, transicoes } = await proximaTransicao("oportunidades",
        opOrigem || { id: pendingContratoOportunidadeId, etapa: null }, pendingContratoEtapaFechamentoId);
      await updateDoc(doc(db, "oportunidades", pendingContratoOportunidadeId), {
        etapa: pendingContratoEtapaFechamentoId, dataEntrouEtapa: serverTimestamp(), fechada: true, contratoId: contratoRef.id, updatedAt: serverTimestamp(),
        etapasPassadas, transicoes
      });
    }

    // Contrato, parcelas e card administrativo já estão salvos — o resto
    // (gerar o PDF) fica pra depois, em segundo plano, porque a chamada ao
    // Apps Script (Docs → PDF → Drive) pode levar vários segundos e não
    // deveria travar o modal esperando isso.
    fecharModal("modal-contrato");
    limparFormularioContrato();
    pendingContratoOportunidadeId = null;
    pendingContratoEtapaFechamentoId = null;
    mostrarToast("Contrato criado.");

    const contratoParaPdf = {
      valorTotal: f.valorTotal, formaPagamento: f.forma, valorEntrada: f.valorEntrada, numParcelas: f.numParcelas, dataContrato,
      produto: f.produto, tipoContrato: ehFastStart ? null : f.tipoContrato, vigenciaMeses: f.vigenciaMeses,
      comissaoPct: f.comissaoPct, comissaoPiso: f.comissaoPiso, comissaoKwp: f.comissaoKwp,
      ...camposScale
    };
    gerarPdfContratoEmSegundoPlano(contratoRef.id, cliente.nome, contratoParaPdf, (logo) => montarHtmlContrato(
      clienteParaPdf,
      contratoParaPdf,
      parcelasCalc,
      logo
    ));
  } catch (err) {
    mostrarErro("Não foi possível gerar o contrato: " + err.message);
  }
}

// Roda depois que o modal já fechou — por isso não é "await"ado por
// gerarContrato(). O pequeno atraso antes do "Gerando PDF..." é só pra dar
// tempo do toast "Contrato criado." aparecer antes de ser substituído.
async function gerarPdfContratoEmSegundoPlano(contratoId, clienteNome, contrato, montarHtml) {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  mostrarToast(`Gerando PDF do contrato de ${clienteNome}...`);
  try {
    const logo = await carregarLogosContrato(contrato);
    const resp = await chamarAppsScript("gerarContratoPDF", { html: montarHtml(logo), clienteNome });
    await updateDoc(doc(db, "contratos", contratoId), { pdfUrl: resp.url, pdfFileId: resp.fileId || null });
    mostrarToast(`PDF do contrato de ${clienteNome} criado.`);
  } catch (err) {
    mostrarErro(`Contrato de ${clienteNome} criado, mas o PDF não pôde ser gerado: ` + err.message);
  }
}

// Drive expõe o mesmo arquivo em URLs diferentes conforme o uso: "/preview"
// funciona embutido num iframe (não força download, mostra visor nativo do
// Drive), e "uc?export=download" força o download direto do arquivo. As
// duas exigem que o arquivo esteja compartilhado "qualquer pessoa com o
// link" — já é o que o Code.gs configura ao gerar o PDF.
function linksPdfDrive(fileId) {
  if (!fileId) return null;
  return {
    preview: `https://drive.google.com/file/d/${fileId}/preview`,
    download: `https://drive.google.com/uc?export=download&id=${fileId}`
  };
}

document.getElementById("contr-busca").addEventListener("input", (e) => {
  STATE.buscaContratos = e.target.value || "";
  renderTabelaContratos();
});
document.querySelectorAll("#contr-filtro-situacao .view-toggle-btn").forEach((btn) => btn.addEventListener("click", () => {
  STATE.filtroSituacaoContratos = btn.dataset.situacao;
  document.querySelectorAll("#contr-filtro-situacao .view-toggle-btn").forEach((b) => b.classList.toggle("active", b === btn));
  renderTabelaContratos();
}));
document.getElementById("contr-filtro-assinatura").addEventListener("change", (e) => {
  STATE.filtroAssinaturaContratos = e.target.value || "todas";
  renderTabelaContratos();
});

function formaPagamentoLabel(c) {
  if (c.formaPagamento === FORMA_SEM_VALOR_FIXO) return "Só variável";
  if (c.formaPagamento === "cartao") return `Cartão ${c.numParcelas}x`;
  if (c.formaPagamento === "boleto") return `Boleto ${c.numParcelas}x`;
  return c.formaPagamento === "avista" ? "À vista" : c.formaPagamento === "personalizada" ? `${c.numParcelas}x personalizadas` : `Entrada + ${c.numParcelas}x`;
}
function statusContrato(c) { return c.status === "cancelado" ? "cancelado" : "ativo"; }

// Situação só da tela de Contratos (decisão de 2026-12-18): inativo é o
// cancelado (distrato) ou o que já passou da vigência. Não troca o
// statusContrato acima, que segura cobrança e distrato: contrato vencido com
// parcela em aberto continua sendo cobrado. Vigência: a do contrato
// (ausente = 6) na Jornada; 3 meses no Fast Start, como diz a cláusula 2.1
// do modelo, contados aqui da data do contrato.
const VIGENCIA_FAST_START_MESES = 3;
function fimVigenciaContrato(c) {
  const inicio = dataContratoDe(c);
  if (!inicio) return "";
  const meses = produtoDe(c) === "fast_start" ? VIGENCIA_FAST_START_MESES : (parseInt(c.vigenciaMeses, 10) || VIGENCIA_PADRAO_MESES);
  const [a, m, d] = inicio.split("-").map(Number);
  const fim = new Date(a, m - 1 + meses, d);
  if (fim.getDate() !== d) fim.setDate(0); // 31/08 + 6 meses = 28/02, não 03/03
  return `${fim.getFullYear()}-${String(fim.getMonth() + 1).padStart(2, "0")}-${String(fim.getDate()).padStart(2, "0")}`;
}
function situacaoContrato(c) {
  if (statusContrato(c) === "cancelado") return { ativo: false, motivo: "Cancelado" };
  const fim = fimVigenciaContrato(c);
  if (fim && fim < hojeStr()) return { ativo: false, motivo: `Vigência encerrada em ${fmtData(fim)}`, curto: "Vencido" };
  return { ativo: true, motivo: fim ? `Em vigência até ${fmtData(fim)}` : "Em vigência" };
}

// Assinatura (pedido de 2026-12-18): o status vem da Autentique, do último
// documento enviado, seja por e-mail ou pelo link no WhatsApp. Contrato sem
// envio registrado não é "não assinado": pode ter sido assinado no papel.
const LABEL_STATUS_ASSINATURA = {
  enviado: "Aguardando assinatura", visualizado: "Visualizado, sem assinar",
  assinado: "Assinado", recusado: "Recusado", sem_envio: "Sem envio registrado"
};
function statusAssinaturaDe(c) {
  if (!c.autentiqueDocId && !c.linkAssinatura) return "sem_envio";
  return LABEL_STATUS_ASSINATURA[c.statusAssinatura] ? c.statusAssinatura : "enviado";
}
// Contrato cancelado não espera mais assinatura de ninguém.
function aguardaAssinatura(c) {
  return statusContrato(c) === "ativo" && ["enviado", "visualizado"].includes(statusAssinaturaDe(c));
}
function canalAssinaturaDe(c) {
  if (c.canalAssinatura) return c.canalAssinatura;
  const cliente = STATE.clientes.find((x) => x.id === c.clienteId);
  return cliente && cliente.email ? "email" : "whatsapp";
}
function celulaAssinaturaContrato(c) {
  const st = statusAssinaturaDe(c);
  if (st === "sem_envio") return `<span class="hint">Sem envio registrado</span>`;
  const canal = canalAssinaturaDe(c) === "email" ? "e-mail" : "WhatsApp";
  const cor = st === "assinado" ? "sla-verde" : st === "recusado" ? "sla-vermelho" : "sla-amarelo";
  const quando = st === "assinado" ? `em ${fmtDataHora(c.assinadoEm)}`
    : st === "recusado" ? `em ${fmtDataHora(c.recusadoEm)}`
    : st === "visualizado" && c.visualizadoEm ? `abriu ${fmtDataHora(c.visualizadoEm)}`
    : `enviado ${fmtDataHora(c.enviadoAssinaturaEm)}`;
  return `<span class="sla-badge ${cor}">${esc(LABEL_STATUS_ASSINATURA[st])}</span><div class="hint" style="margin-top:4px;">${esc(quando)} · ${canal}</div>`;
}

// Consulta a Autentique pelo Code.gs (só leitura) e grava no contrato a data
// em que o cliente assinou. Roda ao abrir Contratos e quando os contratos
// carregam com a tela aberta, no máximo a cada 5 minutos e uma por vez: a
// gravação dispara o snapshot, que volta aqui e para no intervalo.
let consultaAssinaturaEmAndamento = false;
let ultimaConsultaAssinatura = 0;
async function atualizarStatusAssinaturas({ forcar = false, ids = null } = {}) {
  const telaAberta = document.getElementById("view-contratos")?.classList.contains("active");
  if (consultaAssinaturaEmAndamento || (!forcar && (!telaAberta || Date.now() - ultimaConsultaAssinatura < 5 * 60 * 1000))) return;
  const pendentes = STATE.contratos.filter((c) => c.autentiqueDocId && (!ids || ids.includes(c.id))
    && (forcar || !["assinado", "recusado"].includes(c.statusAssinatura)));
  if (!pendentes.length) { if (forcar) mostrarToast("Nada para consultar na Autentique."); return; }
  consultaAssinaturaEmAndamento = true;
  ultimaConsultaAssinatura = Date.now();
  try {
    const resp = await chamarAppsScript("statusAssinaturas", {
      itens: pendentes.map((c) => {
        const cliente = STATE.clientes.find((x) => x.id === c.clienteId);
        return { contratoId: c.id, docId: c.autentiqueDocId, publicId: c.autentiquePublicId || null,
          email: c.canalAssinatura ? (c.emailAssinatura || "") : ((cliente && cliente.email) || "") };
      })
    });
    let falhas = 0;
    for (const s of resp.status || []) {
      const c = STATE.contratos.find((x) => x.id === s.contratoId);
      if (!c) continue;
      if (s.erro) { falhas++; console.warn("Assinatura de", c.clienteNome, "-", s.erro); continue; }
      const novo = s.assinadoEm ? "assinado" : s.recusadoEm ? "recusado" : s.visualizadoEm ? "visualizado" : "enviado";
      const mudou = novo !== c.statusAssinatura || (s.assinadoEm || null) !== (c.assinadoEm || null)
        || (s.visualizadoEm || null) !== (c.visualizadoEm || null) || (s.recusadoEm || null) !== (c.recusadoEm || null);
      if (mudou) {
        await updateDoc(doc(db, "contratos", c.id), {
          statusAssinatura: novo, assinadoEm: s.assinadoEm || null,
          visualizadoEm: s.visualizadoEm || null, recusadoEm: s.recusadoEm || null
        });
      }
    }
    if (forcar) mostrarToast(falhas ? `Status atualizado, com ${falhas} contrato(s) sem resposta da Autentique.` : "Status da assinatura atualizado.");
  } catch (err) {
    if (forcar) mostrarErro("Não foi possível consultar a Autentique: " + err.message);
    else console.warn("Consulta de assinaturas:", err.message);
  } finally {
    consultaAssinaturaEmAndamento = false;
  }
}

// Cobrança pela tela de Contratos (pedido de 2026-12-14): o botão cobra a
// parcela em aberto mais antiga do contrato (vencida primeiro, senão a
// próxima), pelo mesmo cobrarParcela do Painel Financeiro. Cartão fica de
// fora: a parcela dele é o repasse da operadora, não dívida do cliente.
function parcelaParaCobrar(c) {
  if (statusContrato(c) !== "ativo" || c.formaPagamento === "cartao") return null;
  return STATE.parcelas
    .filter((p) => p.contratoId === c.id && p.status === "esperado" && p.vencimento)
    .sort((a, b) => a.vencimento.localeCompare(b.vencimento))[0] || null;
}
function celulaCobrancaContrato(c) {
  const p = parcelaParaCobrar(c);
  if (!p) return "—";
  const rotulo = p.tipo === "variavel" ? rotuloParcela(p).toLowerCase() : p.numero === 0 ? "entrada" : `parcela ${p.numero}`;
  const vencida = p.vencimento < hojeStr();
  return `<button class="btn-small" title="${vencida ? "Vencida" : "Vence"} em ${fmtData(p.vencimento)}" onclick="event.stopPropagation();window.__jm.cobrarParcela('${p.id}',this)">Cobrar ${rotulo}</button>`;
}

function renderTabelaContratos() {
  const termoBusca = STATE.buscaContratos.trim().toLowerCase();
  const doProduto = STATE.contratos.filter((c) => passaFiltroProduto(produtoDe(c)));
  const daBusca = !termoBusca ? doProduto : doProduto.filter((c) => {
    const sit = situacaoContrato(c);
    const alvo = [
      c.clienteNome, PRODUTOS[produtoDe(c)], String(c.valorTotal || ""), fmtMoeda(c.valorTotal), formaPagamentoLabel(c),
      sit.ativo ? "ativo" : "inativo", sit.motivo, fmtData(dataContratoDe(c)),
      LABEL_STATUS_ASSINATURA[statusAssinaturaDe(c)], c.assinadoEm ? fmtDataHora(c.assinadoEm) : ""
    ].join(" ").toLowerCase();
    return alvo.includes(termoBusca);
  });
  // Filtro de assinatura antes da situação: os cards de ativos e inativos
  // contam os dois lados mesmo com o filtro de situação ligado.
  const fAss = STATE.filtroAssinaturaContratos;
  const daAssinatura = fAss === "todas" ? daBusca
    : daBusca.filter((c) => fAss === "aguardando" ? aguardaAssinatura(c) : statusAssinaturaDe(c) === fAss);
  const contratosAtivos = daAssinatura.filter((c) => situacaoContrato(c).ativo);
  const contratosInativos = daAssinatura.filter((c) => !situacaoContrato(c).ativo);
  const fSit = STATE.filtroSituacaoContratos;
  const contratosVisiveis = fSit === "ativos" ? contratosAtivos : fSit === "inativos" ? contratosInativos : daAssinatura;

  const hoje = hojeStr();
  const idsVisiveis = new Set(contratosVisiveis.map((c) => c.id));
  const parcelasVisiveis = STATE.parcelas.filter((p) => idsVisiveis.has(p.contratoId));
  const parcelasVencidas = parcelasVisiveis.filter((p) => p.status === "esperado" && p.vencimento && p.vencimento < hoje);
  const somar = (lista) => lista.reduce((s, p) => s + (Number(p.valor) || 0), 0);
  const aguardando = contratosVisiveis.filter(aguardaAssinatura);
  const cancelados = contratosInativos.filter((c) => statusContrato(c) === "cancelado").length;

  const nomeClienteDaParcela = (p) => { const c = STATE.contratos.find((x) => x.id === p.contratoId); return c ? c.clienteNome : "—"; };
  const linhaListaContrato = (c) => [esc(c.clienteNome), fmtMoeda(c.valorTotal), formaPagamentoLabel(c), esc(situacaoContrato(c).motivo)];
  const colunasLista = ["Cliente", "Valor total", "Forma de pagamento", "Situação"];
  CACHE_LISTA_KPI.contratosParcelasAtraso = { titulo: "Parcelas em atraso", subtitulo: `${parcelasVencidas.length} parcela(s)`, colunas: ["Cliente", "Valor", "Vencimento"], linhas: parcelasVencidas.map((p) => [esc(nomeClienteDaParcela(p)), fmtMoeda(p.valor), fmtData(p.vencimento)]) };
  CACHE_LISTA_KPI.contratosTotal = { titulo: "Total contratado", subtitulo: `${contratosVisiveis.length} contrato(s)`, colunas: colunasLista, linhas: contratosVisiveis.map(linhaListaContrato) };
  CACHE_LISTA_KPI.contratosAtivos = { titulo: "Contratos ativos", subtitulo: `${contratosAtivos.length} contrato(s)`, colunas: colunasLista, linhas: contratosAtivos.map(linhaListaContrato) };
  CACHE_LISTA_KPI.contratosInativos = { titulo: "Contratos inativos", subtitulo: `${contratosInativos.length} contrato(s)`, colunas: colunasLista, linhas: contratosInativos.map(linhaListaContrato) };
  CACHE_LISTA_KPI.contratosAguardando = { titulo: "Aguardando assinatura", subtitulo: `${aguardando.length} contrato(s)`, colunas: ["Cliente", "Status", "Enviado em", "Canal"], linhas: aguardando.map((c) => [esc(c.clienteNome), esc(LABEL_STATUS_ASSINATURA[statusAssinaturaDe(c)]), esc(fmtDataHora(c.enviadoAssinaturaEm)), canalAssinaturaDe(c) === "email" ? "E-mail" : "WhatsApp"]) };

  document.getElementById("contratos-kpis").innerHTML = `
    <div class="kpi-card negative"><div class="label">Parcelas em atraso</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('contratosParcelasAtraso')">${fmtMoeda(somar(parcelasVencidas))}</div><div class="sub">${parcelasVencidas.length} parcela(s) vencida(s) e não pagas</div></div>
    <div class="kpi-card"><div class="label">Total contratado</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('contratosTotal')">${fmtMoeda(contratosVisiveis.reduce((s, c) => s + (Number(c.valorTotal) || 0), 0))}</div><div class="sub">soma do valor total dos contratos</div></div>
    <div class="kpi-card positive"><div class="label">Contratos ativos</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('contratosAtivos')">${contratosAtivos.length}</div><div class="sub">de ${daAssinatura.length} no total, em vigência</div></div>
    <div class="kpi-card"><div class="label">Contratos inativos</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('contratosInativos')">${contratosInativos.length}</div><div class="sub">${cancelados} cancelado(s), ${contratosInativos.length - cancelados} com vigência encerrada</div></div>
    <div class="kpi-card"><div class="label">Aguardando assinatura</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('contratosAguardando')">${aguardando.length}</div><div class="sub">enviados pela Autentique e ainda sem assinatura</div></div>
  `;

  const comCobranca = podeVer("financeiro");
  document.getElementById("col-cobranca-contratos").classList.toggle("hidden", !comCobranca);
  document.getElementById("tabela-contratos").innerHTML = contratosVisiveis.map((c) => {
    const parcelasDoContrato = STATE.parcelas.filter((p) => p.contratoId === c.id);
    const pagas = parcelasDoContrato.filter((p) => p.status === "realizado").length;
    const links = linksPdfDrive(c.pdfFileId);
    const sit = situacaoContrato(c);
    return `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheContrato('${c.id}')">
      <td>${esc(c.clienteNome)}${sit.ativo ? "" : `<div style="margin-top:4px;"><span class="sla-badge sla-vermelho" title="${esc(sit.motivo)}">Inativo · ${esc(sit.curto || sit.motivo)}</span></div>`}</td>
      <td>${esc(PRODUTOS[produtoDe(c)])}</td>
      <td class="num">${fmtMoeda(c.valorTotal)}</td>
      <td>${formaPagamentoLabel(c)}</td>
      <td>${pagas}/${parcelasDoContrato.length}</td>
      <td>${fmtData(dataContratoDe(c))}</td>
      <td>${celulaAssinaturaContrato(c)}</td>
      <td>${links ? `<a href="${esc(links.download)}" onclick="event.stopPropagation()">Baixar PDF</a>` : c.pdfUrl ? `<a href="${esc(c.pdfUrl)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">Ver PDF</a>` : `<button class="btn-small" onclick="event.stopPropagation();window.__jm.gerarPdfContratoExistente('${c.id}')">Gerar PDF</button>`}</td>
      ${comCobranca ? `<td>${celulaCobrancaContrato(c)}</td>` : ""}
    </tr>`;
  }).join("") || `<tr><td colspan="9"><div class="empty">${termoBusca || fSit !== "todos" || fAss !== "todas" ? "Nenhum contrato encontrado com essa busca e esses filtros." : STATE.filtroProduto !== "todos" ? `Nenhum contrato de ${esc(PRODUTOS[STATE.filtroProduto])} ainda.` : "Nenhum contrato ainda."}</div></td></tr>`;
}

async function excluirContrato(id) {
  if (!(await confirmarAcao("Excluir este contrato e todas as parcelas/etapas administrativas vinculadas? Isso não pode ser desfeito."))) return;
  try {
    for (const p of STATE.parcelas.filter((x) => x.contratoId === id)) await deleteDoc(doc(db, "parcelas", p.id));
    for (const c of STATE.cardsAdmin.filter((x) => x.contratoId === id)) await deleteDoc(doc(db, "cardsAdmin", c.id));
    await deleteDoc(doc(db, "contratos", id));
    mostrarToast("Contrato excluído.");
  } catch (err) { mostrarErro("Não foi possível excluir: " + err.message); }
}

function editarContratoStatus(id) {
  const c = STATE.contratos.find((x) => x.id === id);
  if (!c) return;
  pendingContratoStatusId = id;
  document.getElementById("modal-contrato-status-titulo").textContent = `Editar contrato — ${c.clienteNome}`;
  document.getElementById("mcs-data-contrato").value = dataContratoDe(c);
  document.getElementById("mcs-status").value = c.status || "ativo";
  abrirModal("modal-contrato-status");
}
document.getElementById("btn-salvar-contrato-status").addEventListener("click", async () => {
  if (!pendingContratoStatusId) return;
  const dataContrato = document.getElementById("mcs-data-contrato").value;
  if (!dataContrato) { mostrarErro("Informe a data do contrato."); return; }
  const status = document.getElementById("mcs-status").value;
  try {
    // Cancelado é o distrato: as parcelas não pagas saem da dívida (atraso,
    // Painel, cobrança pelo WhatsApp, que só olham "esperado"). As pagas
    // ficam como recebidas. Voltar pra Ativo devolve as parcelas à cobrança.
    const de = status === "cancelado" ? "esperado" : "cancelado";
    const para = status === "cancelado" ? "cancelado" : "esperado";
    const batch = writeBatch(db);
    batch.update(doc(db, "contratos", pendingContratoStatusId), { dataContrato, status });
    STATE.parcelas.filter((p) => p.contratoId === pendingContratoStatusId && p.status === de)
      .forEach((p) => batch.update(doc(db, "parcelas", p.id), { status: para }));
    await batch.commit();
    fecharModal("modal-contrato-status");
    pendingContratoStatusId = null;
    mostrarToast("Contrato atualizado.");
  } catch (err) { mostrarErro(err.message); }
});

// Contrato Cancelado com parcela ainda "esperado" (cancelado numa aba com o
// app.js antigo, em 02/12 a Solar Roof) seguia na cobrança. Quem carrega
// contratos e parcelas acerta: as não pagas viram "cancelado".
const distratosEmAndamento = new Set();
function reconciliarDistratos() {
  const cancelados = new Set(STATE.contratos.filter((c) => statusContrato(c) === "cancelado").map((c) => c.id));
  const soltas = STATE.parcelas.filter((p) => cancelados.has(p.contratoId) && p.status === "esperado" && !distratosEmAndamento.has(p.id));
  if (!soltas.length) return;
  const batch = writeBatch(db);
  soltas.forEach((p) => { distratosEmAndamento.add(p.id); batch.update(doc(db, "parcelas", p.id), { status: "cancelado" }); });
  batch.commit().catch(() => soltas.forEach((p) => distratosEmAndamento.delete(p.id)));
}

/* ══════════════ VARIÁVEL DO JM-SCALE ══════════════ */
// Cada mês: meta (no contrato, registrada antes do mês começar) →
// faturamento do cliente (digitado) → apuração (faixa e valor devido,
// gravados no contrato em scaleApuracoes[mês]) → cobrança (parcela com
// tipo "variavel" e mesReferencia, que entra no Caixa esperado pelo
// vencimento, no Caixa realizado pela data em que foi paga e na cobrança
// pelo WhatsApp como qualquer parcela). O devido conta como faturamento do
// mês de referência no Painel.

// Padrão: o mês anterior, que é o que se apura agora.
STATE.mesVariavel = somarMeses(hojeStr().slice(0, 7), -1);

function ehContratoScale(c) { return produtoDe(c) === "jornada" && c.tipoContrato === "jm_scale"; }
const somaValor = (lista) => Math.round(lista.reduce((s, p) => s + (Number(p.valor) || 0), 0) * 100) / 100;

function parcelasVariavelDe(contratoId, mesRef) {
  return STATE.parcelas.filter((p) => p.contratoId === contratoId && p.tipo === "variavel"
    && p.mesReferencia === mesRef && p.status !== "cancelado");
}

function contratosDoMesVariavel(mesRef) {
  // Mês já apurado aparece sempre: o Painel soma esse valor.
  return STATE.contratos.filter((c) => ehContratoScale(c) && ((c.scaleApuracoes || {})[mesRef]
    || (statusContrato(c) !== "cancelado" && mesesDoContrato(dataContratoDe(c), c.vigenciaMeses || 12).includes(mesRef))));
}

function linhaVariavel(c, mesRef) {
  const hoje = hojeStr();
  const meta = Number((c.scaleMetas || {})[mesRef]) || 0;
  const ap = (c.scaleApuracoes || {})[mesRef] || null;
  const parcelas = parcelasVariavelDe(c.id, mesRef);
  const recebido = somaValor(parcelas.filter((p) => p.status === "realizado"));
  const abertas = parcelas.filter((p) => p.status === "esperado").sort((a, b) => (a.vencimento || "").localeCompare(b.vencimento || ""));
  const prazos = prazosVariavel(c, mesRef);
  const mesEncerrado = mesRef < hoje.slice(0, 7);
  const devido = ap ? Number(ap.devido) || 0 : null;
  const saldo = ap ? Math.round((devido - recebido) * 100) / 100 : null;
  let sit;
  if (!ap && !meta) sit = { cls: "inativo", txt: "Sem meta" };
  else if (!ap && !mesEncerrado) sit = { cls: "andamento", txt: mesRef > hoje.slice(0, 7) ? "Ainda não começou" : "Mês em curso" };
  else if (!ap) sit = hoje > prazos.apuracao ? { cls: "vencido", txt: "Apuração atrasada" } : { cls: "esperado", txt: `Apurar até ${fmtData(prazos.apuracao)}` };
  else if (devido === 0) sit = { cls: "inativo", txt: "Sem variável no mês" };
  else if (saldo <= 0) sit = { cls: "realizado", txt: "Pago" };
  else {
    const venc = abertas.length ? abertas[0].vencimento : ap.vencimento;
    const vencida = !!venc && venc < hoje;
    sit = { cls: vencida ? "vencido" : "esperado", txt: vencida ? (recebido > 0 ? "Vencida · parcial" : "Vencida") : (recebido > 0 ? "Paga em parte" : "Em aberto") };
  }
  return { c, meta, ap, recebido, abertas, prazos, mesEncerrado, devido, saldo, sit };
}

const fmtPct = (n) => `${(Math.round(n * 10) / 10).toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;

// Subtelas: Financeiro (apuração e cobrança do mês) e Metas (os meses todos).
function selecionarAbaVariavel(aba) {
  document.querySelectorAll("#var-abas .view-toggle-btn").forEach((b) => b.classList.toggle("active", b.dataset.aba === aba));
  document.getElementById("var-pane-financeiro").classList.toggle("hidden", aba !== "financeiro");
  document.getElementById("var-pane-metas").classList.toggle("hidden", aba !== "metas");
  document.getElementById("var-mes-bloco").classList.toggle("hidden", aba !== "financeiro");
}
document.querySelectorAll("#var-abas .view-toggle-btn").forEach((b) => b.addEventListener("click", () => selecionarAbaVariavel(b.dataset.aba)));

function renderMetasVariavel() {
  const mesAtual = hojeStr().slice(0, 7);
  const proximo = somarMeses(mesAtual, 1);
  const clientes = STATE.contratos.filter((c) => ehContratoScale(c) && statusContrato(c) !== "cancelado")
    .map((c) => ({ c, metas: c.scaleMetas || {}, meses: mesesDoContrato(dataContratoDe(c), c.vigenciaMeses || 12) }))
    .filter((l) => l.meses.length && l.meses[l.meses.length - 1] >= mesAtual)
    .sort((a, b) => (a.c.clienteNome || "").localeCompare(b.c.clienteNome || ""));
  const doProximo = clientes.filter((l) => l.meses.includes(proximo));
  const comMeta = doProximo.filter((l) => l.metas[proximo] > 0);
  const faltam = doProximo.length - comMeta.length;
  document.getElementById("var-metas-kpis").innerHTML = `
    <div class="kpi-card"><div class="label">Clientes JM-Scale</div><div class="value">${clientes.length}</div><div class="sub">com contrato ativo</div></div>
    <div class="kpi-card"><div class="label">Soma das metas de ${esc(rotuloMes(proximo))}</div><div class="value">${fmtMoeda(comMeta.reduce((s, l) => s + Number(l.metas[proximo]), 0))}</div><div class="sub">${comMeta.length} de ${doProximo.length} registradas</div></div>
    <div class="kpi-card ${faltam ? "negative" : ""}"><div class="label">Sem meta para ${esc(rotuloMes(proximo))}</div><div class="value">${faltam}</div><div class="sub">registrar até ${fmtData(ultimoDiaMes())}</div></div>
  `;
  document.getElementById("var-metas-lista").innerHTML = clientes.map(({ c, metas, meses }) => `<div class="card">
    <div class="section-head">
      <div><h2>${esc(c.clienteNome)}</h2><div class="hint">Contrato de ${fmtData(dataContratoDe(c))}, variável de ${esc(rotuloMes(meses[0]))} a ${esc(rotuloMes(meses[meses.length - 1]))}. ${meses.filter((m) => metas[m] > 0).length} de ${meses.length} metas registradas.</div></div>
      <button class="btn-small" onclick="window.__jm.abrirModalMetasVariavel('${c.id}')">Editar metas e dias</button>
    </div>
    <div class="metas-grade">${meses.map((m) => {
      const tem = metas[m] > 0;
      const falta = !tem && m <= proximo;
      return `<div class="meta-mes${m === mesAtual ? " atual" : ""}${falta ? " falta" : ""}"><span>${esc(rotuloMesCurto(m))}</span><strong>${tem ? fmtMoeda(metas[m]) : "Sem meta"}</strong></div>`;
    }).join("")}</div>
  </div>`).join("") || `<div class="card"><div class="empty">Nenhum contrato JM-Scale ativo.</div></div>`;
}

function renderVariavel() {
  if (!podeVer("financeiro")) return;
  renderMetasVariavel();
  const mesRef = STATE.mesVariavel;
  document.getElementById("var-mes").value = mesRef;
  const linhas = contratosDoMesVariavel(mesRef).map((c) => linhaVariavel(c, mesRef))
    .sort((a, b) => (a.c.clienteNome || "").localeCompare(b.c.clienteNome || ""));
  const apuradas = linhas.filter((l) => l.ap);
  const devido = apuradas.reduce((s, l) => s + l.devido, 0);
  const recebido = linhas.reduce((s, l) => s + l.recebido, 0);
  const emAberto = apuradas.reduce((s, l) => s + Math.max(0, l.saldo), 0);
  const aApurar = linhas.filter((l) => !l.ap && l.meta && l.mesEncerrado).length;
  const semMeta = linhas.filter((l) => !l.ap && !l.meta).length;

  document.getElementById("var-kpis").innerHTML = `
    <div class="kpi-card"><div class="label">Faturamento dos clientes</div><div class="value">${fmtMoeda(apuradas.reduce((s, l) => s + l.ap.faturamento, 0))}</div><div class="sub">${apuradas.length} de ${linhas.length} apurados</div></div>
    <div class="kpi-card"><div class="label">Variável devida</div><div class="value">${fmtMoeda(devido)}</div><div class="sub">conta como faturamento de ${esc(rotuloMes(mesRef))}</div></div>
    <div class="kpi-card positive"><div class="label">Recebido</div><div class="value">${fmtMoeda(recebido)}</div><div class="sub">entra no caixa do mês em que foi pago</div></div>
    <div class="kpi-card ${emAberto > 0 ? "negative" : ""}"><div class="label">Em aberto</div><div class="value">${fmtMoeda(emAberto)}</div><div class="sub">devido − recebido</div></div>
    <div class="kpi-card"><div class="label">A apurar</div><div class="value">${aApurar}</div><div class="sub">${semMeta ? `${semMeta} sem meta, veja a aba Metas` : "mês encerrado sem apuração"}</div></div>
  `;

  document.getElementById("var-titulo").textContent = `Clientes JM-Scale: referência ${rotuloMes(mesRef)}`;
  document.getElementById("tabela-variavel").innerHTML = linhas.map((l) => {
    const { c } = l;
    const acoes = [];
    if (!l.meta && !l.ap) acoes.push(`<button class="btn-small" onclick="event.stopPropagation();window.__jm.selecionarAbaVariavel('metas')">Ver metas</button>`);
    if (l.meta && l.mesEncerrado) acoes.push(`<button class="btn-small${l.ap ? "" : " btn-primary"}" onclick="event.stopPropagation();window.__jm.abrirModalApuracaoVariavel('${c.id}','${mesRef}')">${l.ap ? "Corrigir apuração" : "Apurar"}</button>`);
    if (l.abertas.length) {
      acoes.push(`<button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('parcela','${l.abertas[0].id}')">Lançar recebimento</button>`);
      acoes.push(`<button class="btn-small" onclick="event.stopPropagation();window.__jm.cobrarParcela('${l.abertas[0].id}',this)">Cobrar</button>`);
    }
    const venc = l.abertas.length ? l.abertas[0].vencimento : l.ap ? l.ap.vencimento : l.prazos.vencimento;
    return `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheContrato('${c.id}')">
      <td>${esc(c.clienteNome)}</td>
      <td class="num">${l.ap ? fmtMoeda(l.ap.faturamento) : "—"}</td>
      <td class="num">${l.ap ? `${fmtPct(l.ap.atingimento)} → ${esc(String(l.ap.pct).replace(".", ","))}%` : "—"}</td>
      <td class="num">${l.ap ? fmtMoeda(l.devido) : "—"}</td>
      <td class="num">${l.recebido ? fmtMoeda(l.recebido) : "—"}${l.ap && l.saldo > 0 ? `<div style="font-size:11px;color:var(--debit);margin-top:4px;white-space:nowrap;">falta ${fmtMoeda(l.saldo)}</div>` : ""}</td>
      <td><span class="stamp ${l.sit.cls}" style="white-space:nowrap;">${esc(l.sit.txt)}</span>
        <div style="font-size:11px;color:var(--ink-faint);margin-top:4px;white-space:nowrap;">vence ${fmtData(venc)}</div></td>
      <td><div style="display:flex;flex-wrap:wrap;gap:4px;min-width:150px;">${acoes.join("")}</div></td>
    </tr>`;
  }).join("") || `<tr><td colspan="7"><div class="empty">Nenhum cliente JM-Scale com variável em ${esc(rotuloMes(mesRef))}. Ela começa no mês seguinte ao da data do contrato.</div></td></tr>`;

  const outras = STATE.parcelas.filter((p) => p.tipo === "variavel" && p.status === "esperado" && p.mesReferencia !== mesRef)
    .sort((a, b) => (a.vencimento || "").localeCompare(b.vencimento || ""));
  const hoje = hojeStr();
  document.getElementById("tabela-variavel-outras").innerHTML = outras.map((p) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheParcela('${p.id}')">
    <td>${esc(p.clienteNome)}</td><td>${esc(rotuloMes(p.mesReferencia))}</td>
    <td>${fmtData(p.vencimento)} ${p.vencimento < hoje ? '<span class="stamp vencido">Vencida</span>' : ""}</td>
    <td class="num">${fmtMoeda(p.valor)}</td>
    <td style="white-space:nowrap;">
      <button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('parcela','${p.id}')">Lançar recebimento</button>
      <button class="btn-small" onclick="event.stopPropagation();window.__jm.cobrarParcela('${p.id}',this)">Cobrar</button>
    </td>
  </tr>`).join("") || `<tr><td colspan="5"><div class="empty">Nenhuma variável em aberto de outros meses.</div></td></tr>`;
}

document.getElementById("var-mes").addEventListener("change", (e) => {
  STATE.mesVariavel = e.target.value || somarMeses(hojeStr().slice(0, 7), -1);
  renderVariavel();
});

// ── Metas mensais e dias de apuração/vencimento ──
let pendingMetasContratoId = null;
function abrirModalMetasVariavel(contratoId) {
  const c = STATE.contratos.find((x) => x.id === contratoId);
  if (!c) return;
  pendingMetasContratoId = contratoId;
  const dias = diasVariavel(c);
  const metas = c.scaleMetas || {};
  const registro = c.scaleMetasEm || {};
  const mesAtual = hojeStr().slice(0, 7);
  document.getElementById("mmv-titulo").textContent = `Metas e dias da variável: ${c.clienteNome}`;
  document.getElementById("mmv-dia-apuracao").value = dias.apuracao;
  document.getElementById("mmv-dia-vencimento").value = dias.vencimento;
  document.getElementById("mmv-lista").innerHTML = mesesDoContrato(dataContratoDe(c), c.vigenciaMeses || 12).map((m) => {
    const valor = Number(metas[m]) || 0;
    const travada = valor > 0 && m <= mesAtual;
    const nota = travada ? `travada, o mês já começou${registro[m] ? ` · registrada em ${fmtData(registro[m])}` : ""}`
      : valor > 0 && registro[m] ? `registrada em ${fmtData(registro[m])}`
      : m <= mesAtual ? "o mês já começou: a meta fica registrada com a data de hoje" : "";
    return `<div class="row" style="align-items:center;margin-bottom:6px;">
      <div style="flex:0 0 130px;font-weight:600;">${esc(rotuloMes(m))}</div>
      <div class="field" style="margin:0;"><input type="text" inputmode="decimal" data-mes="${m}" placeholder="meta de faturamento"
        value="${valor ? esc(String(valor).replace(".", ",")) : ""}" ${travada ? 'disabled style="opacity:.5;cursor:not-allowed;"' : ""}></div>
      <div class="hint" style="flex:1;margin:0;">${esc(nota)}</div>
    </div>`;
  }).join("");
  abrirModal("modal-metas-variavel");
}
document.getElementById("btn-salvar-metas-variavel").addEventListener("click", async () => {
  const c = STATE.contratos.find((x) => x.id === pendingMetasContratoId);
  if (!c) return;
  const diaApuracao = parseInt(document.getElementById("mmv-dia-apuracao").value, 10);
  const diaVencimento = parseInt(document.getElementById("mmv-dia-vencimento").value, 10);
  const erroDias = validarDiasVariavel(diaApuracao, diaVencimento);
  if (erroDias) { mostrarErro(erroDias); return; }
  const metas = { ...(c.scaleMetas || {}) };
  const registro = { ...(c.scaleMetasEm || {}) };
  for (const inp of document.querySelectorAll("#mmv-lista input[data-mes]")) {
    if (inp.disabled) continue;
    const mes = inp.dataset.mes;
    const texto = inp.value.trim();
    if (!texto) { delete metas[mes]; delete registro[mes]; continue; }
    const valor = parseMoeda(texto);
    if (!(valor > 0)) { mostrarErro(`Meta de ${rotuloMes(mes)}: informe um valor maior que zero.`); return; }
    if (metas[mes] !== valor) { metas[mes] = valor; registro[mes] = hojeStr(); }
  }
  try {
    await updateDoc(doc(db, "contratos", c.id), { scaleMetas: metas, scaleMetasEm: registro, scaleDiaApuracao: diaApuracao, scaleDiaVencimento: diaVencimento });
    fecharModal("modal-metas-variavel");
    pendingMetasContratoId = null;
    mostrarToast("Metas e dias salvos.");
  } catch (err) { mostrarErro(err.message); }
});

// ── Apuração do mês ──
let pendingApuracao = null;
function abrirModalApuracaoVariavel(contratoId, mesRef) {
  const c = STATE.contratos.find((x) => x.id === contratoId);
  if (!c) return;
  const meta = Number((c.scaleMetas || {})[mesRef]) || 0;
  if (!meta) { mostrarErro(`Cadastre a meta de ${rotuloMes(mesRef)} antes de apurar.`); return; }
  pendingApuracao = { contratoId, mesRef };
  const ap = (c.scaleApuracoes || {})[mesRef];
  document.getElementById("mav-titulo").textContent = `Apurar ${rotuloMes(mesRef)}: ${c.clienteNome}`;
  document.getElementById("mav-meta").textContent = `Meta do mês: ${fmtMoeda(meta)}`;
  document.getElementById("mav-faturamento").value = ap ? String(ap.faturamento).replace(".", ",") : "";
  document.getElementById("mav-vencimento").value = ap ? ap.vencimento : prazosVariavel(c, mesRef).vencimento;
  document.getElementById("mav-obs").value = ap ? ap.obs || "" : "";
  atualizarResultadoApuracao();
  abrirModal("modal-apuracao-variavel");
}
function atualizarResultadoApuracao() {
  if (!pendingApuracao) return;
  const c = STATE.contratos.find((x) => x.id === pendingApuracao.contratoId);
  const el = document.getElementById("mav-resultado");
  const texto = document.getElementById("mav-faturamento").value.trim();
  if (!c || !texto) { el.textContent = "Digite o faturamento para ver a faixa e o valor devido."; return; }
  const r = calcularVariavel(c.scaleFaixas || SCALE_FAIXAS_PADRAO, Number(c.scaleMetas[pendingApuracao.mesRef]), parseMoeda(texto));
  el.innerHTML = r.pct
    ? `Atingimento <strong>${fmtPct(r.atingimento)}</strong> · faixa de <strong>${esc(String(r.pct).replace(".", ","))}%</strong> · devido <strong>${fmtMoeda(r.devido)}</strong>`
    : `Atingimento <strong>${fmtPct(r.atingimento)}</strong>: abaixo da primeira faixa, sem variável no mês.`;
}
document.getElementById("mav-faturamento").addEventListener("input", atualizarResultadoApuracao);
document.getElementById("btn-salvar-apuracao-variavel").addEventListener("click", async () => {
  if (!pendingApuracao) return;
  const { contratoId, mesRef } = pendingApuracao;
  const c = STATE.contratos.find((x) => x.id === contratoId);
  if (!c) return;
  const texto = document.getElementById("mav-faturamento").value.trim();
  if (!texto) { mostrarErro("Informe o faturamento do cliente no mês (pode ser 0)."); return; }
  const vencimento = document.getElementById("mav-vencimento").value;
  if (!vencimento) { mostrarErro("Informe o vencimento da cobrança."); return; }
  const r = calcularVariavel(c.scaleFaixas || SCALE_FAIXAS_PADRAO, Number(c.scaleMetas[mesRef]), parseMoeda(texto));
  const plano = planoAjusteVariavel(r.devido, parcelasVariavelDe(contratoId, mesRef));
  if (plano.erro) {
    mostrarErro(`Já foram recebidos ${fmtMoeda(plano.pago)} de ${rotuloMes(mesRef)}, mais do que o novo valor devido (${fmtMoeda(r.devido)}). Desfaça um recebimento antes de apurar de novo.`);
    return;
  }
  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "contratos", contratoId), {
      [`scaleApuracoes.${mesRef}`]: {
        ...r, vencimento, obs: document.getElementById("mav-obs").value.trim(),
        apuradoEm: hojeStr(), apuradoPor: (AUTH.usuario && AUTH.usuario.nome) || ""
      }
    });
    if (plano.atualizar) batch.update(doc(db, "parcelas", plano.atualizar.id), { valor: plano.atualizar.valor, vencimento });
    plano.excluir.forEach((pid) => batch.delete(doc(db, "parcelas", pid)));
    if (plano.criar) {
      batch.set(doc(collection(db, "parcelas")), {
        contratoId, clienteId: c.clienteId || null, clienteNome: c.clienteNome,
        tipo: "variavel", mesReferencia: mesRef, numero: null,
        valor: plano.criar, vencimento, status: "esperado", dataPagamento: null, createdAt: serverTimestamp()
      });
    }
    await batch.commit();
    fecharModal("modal-apuracao-variavel");
    pendingApuracao = null;
    mostrarToast(r.devido ? `Apurado: ${fmtMoeda(r.devido)} a receber.` : "Apurado: sem variável no mês.");
  } catch (err) { mostrarErro(err.message); }
});

function abrirDetalheContrato(id) {
  const c = STATE.contratos.find((x) => x.id === id);
  if (!c) return;
  const parcelasDoContrato = STATE.parcelas.filter((p) => p.contratoId === id);
  const pagas = parcelasDoContrato.filter((p) => p.status === "realizado").length;
  const links = linksPdfDrive(c.pdfFileId);
  const campos = [
    ["Produto", esc(PRODUTOS[produtoDe(c)])],
    ...(produtoDe(c) === "jornada" ? [["Tipo de contrato", TIPOS_CONTRATO[c.tipoContrato] || TIPOS_CONTRATO.padrao]] : []),
    ...(produtoDe(c) === "jornada" ? [["Vigência", esc(prazoContratoTexto(c.vigenciaMeses))]] : []),
    ["Valor total", esc(fmtMoeda(c.valorTotal))],
    ["Forma de pagamento", esc(descricaoFormaPagamento(c.formaPagamento, c.valorEntrada, c.numParcelas))],
    ["Parcelas pagas", `${pagas}/${parcelasDoContrato.length}`],
    ["Data do contrato", esc(fmtData(dataContratoDe(c)))],
    ["Lançado no sistema em", esc(fmtDataHora(c.dataGeracao))],
    ["Situação", `${situacaoContrato(c).ativo ? "Ativo" : "Inativo"} — ${esc(situacaoContrato(c).motivo)}`]
  ];
  if (c.formaPagamento === "cartao" && c.taxaCartaoPct != null) {
    campos.push(["Taxa do cartão", `${esc(String(c.taxaCartaoPct).replace(".", ","))}% — entra ${esc(fmtMoeda(c.valorLiquidoCartao))} no caixa`]);
  }
  if (c.tipoContrato === "consultoria_comissao") {
    const baseComissao = c.comissaoPiso === 0 ? "sobre todo o faturamento novo" : `sobre o que exceder ${esc(fmtMoeda(c.comissaoPiso ?? 400000))}/mês`;
    campos.push(["Comissão variável", `${esc(String(c.comissaoPct ?? 4))}% ${baseComissao} (${c.comissaoKwp === 0 ? "sem limite de kWp" : `projetos até ${esc(String(c.comissaoKwp ?? 60))} kWp`})`]);
  }
  if (c.tipoContrato === "jm_scale") {
    const faixas = c.scaleFaixas || SCALE_FAIXAS_PADRAO;
    campos.push(["Remuneração variável", faixasScaleTexto(faixas).map((f) => `${esc(f.faixa)}: <strong>${esc(f.pct)}</strong>`).join("<br>")]);
    if (c.scaleMarcos) campos.push(["Marcos principais", esc(c.scaleMarcos)]);
    campos.push(["DRE a entregar", esc(c.scaleDrePeriodo || "—")]);
    if (c.scaleNovosCanais) campos.push(["Novos canais", esc(c.scaleNovosCanais)]);
    const dias = diasVariavel(c);
    const meses = mesesDoContrato(dataContratoDe(c), c.vigenciaMeses || 12);
    const comMeta = meses.filter((m) => (c.scaleMetas || {})[m] > 0).length;
    campos.push(["Apuração e vencimento", `Apura até o dia ${dias.apuracao} e vence no dia ${dias.vencimento} do mês seguinte ao faturado`]);
    campos.push(["Metas mensais", `${comMeta} de ${meses.length} meses com meta
      <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.abrirModalMetasVariavel('${id}')">Metas e dias</button>`]);
  }
  if (links) {
    campos.push(["PDF", `<iframe src="${esc(links.preview)}" style="width:100%;height:340px;border:1px solid var(--line);border-radius:8px;background:#fff;"></iframe>
      <div style="display:flex;gap:14px;align-items:center;margin-top:8px;flex-wrap:wrap;">
        <a href="${esc(c.pdfUrl || links.preview)}" target="_blank" rel="noopener">Abrir em nova aba</a>
        <a href="${esc(links.download)}">Baixar PDF</a>
        <button class="btn-small" type="button" onclick="window.__jm.gerarPdfContratoExistente('${id}')">Gerar PDF novamente</button>
      </div>
      <p class="hint" style="margin-top:6px;">Use "Gerar PDF novamente" se o modelo do contrato mudou depois que este PDF foi gerado (ex: placeholder não preenchido) — ele substitui o PDF atual por um novo, com os dados de hoje.</p>`]);
  } else if (c.pdfUrl) {
    campos.push(["PDF", `<a href="${esc(c.pdfUrl)}" target="_blank" rel="noopener">Ver PDF</a>`]);
  } else {
    campos.push(["PDF", `
      <p class="hint" style="margin-bottom:8px;">Ainda não gerado (pode ter sido criado antes do Apps Script estar configurado).</p>
      <button class="btn btn-primary" onclick="window.__jm.gerarPdfContratoExistente('${id}')">Gerar PDF agora</button>
    `]);
  }
  const clienteDoContrato = STATE.clientes.find((x) => x.id === c.clienteId);
  if (c.autentiqueDocId || c.linkAssinatura) {
    // Envio por e-mail pode voltar sem link; o status vale do mesmo jeito.
    const st = statusAssinaturaDe(c);
    const emailDoEnvio = c.canalAssinatura ? c.emailAssinatura : (clienteDoContrato && clienteDoContrato.email);
    const viaEmail = canalAssinaturaDe(c) === "email";
    const linhas = [
      `Status: <strong>${esc(LABEL_STATUS_ASSINATURA[st])}</strong>`,
      `Último envio: ${viaEmail ? `e-mail para ${esc(emailDoEnvio || "o cliente")}` : "link pelo WhatsApp"} em ${esc(fmtDataHora(c.enviadoAssinaturaEm))}`,
      c.visualizadoEm ? `Cliente abriu o contrato em ${esc(fmtDataHora(c.visualizadoEm))}` : "",
      c.assinadoEm ? `Cliente assinou em ${esc(fmtDataHora(c.assinadoEm))}` : "",
      c.recusadoEm ? `Cliente recusou em ${esc(fmtDataHora(c.recusadoEm))}` : ""
    ].filter(Boolean);
    campos.push(["Assinatura eletrônica", `
      <div class="hint" style="margin-bottom:6px;line-height:1.6;">${linhas.join("<br>")}</div>
      ${c.linkAssinatura ? `<a href="${esc(c.linkAssinatura)}" target="_blank" rel="noopener">${esc(c.linkAssinatura)}</a>` : ""}
      <div style="display:flex;gap:10px;margin-top:8px;flex-wrap:wrap;">
        ${c.autentiqueDocId ? `<button class="btn-small" type="button" onclick="window.__jm.consultarAssinaturaContrato('${id}')">Atualizar status</button>` : ""}
        ${st !== "assinado" && c.pdfFileId ? `<button class="btn-small" type="button" onclick="window.__jm.enviarContratoParaAssinatura('${id}')">Enviar de novo</button>` : ""}
      </div>
    `]);
  } else if (c.pdfFileId) {
    const emailCliente = clienteDoContrato && clienteDoContrato.email;
    // Sem e-mail, o mesmo botão gera só o link (a Autentique não manda nada).
    campos.push(["Assinatura eletrônica", `
      <button class="btn btn-primary" onclick="window.__jm.enviarContratoParaAssinatura('${id}')">${emailCliente ? "Enviar para assinatura digital" : "Gerar link de assinatura"}</button>
      ${emailCliente ? "" : `<p class="hint" style="margin-top:6px;">Cliente sem e-mail: o link sai aqui pra você mandar pelo WhatsApp.</p>`}
    `]);
  }
  abrirDetalhe({
    titulo: c.clienteNome,
    campos,
    onEditar: () => editarContratoStatus(id),
    onExcluir: () => excluirContrato(id),
    cliente: c.clienteId ? { nome: c.clienteNome, onClick: () => abrirDetalheCliente(c.clienteId, () => abrirDetalheContrato(id)) } : null
  });
}

// Cobre contratos sem PDF ainda, ou o botão "Gerar PDF novamente" (quando
// o modelo do contrato mudou depois que o PDF já tinha sido gerado) —
// gera com os mesmos dados já salvos no contrato, sem precisar recriar
// nada.
async function gerarPdfContratoExistente(id) {
  const c = STATE.contratos.find((x) => x.id === id);
  if (!c) return;
  const cliente = STATE.clientes.find((x) => x.id === c.clienteId) || { nome: c.clienteNome };
  const parcelasDoContrato = STATE.parcelas.filter((p) => p.contratoId === id).sort((a, b) => a.numero - b.numero);
  try {
    const logo = await carregarLogosContrato(c);
    const resp = await chamarAppsScript("gerarContratoPDF", {
      html: montarHtmlContrato(cliente, c, parcelasDoContrato, logo),
      clienteNome: c.clienteNome
    });
    await updateDoc(doc(db, "contratos", id), { pdfUrl: resp.url, pdfFileId: resp.fileId || null });
    mostrarToast("PDF gerado com sucesso.");
    abrirDetalheContrato(id);
  } catch (err) { mostrarErro("Não foi possível gerar o PDF: " + err.message); }
}

// ═══ Assinatura eletrônica (Autentique) — o Code.gs é quem fala com a API
// (o token fica em Script Properties, nunca no navegador). A Autentique
// dispara o e-mail com o link de assinatura sozinha; guardamos o link
// aqui também só como cópia de backup, caso o Benedito precise reenviar.
// Os rótulos do status ficam em LABEL_STATUS_ASSINATURA, junto da tabela.

async function enviarContratoParaAssinatura(id) {
  const c = STATE.contratos.find((x) => x.id === id);
  if (!c) return;
  if (!c.pdfFileId) { mostrarErro("Gere o PDF do contrato antes de enviar pra assinatura."); return; }
  const cliente = STATE.clientes.find((x) => x.id === c.clienteId);
  // Sem e-mail, a Autentique só devolve o link, pra mandar pelo WhatsApp.
  const emailCliente = (cliente && cliente.email) || "";
  if ((c.autentiqueDocId || c.linkAssinatura) && !(await confirmarAcao(
    `Enviar o contrato de novo para ${c.clienteNome}? ${emailCliente ? `A Autentique manda outro e-mail para ${emailCliente}` : "Sai um link novo para mandar pelo WhatsApp"} e o status passa a valer deste envio.`, { textoConfirmar: "Enviar de novo", destrutivo: false }))) return;
  mostrarToast(`${emailCliente ? "Enviando contrato" : "Gerando o link de assinatura"} de ${c.clienteNome}...`);
  try {
    const resp = await chamarAppsScript("enviarParaAssinatura", {
      fileId: c.pdfFileId, clienteNome: c.clienteNome, clienteEmail: emailCliente,
      nomeDocumento: `Contrato ${produtoDe(c) === "fast_start" ? "Fast Start " : ""}- ${c.clienteNome}`
    });
    await updateDoc(doc(db, "contratos", id), {
      autentiqueDocId: resp.autentiqueDocId || null,
      autentiquePublicId: resp.autentiquePublicId || null,
      linkAssinatura: resp.link || null,
      canalAssinatura: emailCliente ? "email" : "whatsapp",
      emailAssinatura: emailCliente || null,
      statusAssinatura: "enviado",
      enviadoAssinaturaEm: serverTimestamp(),
      assinadoEm: null, visualizadoEm: null, recusadoEm: null
    });
    mostrarToast(emailCliente ? `Contrato enviado pra assinatura — e-mail disparado pra ${emailCliente}.` : "Link de assinatura gerado. Mande pelo WhatsApp.");
    abrirDetalheContrato(id);
  } catch (err) {
    mostrarErro("Não foi possível enviar pra assinatura: " + err.message);
  }
}

/* ══════════════ FUNIL ADMINISTRATIVO ══════════════ */

function renderCardAdmin(c) {
  const etapaCfg = STATE.etapasAdmin.find((e) => e.id === c.etapa);
  return `${renderContadorContatos(c)}
    <div class="kcard-nome">${esc(c.clienteNome)}</div>
    <div class="kcard-sub">${fmtMoeda(c.valorTotal)}</div>
    <div class="kcard-foot">
      ${renderBadgeSla(inicioPrazo(c), etapaCfg)}
    </div>
  `;
}

function colunasAdmin() {
  return [...STATE.etapasAdmin].sort((a, b) => a.ordem - b.ordem).map((e) => ({ id: e.id, nome: e.nome }));
}

function renderKanbanAdministrativo() {
  const { doPeriodo, visiveis } = filtrarCardsFunil(STATE.cardsAdmin, "administrativo", STATE.etapasAdmin,
    (c) => [c.clienteNome, String(c.valorTotal || "")].join(" "));
  renderKanban("kanban-administrativo", "administrativo", colunasAdmin(), ordenarPorUltimoToque(visiveis), (c) => c.etapa, renderCardAdmin);
  renderListaFunil("administrativo", visiveis, STATE.etapasAdmin, (c) => c.etapa, (c) => fmtMoeda(c.valorTotal));

  const valorTotal = doPeriodo.reduce((s, c) => s + (Number(c.valorTotal) || 0), 0);
  document.getElementById("administrativo-kpis").innerHTML = kpisFunil(doPeriodo, STATE.etapasAdmin, [
    { tag: "Contratos em execução", num: String(doPeriodo.length), sub: "sem contar a busca" },
    { tag: "Valor total", num: fmtMoeda(valorTotal), sub: "soma dos contratos" }
  ]);
}
wireToggleFunil("administrativo", renderKanbanAdministrativo);

async function moverCardAdmin(id, novaEtapa) {
  const card = STATE.cardsAdmin.find((c) => c.id === id);
  if (!card || card.etapa === novaEtapa) return;
  try {
    const { etapasPassadas, transicoes } = await proximaTransicao("cardsAdmin", card, novaEtapa);
    await updateDoc(doc(db, "cardsAdmin", id), {
      etapa: novaEtapa, dataEntrouEtapa: serverTimestamp(), updatedAt: serverTimestamp(), etapasPassadas, transicoes
    });
  } catch (err) { mostrarErro("Não foi possível mover: " + err.message); renderKanbanAdministrativo(); }
}

function editarCardAdmin(id) {
  const c = STATE.cardsAdmin.find((x) => x.id === id);
  if (!c) return;
  pendingCardAdminId = id;
  document.getElementById("modal-cardadmin-titulo").textContent = `Editar — ${c.clienteNome}`;
  document.getElementById("mca-valor").value = String(c.valorTotal || "").replace(".", ",");
  abrirModal("modal-cardadmin");
}
document.getElementById("btn-salvar-cardadmin").addEventListener("click", async () => {
  if (!pendingCardAdminId) return;
  try {
    await updateDoc(doc(db, "cardsAdmin", pendingCardAdminId), { valorTotal: parseMoeda(document.getElementById("mca-valor").value) });
    fecharModal("modal-cardadmin");
    pendingCardAdminId = null;
    mostrarToast("Atualizado.");
  } catch (err) { mostrarErro(err.message); }
});

async function excluirCardAdmin(id) {
  if (!(await confirmarAcao("Excluir este card do Funil Administrativo? Isso NÃO exclui o contrato nem as parcelas vinculadas — use com cuidado."))) return;
  try { await excluirComHistorico("cardsAdmin", id); } catch (err) { mostrarErro(err.message); }
}

function abrirDetalheCardAdmin(id) {
  const c = STATE.cardsAdmin.find((x) => x.id === id);
  if (!c) return;
  // cardAdmin não guarda clienteId direto — só o contrato que o originou.
  const contratoVinculado = STATE.contratos.find((x) => x.id === c.contratoId);
  const clienteId = contratoVinculado ? contratoVinculado.clienteId : null;
  const meuTicket = ++detalheTicket;
  const render = (atividades) => {
    if (meuTicket !== detalheTicket) return;
    abrirDetalhe({
      titulo: c.clienteNome,
      etapaSelect: {
        atual: c.etapa, opcoes: colunasAdmin(),
        onMudar: (novaEtapa) => { fecharModal("modal-detalhe"); onMoveCard("administrativo", id, novaEtapa); }
      },
      campos: [
        ["Valor total", esc(fmtMoeda(c.valorTotal))],
        ["Contrato vinculado", c.contratoId ? "Sim (veja em Contratos)" : "—"]
      ],
      onEditar: () => editarCardAdmin(id),
      onExcluir: () => excluirCardAdmin(id),
      cliente: clienteId ? { nome: c.clienteNome, onClick: () => abrirDetalheCliente(clienteId, () => abrirDetalheCardAdmin(id)) } : null,
      atividades: { itens: atividades, onNova: () => abrirModalAtividade("cardsAdmin", id, () => abrirDetalheCardAdmin(id)) }
    });
  };
  render(null);
  buscarAtividades("cardsAdmin", id).then(render);
}

/* ══════════════ RELATÓRIO DE FUNIL (conversão + tempo em cada etapa) ══════════════
   Sob demanda (só ao clicar em "Relatório", não fica recalculando o tempo
   todo): usa os arrays `etapasPassadas`/`transicoes` já gravados em CADA
   card (ver proximaTransicao/garantirTransicoes) — nunca mais um getDocs
   por card a cada abertura. Card antigo, que ainda só tem o `historico`
   de antes desta mudança, é migrado na hora (1 leitura, uma única vez por
   card — ver garantirTransicoes) e depois nunca mais paga esse custo. A
   conversão entre etapas consecutivas é (quantos já chegaram na etapa N+1)
   / (quantos já chegaram na etapa N) — como o funil é de trânsito livre,
   isso é uma aproximação padrão de mercado (a mesma lógica que o funil do
   SolarGreen usa), não uma contagem estritamente sequencial. */

function fmtDuracao(ms) {
  if (ms == null) return "—";
  const horas = ms / 3600000;
  if (horas < 24) return `${horas.toFixed(1)}h`;
  return `${(horas / 24).toFixed(1)}d`;
}

async function calcularAnaliseFunil(cards, etapasSorted, colecaoNome) {
  const dados = await Promise.all(cards.map((c) => garantirTransicoes(colecaoNome, c)));

  const alcancaram = {};
  etapasSorted.forEach((e) => (alcancaram[e.id] = new Set()));
  cards.forEach((c, i) => {
    (dados[i].etapasPassadas || []).forEach((etId) => { if (alcancaram[etId]) alcancaram[etId].add(c.id); });
    if (alcancaram[c.etapa]) alcancaram[c.etapa].add(c.id); // cobre card cujo array ainda não sabe da etapa atual
  });

  // Tempo médio REAL (funil-crm regra 1): ordena as transições de cada
  // card por data, pareia cada uma com a seguinte, e credita a DURAÇÃO à
  // etapa de ORIGEM daquele par — a transição mais recente de cada card
  // usa "agora" como fim, por estar em aberto. Isto troca "quanto tempo os
  // cards ATUAIS estão parados" (o que existia antes) por "quanto tempo,
  // em média, um card fica ali" de verdade — os dois números podem
  // divergir bastante numa etapa por onde já passou muita gente mas que
  // está vazia hoje.
  const agora = Date.now();
  const duracoesPorEtapa = {};
  etapasSorted.forEach((e) => (duracoesPorEtapa[e.id] = []));
  cards.forEach((c, i) => {
    const transicoes = (dados[i].transicoes || []).slice()
      .sort((a, b) => (a.em?.toMillis?.() || 0) - (b.em?.toMillis?.() || 0));
    transicoes.forEach((t, j) => {
      const inicio = t.em?.toMillis ? t.em.toMillis() : null;
      if (inicio == null || !duracoesPorEtapa[t.etapa]) return;
      const proximo = transicoes[j + 1];
      const fim = proximo?.em?.toMillis ? proximo.em.toMillis() : agora;
      duracoesPorEtapa[t.etapa].push(Math.max(0, fim - inicio));
    });
  });

  // A 1ª etapa conta por TOTAL de cards existentes, nunca por
  // alcançabilidade — um card criado (ou editado depois, ex: via
  // planilha.html) direto numa etapa avançada, sem nunca ter passado pela
  // 1ª de verdade, não pode "sumir" do denominador do relatório, senão a
  // conversão das etapas seguintes fica artificialmente maior do que
  // realmente é. Calculado antes do map final pra também corrigir o
  // "anterior" usado na conversão da 2ª etapa (que compara contra a 1ª).
  const jaPassaramPorEtapa = etapasSorted.map((e, i) => i === 0 ? cards.length : alcancaram[e.id].size);

  return etapasSorted.map((e, i) => {
    const jaPassaram = jaPassaramPorEtapa[i];
    // Ganho compara com o total de leads; a etapa depois dele pula o ganho.
    const iAnterior = e.ganho ? 0 : i - (etapasSorted[i - 1]?.ganho && i > 1 ? 2 : 1);
    const anterior = i > 0 ? jaPassaramPorEtapa[iAnterior] : jaPassaram;
    const conversao = i === 0 ? (jaPassaram > 0 ? 100 : 0) : (anterior > 0 ? (jaPassaram / anterior) * 100 : 0);
    const duracoes = duracoesPorEtapa[e.id];
    const tempoMedioMs = duracoes.length ? duracoes.reduce((s, v) => s + v, 0) / duracoes.length : null;
    const cardsAgoraLista = cards.filter((c) => c.etapa === e.id);
    // Mesmo raciocínio do "jaPassaramPorEtapa": na 1ª etapa a lista É todo
    // mundo, nunca só quem o array já sabe que passou por ali.
    const jaPassaramLista = i === 0 ? cards : cards.filter((c) => alcancaram[e.id].has(c.id));
    return { etapa: e, cardsAgora: cardsAgoraLista.length, jaPassaram, conversao, tempoMedioMs, cardsAgoraLista, jaPassaramLista };
  });
}

// Uma linha de "quem está por trás" de um número do relatório do funil —
// mesma coluna base nos 3 funis (cliente/etapa atual/quando entrou), com
// UM campo de detalhe que muda por funil (telefone no Agendamento, valor
// proposto em Vendas, valor total no Administrativo).
function linhaListaCardFunil(colecaoNome, c, etapasRaw) {
  const etapaCfg = etapasRaw.find((e) => e.id === c.etapa);
  const detalhe = colecaoNome === "oportunidades" ? fmtMoeda(c.valorProposto)
    : colecaoNome === "cardsAdmin" ? fmtMoeda(c.valorTotal)
    : (c.telefone || "—");
  return [esc(c.clienteNome || "—"), esc(etapaCfg ? etapaCfg.nome : "—"), esc(detalhe), fmtData(dataLocalDeTimestamp(c.createdAt))];
}

// Filtro De/Até por relatório (um estado por funil — os 3 relatórios podem
// ter recortes de período diferentes ao mesmo tempo). O filtro decide só
// QUAIS cards entram na "foto" (por data de CRIAÇÃO do card, nunca por
// última movimentação) — "Já passaram"/"Tempo médio" continuam somando o
// histórico INTEIRO de cada card que entrou nessa população, não só as
// transições que caíram dentro do período. Sem filtro (De/Até vazios), o
// relatório continua mostrando todos os cards de sempre, como antes.
const filtrosRelatorioFunil = {
  agendamentos: { de: "", ate: "" },
  oportunidades: { de: "", ate: "" },
  cardsAdmin: { de: "", ate: "" }
};

function renderRelatorioFunil(containerId, linhas, colecaoNome, etapasRaw) {
  const filtro = filtrosRelatorioFunil[colecaoNome];
  // "Agora" e "Já passaram" viram números clicáveis (crença 17/pendência de
  // drill-down) — mesmo mecanismo de CACHE_LISTA_KPI que Contratos,
  // Despesas, Entradas e Clientes já usam, só que a chave carrega a etapa
  // junto porque aqui tem uma tabela inteira de números, não 2 ou 3 KPIs.
  linhas.forEach((l) => {
    CACHE_LISTA_KPI[`funil_${colecaoNome}_${l.etapa.id}_agora`] = {
      titulo: `${l.etapa.nome} — agora`, subtitulo: `${l.cardsAgoraLista.length} registro(s)`,
      colunas: ["Cliente", "Etapa atual", "Detalhe", "Criado em"],
      linhas: l.cardsAgoraLista.map((c) => linhaListaCardFunil(colecaoNome, c, etapasRaw))
    };
    CACHE_LISTA_KPI[`funil_${colecaoNome}_${l.etapa.id}_passaram`] = {
      titulo: `${l.etapa.nome} — já passaram`, subtitulo: `${l.jaPassaramLista.length} registro(s)`,
      colunas: ["Cliente", "Etapa atual", "Detalhe", "Criado em"],
      linhas: l.jaPassaramLista.map((c) => linhaListaCardFunil(colecaoNome, c, etapasRaw))
    };
  });
  document.getElementById(containerId).innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
      <h2 style="margin:0;">Relatório do <span>funil</span></h2>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <label class="hint" style="margin:0;">De <input type="date" class="rf-de" value="${esc(filtro.de)}" style="margin-left:4px;"></label>
        <label class="hint" style="margin:0;">Até <input type="date" class="rf-ate" value="${esc(filtro.ate)}" style="margin-left:4px;"></label>
        <button class="btn-small rf-limpar" type="button">Tudo</button>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Etapa</th><th>Agora</th><th>Já passaram</th><th>Conversão</th><th>Tempo médio</th></tr></thead>
        <tbody>
          ${linhas.map((l) => `<tr>
            <td>${esc(l.etapa.nome)}</td>
            <td class="num clicavel" onclick="window.__jm.abrirListaKpi('funil_${colecaoNome}_${esc(l.etapa.id)}_agora')">${l.cardsAgora}</td>
            <td class="num clicavel" onclick="window.__jm.abrirListaKpi('funil_${colecaoNome}_${esc(l.etapa.id)}_passaram')">${l.jaPassaram}</td>
            <td class="num">${l.conversao.toFixed(0)}%</td>
            <td class="num">${fmtDuracao(l.tempoMedioMs)}</td>
          </tr>`).join("")}
        </tbody>
      </table>
    </div>
    <p class="hint" style="margin-top:10px;">"Já passaram" conta cada card que já esteve nessa etapa em algum momento (posição atual ou pelo histórico). "Tempo médio" é a duração real de cada passagem pela etapa (não quanto tempo os cards de HOJE estão parados) — clique nos números de "Agora"/"Já passaram" pra ver quem está por trás. Como o funil é de trânsito livre (arrastar pra qualquer etapa), a conversão é aproximada — não assume ordem estritamente sequencial.${etapasRaw.some((e) => e.ganho) ? " A conversão do ganho é sobre o total de leads." : ""} ${filtro.de || filtro.ate ? "Com período ativo, a tabela considera só os cards criados nesse recorte — \"Já passaram\"/tempo médio somam o histórico inteiro desses cards, não só o que aconteceu dentro do período." : "Sem período selecionado, mostra todos os cards de sempre."}</p>
  `;
}

function configurarBotaoRelatorio(btnId, blocoId, getCards, getEtapas, colecaoNome) {
  const bloco = document.getElementById(blocoId);

  async function recalcular() {
    bloco.innerHTML = `<p class="hint">Calculando...</p>`;
    try {
      const filtro = filtrosRelatorioFunil[colecaoNome];
      const todosOsCards = getCards();
      const cardsFiltrados = (!filtro.de && !filtro.ate) ? todosOsCards : todosOsCards.filter((c) => {
        const dataCriacao = dataLocalDeTimestamp(c.createdAt);
        return (!filtro.de || dataCriacao >= filtro.de) && (!filtro.ate || dataCriacao <= filtro.ate);
      });
      const etapasRaw = getEtapas();
      const linhas = await calcularAnaliseFunil(cardsFiltrados, etapasRaw, colecaoNome);
      renderRelatorioFunil(blocoId, linhas, colecaoNome, etapasRaw);
      bloco.querySelector(".rf-de").addEventListener("change", (e) => { filtrosRelatorioFunil[colecaoNome].de = e.target.value; recalcular(); });
      bloco.querySelector(".rf-ate").addEventListener("change", (e) => { filtrosRelatorioFunil[colecaoNome].ate = e.target.value; recalcular(); });
      bloco.querySelector(".rf-limpar").addEventListener("click", () => {
        filtrosRelatorioFunil[colecaoNome].de = ""; filtrosRelatorioFunil[colecaoNome].ate = "";
        recalcular();
      });
    } catch (err) {
      bloco.innerHTML = `<p class="hint">Não foi possível calcular: ${esc(err.message)}</p>`;
    }
  }

  document.getElementById(btnId).addEventListener("click", () => {
    if (bloco.style.display !== "none") { bloco.style.display = "none"; return; }
    bloco.style.display = "block";
    recalcular();
  });
}
configurarBotaoRelatorio("btn-relatorio-agendamento", "relatorio-agendamento",
  () => STATE.agendamentos, () => [...STATE.etapasAgendamento].sort((a, b) => a.ordem - b.ordem), "agendamentos");
configurarBotaoRelatorio("btn-relatorio-vendas", "relatorio-vendas",
  () => STATE.oportunidades, () => [...STATE.etapasVenda].sort((a, b) => a.ordem - b.ordem), "oportunidades");
configurarBotaoRelatorio("btn-relatorio-administrativo", "relatorio-administrativo",
  () => STATE.cardsAdmin, () => [...STATE.etapasAdmin].sort((a, b) => a.ordem - b.ordem), "cardsAdmin");

/* ══════════════ PAINEL FINANCEIRO ══════════════ */

document.getElementById("fin-periodo").value = STATE.periodoFinanceiro;
document.getElementById("fin-periodo").addEventListener("change", (e) => {
  STATE.periodoFinanceiro = e.target.value || new Date().toISOString().slice(0, 7);
  renderFinanceiro();
});

// Modal compartilhado por parcelas, despesas e entradas pra marcar como
// pago/recebido — sempre pede a data real, nunca assume "hoje". Marcar uma
// parcela antiga como paga sem poder escolher a data fazia ela contar
// como caixa do mês errado (o dia em que alguém clicou, não o dia em que o
// dinheiro de fato entrou).
const COLECAO_POR_TIPO_PAGO = { parcela: "parcelas", despesa: "despesas", entrada: "entradas" };
// Busca o título pelo id (em vez de receber por parâmetro) pra não
// precisar embutir nome/descrição dentro de um atributo onclick — um
// apóstrofo no nome do cliente quebraria a string do onclick.
function tituloParaMarcarPago(tipo, id) {
  if (tipo === "parcela") { const p = STATE.parcelas.find((x) => x.id === id); return p ? p.clienteNome : ""; }
  if (tipo === "despesa") { const d = STATE.despesas.find((x) => x.id === id); return d ? d.descricao : ""; }
  if (tipo === "entrada") { const e = STATE.entradas.find((x) => x.id === id); return e ? e.descricao : ""; }
  return "";
}
function abrirModalMarcarPago(tipo, id) {
  pendingMarcarPago = { tipo, id };
  const titulo = tituloParaMarcarPago(tipo, id);
  document.getElementById("modal-marcar-pago-titulo").textContent = titulo
    ? `Marcar como ${tipo === "despesa" ? "pago" : "recebido"} — ${titulo}`
    : `Marcar como ${tipo === "despesa" ? "pago" : "recebido"}`;
  document.getElementById("mmp-data").value = hojeStr();
  // Variável do JM-Scale pode ser paga em partes: pede o valor.
  const p = tipo === "parcela" ? STATE.parcelas.find((x) => x.id === id) : null;
  const emPartes = !!(p && p.tipo === "variavel");
  document.getElementById("mmp-bloco-valor").classList.toggle("hidden", !emPartes);
  document.getElementById("mmp-valor").value = emPartes ? String(p.valor).replace(".", ",") : "";
  abrirModal("modal-marcar-pago");
}
document.getElementById("btn-confirmar-marcar-pago").addEventListener("click", async () => {
  if (!pendingMarcarPago) return;
  const data = document.getElementById("mmp-data").value;
  if (!data) { mostrarErro("Informe a data."); return; }
  const { tipo, id } = pendingMarcarPago;
  try {
    const p = tipo === "parcela" ? STATE.parcelas.find((x) => x.id === id) : null;
    if (p && p.tipo === "variavel") {
      const r = planoRecebimento(p.valor, parseMoeda(document.getElementById("mmp-valor").value));
      if (r.erro) { mostrarErro(r.erro); return; }
      const batch = writeBatch(db);
      batch.update(doc(db, "parcelas", id), { status: "realizado", dataPagamento: data, valor: r.recebido });
      // Pagou parte: o resto continua em aberto, mesmo mês e vencimento.
      if (r.resto > 0) {
        batch.set(doc(collection(db, "parcelas")), {
          contratoId: p.contratoId, clienteId: p.clienteId || null, clienteNome: p.clienteNome,
          tipo: "variavel", mesReferencia: p.mesReferencia, numero: null,
          valor: r.resto, vencimento: p.vencimento, status: "esperado", dataPagamento: null, createdAt: serverTimestamp()
        });
      }
      await batch.commit();
      fecharModal("modal-marcar-pago");
      pendingMarcarPago = null;
      mostrarToast(r.resto > 0 ? `Recebimento lançado. Ficam ${fmtMoeda(r.resto)} em aberto.` : "Marcado como recebido.");
      return;
    }
    await updateDoc(doc(db, COLECAO_POR_TIPO_PAGO[tipo], id), { status: "realizado", dataPagamento: data });
    fecharModal("modal-marcar-pago");
    pendingMarcarPago = null;
    mostrarToast(tipo === "despesa" ? "Marcado como pago." : "Marcado como recebido.");
  } catch (err) { mostrarErro(err.message); }
});

// Reverte um "marcar como pago" feito por engano — volta pra "esperado" e
// limpa a data de pagamento. Vale pra parcela, despesa e entrada, que
// compartilham o mesmo formato de status.
async function desmarcarPago(tipo, id) {
  const titulo = tituloParaMarcarPago(tipo, id);
  const acao = tipo === "despesa" ? "pago" : tipo === "entrada" ? "recebido" : "paga";
  if (!(await confirmarAcao(`Desfazer e marcar${titulo ? ` "${titulo}"` : ""} como não ${acao}?`, { textoConfirmar: "Desfazer", destrutivo: false }))) return;
  try {
    await updateDoc(doc(db, COLECAO_POR_TIPO_PAGO[tipo], id), { status: "esperado", dataPagamento: null });
    mostrarToast("Pagamento desfeito.");
  } catch (err) { mostrarErro(err.message); }
}

function editarParcela(id) {
  const p = STATE.parcelas.find((x) => x.id === id);
  if (!p) return;
  pendingParcelaId = id;
  document.getElementById("modal-parcela-titulo").textContent = `Editar parcela — ${p.clienteNome}`;
  document.getElementById("mp2-valor").value = String(p.valor || "").replace(".", ",");
  document.getElementById("mp2-vencimento").value = p.vencimento || "";
  document.getElementById("mp2-status").value = p.status || "esperado";
  document.getElementById("mp2-datapagamento").value = p.dataPagamento || "";
  abrirModal("modal-parcela");
}
document.getElementById("btn-salvar-parcela").addEventListener("click", async () => {
  if (!pendingParcelaId) return;
  const status = document.getElementById("mp2-status").value;
  try {
    await updateDoc(doc(db, "parcelas", pendingParcelaId), {
      valor: parseMoeda(document.getElementById("mp2-valor").value),
      vencimento: document.getElementById("mp2-vencimento").value,
      status, dataPagamento: status === "realizado" ? (document.getElementById("mp2-datapagamento").value || hojeStr()) : null
    });
    fecharModal("modal-parcela");
    pendingParcelaId = null;
    mostrarToast("Parcela atualizada.");
  } catch (err) { mostrarErro(err.message); }
});

async function excluirParcela(id) {
  if (!(await confirmarAcao("Excluir esta parcela? Isso NÃO ajusta o valor total do contrato — use com cuidado."))) return;
  try { await deleteDoc(doc(db, "parcelas", id)); } catch (err) { mostrarErro(err.message); }
}

function abrirDetalheParcela(id) {
  const p = STATE.parcelas.find((x) => x.id === id);
  if (!p) return;
  // Parcela não guarda clienteId direto — vem do contrato que a gerou.
  const contratoDaParcela = STATE.contratos.find((x) => x.id === p.contratoId);
  const clienteId = contratoDaParcela ? contratoDaParcela.clienteId : null;
  abrirDetalhe({
    titulo: `${p.clienteNome} — ${rotuloParcela(p)}`,
    campos: [
      ["Valor", esc(fmtMoeda(p.valor))],
      ...(p.tipo === "variavel" && p.mesReferencia ? [["Mês de referência", `${esc(rotuloMes(p.mesReferencia))} (remuneração variável do JM-Scale)`]] : []),
      ["Vencimento", esc(fmtData(p.vencimento))],
      p.status === "cancelado"
        ? ["Status", "Cancelada (contrato distratado)"]
        : p.status === "realizado"
        ? ["Status", `Pago em ${esc(fmtData(p.dataPagamento))} <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.desmarcarPago('parcela','${id}')">Desfazer</button>`]
        : ["Status", `Esperado <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.abrirModalMarcarPago('parcela','${id}')">Marcar paga</button>`]
    ],
    onEditar: () => editarParcela(id),
    onExcluir: () => excluirParcela(id),
    cliente: clienteId ? { nome: p.clienteNome, onClick: () => abrirDetalheCliente(clienteId, () => abrirDetalheParcela(id)) } : null
  });
}

// Cobrança semiautomática (2026-11-03): o Code.gs (cobPreparar) cria o
// link PicPay da parcela, monta a mensagem e devolve o endereço do WhatsApp
// do mentorado; quem está com o aparelho do financeiro aperta enviar. O
// texto mora só no Code.gs, pra botão e notificação dizerem a mesma coisa.
// O contato do dia ("contato nº N") também é gravado lá.
//
// ?modo=teste na URL cria o link no sandbox da PicPay, e só em parcela de
// cliente com "teste" no nome (o sandbox dá tudo como pago).
const MODO_TESTE_COBRANCA = new URLSearchParams(location.search).get("modo") === "teste";
// Parcela pedida pela notificação (?cobrar=<id>), aberta assim que as
// parcelas carregarem.
let cobrarAoCarregar = new URLSearchParams(location.search).get("cobrar");

async function cobrarParcela(parcelaId, el) {
  const p = STATE.parcelas.find((x) => x.id === parcelaId);
  if (!p) return;
  const rotuloOriginal = el ? el.textContent : "";
  if (el) { el.disabled = true; el.textContent = "Preparando…"; }
  document.getElementById("mcob-titulo").textContent = `Cobrar ${p.clienteNome}${MODO_TESTE_COBRANCA ? " (teste)" : ""}`;
  document.getElementById("mcob-aviso").textContent = "Criando o link na PicPay…";
  document.getElementById("mcob-texto").value = "";
  document.getElementById("btn-mcob-whatsapp").classList.add("hidden");
  document.getElementById("btn-mcob-copiar").disabled = true;
  abrirModal("modal-cobranca");
  try {
    const idToken = await auth.currentUser.getIdToken();
    const r = await chamarAppsScript("cobPreparar", { idToken, parcelaId, teste: MODO_TESTE_COBRANCA });
    document.getElementById("mcob-texto").value = r.texto;
    document.getElementById("btn-mcob-copiar").disabled = false;
    if (r.waUrl) {
      const wa = document.getElementById("btn-mcob-whatsapp");
      wa.href = r.waUrl;
      wa.classList.remove("hidden");
      document.getElementById("mcob-aviso").textContent = "Mensagem pronta, com o link PicPay (Pix ou cartão). Abra no WhatsApp do financeiro e aperte enviar.";
    } else {
      document.getElementById("mcob-aviso").textContent = "O cliente não tem celular válido no cadastro. Copie a mensagem e mande por onde der.";
    }
  } catch (err) {
    fecharModal("modal-cobranca");
    mostrarErro(err.message);
  } finally {
    if (el) { el.disabled = false; el.textContent = rotuloOriginal; }
  }
}

document.getElementById("btn-mcob-copiar").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById("mcob-texto").value);
    mostrarToast("Mensagem copiada.");
  } catch (err) {
    mostrarErro("Não foi possível copiar. Selecione o texto e copie à mão.");
  }
});
document.getElementById("btn-mcob-whatsapp").addEventListener("click", () => fecharModal("modal-cobranca"));

function abrirCobrancaPedida_() {
  if (!cobrarAoCarregar || !podeVer("financeiro")) return;
  if (!STATE.parcelas.some((p) => p.id === cobrarAoCarregar)) return;
  const id = cobrarAoCarregar;
  cobrarAoCarregar = null;
  history.replaceState(null, "", location.pathname + (MODO_TESTE_COBRANCA ? "?modo=teste" : ""));
  cobrarParcela(id);
}

// ── Lembretes de cobrança por notificação neste aparelho ──
// O Code.gs (cobrancaRotina) manda nos horários de cobrança, pelo Firebase
// Cloud Messaging, pros aparelhos guardados em push_tokens. O toque abre o
// WhatsApp com a mensagem pronta (service-worker.js).
// Chave pública do certificado Web Push (Firebase > Configurações do
// projeto > Cloud Messaging > Certificados push da Web). Não é segredo.
const VAPID_KEY_COBRANCA = "BNCSnncJ_i-62VQ7IOrfy5PUicX3XRrmFLG_kfYbq5HMqgUFabGAn49hfT9UxbW6yQFPqQMeAMmhTIZHEEmxCmQ";
const CHAVE_LOCAL_PUSH = "jm_push_token";

function lerPushLocal_() { try { return JSON.parse(localStorage.getItem(CHAVE_LOCAL_PUSH) || "null"); } catch (e) { return null; } }
function gravarPushLocal_(v) { try { localStorage.setItem(CHAVE_LOCAL_PUSH, JSON.stringify(v)); } catch (e) { /* sem storage: só pede de novo depois */ } }

async function pushPossivel_() {
  return !!(VAPID_KEY_COBRANCA && "serviceWorker" in navigator && "Notification" in window && (await isSupported().catch(() => false)));
}

async function renderPushCobranca() {
  const texto = document.getElementById("cob-push-texto");
  const btn = document.getElementById("btn-cob-push");
  if (!texto) return;
  let msg, botao = false;
  if (!(await pushPossivel_())) msg = "Este navegador não recebe notificação com o sistema fechado. No iPhone, instale o sistema na tela inicial e abra por lá.";
  else if (Notification.permission === "denied") msg = "As notificações foram bloqueadas neste navegador. Libere nas configurações do site para receber os lembretes.";
  else if (Notification.permission === "granted" && lerPushLocal_()) msg = "Lembretes ligados neste aparelho: seg. a sex. às 8h, 15h e 18h; sábado às 8h e 12h. O toque abre o WhatsApp com a mensagem.";
  else { msg = "Ligue neste aparelho (o do WhatsApp do financeiro) para receber os lembretes de cobrança."; botao = true; }
  texto.textContent = msg;
  btn.classList.toggle("hidden", !botao);
}

// Guarda o endereço de push deste aparelho em nome de quem está logado.
// Roda também a cada abertura, porque o navegador troca o token às vezes.
async function registrarPushCobranca_(forcar) {
  if (!(await pushPossivel_()) || Notification.permission !== "granted" || !auth.currentUser) return;
  const reg = await navigator.serviceWorker.ready;
  const token = await getToken(getMessaging(firebaseApp), { vapidKey: VAPID_KEY_COBRANCA, serviceWorkerRegistration: reg });
  if (!token) return;
  const uid = auth.currentUser.uid;
  const salvo = lerPushLocal_();
  if (!forcar && salvo && salvo.token === token && salvo.uid === uid) return;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const id = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
  if (salvo && salvo.id && salvo.id !== id) deleteDoc(doc(db, "push_tokens", salvo.id)).catch(() => {});
  await setDoc(doc(db, "push_tokens", id), { token, uid, aparelho: navigator.userAgent.slice(0, 200), atualizadoEm: serverTimestamp() });
  gravarPushLocal_({ id, token, uid });
}

document.getElementById("btn-cob-push").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const permissao = await Notification.requestPermission();
    if (permissao === "granted") {
      await registrarPushCobranca_(true);
      mostrarToast("Lembretes de cobrança ligados neste aparelho.");
    }
  } catch (err) {
    mostrarErro("Não foi possível ligar as notificações: " + err.message);
  } finally {
    btn.disabled = false;
    renderPushCobranca();
  }
});

function renderFinanceiro() {
  // Chamado pelos listeners de contratos e parcelas, que a SDR também tem.
  // Sem esta guarda, o painel seria montado com despesas e entradas vazias
  // (as coleções que ela não lê) e mostraria lucro e saldo errados — numa
  // view escondida, mas errados. Melhor não calcular do que calcular torto.
  if (!podeVer("financeiro")) return;
  const periodo = STATE.periodoFinanceiro;

  // Filtro de produto: o lado da receita (contrato e parcela, que herda o
  // produto do contrato) segue a barra do topo. Entrada avulsa e despesa
  // não têm produto: com um produto escolhido, entrada avulsa sai da conta
  // e despesa continua somando tudo (o KPI avisa).
  const comFiltro = STATE.filtroProduto !== "todos";
  const contratosDoProduto = STATE.contratos.filter((c) => passaFiltroProduto(produtoDe(c)));
  const idsContratosDoProduto = new Set(contratosDoProduto.map((c) => c.id));
  const parcelasDoProduto = STATE.parcelas.filter((p) => idsContratosDoProduto.has(p.contratoId));
  const entradasDoProduto = comFiltro ? [] : STATE.entradas;

  // Contrato com implantação conta no mês da assinatura (dataContrato).
  // A variável do JM-Scale conta no mês de referência: o mês do faturamento
  // do cliente, não o mês em que foi apurada ou paga (Felipe, 18/12/2026).
  const faturamentoContratos = contratosDoProduto
    .filter((c) => dataContratoDe(c).slice(0, 7) === periodo)
    .reduce((s, c) => s + (Number(c.valorTotal) || 0), 0);
  const faturamentoVariavel = faturamentoVariavelDoMes(contratosDoProduto, periodo);
  const faturamentoPeriodo = faturamentoContratos + faturamentoVariavel;

  const parcelasDoPeriodo = parcelasDoProduto.filter((p) => (p.vencimento || "").slice(0, 7) === periodo);
  const entradasDoPeriodo = entradasDoProduto.filter((e) => (e.data || "").slice(0, 7) === periodo);
  // Caixa esperado/realizado soma parcelas de contrato + entradas avulsas
  // (lançadas manualmente, sem vir de nenhum contrato) — as duas são
  // dinheiro entrando, só a origem é diferente.
  const fluxoEsperado = parcelasDoPeriodo.filter((p) => p.status === "esperado").reduce((s, p) => s + (Number(p.valor) || 0), 0)
    + entradasDoPeriodo.filter((e) => e.status === "esperado").reduce((s, e) => s + (Number(e.valor) || 0), 0);
  const fluxoRealizado = parcelasDoProduto
    .filter((p) => p.status === "realizado" && (p.dataPagamento || "").slice(0, 7) === periodo)
    .reduce((s, p) => s + (Number(p.valor) || 0), 0)
    + entradasDoProduto
      .filter((e) => e.status === "realizado" && (e.dataPagamento || "").slice(0, 7) === periodo)
      .reduce((s, e) => s + (Number(e.valor) || 0), 0);

  // Despesa não paga não some quando o mês vira: ela vaza pro período seguinte
  // (e pros depois dele, enquanto continuar pendente) e soma junto no KPI,
  // até ser marcada como paga. Pedido dele em 2026-09-05.
  //
  // Adiantamento é diferente: ele abate o total de outra despesa, então tem
  // que continuar abatendo mesmo depois de marcado como pago — senão marcar
  // "pago" no adiantamento faz a despesa do mês SUBIR (o abatimento some
  // junto), quando na real nada mudou sobre quanto ainda falta. Achado dele
  // em 2026-09-05, testando o caso do adiantamento do Igor Costa.
  const despesasVencidas = STATE.despesas
    .filter((d) => d.tipo === "despesa" && statusDespesa(d) === "esperado" && (d.data || "").slice(0, 7) < periodo)
    .sort((a, b) => (a.data || "").localeCompare(b.data || ""));
  const despesasQueContam = STATE.despesas.filter((d) => {
    if (d.tipo !== "despesa") return false;
    const mes = (d.data || "").slice(0, 7);
    if (mes === periodo) return true;
    return mes < periodo && (ehAdiantamento(d) || statusDespesa(d) === "esperado");
  });
  const despesasMes = despesasQueContam.reduce((s, d) => s + valorComSinal(d), 0);
  const outrosCustos = STATE.despesas.filter((d) => d.tipo === "outro_custo" && (d.data || "").slice(0, 7) === periodo).reduce((s, d) => s + valorComSinal(d), 0);
  const lucroOperacional = fluxoRealizado - despesasMes;
  const saldoEstimado = lucroOperacional - outrosCustos;

  document.getElementById("fin-kpis").innerHTML = `
    <div class="kpi-card"><div class="label">Faturamento do período</div><div class="value">${fmtMoeda(faturamentoPeriodo)}</div><div class="sub">${faturamentoVariavel ? `${fmtMoeda(faturamentoContratos)} de contratos + ${fmtMoeda(faturamentoVariavel)} de variável` : "contratos assinados + variável do mês"}</div></div>
    <div class="kpi-card"><div class="label">Caixa esperado</div><div class="value">${fmtMoeda(fluxoEsperado)}</div><div class="sub">parcelas + entradas a vencer no mês</div></div>
    <div class="kpi-card positive"><div class="label">Caixa realizado</div><div class="value">${fmtMoeda(fluxoRealizado)}</div><div class="sub">parcelas + entradas pagas no mês</div></div>
    <div class="kpi-card negative"><div class="label">Despesas do mês</div><div class="value">${fmtMoeda(despesasMes)}</div>${comFiltro ? `<div class="sub">de todos os produtos — despesa não é separada por produto</div>` : ""}</div>
    <div class="kpi-card ${lucroOperacional >= 0 ? "positive" : "negative"}"><div class="label">Lucro operacional</div><div class="value">${fmtMoeda(lucroOperacional)}</div><div class="sub">${comFiltro ? `caixa de ${esc(PRODUTOS[STATE.filtroProduto])} − despesas de todos` : "caixa realizado − despesas"}</div></div>
    <div class="kpi-card negative"><div class="label">Outros custos</div><div class="value">${fmtMoeda(outrosCustos)}</div><div class="sub">impostos e taxas</div></div>
    <div class="kpi-card ${saldoEstimado >= 0 ? "positive" : "negative"}"><div class="label">Saldo estimado</div><div class="value">${fmtMoeda(saldoEstimado)}</div><div class="sub">lucro operacional − outros custos</div></div>
  `;

  const vencidas = parcelasDoProduto.filter((p) => p.status === "esperado" && p.vencimento && p.vencimento < hojeStr()).sort((a, b) => a.vencimento.localeCompare(b.vencimento));
  document.getElementById("tabela-parcelas-vencidas").innerHTML = vencidas.map((p) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheParcela('${p.id}')">
    <td>${esc(p.clienteNome)}</td><td>${esc(rotuloParcela(p))}</td>
    <td>${fmtData(p.vencimento)}</td><td class="num">${fmtMoeda(p.valor)}</td>
    <td>
      <button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('parcela','${p.id}')">Marcar paga</button>
      <button class="btn-small" onclick="event.stopPropagation();window.__jm.cobrarParcela('${p.id}',this)">Cobrar pelo WhatsApp</button>
    </td>
  </tr>`).join("") || `<tr><td colspan="5"><div class="empty">Nenhuma parcela vencida.</div></td></tr>`;

  document.getElementById("tabela-parcelas-periodo").innerHTML = parcelasDoPeriodo
    .filter((p) => p.status !== "cancelado").sort((a, b) => (a.vencimento || "").localeCompare(b.vencimento || ""))
    .map((p) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheParcela('${p.id}')">
      <td>${esc(p.clienteNome)}</td><td>${esc(rotuloParcela(p))}</td>
      <td>${fmtData(p.vencimento)}</td><td class="num">${fmtMoeda(p.valor)}</td>
      <td><span class="stamp ${p.status}">${p.status === "realizado" ? "Pago" : "Esperado"}</span></td>
      <td>${p.status === "esperado"
        ? `<button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('parcela','${p.id}')">Marcar paga</button>
           <button class="btn-small" onclick="event.stopPropagation();window.__jm.cobrarParcela('${p.id}',this)">Cobrar pelo WhatsApp</button>`
        : `<button class="btn-small" onclick="event.stopPropagation();window.__jm.desmarcarPago('parcela','${p.id}')">Desfazer</button>`}</td>
    </tr>`).join("") || `<tr><td colspan="6"><div class="empty">Nenhuma parcela neste período.</div></td></tr>`;

  const seloAdiantamento = (d) => ehAdiantamento(d) ? ' <span class="stamp andamento">Adiantamento</span>' : "";
  document.getElementById("tabela-despesas-vencidas").innerHTML = despesasVencidas.map((d) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheDespesa('${d.id}')">
    <td>${esc(d.descricao)}${seloAdiantamento(d)}</td><td>${esc(d.categoria || "—")}</td>
    <td>${fmtData(d.data)}</td><td class="num">${fmtMoeda(Math.abs(Number(d.valor) || 0))}</td>
    <td><button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('despesa','${d.id}')">Marcar pago</button></td>
  </tr>`).join("") || `<tr><td colspan="5"><div class="empty">Nenhuma despesa vencida em aberto.</div></td></tr>`;

  const hoje = hojeStr();
  const despesasDoPeriodo = STATE.despesas
    .filter((d) => (d.data || "").slice(0, 7) === periodo)
    .sort((a, b) => (a.data || "").localeCompare(b.data || ""));
  document.getElementById("tabela-despesas-periodo").innerHTML = despesasDoPeriodo.map((d) => {
    const status = statusDespesa(d);
    const vencida = status === "esperado" && (d.data || "") <= hoje;
    return `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheDespesa('${d.id}')">
    <td>${esc(d.descricao)}${seloAdiantamento(d)}</td><td>${esc(d.categoria || "—")}</td>
    <td>${d.tipo === "despesa" ? "Despesa" : "Outro custo"}</td>
    <td class="num">${fmtMoeda(Math.abs(Number(d.valor) || 0))}</td><td>${fmtData(d.data)}</td>
    <td><span class="stamp ${status === "realizado" ? "realizado" : vencida ? "vencido" : "esperado"}">${status === "realizado" ? "Pago" : vencida ? "A pagar" : "Pendente"}</span></td>
    <td>${status === "realizado"
      ? `<button class="btn-small" onclick="event.stopPropagation();window.__jm.desmarcarPago('despesa','${d.id}')">Desfazer</button>`
      : `<button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('despesa','${d.id}')">Marcar pago</button>`}</td>
  </tr>`;
  }).join("") || `<tr><td colspan="7"><div class="empty">Nenhuma despesa lançada neste período.</div></td></tr>`;
}

/* ══════════════ DESPESAS & CUSTOS ══════════════ */

function abrirModalDespesa() {
  pendingDespesaId = null;
  document.getElementById("modal-despesa-titulo").textContent = "Nova despesa/custo";
  comboDescricaoDespesa.selecionar("", null);
  document.getElementById("md-categoria").value = "";
  document.getElementById("md-valor").value = "";
  document.getElementById("md-data").value = hojeStr();
  document.getElementById("md-chavepix").value = "";
  document.getElementById("md-tipo").value = "despesa";
  document.getElementById("md-adiantamento").checked = false;
  abrirModal("modal-despesa");
}
document.getElementById("btn-nova-despesa").addEventListener("click", abrirModalDespesa);
document.getElementById("btn-nova-despesa-2").addEventListener("click", abrirModalDespesa);

function editarDespesa(id) {
  const d = STATE.despesas.find((x) => x.id === id);
  if (!d) return;
  pendingDespesaId = id;
  document.getElementById("modal-despesa-titulo").textContent = `Editar — ${d.descricao}`;
  comboDescricaoDespesa.selecionar(d.descricao || "", d.origemRecorrenteId || null);
  document.getElementById("md-categoria").value = d.categoria || "";
  document.getElementById("md-valor").value = String(d.valor || "").replace(".", ",");
  document.getElementById("md-data").value = d.data || hojeStr();
  document.getElementById("md-chavepix").value = d.chavePix || "";
  document.getElementById("md-tipo").value = d.tipo || "despesa";
  document.getElementById("md-adiantamento").checked = !!d.adiantamento;
  abrirModal("modal-despesa");
}
document.getElementById("btn-salvar-despesa").addEventListener("click", async () => {
  const descricao = document.getElementById("md-descricao").value.trim();
  const valor = parseMoeda(document.getElementById("md-valor").value);
  const data = document.getElementById("md-data").value || hojeStr();
  if (!descricao) { mostrarErro("Informe a descrição."); return; }
  if (!valor) { mostrarErro("Informe o valor."); return; }
  const adiantamento = document.getElementById("md-adiantamento").checked;
  const dados = {
    descricao, categoria: document.getElementById("md-categoria").value.trim(),
    // Adiantamento é digitado positivo e abate outra despesa; o sinal é
    // aplicado só na hora de somar (valorComSinal), nunca guardado no dado.
    // Só força positivo quando a chave está marcada, pra não inverter em
    // silêncio o valor de um lançamento antigo que já usava sinal negativo.
    tipo: document.getElementById("md-tipo").value, valor: adiantamento ? Math.abs(valor) : valor, data,
    chavePix: document.getElementById("md-chavepix").value.trim(),
    adiantamento,
    // Reflete o que o combobox de descrição resolveu por último — digitar
    // o nome inteiro de outro recorrente, ou apagar até não bater com
    // nenhum, muda a ligação mesmo editando uma despesa que já tinha uma.
    origemRecorrenteId: comboDescricaoDespesa.origemAtual
  };
  try {
    if (pendingDespesaId) {
      await updateDoc(doc(db, "despesas", pendingDespesaId), dados);
    } else {
      await addDoc(collection(db, "despesas"), {
        ...dados, status: "esperado", dataPagamento: null, createdAt: serverTimestamp()
      });
    }
    fecharModal("modal-despesa");
    pendingDespesaId = null;
    mostrarToast("Lançamento salvo.");
  } catch (err) { mostrarErro(err.message); }
});

// Ocorrência de recorrente apagada não volta: o mês fica marcado em
// mesesLancados. Em 2026-11-03 cinco ocorrências de novembro sumiram assim
// sem ninguém perceber, então a confirmação avisa.
async function excluirDespesa(id) {
  const d = STATE.despesas.find((x) => x.id === id);
  const aviso = d && d.origemRecorrenteId
    ? "Excluir este lançamento? Ele veio de Custos Recorrentes e não será lançado de novo neste mês. Para mudar data ou valor, use Editar."
    : "Excluir este lançamento?";
  if (!(await confirmarAcao(aviso))) return;
  try { await deleteDoc(doc(db, "despesas", id)); } catch (err) { mostrarErro(err.message); }
}

function abrirDetalheDespesa(id) {
  const d = STATE.despesas.find((x) => x.id === id);
  if (!d) return;
  abrirDetalhe({
    titulo: d.descricao,
    campos: [
      ["Categoria", esc(d.categoria || "—")],
      ["Tipo", d.tipo === "despesa" ? "Despesa" : "Outro custo"],
      ["Valor", esc(fmtMoeda(Math.abs(Number(d.valor) || 0)))],
      ["Adiantamento", ehAdiantamento(d) ? "Sim — abate outra despesa" : "—"],
      ["Data", esc(fmtData(d.data))],
      ["Chave PIX", esc(d.chavePix || "—")],
      ["Recorrente", d.origemRecorrenteId ? "Sim — gerada em Custos Recorrentes" : "—"],
      d.status === "realizado"
        ? ["Status", `Pago em ${esc(fmtData(d.dataPagamento))} <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.desmarcarPago('despesa','${id}')">Desfazer</button>`]
        : ["Status", `Pendente <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.abrirModalMarcarPago('despesa','${id}')">Marcar pago</button>`]
    ],
    onEditar: () => editarDespesa(id),
    onExcluir: () => excluirDespesa(id)
  });
}

/* ══════════════ CUSTOS RECORRENTES ══════════════
   Tela separada da de Despesas & Custos, de propósito (pedido dele em
   2026-09-29): antes, "recorrente" era só uma marcação dentro da própria
   despesa, e não dava pra saber pela tabela o que era base e o que era
   ocorrência gerada — o molde e a primeira ocorrência viviam no mesmo
   documento. Agora o molde mora em "despesasRecorrentes" (a BASE, só o que
   se repete) e cada mês gera uma ocorrência em "despesas" (que pode ser
   editada, adiada ou marcada como paga sem tocar na base) — mesmo padrão do
   Financeiro dos Mentorados (custosFixos → ocorrência em custos).

   O controle de "já lancei esse mês" mudou de uma string única
   (ultimoMesLancado) pra um mapa por mês (mesesLancados: {"2026-09": true}).
   A string única só suportava lançar o mês corrente, em ordem — lançar um
   mês futuro adiantado (ex: novembro em setembro) quebrava o mês seguinte,
   porque comparar só "é igual ao mês de hoje" não sabe dizer que novembro
   já foi coberto. O mapa responde a pergunta certa: "esse mês específico já
   tem ocorrência?", não importa a ordem em que os meses forem lançados. */

// Sem Cloud Functions, não existe "servidor" lançando as ocorrências
// sozinho — a checagem do mês atual roda no navegador de quem abrir o
// sistema, toda vez que a lista de recorrentes atualiza. O mesmo mecanismo
// atende o botão "Lançar custos do mês" pra qualquer mês, inclusive futuro.
//
// Cada ocorrência tem ID fixo (rec_<recorrente>_<mês>) e nasce numa
// transação que relê o molde no servidor (2026-11-03): antes, a trava era
// só a variável desta aba, e duas ou três abas/aparelhos abertos na virada
// do mês (ou um com cache velho) liam mesesLancados sem o mês novo e cada
// um criava a sua cópia — novembro saiu triplicado.
async function lancarRecorrentesDoMes(mesRef) {
  if (lancandoRecorrentes) return 0;
  lancandoRecorrentes = true;
  let criados = 0;
  try {
    const ultimoDia = diasNoMes(Number(mesRef.slice(0, 4)), Number(mesRef.slice(5, 7)));
    for (const r of STATE.despesasRecorrentes) {
      if (r.ativo === false) continue;
      if (r.mesesLancados && r.mesesLancados[mesRef]) continue;
      const dia = String(Math.min(Math.max(parseInt(r.diaVencimento, 10) || 1, 1), ultimoDia)).padStart(2, "0");
      const refRec = doc(db, "despesasRecorrentes", r.id);
      const refOcorrencia = doc(db, "despesas", `rec_${r.id}_${mesRef}`);
      const criou = await runTransaction(db, async (tx) => {
        const molde = await tx.get(refRec);
        if (!molde.exists() || (molde.data().mesesLancados || {})[mesRef]) return false;
        if ((await tx.get(refOcorrencia)).exists()) return false;
        tx.set(refOcorrencia, {
          descricao: r.descricao, categoria: r.categoria || "", tipo: r.tipo || "despesa",
          valor: Number(r.valor) || 0, chavePix: r.chavePix || "",
          data: `${mesRef}-${dia}`, origemRecorrenteId: r.id,
          status: "esperado", dataPagamento: null, createdAt: serverTimestamp()
        });
        tx.update(refRec, { [`mesesLancados.${mesRef}`]: true });
        return true;
      });
      if (criou) criados++;
    }
  } catch (err) {
    // Silencioso só na checagem automática do mês corrente — o botão manual
    // trata o próprio retorno e avisa o usuário (ver btn-lancar-mes abaixo).
    console.warn("Falha ao lançar recorrentes:", err);
  } finally {
    lancandoRecorrentes = false;
  }
  return criados;
}

function abrirModalRecorrente() {
  pendingRecorrenteId = null;
  document.getElementById("modal-recorrente-titulo").textContent = "Novo recorrente";
  document.getElementById("mr-descricao").value = "";
  document.getElementById("mr-tipo").value = "despesa";
  document.getElementById("mr-categoria").value = "";
  document.getElementById("mr-valor").value = "";
  document.getElementById("mr-dia").value = "";
  document.getElementById("mr-chavepix").value = "";
  document.getElementById("mr-ativo").checked = true;
  abrirModal("modal-recorrente");
}
document.getElementById("btn-novo-recorrente").addEventListener("click", abrirModalRecorrente);

function editarRecorrente(id) {
  const r = STATE.despesasRecorrentes.find((x) => x.id === id);
  if (!r) return;
  pendingRecorrenteId = id;
  document.getElementById("modal-recorrente-titulo").textContent = `Editar — ${r.descricao}`;
  document.getElementById("mr-descricao").value = r.descricao || "";
  document.getElementById("mr-tipo").value = r.tipo || "despesa";
  document.getElementById("mr-categoria").value = r.categoria || "";
  document.getElementById("mr-valor").value = String(r.valor || "").replace(".", ",");
  document.getElementById("mr-dia").value = r.diaVencimento || "";
  document.getElementById("mr-chavepix").value = r.chavePix || "";
  document.getElementById("mr-ativo").checked = r.ativo !== false;
  abrirModal("modal-recorrente");
}

document.getElementById("btn-salvar-recorrente").addEventListener("click", async () => {
  const descricao = document.getElementById("mr-descricao").value.trim();
  const valor = parseMoeda(document.getElementById("mr-valor").value);
  const dia = Math.min(Math.max(parseInt(document.getElementById("mr-dia").value, 10) || 1, 1), 31);
  if (!descricao) { mostrarErro("Informe a descrição."); return; }
  if (!valor) { mostrarErro("Informe o valor."); return; }
  const dados = {
    descricao, tipo: document.getElementById("mr-tipo").value,
    categoria: document.getElementById("mr-categoria").value.trim(), valor,
    diaVencimento: dia, chavePix: document.getElementById("mr-chavepix").value.trim(),
    ativo: document.getElementById("mr-ativo").checked
  };
  try {
    if (pendingRecorrenteId) {
      await updateDoc(doc(db, "despesasRecorrentes", pendingRecorrenteId), dados);
    } else {
      await addDoc(collection(db, "despesasRecorrentes"), { ...dados, mesesLancados: {}, criadoEm: serverTimestamp() });
    }
    fecharModal("modal-recorrente");
    pendingRecorrenteId = null;
    mostrarToast("Recorrente salvo.");
  } catch (err) { mostrarErro(err.message); }
});

async function excluirRecorrente(id) {
  if (!(await confirmarAcao("Excluir este recorrente? As ocorrências já lançadas em Despesas continuam lá."))) return;
  try { await deleteDoc(doc(db, "despesasRecorrentes", id)); } catch (err) { mostrarErro(err.message); }
}

function abrirDetalheRecorrente(id) {
  const r = STATE.despesasRecorrentes.find((x) => x.id === id);
  if (!r) return;
  const meses = Object.keys(r.mesesLancados || {}).sort();
  abrirDetalhe({
    titulo: r.descricao,
    campos: [
      ["Categoria", esc(r.categoria || "—")],
      ["Tipo", r.tipo === "despesa" ? "Despesa" : "Outro custo"],
      ["Valor", esc(fmtMoeda(Number(r.valor) || 0))],
      ["Dia de vencimento", esc(String(r.diaVencimento || "—"))],
      ["Chave PIX", esc(r.chavePix || "—")],
      ["Situação", r.ativo === false ? "Inativo" : "Ativo"],
      ["Meses já lançados", meses.length ? esc(meses.join(", ")) : "Nenhum ainda"]
    ],
    onEditar: () => editarRecorrente(id),
    onExcluir: () => excluirRecorrente(id)
  });
}

function renderTabelaRecorrentes() {
  const lista = STATE.despesasRecorrentes.slice().sort((a, b) => (a.descricao || "").localeCompare(b.descricao || ""));
  document.getElementById("tabela-recorrentes").innerHTML = lista.map((r) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheRecorrente('${r.id}')">
      <td>${esc(r.descricao)}</td><td>${esc(r.categoria || "—")}</td>
      <td>${r.tipo === "despesa" ? "Despesa" : "Outro custo"}</td>
      <td class="num">${fmtMoeda(Number(r.valor) || 0)}</td>
      <td>${esc(String(r.diaVencimento || "—"))}</td>
      <td><span class="stamp ${r.ativo === false ? "vencido" : "realizado"}">${r.ativo === false ? "Inativo" : "Ativo"}</span></td>
      <td></td>
    </tr>`).join("") || `<tr><td colspan="7"><div class="empty">Nenhum custo recorrente cadastrado.</div></td></tr>`;
}

document.getElementById("rec-mes-lancar").value = hojeStr().slice(0, 7);
document.getElementById("btn-lancar-mes").addEventListener("click", async () => {
  const mesRef = document.getElementById("rec-mes-lancar").value;
  if (!mesRef) { mostrarErro("Escolha o mês."); return; }
  const criados = await lancarRecorrentesDoMes(mesRef);
  mostrarToast(criados ? `${criados} lançamento(s) criado(s) em Despesas.` : "Nada pra lançar — esse mês já está coberto.");
});


document.getElementById("desp-periodo-de").value = STATE.periodoDespesasDe;
document.getElementById("desp-periodo-ate").value = STATE.periodoDespesasAte;
document.getElementById("desp-periodo-de").addEventListener("change", (e) => {
  STATE.periodoDespesasDe = e.target.value || "";
  renderTabelaDespesas();
});
document.getElementById("desp-periodo-ate").addEventListener("change", (e) => {
  STATE.periodoDespesasAte = e.target.value || "";
  renderTabelaDespesas();
});
document.getElementById("btn-desp-limpar-periodo").addEventListener("click", () => {
  STATE.periodoDespesasDe = "";
  STATE.periodoDespesasAte = "";
  document.getElementById("desp-periodo-de").value = "";
  document.getElementById("desp-periodo-ate").value = "";
  renderTabelaDespesas();
});
document.getElementById("desp-busca").addEventListener("input", (e) => {
  STATE.buscaDespesas = e.target.value || "";
  renderTabelaDespesas();
});

// "Status" de uma despesa: ausente = "esperado" (pendente) — despesas
// lançadas antes desse campo existir contam como pendentes por padrão,
// já que nunca foi registrado se foram pagas.
function statusDespesa(d) { return d.status === "realizado" ? "realizado" : "esperado"; }

// Adiantamento abate outra despesa em vez de somar — digitado positivo, o
// crédito é aplicado só na hora de somar. Cobre também lançamento antigo que
// já usava valor negativo pra representar a mesma ideia (sem o campo).
function ehAdiantamento(d) { return !!d.adiantamento || Number(d.valor) < 0; }
function valorComSinal(d) { return ehAdiantamento(d) ? -Math.abs(Number(d.valor) || 0) : (Number(d.valor) || 0); }

function renderTabelaDespesas() {
  const de = STATE.periodoDespesasDe, ate = STATE.periodoDespesasAte;
  const despesasDoPeriodo = STATE.despesas.filter((d) => {
    const data = d.data || "";
    return (!de || data >= de) && (!ate || data <= ate);
  });
  const hoje = hojeStr();

  // A busca filtra tanto a tabela quanto os KPIs em cima — digitar algo
  // restringe os dois juntos, pra "quanto isso que eu busquei soma" já
  // vir pronto sem precisar somar na mão.
  const termoBusca = STATE.buscaDespesas.trim().toLowerCase();
  const linhasVisiveis = !termoBusca ? despesasDoPeriodo : despesasDoPeriodo.filter((d) => {
    const status = statusDespesa(d);
    const vencida = status === "esperado" && (d.data || "") <= hoje;
    const statusLabel = status === "realizado" ? "pago" : vencida ? "a pagar" : "pendente";
    const alvo = [
      d.descricao, d.categoria, d.tipo === "despesa" ? "despesa" : "outro custo",
      ehAdiantamento(d) ? "adiantamento" : "",
      String(d.valor || ""), fmtMoeda(d.valor), fmtData(d.data), statusLabel, d.chavePix
    ].join(" ").toLowerCase();
    return alvo.includes(termoBusca);
  });

  // Adiantamento abate o total pendente esteja pago ou não — é crédito contra
  // outra despesa, não uma despesa nova. Só vira "pago" de verdade (soma
  // positivo em Total pago) quando ele mesmo é confirmado. Sem separar assim,
  // marcar "pago" no adiantamento fazia o Total pendente SUBIR (o abatimento
  // sumia da conta) e o Total pago ficar negativo. Achado dele em 2026-09-05,
  // testando com o adiantamento do Igor Costa.
  const naoAdiantamento = linhasVisiveis.filter((d) => !ehAdiantamento(d));
  const adiantamentos = linhasVisiveis.filter((d) => ehAdiantamento(d));
  const adiantamentosPagos = adiantamentos.filter((d) => statusDespesa(d) === "realizado");
  const pendentes = naoAdiantamento.filter((d) => statusDespesa(d) === "esperado");
  const pagas = naoAdiantamento.filter((d) => statusDespesa(d) === "realizado");
  const aPagarAteHoje = pendentes.filter((d) => (d.data || "") <= hoje);
  const somarBruto = (lista) => lista.reduce((s, d) => s + Math.abs(Number(d.valor) || 0), 0);
  const totalAdiantamentos = somarBruto(adiantamentos);
  const totalAPagarAteHoje = somarBruto(aPagarAteHoje) - totalAdiantamentos;
  const totalPendente = somarBruto(pendentes) - totalAdiantamentos;
  const totalPago = somarBruto(pagas) + somarBruto(adiantamentosPagos);

  const linhaLista = (d) => [esc(d.descricao) + (ehAdiantamento(d) ? " (adiantamento)" : ""), esc(d.categoria || "—"), fmtMoeda(Math.abs(Number(d.valor) || 0)), fmtData(d.data)];
  CACHE_LISTA_KPI.despesasAPagarHoje = { titulo: "A pagar até hoje", subtitulo: `${aPagarAteHoje.length + adiantamentos.length} lançamento(s)`, colunas: ["Descrição", "Categoria", "Valor", "Data"], linhas: aPagarAteHoje.concat(adiantamentos).map(linhaLista) };
  CACHE_LISTA_KPI.despesasPendentes = { titulo: "Total pendente", subtitulo: `${pendentes.length + adiantamentos.length} lançamento(s)`, colunas: ["Descrição", "Categoria", "Valor", "Data"], linhas: pendentes.concat(adiantamentos).map(linhaLista) };
  CACHE_LISTA_KPI.despesasPagas = { titulo: "Total pago", subtitulo: `${pagas.length + adiantamentosPagos.length} lançamento(s)`, colunas: ["Descrição", "Categoria", "Valor", "Data"], linhas: pagas.concat(adiantamentosPagos).map(linhaLista) };

  document.getElementById("despesas-kpis").innerHTML = `
    <div class="kpi-card negative"><div class="label">A pagar até hoje</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('despesasAPagarHoje')">${fmtMoeda(totalAPagarAteHoje)}</div><div class="sub">pendentes com data de hoje ou anterior</div></div>
    <div class="kpi-card"><div class="label">Total pendente</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('despesasPendentes')">${fmtMoeda(totalPendente)}</div><div class="sub">todas as não pagas do período (inclusive futuras)</div></div>
    <div class="kpi-card positive"><div class="label">Total pago</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('despesasPagas')">${fmtMoeda(totalPago)}</div><div class="sub">todas as pagas do período</div></div>
  `;

  document.getElementById("tabela-despesas").innerHTML = linhasVisiveis
    .slice().sort((a, b) => (b.data || "").localeCompare(a.data || ""))
    .map((d) => {
      const status = statusDespesa(d);
      const vencida = status === "esperado" && (d.data || "") <= hoje;
      return `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheDespesa('${d.id}')">
      <td>${esc(d.descricao)}${ehAdiantamento(d) ? ' <span class="stamp andamento">Adiantamento</span>' : ""}</td><td>${esc(d.categoria || "—")}</td>
      <td>${d.tipo === "despesa" ? "Despesa" : "Outro custo"}</td>
      <td class="num">${fmtMoeda(Math.abs(Number(d.valor) || 0))}</td><td>${fmtData(d.data)}</td>
      <td class="mono-select">${esc(d.chavePix || "—")}</td>
      <td>${d.origemRecorrenteId ? "Sim" : "—"}</td>
      <td><span class="stamp ${status === "realizado" ? "realizado" : vencida ? "vencido" : "esperado"}">${status === "realizado" ? "Pago" : vencida ? "A pagar" : "Pendente"}</span></td>
      <td>${status === "realizado"
        ? `<button class="btn-small" onclick="event.stopPropagation();window.__jm.desmarcarPago('despesa','${d.id}')">Desfazer</button>`
        : `<button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('despesa','${d.id}')">Marcar pago</button>`}</td>
    </tr>`;
    }).join("") || `<tr><td colspan="9"><div class="empty">${termoBusca ? "Nenhuma despesa encontrada pra essa busca." : "Nenhuma despesa no período."}</div></td></tr>`;
}

/* ══════════════ ENTRADAS (recebimentos avulsos, fora de contrato) ══════════════
   Mesmo padrão de Despesas & Custos (status esperado/realizado, filtro de
   período, KPIs), só que do lado da receita — pra dinheiro que entra sem
   vir de uma parcela de contrato (venda avulsa, reembolso, etc). Entra
   junto com as parcelas no Caixa esperado/realizado do Painel Financeiro. */

function abrirModalEntrada() {
  pendingEntradaId = null;
  document.getElementById("modal-entrada-titulo").textContent = "Nova entrada";
  document.getElementById("me-descricao").value = "";
  document.getElementById("me-categoria").value = "";
  document.getElementById("me-valor").value = "";
  document.getElementById("me-data").value = hojeStr();
  abrirModal("modal-entrada");
}
document.getElementById("btn-nova-entrada").addEventListener("click", abrirModalEntrada);

function editarEntrada(id) {
  const e = STATE.entradas.find((x) => x.id === id);
  if (!e) return;
  pendingEntradaId = id;
  document.getElementById("modal-entrada-titulo").textContent = `Editar — ${e.descricao}`;
  document.getElementById("me-descricao").value = e.descricao || "";
  document.getElementById("me-categoria").value = e.categoria || "";
  document.getElementById("me-valor").value = String(e.valor || "").replace(".", ",");
  document.getElementById("me-data").value = e.data || hojeStr();
  abrirModal("modal-entrada");
}
document.getElementById("btn-salvar-entrada").addEventListener("click", async () => {
  const descricao = document.getElementById("me-descricao").value.trim();
  const valor = parseMoeda(document.getElementById("me-valor").value);
  const data = document.getElementById("me-data").value || hojeStr();
  if (!descricao) { mostrarErro("Informe a descrição."); return; }
  if (!valor) { mostrarErro("Informe o valor."); return; }
  const dados = { descricao, categoria: document.getElementById("me-categoria").value.trim(), valor, data };
  try {
    if (pendingEntradaId) {
      await updateDoc(doc(db, "entradas", pendingEntradaId), dados);
    } else {
      await addDoc(collection(db, "entradas"), { ...dados, status: "esperado", dataPagamento: null, createdAt: serverTimestamp() });
    }
    fecharModal("modal-entrada");
    pendingEntradaId = null;
    mostrarToast("Lançamento salvo.");
  } catch (err) { mostrarErro(err.message); }
});

async function excluirEntrada(id) {
  if (!(await confirmarAcao("Excluir este lançamento?"))) return;
  try { await deleteDoc(doc(db, "entradas", id)); } catch (err) { mostrarErro(err.message); }
}

function abrirDetalheEntrada(id) {
  const e = STATE.entradas.find((x) => x.id === id);
  if (!e) return;
  abrirDetalhe({
    titulo: e.descricao,
    campos: [
      ["Categoria", esc(e.categoria || "—")],
      ["Valor", esc(fmtMoeda(e.valor))],
      ["Data prevista", esc(fmtData(e.data))],
      e.status === "realizado"
        ? ["Status", `Recebido em ${esc(fmtData(e.dataPagamento))} <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.desmarcarPago('entrada','${id}')">Desfazer</button>`]
        : ["Status", `Pendente <button class="btn-small" style="margin-left:8px;" onclick="window.__jm.abrirModalMarcarPago('entrada','${id}')">Marcar recebido</button>`]
    ],
    onEditar: () => editarEntrada(id),
    onExcluir: () => excluirEntrada(id)
  });
}

document.getElementById("entr-periodo-de").value = STATE.periodoEntradasDe;
document.getElementById("entr-periodo-ate").value = STATE.periodoEntradasAte;
document.getElementById("entr-periodo-de").addEventListener("change", (e) => {
  STATE.periodoEntradasDe = e.target.value || "";
  renderTabelaEntradas();
});
document.getElementById("entr-periodo-ate").addEventListener("change", (e) => {
  STATE.periodoEntradasAte = e.target.value || "";
  renderTabelaEntradas();
});
document.getElementById("btn-entr-limpar-periodo").addEventListener("click", () => {
  STATE.periodoEntradasDe = "";
  STATE.periodoEntradasAte = "";
  document.getElementById("entr-periodo-de").value = "";
  document.getElementById("entr-periodo-ate").value = "";
  renderTabelaEntradas();
});

function statusEntrada(e) { return e.status === "realizado" ? "realizado" : "esperado"; }

function renderTabelaEntradas() {
  const de = STATE.periodoEntradasDe, ate = STATE.periodoEntradasAte;
  const entradasFiltradas = STATE.entradas.filter((e) => {
    const data = e.data || "";
    return (!de || data >= de) && (!ate || data <= ate);
  });
  const hoje = hojeStr();
  const pendentes = entradasFiltradas.filter((e) => statusEntrada(e) === "esperado");
  const recebidas = entradasFiltradas.filter((e) => statusEntrada(e) === "realizado");
  const aReceberAteHoje = pendentes.filter((e) => (e.data || "") <= hoje);
  const somar = (lista) => lista.reduce((s, e) => s + (Number(e.valor) || 0), 0);

  const linhaLista = (e) => [esc(e.descricao), esc(e.categoria || "—"), fmtMoeda(e.valor), fmtData(e.data)];
  CACHE_LISTA_KPI.entradasAReceberHoje = { titulo: "A receber até hoje", subtitulo: `${aReceberAteHoje.length} lançamento(s)`, colunas: ["Descrição", "Categoria", "Valor", "Data"], linhas: aReceberAteHoje.map(linhaLista) };
  CACHE_LISTA_KPI.entradasPendentes = { titulo: "Total pendente", subtitulo: `${pendentes.length} lançamento(s)`, colunas: ["Descrição", "Categoria", "Valor", "Data"], linhas: pendentes.map(linhaLista) };
  CACHE_LISTA_KPI.entradasRecebidas = { titulo: "Total recebido", subtitulo: `${recebidas.length} lançamento(s)`, colunas: ["Descrição", "Categoria", "Valor", "Data"], linhas: recebidas.map(linhaLista) };

  document.getElementById("entradas-kpis").innerHTML = `
    <div class="kpi-card negative"><div class="label">A receber até hoje</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('entradasAReceberHoje')">${fmtMoeda(somar(aReceberAteHoje))}</div><div class="sub">pendentes com data de hoje ou anterior</div></div>
    <div class="kpi-card"><div class="label">Total pendente</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('entradasPendentes')">${fmtMoeda(somar(pendentes))}</div><div class="sub">todas as não recebidas do período (inclusive futuras)</div></div>
    <div class="kpi-card positive"><div class="label">Total recebido</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('entradasRecebidas')">${fmtMoeda(somar(recebidas))}</div><div class="sub">todas as recebidas do período</div></div>
  `;

  document.getElementById("tabela-entradas").innerHTML = entradasFiltradas
    .slice().sort((a, b) => (b.data || "").localeCompare(a.data || ""))
    .map((e) => {
      const status = statusEntrada(e);
      const vencida = status === "esperado" && (e.data || "") <= hoje;
      return `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheEntrada('${e.id}')">
      <td>${esc(e.descricao)}</td><td>${esc(e.categoria || "—")}</td>
      <td class="num">${fmtMoeda(e.valor)}</td><td>${fmtData(e.data)}</td>
      <td><span class="stamp ${status === "realizado" ? "realizado" : vencida ? "vencido" : "esperado"}">${status === "realizado" ? "Recebido" : vencida ? "A receber" : "Pendente"}</span></td>
      <td>${status === "realizado"
        ? `<button class="btn-small" onclick="event.stopPropagation();window.__jm.desmarcarPago('entrada','${e.id}')">Desfazer</button>`
        : `<button class="btn-small" onclick="event.stopPropagation();window.__jm.abrirModalMarcarPago('entrada','${e.id}')">Marcar recebido</button>`}</td>
    </tr>`;
    }).join("") || `<tr><td colspan="6"><div class="empty">Nenhuma entrada no período.</div></td></tr>`;
}

/* ══════════════ CLIENTES ══════════════ */

document.getElementById("btn-novo-cliente").addEventListener("click", () => {
  pendingClienteId = null;
  document.getElementById("modal-cliente-titulo").textContent = "Novo cliente";
  ["mc-nome", "mc-telefone", "mc-email", "mc-cpfcnpj", "mc-endereco-busca", "mc-representante-nome", "mc-representante-cpf", "mc-origem", "mc-obs"].forEach((id) => (document.getElementById(id).value = ""));
  document.getElementById("mc-produto").value = STATE.filtroProduto === "todos" ? "jornada" : STATE.filtroProduto;
  atualizarBlocoRepresentanteCliente();
  abrirModal("modal-cliente");
});
function editarCliente(id) {
  const c = STATE.clientes.find((x) => x.id === id);
  if (!c) return;
  pendingClienteId = id;
  document.getElementById("modal-cliente-titulo").textContent = `Editar cliente — ${c.nome}`;
  document.getElementById("mc-nome").value = c.nome || "";
  document.getElementById("mc-telefone").value = c.telefone || "";
  document.getElementById("mc-email").value = c.email || "";
  document.getElementById("mc-cpfcnpj").value = c.cpfCnpj || "";
  document.getElementById("mc-endereco-busca").value = c.endereco || "";
  document.getElementById("mc-representante-nome").value = c.representanteNome || "";
  document.getElementById("mc-representante-cpf").value = c.representanteCpf || "";
  atualizarBlocoRepresentanteCliente();
  document.getElementById("mc-origem").value = c.origem || "";
  document.getElementById("mc-produto").value = produtoDe(c);
  document.getElementById("mc-obs").value = c.observacoes || "";
  abrirModal("modal-cliente");
}
// Abre o cadastro de cliente "por cima" de outro modal já aberto (o
// combobox de qualquer funil usa isso pra "+ Criar cliente"; o botão
// "Editar cliente" dentro do Agendamento/Vendas usa pra corrigir
// contato de um cliente já existente sem sair do que estava fazendo).
// Contato (telefone/e-mail) só é preenchido/editado aqui — em nenhum
// outro modal — por isso não pede nada além do nome pra criar.
function abrirClienteEmbutido(onSalvar, { clienteId, nomeInicial } = {}) {
  const modaisAtivos = [...document.querySelectorAll(".modal-overlay.active")].map((m) => m.id);
  modaisAtivos.forEach((id) => fecharModal(id));
  pendingClienteRetornoCallback = onSalvar;
  pendingClienteRetornoModais = modaisAtivos;
  if (clienteId) {
    editarCliente(clienteId);
  } else {
    pendingClienteId = null;
    document.getElementById("modal-cliente-titulo").textContent = "Novo cliente";
    ["mc-nome", "mc-telefone", "mc-email", "mc-cpfcnpj", "mc-endereco-busca", "mc-representante-nome", "mc-representante-cpf", "mc-origem", "mc-obs"].forEach((id) => (document.getElementById(id).value = ""));
    document.getElementById("mc-produto").value = STATE.filtroProduto === "todos" ? "jornada" : STATE.filtroProduto;
  atualizarBlocoRepresentanteCliente();
    if (nomeInicial) document.getElementById("mc-nome").value = nomeInicial;
    abrirModal("modal-cliente");
  }
}
document.getElementById("btn-cancelar-cliente").addEventListener("click", () => {
  if (!pendingClienteRetornoModais.length && !pendingClienteRetornoCallback) return;
  const modais = pendingClienteRetornoModais;
  pendingClienteRetornoCallback = null;
  pendingClienteRetornoModais = [];
  modais.forEach((id) => abrirModal(id));
});
document.getElementById("btn-salvar-cliente").addEventListener("click", async () => {
  const nome = document.getElementById("mc-nome").value.trim();
  if (!nome) { mostrarErro("Informe o nome."); return; }
  const dados = {
    nome, telefone: document.getElementById("mc-telefone").value.trim(),
    email: document.getElementById("mc-email").value.trim(),
    cpfCnpj: document.getElementById("mc-cpfcnpj").value.trim(),
    endereco: document.getElementById("mc-endereco-busca").value.trim(),
    representanteNome: document.getElementById("mc-representante-nome").value.trim(),
    representanteCpf: document.getElementById("mc-representante-cpf").value.trim(),
    origem: document.getElementById("mc-origem").value.trim(),
    produto: document.getElementById("mc-produto").value,
    observacoes: document.getElementById("mc-obs").value.trim()
  };
  try {
    let clienteId = pendingClienteId;
    if (clienteId) await updateDoc(doc(db, "clientes", clienteId), dados);
    else clienteId = (await addDoc(collection(db, "clientes"), { ...dados, createdAt: serverTimestamp() })).id;
    fecharModal("modal-cliente");
    pendingClienteId = null;
    mostrarToast("Cliente salvo.");
    if (pendingClienteRetornoCallback || pendingClienteRetornoModais.length) {
      const cb = pendingClienteRetornoCallback, modais = pendingClienteRetornoModais;
      pendingClienteRetornoCallback = null;
      pendingClienteRetornoModais = [];
      modais.forEach((id) => abrirModal(id));
      if (cb) cb({ id: clienteId, ...dados });
    }
  } catch (err) { mostrarErro(err.message); }
});

async function excluirCliente(id) {
  if (!(await confirmarAcao("Excluir este cliente? (Os registros já vinculados a ele nos funis não são apagados.)"))) return;
  try { await deleteDoc(doc(db, "clientes", id)); } catch (err) { mostrarErro(err.message); }
}

// "aoFechar" (opcional) — quando a ficha do cliente é aberta "por cima" de
// outro detalhe (parcela/contrato/card do funil, via o campo "Cliente"
// clicável), reabre esse detalhe de origem quando a ficha é fechada por
// qualquer caminho, simulando um "voltar" no mesmo modal reaproveitado.
function abrirDetalheCliente(id, aoFechar) {
  const c = STATE.clientes.find((x) => x.id === id);
  if (!c) return;
  pendingDetalheAoFechar = aoFechar || null;
  abrirDetalhe({
    titulo: c.nome,
    campos: [
      ["Telefone", esc(c.telefone || "—")],
      ["E-mail", esc(c.email || "—")],
      ["CPF/CNPJ", esc(c.cpfCnpj || "—")],
      ["Endereço", esc(c.endereco || "—")],
      ...(apenasDigitos(c.cpfCnpj).length > 11 ? [
        ["Representante legal", esc(c.representanteNome || "—")],
        ["CPF do representante", esc(c.representanteCpf || "—")]
      ] : []),
      ["Origem", esc(c.origem || "—")],
      ["Produto", esc(PRODUTOS[produtoDe(c)])],
      ["Observações", esc(c.observacoes || "—")]
    ],
    onEditar: () => editarCliente(id),
    onExcluir: () => excluirCliente(id)
  });
}

document.getElementById("cli-busca").addEventListener("input", (e) => {
  STATE.buscaClientes = e.target.value || "";
  renderTabelaClientes();
});

function renderTabelaClientes() {
  const termoBusca = STATE.buscaClientes.trim().toLowerCase();
  // Cliente pode ter comprado os dois produtos (Fast Start e depois a
  // Jornada): aparece no filtro de qualquer produto que tenha contrato.
  const idsComContratoDoProduto = new Set(STATE.contratos.filter((c) => passaFiltroProduto(produtoDe(c))).map((c) => c.clienteId));
  const doProduto = STATE.clientes.filter((c) => passaFiltroProduto(produtoDe(c)) || idsComContratoDoProduto.has(c.id));
  const clientesVisiveis = !termoBusca ? doProduto : doProduto.filter((c) => {
    const alvo = [c.nome, c.telefone, c.email, c.origem].join(" ").toLowerCase();
    return alvo.includes(termoBusca);
  });

  const idsComContratoAtivo = new Set(
    STATE.contratos.filter((c) => statusContrato(c) === "ativo" && c.clienteId && passaFiltroProduto(produtoDe(c))).map((c) => c.clienteId)
  );
  const clientesComContratoAtivo = clientesVisiveis.filter((c) => idsComContratoAtivo.has(c.id));
  const clientesSemContrato = clientesVisiveis.filter((c) => !idsComContratoAtivo.has(c.id));
  const comContratoAtivo = clientesComContratoAtivo.length;

  const linhaListaCliente = (c) => [esc(c.nome), esc(c.telefone || "—"), esc(c.email || "—"), esc(c.origem || "—")];
  CACHE_LISTA_KPI.clientesTotal = { titulo: "Total de clientes", subtitulo: `${clientesVisiveis.length} cliente(s)`, colunas: ["Nome", "Telefone", "E-mail", "Origem"], linhas: clientesVisiveis.map(linhaListaCliente) };
  CACHE_LISTA_KPI.clientesComContrato = { titulo: "Com contrato ativo", subtitulo: `${comContratoAtivo} cliente(s)`, colunas: ["Nome", "Telefone", "E-mail", "Origem"], linhas: clientesComContratoAtivo.map(linhaListaCliente) };
  CACHE_LISTA_KPI.clientesSemContrato = { titulo: "Sem contrato", subtitulo: `${clientesSemContrato.length} cliente(s)`, colunas: ["Nome", "Telefone", "E-mail", "Origem"], linhas: clientesSemContrato.map(linhaListaCliente) };

  document.getElementById("clientes-kpis").innerHTML = `
    <div class="kpi-card"><div class="label">Total de clientes</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('clientesTotal')">${clientesVisiveis.length}</div><div class="sub">cadastrados${termoBusca ? " (com essa busca)" : ""}</div></div>
    <div class="kpi-card positive"><div class="label">Com contrato ativo</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('clientesComContrato')">${comContratoAtivo}</div><div class="sub">já viraram contrato</div></div>
    <div class="kpi-card"><div class="label">Sem contrato</div><div class="value clicavel" onclick="window.__jm.abrirListaKpi('clientesSemContrato')">${clientesSemContrato.length}</div><div class="sub">ainda não converteram</div></div>
  `;

  document.getElementById("tabela-clientes").innerHTML = clientesVisiveis.map((c) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheCliente('${c.id}')">
    <td>${esc(c.nome)}</td><td>${esc(c.telefone || "—")}</td><td>${esc(c.email || "—")}</td><td>${esc(c.origem || "—")}</td>
  </tr>`).join("") || `<tr><td colspan="4"><div class="empty">${termoBusca ? "Nenhum cliente encontrado pra essa busca." : "Nenhum cliente cadastrado."}</div></td></tr>`;
}

/* ══════════════ CONFIGURAÇÕES — ETAPAS DOS FUNIS ══════════════ */
// Os 3 funis seguem o mesmo padrão de configuração: nome, ordem, e um SLA
// (verde/amarelo/vermelho) contado em horas ou dias a partir do momento em
// que o card entrou na etapa. Cada modal tem os campos extras específicos
// do seu funil (entraFunilVendas/perda em Agendamento, fechamento/perda em
// Vendas). Os 3 suportam criar E editar — abrir o modal com um id pendente
// faz o botão "Salvar" atualizar em vez de criar.

function lerCamposSla(prefixo) {
  return {
    slaUnidade: document.getElementById(`${prefixo}-sla-unidade`).value,
    slaAmarelo: parseFloat(document.getElementById(`${prefixo}-sla-amarelo`).value) || 0,
    slaVermelho: parseFloat(document.getElementById(`${prefixo}-sla-vermelho`).value) || 0
  };
}
function preencherCamposSla(prefixo, etapa) {
  document.getElementById(`${prefixo}-sla-unidade`).value = (etapa && etapa.slaUnidade) || "dias";
  document.getElementById(`${prefixo}-sla-amarelo`).value = etapa && etapa.slaAmarelo != null ? etapa.slaAmarelo : 1;
  document.getElementById(`${prefixo}-sla-vermelho`).value = etapa && etapa.slaVermelho != null ? etapa.slaVermelho : 3;
}

// ── Agendamento ──
document.getElementById("btn-nova-etapa-agendamento").addEventListener("click", () => {
  pendingEtapaAgendamentoId = null;
  document.getElementById("modal-etapa-agendamento-titulo").textContent = "Etapa do Funil de Agendamento";
  document.getElementById("mea2-nome").value = "";
  document.getElementById("mea2-ordem").value = STATE.etapasAgendamento.length + 1;
  document.getElementById("mea2-entra-vendas").checked = false;
  document.getElementById("mea2-exige-contato").checked = false;
  document.getElementById("mea2-exige-qualificacao").checked = false;
  document.getElementById("mea2-perda").checked = false;
  preencherCamposSla("mea2", null);
  abrirModal("modal-etapa-agendamento");
});
function editarEtapaAgendamento(id) {
  const e = STATE.etapasAgendamento.find((x) => x.id === id);
  if (!e) return;
  pendingEtapaAgendamentoId = id;
  document.getElementById("modal-etapa-agendamento-titulo").textContent = `Editar etapa — ${e.nome}`;
  document.getElementById("mea2-nome").value = e.nome;
  document.getElementById("mea2-ordem").value = e.ordem;
  document.getElementById("mea2-entra-vendas").checked = !!e.entraFunilVendas;
  document.getElementById("mea2-exige-contato").checked = !!e.exigeContato;
  document.getElementById("mea2-exige-qualificacao").checked = !!e.exigeQualificacao;
  document.getElementById("mea2-perda").checked = !!e.perda;
  preencherCamposSla("mea2", e);
  abrirModal("modal-etapa-agendamento");
}
document.getElementById("btn-salvar-etapa-agendamento").addEventListener("click", async () => {
  const nome = document.getElementById("mea2-nome").value.trim();
  if (!nome) { mostrarErro("Informe o nome da etapa."); return; }
  const dados = {
    nome, ordem: parseInt(document.getElementById("mea2-ordem").value, 10) || (STATE.etapasAgendamento.length + 1),
    entraFunilVendas: document.getElementById("mea2-entra-vendas").checked,
    exigeContato: document.getElementById("mea2-exige-contato").checked,
    exigeQualificacao: document.getElementById("mea2-exige-qualificacao").checked,
    perda: document.getElementById("mea2-perda").checked,
    ...lerCamposSla("mea2")
  };
  try {
    if (pendingEtapaAgendamentoId) await updateDoc(doc(db, "etapasAgendamentoConfig", pendingEtapaAgendamentoId), dados);
    else await addDoc(collection(db, "etapasAgendamentoConfig"), dados);
    fecharModal("modal-etapa-agendamento");
    pendingEtapaAgendamentoId = null;
  } catch (err) { mostrarErro(err.message); }
});
async function excluirEtapaAgendamento(id) {
  if (STATE.etapasAgendamento.find((e) => e.id === id)?.ganho) { mostrarErro("A etapa de ganho é do sistema e não pode ser excluída. Dá para mudar o nome e a ordem."); return; }
  if (!(await confirmarAcao("Excluir esta etapa? Agendamentos nela ficarão sem coluna visível até serem movidos."))) return;
  try { await deleteDoc(doc(db, "etapasAgendamentoConfig", id)); } catch (err) { mostrarErro(err.message); }
}

// ── Vendas ──
document.getElementById("btn-nova-etapa-venda").addEventListener("click", () => {
  pendingEtapaVendaId = null;
  document.getElementById("modal-etapa-venda-titulo").textContent = "Etapa do Funil de Vendas";
  document.getElementById("mev-nome").value = "";
  document.getElementById("mev-ordem").value = STATE.etapasVenda.length + 1;
  document.getElementById("mev-fechamento").checked = false;
  document.getElementById("mev-perda").checked = false;
  preencherCamposSla("mev", null);
  abrirModal("modal-etapa-venda");
});
function editarEtapaVenda(id) {
  const e = STATE.etapasVenda.find((x) => x.id === id);
  if (!e) return;
  pendingEtapaVendaId = id;
  document.getElementById("modal-etapa-venda-titulo").textContent = `Editar etapa — ${e.nome}`;
  document.getElementById("mev-nome").value = e.nome;
  document.getElementById("mev-ordem").value = e.ordem;
  document.getElementById("mev-fechamento").checked = !!e.fechamento;
  document.getElementById("mev-perda").checked = !!e.perda;
  preencherCamposSla("mev", e);
  abrirModal("modal-etapa-venda");
}
document.getElementById("btn-salvar-etapa-venda").addEventListener("click", async () => {
  const nome = document.getElementById("mev-nome").value.trim();
  if (!nome) { mostrarErro("Informe o nome da etapa."); return; }
  const dados = {
    nome, ordem: parseInt(document.getElementById("mev-ordem").value, 10) || (STATE.etapasVenda.length + 1),
    fechamento: document.getElementById("mev-fechamento").checked,
    perda: document.getElementById("mev-perda").checked,
    ...lerCamposSla("mev")
  };
  try {
    if (pendingEtapaVendaId) await updateDoc(doc(db, "etapasVendaConfig", pendingEtapaVendaId), dados);
    else await addDoc(collection(db, "etapasVendaConfig"), dados);
    fecharModal("modal-etapa-venda");
    pendingEtapaVendaId = null;
  } catch (err) { mostrarErro(err.message); }
});
async function excluirEtapaVenda(id) {
  if (!(await confirmarAcao("Excluir esta etapa? Oportunidades nela ficarão sem coluna visível até serem movidas."))) return;
  try { await deleteDoc(doc(db, "etapasVendaConfig", id)); } catch (err) { mostrarErro(err.message); }
}

// ── Administrativo ──
document.getElementById("btn-nova-etapa-admin").addEventListener("click", () => {
  pendingEtapaAdminId = null;
  document.getElementById("modal-etapa-admin-titulo").textContent = "Etapa do Funil Administrativo";
  document.getElementById("mea-nome").value = "";
  document.getElementById("mea-ordem").value = STATE.etapasAdmin.length + 1;
  preencherCamposSla("mea", null);
  abrirModal("modal-etapa-admin");
});
function editarEtapaAdmin(id) {
  const e = STATE.etapasAdmin.find((x) => x.id === id);
  if (!e) return;
  pendingEtapaAdminId = id;
  document.getElementById("modal-etapa-admin-titulo").textContent = `Editar etapa — ${e.nome}`;
  document.getElementById("mea-nome").value = e.nome;
  document.getElementById("mea-ordem").value = e.ordem;
  preencherCamposSla("mea", e);
  abrirModal("modal-etapa-admin");
}
document.getElementById("btn-salvar-etapa-admin").addEventListener("click", async () => {
  const nome = document.getElementById("mea-nome").value.trim();
  if (!nome) { mostrarErro("Informe o nome da etapa."); return; }
  const dados = {
    nome, ordem: parseInt(document.getElementById("mea-ordem").value, 10) || (STATE.etapasAdmin.length + 1),
    ...lerCamposSla("mea")
  };
  try {
    if (pendingEtapaAdminId) await updateDoc(doc(db, "etapasAdminConfig", pendingEtapaAdminId), dados);
    else await addDoc(collection(db, "etapasAdminConfig"), dados);
    fecharModal("modal-etapa-admin");
    pendingEtapaAdminId = null;
  } catch (err) { mostrarErro(err.message); }
});
async function excluirEtapaAdmin(id) {
  if (!(await confirmarAcao("Excluir esta etapa? Cards nela ficarão sem coluna visível até serem movidos."))) return;
  try { await deleteDoc(doc(db, "etapasAdminConfig", id)); } catch (err) { mostrarErro(err.message); }
}

function fmtSla(e) {
  const unidade = e.slaUnidade === "horas" ? "h" : "d";
  if (!e.slaAmarelo && !e.slaVermelho) return "—";
  return `<span class="dot dot-amarelo"></span> ${e.slaAmarelo || 0}${unidade} · <span class="dot dot-vermelho"></span> ${e.slaVermelho || 0}${unidade}`;
}

function renderConfigEtapasAgendamento() {
  document.getElementById("tabela-etapas-agendamento").innerHTML = [...STATE.etapasAgendamento].sort((a, b) => a.ordem - b.ordem).map((e) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheEtapaAgendamento('${e.id}')">
    <td>${e.ordem}</td><td>${esc(e.nome)}</td><td>${e.entraFunilVendas ? "Sim" : "—"}</td><td>${e.exigeContato ? "Sim" : "—"}</td><td>${e.exigeQualificacao ? "Sim" : "—"}</td><td>${e.ganho ? "Sim" : "—"}</td><td>${e.perda ? "Sim" : "—"}</td><td>${fmtSla(e)}</td>
  </tr>`).join("") || `<tr><td colspan="8"><div class="empty">Nenhuma etapa cadastrada.</div></td></tr>`;
}
function renderConfigEtapasVenda() {
  document.getElementById("tabela-etapas-venda").innerHTML = [...STATE.etapasVenda].sort((a, b) => a.ordem - b.ordem).map((e) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheEtapaVenda('${e.id}')">
    <td>${e.ordem}</td><td>${esc(e.nome)}</td><td>${e.fechamento ? "Sim" : "—"}</td><td>${e.perda ? "Sim" : "—"}</td><td>${fmtSla(e)}</td>
  </tr>`).join("") || `<tr><td colspan="5"><div class="empty">Nenhuma etapa cadastrada.</div></td></tr>`;
}
function renderConfigEtapasAdmin() {
  document.getElementById("tabela-etapas-admin").innerHTML = [...STATE.etapasAdmin].sort((a, b) => a.ordem - b.ordem).map((e) => `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheEtapaAdmin('${e.id}')">
    <td>${e.ordem}</td><td>${esc(e.nome)}</td><td>${fmtSla(e)}</td>
  </tr>`).join("") || `<tr><td colspan="3"><div class="empty">Nenhuma etapa cadastrada.</div></td></tr>`;
}

function abrirDetalheEtapaAgendamento(id) {
  const e = STATE.etapasAgendamento.find((x) => x.id === id);
  if (!e) return;
  abrirDetalhe({
    titulo: e.nome,
    campos: [
      ["Ordem", String(e.ordem)],
      ["Entra automaticamente em Vendas?", e.entraFunilVendas ? "Sim" : "Não"],
      ["Exige contato (telefone/e-mail/origem/data)?", e.exigeContato ? "Sim" : "Não"],
      ["Exige dados de qualificação?", e.exigeQualificacao ? "Sim" : "Não"],
      ["É a etapa de ganho?", e.ganho ? "Sim, o card entra sozinho quando o contrato do cliente é criado" : "Não"],
      ["É a etapa de perda?", e.perda ? "Sim" : "Não"],
      ["SLA", fmtSla(e)]
    ],
    onEditar: () => editarEtapaAgendamento(id),
    onExcluir: () => excluirEtapaAgendamento(id)
  });
}
function abrirDetalheEtapaVenda(id) {
  const e = STATE.etapasVenda.find((x) => x.id === id);
  if (!e) return;
  abrirDetalhe({
    titulo: e.nome,
    campos: [
      ["Ordem", String(e.ordem)],
      ["Etapa de fechamento?", e.fechamento ? "Sim" : "Não"],
      ["É a etapa de perda?", e.perda ? "Sim" : "Não"],
      ["SLA", fmtSla(e)]
    ],
    onEditar: () => editarEtapaVenda(id),
    onExcluir: () => excluirEtapaVenda(id)
  });
}
function abrirDetalheEtapaAdmin(id) {
  const e = STATE.etapasAdmin.find((x) => x.id === id);
  if (!e) return;
  abrirDetalhe({
    titulo: e.nome,
    campos: [
      ["Ordem", String(e.ordem)],
      ["SLA", fmtSla(e)]
    ],
    onEditar: () => editarEtapaAdmin(id),
    onExcluir: () => excluirEtapaAdmin(id)
  });
}

/* ══════════════ CONFIGURAÇÕES — CALENDÁRIO DO GOOGLE AGENDA ══════════════ */

async function carregarListaCalendarios() {
  const select = document.getElementById("cfg-calendario-select");
  select.innerHTML = `<option value="">Carregando...</option>`;
  try {
    const resp = await chamarAppsScript("listarCalendarios", {});
    const calendarios = resp.calendarios || [];
    const atual = STATE.config.calendarioAgendaId || "";
    select.innerHTML = calendarios.map((c) => (
      `<option value="${esc(c.id)}" ${c.id === atual ? "selected" : ""}>${esc(c.nome)}</option>`
    )).join("") || `<option value="">Nenhum calendário encontrado</option>`;
  } catch (err) {
    select.innerHTML = `<option value="">Erro ao carregar</option>`;
    mostrarErro("Não foi possível listar os calendários: " + err.message);
  }
}
document.getElementById("btn-recarregar-calendarios").addEventListener("click", carregarListaCalendarios);

document.getElementById("btn-salvar-calendario").addEventListener("click", async () => {
  const select = document.getElementById("cfg-calendario-select");
  const calendarioAgendaId = select.value || null;
  const nomeEscolhido = select.options[select.selectedIndex] ? select.options[select.selectedIndex].textContent : "";
  try {
    await setDoc(doc(db, "config", "geral"), { calendarioAgendaId, calendarioAgendaNome: nomeEscolhido }, { merge: true });
    mostrarToast("Calendário salvo. A próxima sincronização já usa esse calendário.");
  } catch (err) { mostrarErro(err.message); }
});

function renderConfigCalendario() {
  document.getElementById("cfg-calendario-atual").textContent = STATE.config.calendarioAgendaId
    ? `Calendário atual: ${STATE.config.calendarioAgendaNome || STATE.config.calendarioAgendaId}`
    : "Nenhum calendário salvo ainda — sincronizando com o principal da conta que implantou o Code.gs.";
}

/* ══════════════ LISTENERS EM TEMPO REAL ══════════════ */

// Defaults ajustáveis em Configurações a qualquer momento — servem só de
// ponto de partida. SLA padrão de 1 dia (amarelo) / 3 dias (vermelho) pra
// todas, exceto onde comentado.
// Funil comum: transita livremente entre todas as etapas (arrastar), sem
// nenhuma trava. A ÚNICA automação é "entraFunilVendas" — só a etapa
// "Agendado" tem essa flag, então só ela dispara o evento na Google
// Agenda (e a conversão em oportunidade). "Reagendar" e as demais são só
// etapas normais de acompanhamento, sem nenhum efeito automático.
const DEFAULT_ETAPAS_AGENDAMENTO = [
  { nome: "Novo Lead", ordem: 1, entraFunilVendas: false, exigeContato: false, exigeQualificacao: false, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 2 },
  { nome: "Tentativa de Contato", ordem: 2, entraFunilVendas: false, exigeContato: false, exigeQualificacao: false, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Retomar Contato", ordem: 3, entraFunilVendas: false, exigeContato: false, exigeQualificacao: false, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Qualificação", ordem: 4, entraFunilVendas: false, exigeContato: false, exigeQualificacao: true, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Agendado", ordem: 5, entraFunilVendas: true, exigeContato: true, exigeQualificacao: true, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Reagendar", ordem: 6, entraFunilVendas: false, exigeContato: true, exigeQualificacao: true, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Perdido", ordem: 7, entraFunilVendas: false, exigeContato: false, exigeQualificacao: false, perda: true, slaUnidade: "dias", slaAmarelo: 0, slaVermelho: 0 }
];
const DEFAULT_ETAPAS_VENDA = [
  { nome: "Reunião Agendada", ordem: 1, fechamento: false, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Follow Up", ordem: 2, fechamento: false, perda: false, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 3 },
  { nome: "Negociação", ordem: 3, fechamento: false, perda: false, slaUnidade: "dias", slaAmarelo: 2, slaVermelho: 5 },
  { nome: "Fechado", ordem: 4, fechamento: true, perda: false, slaUnidade: "dias", slaAmarelo: 0, slaVermelho: 0 },
  { nome: "Perdido", ordem: 5, fechamento: false, perda: true, slaUnidade: "dias", slaAmarelo: 0, slaVermelho: 0 }
];
const DEFAULT_ETAPAS_ADMIN = [
  { nome: "Recebimento da Entrada", ordem: 1, slaUnidade: "dias", slaAmarelo: 2, slaVermelho: 5 },
  { nome: "Criação do Grupo", ordem: 2, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 2 },
  { nome: "Envio do Contrato", ordem: 3, slaUnidade: "dias", slaAmarelo: 1, slaVermelho: 2 },
  { nome: "Enviado para Mentoria", ordem: 4, slaUnidade: "dias", slaAmarelo: 3, slaVermelho: 7 }
];
const DEFAULT_ETAPAS_TAREFA = [
  { nome: "A Fazer", ordem: 1, concluido: false, descartado: false },
  { nome: "Em Andamento", ordem: 2, concluido: false, descartado: false },
  { nome: "Concluído", ordem: 3, concluido: true, descartado: false },
  { nome: "Descartado", ordem: 4, concluido: false, descartado: true }
];

// Cria as etapas padrão de uma coleção SÓ se ela estiver mesmo vazia no
// servidor — usa getDocsFromServer (nunca cache) porque essa checagem
// rodava antes dentro do onSnapshot, olhando pro 1º snapshot entregue, e
// em pelo menos duas vezes esse 1º snapshot chegou vazio antes do
// snapshot "de verdade" (uma característica observada do SDK, não um bug
// deste código) — cada vez que isso acontecia, semeava um conjunto NOVO
// de etapas, duplicando tudo. Rodar isso separado, uma única vez, ANTES
// de qualquer listener existir, elimina essa corrida inteira.
async function seedEtapasSeVazio_(colecao, defaults) {
  const snap = await getDocsFromServer(query(collection(db, colecao), orderBy("ordem")));
  if (snap.empty) {
    for (const e of defaults) await addDoc(collection(db, colecao), e);
  }
}

/* ══════════════ INDICADOR DE SINCRONIZAÇÃO (bolinha verde/amarelo) ══════════════
   Nasceu de um risco real: com escrita otimista, a tela renderiza igual
   sincronizado ou não — sem esse indicador, ninguém percebe se os dados
   realmente chegaram no Firestore (ex: config apontando pro projeto errado)
   até ser tarde demais. Verde = tudo confirmado pelo servidor; amarelo = há
   documento com escrita pendente (hasPendingWrites) — passa o mouse ou
   clica pra ver exatamente o quê. Só a bolinha, sem texto/pill ao lado
   (regra de UI: não pode competir com o conteúdo real da tela). */
const syncPendentes = {};

function resumoRegistro_(d) {
  return d.nome || d.clienteNome || d.descricao || "registro";
}

function atualizarBadgeSincronizacao() {
  const pendentesLista = [];
  Object.keys(syncPendentes).forEach((colecao) => {
    Object.values(syncPendentes[colecao]).forEach((resumo) => pendentesLista.push({ colecao, resumo }));
  });
  const bolinha = document.getElementById("sync-bolinha");
  if (!bolinha) return;
  bolinha.classList.toggle("sync-amarelo", pendentesLista.length > 0);
  bolinha.title = pendentesLista.length
    ? `${pendentesLista.length} pendente(s) de confirmar no servidor`
    : "Tudo sincronizado";
  document.getElementById("sync-painel-lista").innerHTML = pendentesLista.length
    ? pendentesLista.map((p) => `<div class="sync-item">${esc(p.colecao)} — ${esc(p.resumo)}</div>`).join("")
    : `<div class="sync-item">Tudo sincronizado.</div>`;
}

// Atualiza o mapa de pendências de UMA coleção (a partir do snapshot de
// uma query) e recalcula o indicador geral. Precisa que o onSnapshot
// correspondente tenha sido chamado com {includeMetadataChanges:true} —
// sem isso o listener só dispara quando o DADO muda, nunca quando ele
// deixa de estar pendente.
function rastrearSincronizacao(colecaoNome, snap) {
  const pendentes = {};
  snap.docs.forEach((d) => {
    if (d.metadata.hasPendingWrites) pendentes[d.id] = resumoRegistro_(d.data());
  });
  syncPendentes[colecaoNome] = pendentes;
  atualizarBadgeSincronizacao();
}

document.getElementById("sync-bolinha").addEventListener("click", () => {
  document.getElementById("sync-painel").classList.toggle("active");
});
document.addEventListener("click", (e) => {
  const painel = document.getElementById("sync-painel");
  if (!painel.contains(e.target) && e.target !== document.getElementById("sync-bolinha")) painel.classList.remove("active");
});

async function iniciarListeners() {
  // O seed das etapas padrão é escrita em coleção de configuração, que só a
  // gestão pode fazer. Numa base já em uso ele não escreve nada de qualquer
  // jeito (checa se está vazia antes), mas deixar uma SDR tentar seria pedir
  // erro de permissão à toa no primeiro carregamento dela.
  //
  // O try/catch não é decoração. Sem ele, um erro aqui derruba a função
  // inteira e NENHUM listener chega a ser registrado: a tela abre vazia, sem
  // erro visível, só um "uncaught" no console. Aconteceu de verdade em
  // 2026-09-02, no primeiro teste depois de ligar o Auth. O seed é um
  // conforto de primeira execução, nunca pré-requisito pra ler dado.
  if (podeVer("config")) {
    try {
      await Promise.all([
        seedEtapasSeVazio_("etapasAgendamentoConfig", DEFAULT_ETAPAS_AGENDAMENTO),
        seedEtapasSeVazio_("etapasVendaConfig", DEFAULT_ETAPAS_VENDA),
        seedEtapasSeVazio_("etapasAdminConfig", DEFAULT_ETAPAS_ADMIN),
        seedEtapasSeVazio_("etapasTarefaConfig", DEFAULT_ETAPAS_TAREFA)
      ]);
    } catch (err) {
      console.warn("[etapas] seed padrão não rodou:", err.message);
    }
  }

  onSnapshot(doc(db, "config", "geral"), { includeMetadataChanges: true }, (snap) => {
    STATE.config = snap.exists() ? snap.data() : {};
    renderConfigCalendario();
    syncPendentes.config = snap.metadata.hasPendingWrites ? { geral: "Configurações" } : {};
    atualizarBadgeSincronizacao();
  }, (err) => mostrarErro("Erro de conexão (config): " + err.message));

  onSnapshot(query(collection(db, "clientes"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
    STATE.clientes = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderTabelaClientes();
    // Agendamento e Vendas filtram pelo produto do cliente
    renderKanbanAgendamento();
    renderKanbanVendas();
    rastrearSincronizacao("clientes", snap);
  }, (err) => mostrarErro("Erro de conexão (clientes): " + err.message));

  onSnapshot(query(collection(db, "etapasAgendamentoConfig"), orderBy("ordem")), { includeMetadataChanges: true }, (snap) => {
    STATE.etapasAgendamento = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderKanbanAgendamento();
    renderConfigEtapasAgendamento();
    garantirEtapaGanho(!snap.metadata.fromCache && !snap.metadata.hasPendingWrites);
    rastrearSincronizacao("etapasAgendamentoConfig", snap);
  }, (err) => mostrarErro("Erro de conexão (etapas de agendamento): " + err.message));

  onSnapshot(query(collection(db, "agendamentos"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
    STATE.agendamentosGravados = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderKanbanAgendamento();
    rastrearSincronizacao("agendamentos", snap);
  }, (err) => mostrarErro("Erro de conexão (agendamentos): " + err.message));

  onSnapshot(query(collection(db, "etapasVendaConfig"), orderBy("ordem")), { includeMetadataChanges: true }, (snap) => {
    STATE.etapasVenda = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderKanbanVendas();
    renderConfigEtapasVenda();
    rastrearSincronizacao("etapasVendaConfig", snap);
  }, (err) => mostrarErro("Erro de conexão (etapas de venda): " + err.message));

  onSnapshot(query(collection(db, "oportunidades"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
    STATE.oportunidades = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderKanbanVendas();
    renderKanbanAgendamento(); // o ganho passa pela oportunidade
    rastrearSincronizacao("oportunidades", snap);
  }, (err) => mostrarErro("Erro de conexão (oportunidades): " + err.message));

  onSnapshot(query(collection(db, "contratos"), orderBy("dataGeracao", "desc")), { includeMetadataChanges: true }, (snap) => {
    STATE.contratos = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    reconciliarDistratos();
    renderTabelaContratos();
    renderTabelaClientes();
    renderFinanceiro();
    renderVariavel();
    renderKanbanAdministrativo(); // o card administrativo filtra pelo produto do contrato
    renderKanbanAgendamento(); // contrato novo ou cancelado muda o ganho
    rastrearSincronizacao("contratos", snap);
    atualizarStatusAssinaturas(); // só com a tela aberta e no máximo a cada 5 min
  }, (err) => mostrarErro("Erro de conexão (contratos): " + err.message));

  onSnapshot(query(collection(db, "parcelas"), orderBy("vencimento")), { includeMetadataChanges: true }, (snap) => {
    STATE.parcelas = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    reconciliarDistratos();
    renderTabelaContratos();
    renderFinanceiro();
    renderVariavel();
    abrirCobrancaPedida_();
    rastrearSincronizacao("parcelas", snap);
  }, (err) => mostrarErro("Erro de conexão (parcelas): " + err.message));

  if (podeVer("tarefas")) {
    onSnapshot(query(collection(db, "tarefas"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
      STATE.tarefas = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderKanbanTarefas();
      rastrearSincronizacao("tarefas", snap);
    }, (err) => mostrarErro("Erro de conexão (tarefas): " + err.message));

    onSnapshot(collection(db, "rotinas"), { includeMetadataChanges: true }, (snap) => {
      STATE.rotinas = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderConfigRotinas();
      rastrearSincronizacao("rotinas", snap);
    }, (err) => mostrarErro("Erro de conexão (rotinas): " + err.message));

    onSnapshot(query(collection(db, "etapasTarefaConfig"), orderBy("ordem")), { includeMetadataChanges: true }, (snap) => {
      STATE.etapasTarefa = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderKanbanTarefas();
      rastrearSincronizacao("etapasTarefaConfig", snap);
    }, (err) => mostrarErro("Erro de conexão (etapas tarefas): " + err.message));

    // Todo mundo que vê Tarefas lê o espelho de nomes (só nome, sem
    // e-mail/papel) — é o que faz o responsável de um card aparecer certo
    // pra gerente/SDR/colaborador, que não têm acesso à coleção "usuarios"
    // inteira.
    onSnapshot(collection(db, "diretorioNomes"), { includeMetadataChanges: true }, (snap) => {
      const mapa = {};
      snap.docs.forEach((d) => { mapa[d.id] = { nome: d.data().nome, ativo: d.data().ativo !== false }; });
      STATE.diretorioNomes = mapa;
      renderKanbanTarefas();
      renderConfigRotinas();
      popularComboResponsaveis("mt-responsavel");
      popularComboResponsaveis("mr-responsavel");
    }, (err) => mostrarErro("Erro de conexão (diretório de nomes): " + err.message));
  }

  // Despesas e entradas são o que a SDR não pode ver. As regras já barram do
  // lado do servidor; não abrir a escuta aqui evita o erro de permissão em
  // loop e economiza leitura de quota pra quem não usa esses dados.
  if (podeVer("despesas")) {
    onSnapshot(query(collection(db, "despesas"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
      STATE.despesas = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderTabelaDespesas();
      renderFinanceiro();
      rastrearSincronizacao("despesas", snap);
    }, (err) => mostrarErro("Erro de conexão (despesas): " + err.message));

    onSnapshot(collection(db, "despesasRecorrentes"), { includeMetadataChanges: true }, (snap) => {
      STATE.despesasRecorrentes = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderTabelaRecorrentes();
      lancarRecorrentesDoMes(hojeStr().slice(0, 7));
      rastrearSincronizacao("despesasRecorrentes", snap);
    }, (err) => mostrarErro("Erro de conexão (custos recorrentes): " + err.message));
  }

  if (podeVer("entradas")) {
    onSnapshot(query(collection(db, "entradas"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
      STATE.entradas = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      renderTabelaEntradas();
      renderFinanceiro();
      rastrearSincronizacao("entradas", snap);
    }, (err) => mostrarErro("Erro de conexão (entradas): " + err.message));
  }

  onSnapshot(query(collection(db, "etapasAdminConfig"), orderBy("ordem")), { includeMetadataChanges: true }, (snap) => {
    STATE.etapasAdmin = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderKanbanAdministrativo();
    renderConfigEtapasAdmin();
    rastrearSincronizacao("etapasAdminConfig", snap);
  }, (err) => mostrarErro("Erro de conexão (etapas administrativas): " + err.message));

  onSnapshot(query(collection(db, "cardsAdmin"), orderBy("createdAt", "desc")), { includeMetadataChanges: true }, (snap) => {
    STATE.cardsAdmin = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    renderKanbanAdministrativo();
    rastrearSincronizacao("cardsAdmin", snap);
  }, (err) => mostrarErro("Erro de conexão (funil administrativo): " + err.message));
}

// Funções chamadas a partir de HTML gerado por string (onclick inline) —
// só assim dá pra referenciá-las de dentro de innerHTML num ES module.
window.__jm = {
  abrirModalMarcarPago, desmarcarPago, cobrarParcela,
  abrirModalMetasVariavel, abrirModalApuracaoVariavel, selecionarAbaVariavel,
  abrirDetalheCliente, abrirDetalheDespesa, abrirDetalheRecorrente, abrirDetalheContrato, abrirDetalheParcela, abrirDetalheEntrada,
  abrirDetalheEtapaAgendamento, abrirDetalheEtapaVenda, abrirDetalheEtapaAdmin,
  gerarPdfContratoExistente, enviarContratoParaAssinatura,
  consultarAssinaturaContrato: async (id) => { await atualizarStatusAssinaturas({ forcar: true, ids: [id] }); abrirDetalheContrato(id); },
  abrirListaKpi, onCardClick, onMoveCard, copiarTelefone,
  abrirDetalheUsuario, alternarSituacaoUsuario
};

/* ══════════════ CONTAS DE ACESSO (só admin) ══════════════ */

let pendingUsuarioId = null;

function iniciarListenerUsuarios() {
  assinarUsuarios(
    (lista) => { STATE.usuarios = lista; renderTabelaUsuarios(); sincronizarDiretorioNomes(lista); },
    (err) => mostrarErro("Erro de conexão (contas de acesso): " + err.message)
  );
}

// Mantém diretorioNomes/{uid} = {nome, ativo} em dia com usuarios/{uid} —
// só o admin chega aqui (é quem tem o listener de "usuarios" aberto), e só
// escreve quando nome ou ativo realmente mudaram, pra não regravar tudo a
// cada snapshot. Não apaga o espelho de contas removidas (baixo risco: só
// vaza um nome de alguém que já saiu, não e-mail nem papel), então isso
// fica de fora de propósito — cobre o caso comum, não todos.
function sincronizarDiretorioNomes(lista) {
  lista.forEach((u) => {
    const atual = STATE.diretorioNomes[u.id];
    const ativo = u.ativo !== false;
    if (u.nome && (!atual || atual.nome !== u.nome || atual.ativo !== ativo)) {
      setDoc(doc(db, "diretorioNomes", u.id), { nome: u.nome, ativo }, { merge: true }).catch(() => {});
    }
  });
}

function renderTabelaUsuarios() {
  const lista = STATE.usuarios;
  const ativos = lista.filter((u) => u.ativo !== false);
  const aguardando = ativos.filter((u) => u.precisaTrocarSenha);

  document.getElementById("usuarios-kpis").innerHTML = `
    <div class="kpi-card positive"><div class="label">Contas ativas</div><div class="value">${ativos.length}</div><div class="sub">de ${lista.length} cadastradas</div></div>
    <div class="kpi-card"><div class="label">Aguardando 1º acesso</div><div class="value">${aguardando.length}</div><div class="sub">ainda com a senha temporária</div></div>
    <div class="kpi-card negative"><div class="label">Suspensas</div><div class="value">${lista.length - ativos.length}</div><div class="sub">não entram, histórico preservado</div></div>
  `;

  document.getElementById("tabela-usuarios").innerHTML = lista.map((u) => {
    const suspensa = u.ativo === false;
    const situacao = suspensa
      ? `<span class="stamp vencido">Suspensa</span>`
      : u.precisaTrocarSenha
        ? `<span class="stamp esperado">Aguardando 1º acesso</span>`
        : `<span class="stamp realizado">Ativa</span>`;
    const souEu = u.id === AUTH.user?.uid;
    return `<tr class="linha-clicavel" onclick="window.__jm.abrirDetalheUsuario('${u.id}')">
      <td>${esc(u.nome || "—")}${souEu ? ' <span class="sublabel">(você)</span>' : ""}</td>
      <td>${esc(u.email || "—")}</td>
      <td>${esc(u.telefone || "—")}</td>
      <td>${esc(PAPEIS[u.papel] || u.papel || "—")}</td>
      <td>${rotuloNotificacao(u)}</td>
      <td>${situacao}</td>
      <td>${souEu ? "" : `<button class="btn-small" onclick="event.stopPropagation();window.__jm.alternarSituacaoUsuario('${u.id}')">${suspensa ? "Reativar" : "Suspender"}</button>`}</td>
    </tr>`;
  }).join("") || `<tr><td colspan="7"><div class="empty">Nenhuma conta cadastrada.</div></td></tr>`;
}

// Só recebe notificação quem vê Funis ou Painel Financeiro.
function rotuloNotificacao(u) {
  const areas = [...areasDoPapel(u.papel), ...(u.areasExtras || [])];
  if (!areas.includes("funis") && !areas.includes("financeiro")) return "Não recebe";
  return u.liberadoNotificacao ? "Liberada" : "Obrigatória";
}

function abrirDetalheUsuario(uid) {
  const u = STATE.usuarios.find((x) => x.id === uid);
  if (!u) return;
  const souEu = uid === AUTH.user?.uid;
  abrirDetalhe({
    titulo: u.nome || u.email,
    campos: [
      ["E-mail", esc(u.email || "—")],
      ["Telefone", esc(u.telefone || "—")],
      ["Papel", esc(PAPEIS[u.papel] || u.papel || "—")],
      ["Telas extras", esc((u.areasExtras || []).map((a) => AREAS_CONCEDIVEIS[a] || a).join(", ") || "Nenhuma")],
      ["Notificação", rotuloNotificacao(u)],
      ["Situação", u.ativo === false ? "Suspensa" : "Ativa"],
      ["Primeiro acesso", u.precisaTrocarSenha ? "Ainda não trocou a senha temporária" : "Concluído"],
      ["Criada em", esc(fmtDataHora(u.createdAt))],
      ...(souEu ? [["Observação", "Esta é a sua própria conta: o papel e a situação dela não podem ser alterados aqui."]] : []),
    ],
    onEditar: () => editarUsuario(uid),
    // Excluir só remove o vínculo; a conta segue no Firebase Auth (apagar
    // conta de outra pessoa exigiria Admin SDK). Sem vínculo, ela loga e cai
    // em "acesso não liberado".
    onExcluir: souEu ? null : () => excluirUsuario(uid),
  });
}

function renderAreasExtras(papel, marcadas) {
  const padrao = areasDoPapel(papel);
  document.getElementById("mu-areas").innerHTML = Object.entries(AREAS_CONCEDIVEIS).map(([k, nome]) => {
    const doPapel = padrao.includes(k);
    return `<label style="display:flex;gap:8px;align-items:center;margin:4px 0;font-weight:normal;">
      <input type="checkbox" value="${k}" ${doPapel || marcadas.includes(k) ? "checked" : ""} ${doPapel ? "disabled" : ""}>
      ${nome}${doPapel ? ' <span class="sublabel">(já vem com o papel)</span>' : ""}
    </label>`;
  }).join("");
}
function lerAreasExtras() {
  return [...document.querySelectorAll("#mu-areas input:checked:not(:disabled)")].map((i) => i.value);
}
document.getElementById("mu-papel").addEventListener("change", (e) => renderAreasExtras(e.target.value, lerAreasExtras()));

function abrirModalUsuario() {
  pendingUsuarioId = null;
  document.getElementById("mu-form").classList.remove("hidden");
  document.getElementById("mu-sucesso").classList.add("hidden");
  document.getElementById("modal-usuario-titulo").textContent = "Nova conta de acesso";
  document.getElementById("mu-nome").value = "";
  document.getElementById("mu-email").value = "";
  document.getElementById("mu-email").disabled = false;
  document.getElementById("mu-telefone").value = "";
  document.getElementById("mu-papel").value = "sdr";
  document.getElementById("mu-papel").disabled = false;
  renderAreasExtras("sdr", []);
  document.getElementById("mu-notificacao").value = "obrigatoria";
  document.getElementById("mu-bloco-ativo").style.display = "none";
  document.getElementById("mu-aviso-senha").classList.remove("hidden");
  abrirModal("modal-usuario");
}
document.getElementById("btn-novo-usuario").addEventListener("click", abrirModalUsuario);

function editarUsuario(uid) {
  const u = STATE.usuarios.find((x) => x.id === uid);
  if (!u) return;
  const souEu = uid === AUTH.user?.uid;
  pendingUsuarioId = uid;
  document.getElementById("mu-form").classList.remove("hidden");
  document.getElementById("mu-sucesso").classList.add("hidden");
  document.getElementById("modal-usuario-titulo").textContent = `Editar — ${u.nome || u.email}`;
  document.getElementById("mu-nome").value = u.nome || "";
  document.getElementById("mu-email").value = u.email || "";
  document.getElementById("mu-email").disabled = true;
  document.getElementById("mu-telefone").value = u.telefone || "";
  document.getElementById("mu-papel").value = u.papel || "sdr";
  document.getElementById("mu-aviso-senha").classList.add("hidden");
  renderAreasExtras(u.papel || "sdr", u.areasExtras || []);
  document.getElementById("mu-notificacao").value = u.liberadoNotificacao ? "liberada" : "obrigatoria";
  document.getElementById("mu-bloco-ativo").style.display = "";
  document.getElementById("mu-ativo").value = u.ativo === false ? "nao" : "sim";
  // Bloqueio por estado, não por papel: aqui vale a regra de desabilitar com
  // aviso em vez de esconder, pra ficar claro por que não dá.
  document.getElementById("mu-papel").disabled = souEu;
  document.getElementById("mu-ativo").disabled = souEu;
  document.getElementById("mu-papel").title = souEu ? "Você não pode mudar o próprio papel" : "";
  document.getElementById("mu-ativo").title = souEu ? "Você não pode suspender a própria conta" : "";
  abrirModal("modal-usuario");
}

document.getElementById("btn-salvar-usuario").addEventListener("click", async () => {
  const nome = document.getElementById("mu-nome").value.trim();
  const telefone = document.getElementById("mu-telefone").value.trim();
  const papel = document.getElementById("mu-papel").value;
  if (!nome) { mostrarErro("Informe o nome."); return; }
  const liberadoNotificacao = document.getElementById("mu-notificacao").value === "liberada";

  const btn = document.getElementById("btn-salvar-usuario");
  btn.disabled = true;
  try {
    if (pendingUsuarioId) {
      await atualizarUsuario(pendingUsuarioId, {
        nome, telefone, papel, ativo: document.getElementById("mu-ativo").value !== "nao",
        areasExtras: lerAreasExtras(), liberadoNotificacao,
      });
      mostrarToast("Conta atualizada.");
      fecharModal("modal-usuario");
      pendingUsuarioId = null;
    } else {
      const email = document.getElementById("mu-email").value.trim();
      if (!email) { mostrarErro("Informe o e-mail."); return; }
      await criarUsuario({ nome, email, telefone, papel, areasExtras: lerAreasExtras(), liberadoNotificacao });
      // Mostra a senha de primeiro acesso em vez de fechar o modal: quem
      // cadastrou precisa repassar essa senha, e é aqui que ela aparece.
      document.getElementById("mu-sucesso-texto").textContent = `${nome} já pode entrar no sistema.`;
      document.getElementById("mu-sucesso-senha").textContent = SENHA_PRIMEIRO_ACESSO;
      document.getElementById("mu-form").classList.add("hidden");
      document.getElementById("mu-sucesso").classList.remove("hidden");
    }
  } catch (err) {
    mostrarErro(mensagemErroAuth(err));
  } finally {
    btn.disabled = false;
  }
});

async function alternarSituacaoUsuario(uid) {
  const u = STATE.usuarios.find((x) => x.id === uid);
  if (!u) return;
  const suspendendo = u.ativo !== false;
  const ok = await confirmarAcao(
    suspendendo
      ? `Suspender o acesso de ${u.nome}? Ela não consegue mais entrar, e o histórico dela fica.`
      : `Reativar o acesso de ${u.nome}?`,
    { textoConfirmar: suspendendo ? "Suspender" : "Reativar", destrutivo: suspendendo }
  );
  if (!ok) return;
  try {
    await atualizarUsuario(uid, { nome: u.nome, telefone: u.telefone, papel: u.papel, ativo: !suspendendo });
    mostrarToast(suspendendo ? "Acesso suspenso." : "Acesso reativado.");
  } catch (err) { mostrarErro(mensagemErroAuth(err)); }
}

async function excluirUsuario(uid) {
  const u = STATE.usuarios.find((x) => x.id === uid);
  if (!u) return;
  const ok = await confirmarAcao(
    `Excluir a conta de ${u.nome}? O login dela continua existindo no Firebase, mas sem acesso a nada aqui. Pra manter o histórico de quem era, prefira suspender.`
  );
  if (!ok) return;
  try {
    await removerVinculoUsuario(uid);
    mostrarToast("Conta removida.");
  } catch (err) { mostrarErro(mensagemErroAuth(err)); }
}

/* ══════════════ ACESSO (login, papéis e primeiro admin) ══════════════
   O app não abre nenhuma escuta antes de saber quem está logado e qual o
   papel. Isso não é só estética: com as regras novas, um listener de
   `despesas` aberto por uma SDR só produziria erro de permissão em loop. */

let listenersIniciados = false;
let listenerUsuariosIniciado = false;
let papelDosListeners = null;
// Papel + telas extras: mudar qualquer um dos dois exige recomeçar as escutas.
function assinaturaAcesso() {
  return papelAtual() + "|" + [...(AUTH.usuario?.areasExtras || [])].sort().join(",");
}

function mostrarPassoAcesso(id) {
  document.querySelectorAll("#acesso-overlay .acesso-passo").forEach((p) => p.classList.add("hidden"));
  if (id) document.getElementById(id).classList.remove("hidden");
  document.getElementById("acesso-overlay").classList.toggle("hidden", !id);
}

function mostrarErroAcesso(id, texto) {
  const el = document.getElementById(id);
  el.textContent = texto;
  el.classList.toggle("hidden", !texto);
}

/**
 * Esconde do menu e das views tudo que o papel não alcança.
 *
 * A crença 16 pede botão desabilitado com aviso em vez de escondido, mas ela
 * fala de ação bloqueada por ESTADO (falta um dado pra concluir). Pra
 * permissão, o Felipe decidiu em 2026-09-02 esconder: a SDR não precisa
 * saber que existe um Painel Financeiro que ela não abre.
 */
// Telas que não são área própria: Custos Recorrentes vai com Despesas e a
// Variável do JM-Scale vai com o Painel Financeiro.
function areaDaTela(tela) {
  return tela === "recorrentes" ? "despesas" : tela === "variavel" ? "financeiro" : tela;
}
function aplicarPermissoes() {
  document.querySelectorAll(".sidebar a[data-view]").forEach((a) => {
    // "recorrentes" não é uma área própria (ver auth.js/firestore.rules):
    // quem vê Despesas vê Custos Recorrentes, é a mesma base de dados,
    // só que em dois estágios (molde → ocorrência do mês).
    const area = areaDaTela(a.dataset.view);
    a.classList.toggle("hidden", !podeVer(area));
  });
  document.getElementById("card-usuarios").classList.toggle("hidden", !podeVer("usuarios"));

  // Se a view ativa virou proibida (troca de papel com a sessão aberta),
  // manda pra primeira permitida em vez de deixar a tela em branco.
  const ativa = document.querySelector(".view.active");
  const areaAtiva = ativa && areaDaTela(ativa.id.replace("view-", ""));
  if (!ativa || !podeVer(areaAtiva)) {
    const primeiro = document.querySelector(".sidebar a[data-view]:not(.hidden)");
    if (primeiro) primeiro.click();
  }

  document.getElementById("sessao-nome").textContent = AUTH.usuario?.nome || "";
  document.getElementById("sessao-papel").textContent = PAPEIS[papelAtual()] || "";
  renderLembretes();
}

iniciarAuth(async (estado) => {
  if (!estado.pronto) return;

  if (!estado.user) {
    mostrarPassoAcesso(await bootstrapNecessario() ? "acesso-primeiro-admin" : "acesso-login");
    return;
  }
  if (!estado.usuario) {
    mostrarPassoAcesso("acesso-sem-permissao");
    return;
  }
  if (estado.usuario.ativo === false) {
    document.getElementById("sem-permissao-msg").textContent =
      "Esta conta está suspensa. Fale com o administrador para reativar.";
    mostrarPassoAcesso("acesso-sem-permissao");
    return;
  }
  if (estado.usuario.precisaTrocarSenha) {
    mostrarPassoAcesso("acesso-trocar-senha");
    return;
  }

  // Papel trocado com a sessão aberta (o admin rebaixou alguém enquanto a
  // pessoa usava o sistema): as escutas já abertas passariam a bater em
  // regra que não permite mais, então recomeça do zero em vez de tentar
  // desmontar escuta por escuta.
  if (listenersIniciados && papelDosListeners !== assinaturaAcesso()) {
    location.reload();
    return;
  }

  aplicarPermissoes();
  mostrarPassoAcesso(null);
  if (isAdmin()) garantirBootstrapFechado();
  if (!listenersIniciados) {
    listenersIniciados = true;
    papelDosListeners = assinaturaAcesso();
    iniciarListeners();
  }
  conferirNotificacaoObrigatoria();
  abrirPedidoDaNotificacao();
  if (podeVer("financeiro")) renderPushCobranca();
  if (recebeNotificacao()) {
    registrarPushCobranca_(false).catch((err) => console.warn("[push] token não renovado:", err.message));
  }
  if (podeVer("usuarios") && !listenerUsuariosIniciado) {
    listenerUsuariosIniciado = true;
    iniciarListenerUsuarios();
  }
});

document.getElementById("acesso-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("btn-entrar");
  btn.disabled = true;
  mostrarErroAcesso("login-erro", "");
  try {
    await login(document.getElementById("login-email").value, document.getElementById("login-senha").value);
    document.getElementById("login-senha").value = "";
  } catch (err) {
    mostrarErroAcesso("login-erro", mensagemErroAuth(err));
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btn-esqueci-senha").addEventListener("click", async () => {
  const email = document.getElementById("login-email").value.trim();
  if (!email) { mostrarErroAcesso("login-erro", "Escreva seu e-mail no campo acima primeiro."); return; }
  try {
    await enviarResetSenha(email);
    mostrarErroAcesso("login-erro", "Enviamos um link de redefinição para " + email + ". Confira também o spam.");
  } catch (err) {
    mostrarErroAcesso("login-erro", mensagemErroAuth(err));
  }
});

document.getElementById("acesso-primeiro-admin").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = document.getElementById("btn-criar-primeiro-admin");
  btn.disabled = true;
  mostrarErroAcesso("pa-erro", "");
  try {
    await criarPrimeiroAdmin({
      nome: document.getElementById("pa-nome").value.trim(),
      email: document.getElementById("pa-email").value,
      senha: document.getElementById("pa-senha").value,
    });
    // Recarrega em vez de seguir direto. A sessão já tinha começado no
    // instante em que a conta nasceu no Auth, ou seja, ANTES do vínculo
    // usuarios/{uid} existir no servidor — e as regras leem esse vínculo pra
    // liberar qualquer coleção. Escuta negada no Firestore não tenta de novo
    // sozinha, então a tela abriria vazia pra sempre. Isso acontece uma vez
    // na vida do sistema, e recarregar resolve de forma determinística.
    location.reload();
    return;
  } catch (err) {
    mostrarErroAcesso("pa-erro", mensagemErroAuth(err));
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("acesso-trocar-senha").addEventListener("submit", async (e) => {
  e.preventDefault();
  const senha = document.getElementById("ts-senha").value;
  const senha2 = document.getElementById("ts-senha2").value;
  if (senha !== senha2) { mostrarErroAcesso("ts-erro", "As duas senhas não são iguais."); return; }
  const btn = document.getElementById("btn-trocar-senha");
  btn.disabled = true;
  mostrarErroAcesso("ts-erro", "");
  try {
    await alterarMinhaSenha(senha);
  } catch (err) {
    mostrarErroAcesso("ts-erro", mensagemErroAuth(err));
  } finally {
    btn.disabled = false;
  }
});

// Sair recarrega a página de propósito: com listeners abertos, a sessão que
// some faz cada um deles começar a devolver erro de permissão. Recarregar é
// mais simples e mais confiável do que desmontar doze escutas na mão.
async function sairDoSistema() {
  await esquecerAparelho();
  await logout().catch(() => {});
  location.reload();
}
document.getElementById("btn-sair").addEventListener("click", sairDoSistema);
document.getElementById("btn-sair-troca").addEventListener("click", sairDoSistema);
document.getElementById("btn-sair-sem-permissao").addEventListener("click", sairDoSistema);
document.getElementById("btn-sair-notificacao").addEventListener("click", sairDoSistema);

/* ── Notificação obrigatória (2026-12-23) ──
   Como na Solar Green: quem recebe aviso (Funis ou Painel Financeiro) só usa
   o sistema com a notificação ativada no aparelho, a não ser que o cadastro
   diga "Liberada" (usuarios/{uid}.liberadoNotificacao). O vínculo é escutado
   ao vivo, então liberar na tela Contas de Acesso destrava na hora. */
const TEXTO_NOTIFICACAO = {
  ativar: ["Para usar o sistema, ative as notificações neste aparelho. É por elas que chegam os clientes para chamar e as cobranças do dia.", "Ativar notificações"],
  ios: ["No iPhone, as notificações só funcionam com o sistema instalado: no Safari, toque em Compartilhar, depois em Adicionar à Tela de Início, e abra pelo ícone novo.", "Conferir de novo"],
  bloqueada: ["As notificações estão bloqueadas neste navegador. Toque no ícone ao lado do endereço do site, libere as notificações e depois toque em Já liberei.", "Já liberei"],
  inviavel: ["Este navegador não recebe notificações. Abra o sistema no Chrome para continuar.", "Conferir de novo"]
};
let situacaoNotificacaoAtual = "";

function recebeNotificacao() { return sessaoLiberada() && (podeVer("funis") || podeVer("financeiro")); }

async function situacaoNotificacao() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const instalado = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if (ios && !instalado) return "ios";
  if (!(await pushPossivel_())) return "inviavel";
  if (Notification.permission === "denied") return "bloqueada";
  return Notification.permission === "granted" ? "ativa" : "ativar";
}

async function conferirNotificacaoObrigatoria() {
  const situacao = await situacaoNotificacao();
  const passo = document.getElementById("acesso-notificacao");
  const aberta = !passo.classList.contains("hidden");
  // Lido depois da espera: a pessoa pode ter saído ou sido liberada nela.
  if (!recebeNotificacao() || AUTH.usuario.liberadoNotificacao === true || situacao === "ativa") {
    if (aberta) mostrarPassoAcesso(null);
    return;
  }
  situacaoNotificacaoAtual = situacao;
  const [texto, botao] = TEXTO_NOTIFICACAO[situacao];
  document.getElementById("notif-obrig-texto").textContent = texto;
  document.getElementById("btn-notif-obrig").textContent = botao;
  if (!aberta) { mostrarErroAcesso("notif-obrig-erro", ""); mostrarPassoAcesso("acesso-notificacao"); }
}

document.getElementById("btn-notif-obrig").addEventListener("click", async (e) => {
  if (situacaoNotificacaoAtual !== "ativar") { location.reload(); return; }
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    // O pedido sai direto do clique: o iPhone exige.
    const permissao = await Notification.requestPermission();
    if (permissao === "granted") {
      // Permissão dada e aparelho não registrado não trava: tenta de novo a cada abertura.
      await registrarPushCobranca_(true).catch((err) => console.warn("[push] registro fica para depois:", err.message));
      mostrarToast("Notificações ativadas neste aparelho.");
      if (podeVer("financeiro")) renderPushCobranca();
    } else if (permissao === "default") {
      mostrarErroAcesso("notif-obrig-erro", "A permissão não foi dada. Toque em Ativar notificações e escolha Permitir.");
    }
  } catch (err) {
    mostrarErroAcesso("notif-obrig-erro", "Não foi possível ativar as notificações: " + err.message);
  } finally {
    btn.disabled = false;
    conferirNotificacaoObrigatoria();
  }
});
document.addEventListener("visibilitychange", () => { if (!document.hidden && recebeNotificacao()) conferirNotificacaoObrigatoria(); });

// Ao sair, o aparelho para de receber os avisos de quem saiu.
async function esquecerAparelho() {
  const salvo = lerPushLocal_();
  try { localStorage.removeItem(CHAVE_LOCAL_PUSH); } catch (e) { /* sem storage */ }
  if (!salvo || !salvo.id) return;
  await Promise.race([deleteDoc(doc(db, "push_tokens", salvo.id)).catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
}

// As cores do badge de SLA (verde/amarelo/vermelho) dependem só do relógio
// — sem isso, um card ficaria "verde" pra sempre até a próxima escrita no
// Firestore. Reaplica o render dos 3 kanbans a cada minuto pra refletir o
// tempo passando, mesmo sem ninguém mexer em nada.
setInterval(() => {
  renderKanbanAgendamento();
  renderKanbanVendas();
  renderKanbanAdministrativo();
}, 60000);

/* ══════════════ BANNER DE INSTALAÇÃO DO PWA ══════════════
   O navegador não mostra sozinho nenhum prompt vistoso de instalação —
   capturamos o "beforeinstallprompt" e desenhamos nosso próprio banner, no
   visual do resto do app. iOS Safari nunca dispara esse evento (não existe
   API de instalação lá); a única forma é instrução manual (Compartilhar →
   Adicionar à Tela de Início), então detectamos a plataforma e trocamos o
   conteúdo do mesmo banner em vez de duplicar o componente. */
let pwaDeferredPrompt = null;

function pwaJaInstalado() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}
function pwaEhIOS() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
}
function pwaFoiDispensadoRecentemente() {
  const ts = Number(localStorage.getItem("jm_pwa_dispensado_em") || 0);
  return ts && (Date.now() - ts) < 14 * 24 * 60 * 60 * 1000; // não insiste de novo por 14 dias
}
function mostrarBannerPwa() {
  if (pwaJaInstalado() || pwaFoiDispensadoRecentemente()) return;
  const banner = document.getElementById("pwa-banner");
  const btnInstalar = document.getElementById("pwa-banner-instalar");
  const sub = document.getElementById("pwa-banner-sub");
  if (pwaEhIOS()) {
    btnInstalar.style.display = "none";
    sub.textContent = 'Toque em Compartilhar e depois em "Adicionar à Tela de Início".';
  } else if (pwaDeferredPrompt) {
    btnInstalar.style.display = "";
    sub.textContent = "Acesso rápido, tela cheia, sem precisar abrir o navegador toda vez.";
  } else {
    return; // navegador não ofereceu instalação — sem instrução genérica, pra não confundir
  }
  banner.classList.add("active");
}
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  pwaDeferredPrompt = e;
  setTimeout(mostrarBannerPwa, 3000);
});
document.getElementById("pwa-banner-instalar").addEventListener("click", async () => {
  document.getElementById("pwa-banner").classList.remove("active");
  if (!pwaDeferredPrompt) return;
  pwaDeferredPrompt.prompt();
  await pwaDeferredPrompt.userChoice;
  pwaDeferredPrompt = null;
});
document.getElementById("pwa-banner-fechar").addEventListener("click", () => {
  document.getElementById("pwa-banner").classList.remove("active");
  localStorage.setItem("jm_pwa_dispensado_em", String(Date.now()));
});
// iOS não tem "beforeinstallprompt" pra escutar — mostra a instrução manual
// direto, com um atraso pra não competir com o carregamento inicial.
setTimeout(() => { if (pwaEhIOS()) mostrarBannerPwa(); }, 3000);


/* ══════════════ TAREFAS E ROTINAS ══════════════ */

// Nome de quem a tarefa está atribuída. Fonte principal é o espelho leve
// diretorioNomes (todo mundo que vê Tarefas lê ele — ver firestore.rules);
// STATE.usuarios só existe pra quem tem a tela de Contas de Acesso (admin),
// então fica como reforço, não como dependência. Resolver o próprio nome
// via AUTH.usuario cobre até o instante entre logar e o espelho carregar.
function nomeResponsavelTarefa(t) {
  if (!t.responsavelUid) return "Sem responsável";
  if (STATE.diretorioNomes[t.responsavelUid]) return STATE.diretorioNomes[t.responsavelUid].nome;
  if (AUTH.user && t.responsavelUid === AUTH.user.uid) return AUTH.usuario?.nome || "Você";
  const u = STATE.usuarios.find((x) => x.id === t.responsavelUid);
  return u ? u.nome : "—";
}
// "Atrasada" aqui é só informativo (KPI e badge no card) — Frente 2 do
// plano decidiu de propósito NÃO ter SLA/cobrança automática em Tarefas,
// então isso nunca bloqueia nada, só mostra.
// Sem prazo definido (caso das rotinas, que nascem com prazo ""), a data de
// criação vale como prazo: aparece no card e conta pra "Atrasadas".
function prazoEfetivoTarefa(t) {
  return t.prazo || dataLocalDeTimestamp(t.createdAt);
}
function prazoVencido(t) {
  const prazo = prazoEfetivoTarefa(t);
  if (!prazo) return false;
  const etapaCfg = STATE.etapasTarefa.find((e) => e.id === t.etapa);
  if (etapaCfg && (etapaCfg.concluido || etapaCfg.descartado)) return false;
  return prazo < hojeStr();
}
function renderCardTarefa(t) {
  const dataPrazo = prazoEfetivoTarefa(t);
  const prazo = dataPrazo ? `<span class="kcard-prazo${prazoVencido(t) ? " atrasado" : ""}">${fmtData(dataPrazo)}</span>` : "";
  let subs = "";
  if (t.subtarefas && t.subtarefas.length > 0) {
    const concluidas = t.subtarefas.filter((s) => s.feito).length;
    subs = `<div class="kcard-sub" style="margin-top:6px;">☑ ${concluidas}/${t.subtarefas.length} subtarefas</div>`;
  }
  return `
    <div class="kcard-nome">${esc(t.titulo || "Tarefa sem título")}</div>
    ${t.descricao ? `<div class="kcard-sub">${esc(t.descricao)}</div>` : ""}
    ${subs}
    <div class="kcard-foot" style="margin-top:8px;">
      <span class="kcard-sub">${esc(nomeResponsavelTarefa(t))}</span>
      ${prazo}
    </div>
  `;
}

// Filtro de pessoa: pra qualquer um que esteja vendo "Todas" (em "Minhas"
// já é uma pessoa só, a própria). Monta as opções
// a partir de quem TEM tarefa no recorte atual (não do diretório inteiro de
// usuários — não tem por que listar gente sem nenhuma tarefa), usando
// nomeResponsavelTarefa, que já resolve certo pro gerente via
// diretorioNomes.
function atualizarFiltroPessoaTarefas(cardsBase) {
  const wrap = document.getElementById("tarefas-filtro-pessoa-wrap");
  const sel = document.getElementById("tarefas-filtro-pessoa");
  if (!wrap || !sel) return;
  const mostrar = STATE.filtroTarefas === "todas";
  wrap.style.display = mostrar ? "" : "none";
  if (!mostrar) { sel.value = ""; return; }
  const valorAtual = sel.value;
  const uids = [...new Set(cardsBase.map((t) => t.responsavelUid).filter(Boolean))];
  const opcoes = uids
    .map((uid) => ({ uid, nome: nomeResponsavelTarefa({ responsavelUid: uid }) }))
    .sort((a, b) => a.nome.localeCompare(b.nome));
  sel.innerHTML = `<option value="">Todas as pessoas</option>` + opcoes.map((o) => `<option value="${esc(o.uid)}">${esc(o.nome)}</option>`).join("");
  if (uids.includes(valorAtual)) sel.value = valorAtual;
}

function renderKanbanTarefas() {
  if (!document.getElementById("kanban-tarefas")) return;
  const colunas = [...STATE.etapasTarefa].sort((a, b) => a.ordem - b.ordem).map((e) => ({ id: e.id, nome: e.nome }));

  let cards = STATE.tarefas;
  if (STATE.filtroTarefas === "minhas" && AUTH.user) cards = cards.filter((t) => t.responsavelUid === AUTH.user.uid);

  const doPeriodo = filtrarCardsPorPeriodoFunil(cards, "tarefas");
  atualizarFiltroPessoaTarefas(doPeriodo);
  const filtroPessoa = document.getElementById("tarefas-filtro-pessoa")?.value || "";
  const visiveis = filtroPessoa ? doPeriodo.filter((t) => t.responsavelUid === filtroPessoa) : doPeriodo;

  renderKanban("kanban-tarefas", "tarefas", colunas, visiveis, (t) => t.etapa, renderCardTarefa);

  const emAndamento = doPeriodo.filter((t) => { const e = STATE.etapasTarefa.find((x) => x.id === t.etapa); return e && !e.concluido && !e.descartado; }).length;
  const concluidas = doPeriodo.filter((t) => { const e = STATE.etapasTarefa.find((x) => x.id === t.etapa); return e && e.concluido; }).length;
  const atrasadas = doPeriodo.filter(prazoVencido).length;
  document.getElementById("tarefas-kpis").innerHTML = [
    { tag: "No período", num: String(doPeriodo.length) },
    { tag: "Em andamento", num: String(emAndamento) },
    { tag: "Concluídas", num: String(concluidas) },
    { tag: "Atrasadas", num: String(atrasadas), sub: "prazo vencido, ainda não concluída" }
  ].map((k) => `<div class="funil-kpi"><div class="tag">${esc(k.tag)}</div><div class="num">${k.num}</div>${k.sub ? `<div class="sub">${esc(k.sub)}</div>` : ""}</div>`).join("");
}

document.querySelectorAll("#tarefas-filtro-toggle .view-toggle-btn").forEach((btn) => {
  btn.addEventListener("click", (e) => {
    document.querySelectorAll("#tarefas-filtro-toggle .view-toggle-btn").forEach((b) => b.classList.remove("active"));
    e.target.classList.add("active");
    STATE.filtroTarefas = e.target.dataset.filtro;
    renderKanbanTarefas();
  });
});
document.getElementById("tarefas-filtro-pessoa")?.addEventListener("change", renderKanbanTarefas);
(function wirePeriodoTarefas() {
  const grupo = document.getElementById("periodo-toggle-tarefas");
  const custom = document.getElementById("periodo-custom-tarefas");
  if (!grupo || !custom) return;
  grupo.querySelectorAll(".periodo-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      grupo.querySelectorAll(".periodo-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      STATE.funilPeriodoPreset.tarefas = btn.dataset.periodo;
      custom.style.display = btn.dataset.periodo === "personalizado" ? "flex" : "none";
      renderKanbanTarefas();
    });
  });
  custom.querySelector(".pf-de").addEventListener("change", (e) => { STATE.funilPeriodoCustom.tarefas.de = e.target.value || ""; renderKanbanTarefas(); });
  custom.querySelector(".pf-ate").addEventListener("change", (e) => { STATE.funilPeriodoCustom.tarefas.ate = e.target.value || ""; renderKanbanTarefas(); });
})();

document.getElementById("btn-nova-tarefa")?.addEventListener("click", () => {
  pendingTarefaId = null;
  document.getElementById("modal-tarefa-titulo").textContent = "Nova Tarefa";
  document.getElementById("mt-titulo").value = "";
  document.getElementById("mt-descricao").value = "";
  document.getElementById("mt-prazo").value = "";
  document.getElementById("mt-checklist-container").innerHTML = "";
  document.getElementById("btn-excluir-tarefa").style.display = "none";
  popularComboResponsaveis("mt-responsavel");
  document.getElementById("mt-responsavel").value = AUTH.user ? AUTH.user.uid : "";
  abrirModal("modal-tarefa");
});

// Fonte é diretorioNomes, não STATE.usuarios: é o que faz esse combo
// funcionar pra gerente/SDR/colaborador também, não só pro admin (mesmo
// motivo do diretorioNomes existir — ver firestore.rules). Precisa incluir
// o próprio usuário mesmo se o espelho ainda não carregou (janela curta
// entre logar e o primeiro snapshot chegar), senão ninguém consegue se
// auto-atribuir logo depois de logar.
function popularComboResponsaveis(idSelect, vazioOp = "Sem responsável") {
  const sel = document.getElementById(idSelect);
  if (!sel) return;
  const atual = sel.value;
  const pessoas = Object.entries(STATE.diretorioNomes)
    .filter(([, v]) => v.ativo)
    .map(([id, v]) => ({ id, nome: v.nome }));
  if (AUTH.user && AUTH.usuario && !pessoas.some((p) => p.id === AUTH.user.uid)) {
    pessoas.push({ id: AUTH.user.uid, nome: AUTH.usuario.nome || "Você" });
  }
  pessoas.sort((a, b) => a.nome.localeCompare(b.nome));
  sel.innerHTML = `<option value="">${vazioOp}</option>` + pessoas.map((p) => `<option value="${esc(p.id)}">${esc(p.nome)}</option>`).join("");
  sel.value = atual;
}

function lerChecklistForm(containerId) {
  const itens = [];
  document.querySelectorAll(`#${containerId} .checklist-item-row`).forEach((row) => {
    const titulo = row.querySelector(".ci-titulo").value.trim();
    const feito = row.querySelector(".ci-feito") ? row.querySelector(".ci-feito").checked : false;
    if (titulo) itens.push({ titulo, feito });
  });
  return itens;
}

function renderChecklistForm(containerId, subtarefas, comCheckbox) {
  const c = document.getElementById(containerId);
  c.innerHTML = "";
  (subtarefas || []).forEach(s => adicionarItemChecklist(containerId, s.titulo, s.feito, comCheckbox));
}

function adicionarItemChecklist(containerId, titulo = "", feito = false, comCheckbox = true) {
  const div = document.createElement("div");
  div.className = "checklist-item-row";
  div.style.display = "flex";
  div.style.gap = "8px";
  div.style.marginBottom = "4px";
  div.style.alignItems = "center";
  let chk = comCheckbox ? `<input type="checkbox" class="ci-feito" ${feito ? "checked" : ""}>` : "";
  div.innerHTML = `${chk}<input type="text" class="ci-titulo" value="${esc(titulo)}" style="flex:1;" autocomplete="off"><button class="btn-small" type="button" onclick="this.parentElement.remove()" style="color:var(--danger); border-color:var(--danger); padding:0 6px;">✕</button>`;
  document.getElementById(containerId).appendChild(div);
}
window.adicionarItemChecklist = adicionarItemChecklist;

document.getElementById("btn-add-item-checklist")?.addEventListener("click", () => {
  const v = document.getElementById("mt-novo-item").value.trim();
  if (v) { adicionarItemChecklist("mt-checklist-container", v, false, true); document.getElementById("mt-novo-item").value = ""; }
});
document.getElementById("btn-add-item-rotina")?.addEventListener("click", () => {
  const v = document.getElementById("mr-novo-item").value.trim();
  if (v) { adicionarItemChecklist("mr-checklist-container", v, false, false); document.getElementById("mr-novo-item").value = ""; }
});
document.getElementById("mt-novo-item")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); document.getElementById("btn-add-item-checklist").click(); }});
document.getElementById("mr-novo-item")?.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); document.getElementById("btn-add-item-rotina").click(); }});

document.getElementById("btn-salvar-tarefa")?.addEventListener("click", async () => {
  const titulo = document.getElementById("mt-titulo").value.trim();
  if (!titulo) return mostrarErro("Preencha o título.");
  const descricao = document.getElementById("mt-descricao").value.trim();
  const responsavelUid = document.getElementById("mt-responsavel").value;
  const prazo = document.getElementById("mt-prazo").value;
  const subtarefas = lerChecklistForm("mt-checklist-container");
  const dados = { titulo, descricao, responsavelUid, prazo, subtarefas };
  try {
    if (pendingTarefaId) {
      dados.updatedAt = serverTimestamp();
      await updateDoc(doc(db, "tarefas", pendingTarefaId), dados);
      mostrarToast("Tarefa atualizada.");
    } else {
      dados.etapa = STATE.etapasTarefa.length > 0 ? STATE.etapasTarefa[0].id : "a_fazer";
      dados.createdAt = serverTimestamp();
      dados.updatedAt = serverTimestamp();
      dados.dataEntrouEtapa = serverTimestamp();
      dados.origemRotinaId = null;
      dados.dataReferencia = hojeStr();
      await addDoc(collection(db, "tarefas"), dados);
      mostrarToast("Tarefa criada.");
    }
    fecharModal("modal-tarefa");
  } catch (err) { mostrarErro(err.message); }
});

document.getElementById("btn-excluir-tarefa")?.addEventListener("click", async () => {
  if (!pendingTarefaId || !(await confirmarAcao("Excluir esta tarefa permanentemente?"))) return;
  try { await deleteDoc(doc(db, "tarefas", pendingTarefaId)); fecharModal("modal-tarefa"); mostrarToast("Tarefa excluída."); } catch (err) { mostrarErro(err.message); }
});

window.editarTarefa = function(id) {
  const t = STATE.tarefas.find(x => x.id === id);
  if (!t) return;
  pendingTarefaId = id;
  document.getElementById("modal-tarefa-titulo").textContent = "Editar Tarefa";
  document.getElementById("mt-titulo").value = t.titulo || "";
  document.getElementById("mt-descricao").value = t.descricao || "";
  document.getElementById("mt-prazo").value = t.prazo || "";
  popularComboResponsaveis("mt-responsavel");
  document.getElementById("mt-responsavel").value = t.responsavelUid || "";
  renderChecklistForm("mt-checklist-container", t.subtarefas, true);
  document.getElementById("mt-novo-item").value = "";
  document.getElementById("btn-excluir-tarefa").style.display = "block";
  abrirModal("modal-tarefa");
}

window.moverTarefa = async function(id, novaEtapa) {
  try { await updateDoc(doc(db, "tarefas", id), { etapa: novaEtapa, dataEntrouEtapa: serverTimestamp(), updatedAt: serverTimestamp() }); } catch (err) { mostrarErro(err.message); }
}

function renderConfigRotinas() {
  const tbody = document.getElementById("tabela-rotinas");
  if (!tbody) return;
  if (!STATE.rotinas.length) { tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--ink-faint);">Nenhuma rotina cadastrada.</td></tr>`; return; }
  const mapDias = ["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"];
  tbody.innerHTML = STATE.rotinas.map((r) => {
    const respNome = nomeResponsavelTarefa({ responsavelUid: r.responsavelUid });
    const dias = (r.diasSemana || []).map(d => mapDias[d]).join(", ") || "Nenhum";
    return `<tr><td style="font-weight:500;">${esc(r.titulo)}</td><td>${esc(respNome)}</td><td>${esc(dias)}</td><td>${r.ativa ? "Sim" : "Não"}</td><td style="text-align:right;"><button class="btn-small" onclick="editarRotina('${r.id}')">Editar</button></td></tr>`;
  }).join("");
}

window.editarRotina = function(id) {
  const r = STATE.rotinas.find(x => x.id === id);
  if (!r) return;
  pendingRotinaId = id;
  document.getElementById("modal-rotina-titulo").textContent = "Editar Rotina";
  document.getElementById("mr-titulo").value = r.titulo || "";
  popularComboResponsaveis("mr-responsavel");
  document.getElementById("mr-responsavel").value = r.responsavelUid || "";
  document.querySelectorAll("#mr-dias-semana input").forEach(chk => chk.checked = (r.diasSemana || []).includes(Number(chk.value)));
  renderChecklistForm("mr-checklist-container", r.checklistTemplate, false);
  document.getElementById("mr-novo-item").value = "";
  document.getElementById("mr-ativa").checked = r.ativa !== false;
  document.getElementById("btn-excluir-rotina").style.display = "block";
  abrirModal("modal-rotina");
};

document.getElementById("btn-nova-rotina")?.addEventListener("click", () => {
  pendingRotinaId = null;
  document.getElementById("modal-rotina-titulo").textContent = "Nova Rotina";
  document.getElementById("mr-titulo").value = "";
  popularComboResponsaveis("mr-responsavel");
  document.getElementById("mr-responsavel").value = AUTH.user ? AUTH.user.uid : "";
  document.querySelectorAll("#mr-dias-semana input").forEach(chk => chk.checked = false);
  document.getElementById("mr-checklist-container").innerHTML = "";
  document.getElementById("mr-ativa").checked = true;
  document.getElementById("btn-excluir-rotina").style.display = "none";
  abrirModal("modal-rotina");
});

document.getElementById("btn-salvar-rotina")?.addEventListener("click", async () => {
  const titulo = document.getElementById("mr-titulo").value.trim();
  if (!titulo) return mostrarErro("Preencha o título da rotina.");
  const responsavelUid = document.getElementById("mr-responsavel").value;
  const diasSemana = [];
  document.querySelectorAll("#mr-dias-semana input:checked").forEach(chk => diasSemana.push(Number(chk.value)));
  const checklistTemplate = lerChecklistForm("mr-checklist-container").map(c => ({ titulo: c.titulo, feito: false }));
  const ativa = document.getElementById("mr-ativa").checked;
  const dados = { titulo, responsavelUid, diasSemana, checklistTemplate, ativa };
  try {
    if (pendingRotinaId) { await updateDoc(doc(db, "rotinas", pendingRotinaId), dados); mostrarToast("Rotina atualizada."); }
    else { await addDoc(collection(db, "rotinas"), dados); mostrarToast("Rotina criada."); }
    fecharModal("modal-rotina");
  } catch (err) { mostrarErro(err.message); }
});

document.getElementById("btn-excluir-rotina")?.addEventListener("click", async () => {
  if (!pendingRotinaId || !(await confirmarAcao("Excluir esta rotina? (Tarefas já geradas não serão apagadas)"))) return;
  try { await deleteDoc(doc(db, "rotinas", pendingRotinaId)); fecharModal("modal-rotina"); mostrarToast("Rotina excluída."); } catch (err) { mostrarErro(err.message); }
});

// Botão manual pra "lançar rotinas de hoje" — cobre o intervalo até o
// trigger automático do Apps Script existir (Frente 2 do plano de Tarefas)
// sem deixar o time refém dele nesse meio-tempo. A dedupe é local: como
// STATE.tarefas já vem em tempo real (onSnapshot), basta checar se já
// existe uma tarefa {origemRotinaId, dataReferencia} — mesmo par que o
// trigger automático vai usar, então rodar os dois no mesmo dia nunca
// duplica nada.
async function lancarRotinasDoDia() {
  const hoje = hojeStr();
  const diaSemana = new Date(hoje + "T12:00:00").getDay(); // meio-dia: nunca vira o dia por fuso
  const primeiraEtapa = STATE.etapasTarefa[0]; // já vem ordenado por "ordem" (ver listener)
  if (!primeiraEtapa) { mostrarErro('Cadastre ao menos uma etapa em Configurações → Etapas de Tarefas antes de lançar rotinas.'); return; }

  const candidatas = STATE.rotinas.filter((r) => r.ativa && (r.diasSemana || []).includes(diaSemana));
  if (!candidatas.length) { mostrarToast("Nenhuma rotina ativa marcada pra hoje."); return; }

  const jaLancadas = new Set(STATE.tarefas.filter((t) => t.origemRotinaId && t.dataReferencia === hoje).map((t) => t.origemRotinaId));
  const pendentes = candidatas.filter((r) => !jaLancadas.has(r.id));
  if (!pendentes.length) { mostrarToast(`${candidatas.length} rotina(s) de hoje — todas já tinham sido lançadas.`); return; }

  const btn = document.getElementById("btn-lancar-rotinas");
  if (btn) btn.disabled = true;
  try {
    for (const r of pendentes) {
      await addDoc(collection(db, "tarefas"), {
        titulo: r.titulo, descricao: "",
        responsavelUid: r.responsavelUid || "",
        etapa: primeiraEtapa.id,
        subtarefas: (r.checklistTemplate || []).map((c) => ({ titulo: c.titulo, feito: false })),
        origemRotinaId: r.id, dataReferencia: hoje, prazo: "",
        dataEntrouEtapa: serverTimestamp(), createdAt: serverTimestamp(), updatedAt: serverTimestamp()
      });
    }
    const pulou = candidatas.length - pendentes.length;
    mostrarToast(`${pendentes.length} rotina(s) lançada(s) como tarefa de hoje.${pulou ? ` (${pulou} já existia${pulou > 1 ? "m" : ""}.)` : ""}`);
  } catch (err) {
    mostrarErro(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}
document.getElementById("btn-lancar-rotinas")?.addEventListener("click", lancarRotinasDoDia);

