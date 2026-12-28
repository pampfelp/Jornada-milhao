/**
 * contatos.js: próximo contato com o lead (2026-12-23).
 *
 * ÚNICO LUGAR dos textos que o card do funil deixa prontos. Vêm do "Roteiro de
 * agendamento JM-Scale" aprovado pelo Felipe (seções 1, 3, 5 e 6) e do "Roteiro
 * da reunião" (seção 3). Texto novo só entra aqui depois do ok literal dele;
 * etapa sem texto aprovado abre com a caixa vazia.
 *
 * Só regra pura: nada de tela nem de banco, pra dar pra testar com
 * `node tests/contatos.test.mjs`.
 *
 * Campos: {nome} é o primeiro nome; {dia} e {hora}, os da reunião. O que está
 * entre colchetes ([vagas], [link]) quem envia preenche: não sai mensagem com
 * colchete sobrando.
 */

const JANEIRO = "2026-12-31"; // as 5 vagas de janeiro fecham em 31/12

export const CANAIS = {
  whatsapp: { nome: "WhatsApp", botao: "Enviar no WhatsApp" },
  audio: { nome: "Áudio no WhatsApp", botao: "Abrir WhatsApp e registrar" },
  ligacao: { nome: "Ligação", botao: "Registrar ligação" },
  email: { nome: "E-mail", botao: "Abrir e-mail" },
  instagram: { nome: "Instagram", botao: "Copiar e registrar" }
};

// "depois": em quantos dias cai o próximo contato (seção 6 do roteiro).
export const SEQUENCIAS = {
  cadencia: {
    motivoFim: "Sem resposta após 7 contatos",
    passos: [
      { depois: 1, variantes: [
        { nome: "Juliana", canal: "whatsapp", ate: JANEIRO, texto:
`Oi, {nome}, tudo bem? Aqui é a Juliana, da equipe do Benedito, da Jornada do Milhão.

Da outra vez a gente te ofereceu uma mentoria. Agora o Benedito está com uma proposta bem diferente e me pediu para falar com você: ele quer entrar na sua empresa e montar o seu time de vendas junto com você.

Ele ajuda a contratar, treina o pessoal e acompanha de perto, até o time vender sem depender de você. E ganha um percentual conforme o resultado. Se o mês não chegar à metade da meta, você não paga nada.

São 5 empresas para começar em janeiro, e ele fecha a lista dia 31.

Posso reservar 20 minutos na agenda dele para você? Ele te mostra quanto a sua empresa pode vender com esse time.` },
        { nome: "Benedito, completa", canal: "whatsapp", ate: JANEIRO, texto:
`Oi, {nome}. Aqui é o Benedito, da Jornada do Milhão.

Da outra vez eu te ofereci uma mentoria. Hoje eu volto com uma proposta bem diferente: quero entrar na sua empresa e montar o seu time de vendas junto com você.

Eu ajudo a contratar, treino o pessoal e acompanho de perto, até o time vender sem depender de você. E ganho um percentual conforme o resultado. Se o mês não chegar à metade da meta, você não paga nada.

Vou começar com 5 empresas em janeiro e queria falar com você antes de fechar a lista, dia 31.

Me dá 20 minutos? Te mostro quanto a sua empresa pode vender com esse time.` },
        { nome: "Benedito, curta", canal: "whatsapp", ate: JANEIRO, texto:
`Oi, {nome}. Aqui é o Benedito, da Jornada do Milhão.

E se eu montasse o time de vendas da sua empresa com você e ganhasse conforme ele vende?

É a proposta nova que estou levando para 5 empresas em janeiro. Pensei na sua.

Me dá 20 minutos para te mostrar como funciona?` }
      ] },
      { depois: 2, dica: "Se não atender, não deixe recado. Ligue uma vez só.", variantes: [
        { canal: "ligacao", ate: JANEIRO, texto:
`Oi, {nome}, é a Juliana, da equipe do Benedito, da Jornada do Milhão. Te mandei uma mensagem esses dias sobre uma proposta nova que ele separou para você. É rapidinho: ele quer montar o time de vendas da sua empresa junto com você, e são só 5 empresas em janeiro. Posso reservar 20 minutos na agenda dele? Fica melhor [dia] às [hora] ou às [hora]?` }
      ] },
      { depois: 1, dica: "Grave o áudio com este texto, em até 40 segundos.", variantes: [
        { canal: "audio", ate: JANEIRO, texto:
`Oi, {nome}, é a Juliana, da equipe do Benedito. Tentei falar contigo por telefone e não consegui, então vou ser rápida. O Benedito está escolhendo as 5 empresas que ele vai acompanhar a partir de janeiro, e a tua está na lista dele. A ideia é montar o time de vendas junto contigo, para a empresa parar de depender de ti para vender. Ele só precisa de 20 minutos para te mostrar. Me responde aqui: fica melhor de manhã ou de tarde?` }
      ] },
      { depois: 1, variantes: [
        { nome: "E-mail", canal: "email", ate: JANEIRO, assunto: "{nome}, uma pergunta sobre as vendas da [empresa]", texto:
`Oi, {nome}.

Uma pergunta rápida: das vendas do último mês, quantas passaram pelas suas mãos?

Se a resposta for "quase todas", é exatamente isso que o Benedito quer resolver com você. Ele vai entrar em 5 empresas a partir de janeiro para montar o time de vendas junto com o dono, até o time vender sem depender dele.

São 20 minutos para ele te mostrar como ficaria na sua. É só responder este e-mail com o melhor horário, ou me chamar no WhatsApp: [número].

Juliana, equipe do Benedito, Jornada do Milhão` },
        { nome: "Instagram", canal: "instagram", texto:
`Oi, {nome}! Aqui é a Juliana, da equipe do Benedito, da Jornada do Milhão. Te mandei uma proposta pelo WhatsApp e acho que se perdeu. Uma pergunta: hoje, das vendas da sua empresa, quantas passam pelas suas mãos?` }
      ] },
      { depois: 1, dica: "Ligue em outro horário: se a primeira foi de manhã, agora no fim da tarde.", variantes: [
        { canal: "ligacao", ate: JANEIRO, texto:
`Oi, {nome}, é a Juliana, da equipe do Benedito. Estou te ligando porque das 5 vagas de janeiro restam [vagas], e ele pediu para eu falar contigo antes de fechar a lista. São 20 minutos para ele te mostrar a proposta. Consegue amanhã de manhã ou à tarde?` }
      ] },
      { depois: 1, variantes: [
        { canal: "whatsapp", texto:
`{nome}, só uma pergunta de sim ou não: faz sentido para você ter um time vendendo sem depender de você em 2027?` }
      ] },
      { depois: null, variantes: [
        { canal: "whatsapp", ate: "2027-01-31", texto:
`{nome}, vou parar de te chamar para não te incomodar. Antes, me ajuda com uma coisa? Qual destas é a sua situação hoje:

1. Não é prioridade agora
2. Já resolvi as vendas de outro jeito
3. Tenho interesse, mas depois de janeiro
4. Não quero mais receber mensagens

É só responder o número.` }
      ] }
    ]
  },
  // Respondeu e quer entender melhor (seção 3).
  qualificacao: { passos: [
    { depois: 1, dica: "Confira a agenda do Benedito antes de oferecer os horários.", variantes: [
      { canal: "whatsapp", texto:
`Claro! O Benedito entra na sua empresa por 12 meses e monta o time de vendas junto com você: ajuda a contratar, treina e acompanha a rotina, até o time vender sem depender de você.

O que muda de empresa para empresa é a meta e o tamanho do time, e isso ele te mostra com os seus números. São 20 minutos. Amanhã às [hora] ou às [hora]?` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`{nome}, para o Benedito chegar com a conta certa, me responde uma coisa? O que mais te atrapalha hoje: vender mais, sobrar dinheiro ou achar gente boa?` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Ficou faltando só escolher o horário. Qual dia desta semana fica melhor para os 20 minutos com o Benedito?` }
    ] }
  ] },
  // Reunião marcada (seção 5). Os dois primeiros seguem a data da reunião.
  reuniao: { passos: [
    { nome: "confirmar", depois: null, variantes: [
      { canal: "whatsapp", texto:
`Fechado, {nome}: {dia}, às {hora}, por vídeo, com o Benedito. Vou te mandar o link por aqui.

Para ele chegar com a conta pronta, me responde três coisas? Quanto a empresa vendeu em cada um dos últimos três meses, quantas pessoas vendem hoje contando com você, e o que mais te atrapalha: vender mais, sobrar dinheiro ou achar gente boa.` }
    ] },
    { nome: "uma hora antes", depois: null, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Daqui a uma hora o Benedito te espera aqui: [link]. Se ainda não me mandou os números, manda agora que eu passo para ele. Tudo certo por aí?` }
    ] },
    { nome: "se faltar", depois: null, dica: "Dez minutos depois do horário, se a pessoa não entrou.", variantes: [
      { canal: "whatsapp", texto:
`{nome}, o Benedito está na sala te esperando. Aconteceu alguma coisa? Se precisar, eu troco: hoje no fim do dia ou amanhã cedo?` }
    ] }
  ] },
  // Etapas fora do roteiro: textos aprovados pelo Felipe em 23/12/2026.
  retomar: { passos: [
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Aqui é a Juliana, da equipe do Benedito. A gente tinha ficado de conversar hoje. Consigo reservar os seus 20 minutos com ele: fica melhor de manhã ou à tarde?` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`{nome}, ainda quer que o Benedito te mostre como ficaria o time de vendas na sua empresa? São 20 minutos por vídeo, de onde você estiver.` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Para eu organizar a agenda do Benedito: deixo um horário para você esta semana ou prefere deixar para outro momento?` }
    ] }
  ] },
  reagendar: { passos: [
    { depois: 2, dica: "Confira a agenda do Benedito antes de oferecer os horários.", variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Aqui é a Juliana, da equipe do Benedito. A conversa com ele acabou não acontecendo, e eu quero remarcar com você. Ele tem [dia] às [hora] ou às [hora]. Qual fica melhor?` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`{nome}, vamos remarcar os 20 minutos com o Benedito? Me diz um horário seu que eu tento encaixar.` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Se a agenda estiver apertada, pode ser no começo da manhã ou no fim do dia. Qual dos dois te ajuda mais?` }
    ] }
  ] },
  // Quem tinha reunião em 24/12 e não foi. Textos aprovados pelo Felipe em
  // 28/12/2026; valem até 31/12 (sequenciaDoCard).
  reagendarNatal: { passos: [
    { depois: 1, dica: "Confira a agenda do Benedito antes de oferecer os horários.", variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Aqui é a Juliana, da equipe do Benedito. A sua conversa com ele ficou marcada para o dia 24, véspera de Natal, e eu sei que essa data complica para todo mundo.

Quero remarcar antes de ele fechar a lista das 5 empresas de janeiro, nesta quinta, dia 31. São os mesmos 20 minutos, por vídeo.

Ele tem [dia] às [hora] ou às [hora]. Qual fica melhor para você?` }
    ] },
    { depois: 1, variantes: [
      { canal: "ligacao", texto:
`Oi, {nome}, é a Juliana, da equipe do Benedito. Estou te ligando para remarcar a conversa do dia 24, que caiu bem na véspera de Natal. São 20 minutos por vídeo, de onde você estiver. Fica melhor [dia] às [hora] ou às [hora]?` }
    ] },
    { depois: 1, dica: "Este texto é para o dia 30: ele diz que a lista fecha amanhã.", variantes: [
      { canal: "whatsapp", texto:
`{nome}, o Benedito fecha a lista de janeiro amanhã e a sua conversa com ele ainda não aconteceu. Consigo te encaixar [dia] às [hora]. Posso reservar?` }
    ] },
    { depois: 4, dica: "Este texto é para o dia 31, de manhã.", variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Hoje é o último dia da lista de janeiro. Você consegue 20 minutos às [hora] ou prefere que eu te chame depois do Ano Novo?` }
    ] }
  ] },
  followup: { passos: [
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Aqui é a Juliana, da equipe do Benedito. Depois da conversa de vocês, ficou alguma dúvida sobre a proposta que eu possa levar para ele?` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`{nome}, o que mais pesou para você ainda não decidir: o valor, o momento ou a forma de trabalhar?` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Quer que eu marque mais 15 minutos com o Benedito para vocês resolverem o que ficou em aberto?` }
    ] }
  ] },
  negociacao: { passos: [
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Aqui é a Juliana, da equipe do Benedito. Conseguiu olhar o que vocês combinaram? Se estiver tudo certo, eu já adianto o contrato.` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`{nome}, falta alguma coisa para a gente seguir com o contrato? Se for algum ponto da proposta, me fala qual que eu levo para o Benedito.` }
    ] },
    { depois: 2, variantes: [
      { canal: "whatsapp", texto:
`Oi, {nome}! Você quer seguir com a gente agora ou prefere deixar para depois? Me responde que eu organizo a agenda do Benedito.` }
    ] }
  ] }
};

// Só pra quem conversou e não decidiu, e só no dia 29 ("fecha em dois dias").
const ULTIMO_AVISO = {
  dia: "2026-12-29", sequencias: ["followup", "negociacao"],
  variante: { nome: "Último aviso, dia 29", canal: "whatsapp", texto:
`{nome}, a lista de janeiro fecha em dois dias e ainda restam [vagas] vagas. Quer que eu segure uma para você até amanhã?` }
};

function normalizar(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
}

const SEQUENCIA_POR_ETAPA = {
  agendamentos: {
    "novo lead": "cadencia", "tentativa de contato": "cadencia", "retomar contato": "retomar",
    "qualificacao": "qualificacao", "reagendar": "reagendar"
  },
  oportunidades: { "reuniao agendada": "reuniao", "follow up": "followup", "negociacao": "negociacao" }
};

/** Etapa que pede contato? Perda, ganho, fechamento e a que passa pra Vendas, não. */
export function etapaPedeContato(etapaCfg) {
  return !!etapaCfg && !etapaCfg.perda && !etapaCfg.ganho && !etapaCfg.fechamento && !etapaCfg.entraFunilVendas;
}

/** "cadencia", "reuniao"...; "outra" quando a etapa é nova e não tem texto. */
export function sequenciaDaEtapa(colecao, etapaCfg) {
  return (SEQUENCIA_POR_ETAPA[colecao] || {})[normalizar(etapaCfg && etapaCfg.nome)] || "outra";
}

/**
 * A sequência deste card hoje: a da etapa, menos para quem está em Reagendar
 * com a reunião de 24/12, que até 31/12 tem textos próprios.
 */
export function sequenciaDoCard(colecao, card, etapaCfg, hoje) {
  const seq = sequenciaDaEtapa(colecao, etapaCfg);
  return seq === "reagendar" && card.data === "2026-12-24" && hoje <= JANEIRO ? "reagendarNatal" : seq;
}

/** Onde a contagem fica em contatosSeq: as duas de Reagendar dividem a mesma. */
export function chaveDaContagem(seq) { return seq === "reagendarNatal" ? "reagendar" : seq; }

// No dia 31, mensagem atrasada usa o texto do último dia: os outros falam em
// "nesta quinta" e "amanhã".
function passoDe(seq, n, hoje) {
  const passos = SEQUENCIAS[seq] ? SEQUENCIAS[seq].passos : [];
  return passos[seq === "reagendarNatal" && hoje === JANEIRO && (n === 1 || n === 3) ? 3 : n - 1];
}

/**
 * Para onde o lead vai ao receber um contato: de Novo Lead para Tentativa de
 * Contato, a etapa seguinte da mesma cadência (a contagem dos 7 continua).
 * null = fica onde está.
 */
export function etapaDepoisDoContato(etapaCfg, etapas) {
  if (!etapaCfg || sequenciaDaEtapa("agendamentos", etapaCfg) !== "cadencia") return null;
  return etapas.filter((e) => e.ordem > etapaCfg.ordem && sequenciaDaEtapa("agendamentos", e) === "cadencia")
    .sort((a, b) => a.ordem - b.ordem)[0] || null;
}

function emMs(t) { return t && t.toMillis ? t.toMillis() : 0; }

// A contagem vale pra uma "volta": a cadência é uma só (Novo Lead e Tentativa
// de Contato dividem os 7), a da reunião recomeça se a data mudar, e as demais
// recomeçam quando o card entra na etapa de novo.
export function referenciaDaSequencia(seq, card) {
  if (seq === "cadencia") return "";
  if (seq === "reuniao") return String(card.data || "") + " " + String(card.hora || "");
  return String(card.etapa || "") + " " + emMs(card.dataEntrouEtapa);
}

export function contatosFeitos(seq, card) {
  const c = card.contatosSeq && card.contatosSeq[chaveDaContagem(seq)];
  return c && c.ref === referenciaDaSequencia(seq, card) ? Number(c.n) || 0 : 0;
}

export function totalDePassos(seq) { return SEQUENCIAS[seq] ? SEQUENCIAS[seq].passos.length : 0; }

export function primeiroNome(nome) {
  const p = String(nome || "").trim().split(/\s+/)[0] || "";
  return p ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : "";
}

const SEMANA = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
function meioDia(iso) { return new Date(iso + "T12:00:00"); }
function isoLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
export function diaPorExtenso(iso) {
  return iso ? `${SEMANA[meioDia(iso).getDay()]}, ${iso.slice(8, 10)}/${iso.slice(5, 7)}` : "";
}

/**
 * Tira o que falta: sem data da reunião, "{dia}" vira "[dia]", que a tela
 * não deixa enviar.
 */
export function preencher(texto, card) {
  const nome = primeiroNome(card.clienteNome);
  let t = String(texto || "");
  t = nome ? t.replace(/\{nome\}/g, nome) : t.replace(/, \{nome\}/g, "").replace(/^\{nome\}, (.)/, (_, l) => l.toUpperCase());
  return t.replace(/\{dia\}/g, diaPorExtenso(card.data) || "[dia]").replace(/\{hora\}/g, card.hora || "[hora]");
}

/** O que ficou por preencher, sem repetir: ["[vagas]"]. */
export function faltaPreencher(texto) {
  return [...new Set(String(texto || "").match(/\[[^\]\n]{1,30}\]/g) || [])];
}

/**
 * Tudo que o card mostra pro contato número n: versões, canal e texto prontos.
 * `jornada: false` (cliente do Fast Start) devolve sem texto: o roteiro é do
 * JM-Scale.
 */
export function montarContato(seq, n, card, { hoje, jornada = true }) {
  const passo = passoDe(seq, n, hoje);
  let variantes = passo && jornada ? passo.variantes : [];
  if (jornada && hoje === ULTIMO_AVISO.dia && ULTIMO_AVISO.sequencias.includes(seq)) variantes = [ULTIMO_AVISO.variante, ...variantes];
  if (!variantes.length) variantes = [{ canal: "whatsapp", texto: "" }];
  return {
    dica: (passo && jornada && passo.dica) || "",
    variantes: variantes.map((v) => {
      const venceu = !!v.ate && hoje > v.ate;
      return {
        nome: v.nome || "", canal: v.canal, venceu,
        assunto: venceu ? "" : preencher(v.assunto, card),
        texto: venceu ? "" : preencher(v.texto, card)
      };
    })
  };
}

export function rotuloDoContato(seq, n) {
  const total = totalDePassos(seq);
  const passo = SEQUENCIAS[seq] && SEQUENCIAS[seq].passos[n - 1];
  if (!passo) return `Contato ${n}`;
  const canais = [...new Set(passo.variantes.map((v) => CANAIS[v.canal].nome))].join(" ou ");
  return `Contato ${n} de ${total}: ${passo.nome || canais}`;
}

// Domingo, Natal (24 e 25) e 1º de janeiro ficam de fora, como no calendário
// do roteiro.
function diaSemContato(iso) {
  return meioDia(iso).getDay() === 0 || ["12-24", "12-25", "01-01"].includes(iso.slice(5));
}
export function somarDias(iso, dias) {
  const d = meioDia(iso);
  d.setDate(d.getDate() + dias);
  let r = isoLocal(d);
  while (diaSemContato(r)) { d.setDate(d.getDate() + 1); r = isoLocal(d); }
  return r;
}

/** Data sugerida depois do contato n; "" quando a sequência acabou. */
export function proximaData(seq, n, hoje) {
  if (seq === "reuniao") return "";
  const passo = passoDe(seq, n, hoje);
  if (!passo) return seq === "cadencia" ? "" : somarDias(hoje, 2);
  if (passo.depois === null) return "";
  // O encerramento cabe no mesmo dia 31/12, à tarde (calendário do roteiro).
  if (seq === "cadencia" && n === 6 && hoje === JANEIRO) return hoje;
  // O terceiro fala "amanhã" do dia 31: antes do dia 30 ele não sai.
  if (seq === "reagendarNatal" && n === 2 && hoje < "2026-12-30") return "2026-12-30";
  return somarDias(hoje, passo.depois);
}

function umaHoraAntes(hora) {
  const m = /^(\d{1,2}):(\d{2})/.exec(hora || "");
  return m ? `${String(Math.max(0, Number(m[1]) - 1)).padStart(2, "0")}:${m[2]}` : "";
}

/**
 * Quando falar com o card: { data, hora } ou null. A data marcada na mão vale
 * primeiro. Na Reunião Agendada, sem data marcada, sai da própria reunião:
 * confirmar hoje e, depois, uma hora antes.
 */
export function quandoFalar(colecao, card, etapaCfg, hoje) {
  if (!etapaPedeContato(etapaCfg) || card.perdida || card.fechada) return null;
  if (card.proximoContatoData) return { data: card.proximoContatoData, hora: card.proximoContatoHora || "" };
  if (sequenciaDaEtapa(colecao, etapaCfg) !== "reuniao" || !card.data || card.data < hoje) return null;
  const feitos = contatosFeitos("reuniao", card);
  if (feitos === 0) return { data: hoje, hora: "" };
  if (feitos === 1) return { data: card.data, hora: umaHoraAntes(card.hora) };
  return null;
}

/**
 * Lugar do card na aba Lembretes/Supervisão de hoje: "pendente", "depois"
 * (marcado para mais tarde), "feito" ou null (não é de hoje). `quando` é o do
 * quandoFalar; `agora`, "HH:MM". Feito é quem recebeu o contato ou ganhou
 * outra data hoje, ou saiu do lote por ter mudado de etapa.
 */
export function situacaoDoLembrete(card, etapaCfg, quando, hoje, agora) {
  const aberto = etapaPedeContato(etapaCfg) && !card.perdida && !card.fechada;
  if (aberto && quando && quando.data <= hoje) return quando.data === hoje && quando.hora > agora ? "depois" : "pendente";
  if (card.lembreteFeito && card.lembreteFeito.dia === hoje) return "feito";
  if (card.loteDia !== hoje) return null;
  return aberto && !quando ? "pendente" : "feito";
}

/** Telefone do cadastro pro wa.me (55 + DDD + número); "" se não der. */
export function telefoneWa(s) {
  let d = String(s == null ? "" : s).replace(/\D/g, "");
  if (d.length === 12 || d.length === 13) d = d.replace(/^55/, "");
  if (d.length === 10 && /^[6-9]/.test(d.charAt(2))) d = d.slice(0, 2) + "9" + d.slice(2);
  return d.length === 10 || d.length === 11 ? "55" + d : "";
}
