/**
 * Jornada do Milhão — Apps Script mínimo, usado SÓ como proxy de APIs
 * externas (Google Agenda e geração de PDF de contrato). NÃO é o banco de
 * dados deste sistema (isso é o Firestore) — mas a integração com a
 * YayForms (item 5 abaixo) É uma exceção: como não há ninguém no navegador
 * esperando pra salvar o lead quando alguém responde um formulário, este
 * script escreve DIRETO no Firestore nesse caso específico (via API REST,
 * sem autenticação — as mesmas regras de formato que valem pro app.js
 * valem aqui). Fora isso, este arquivo só repassa integrações que o
 * navegador sozinho não consegue fazer:
 *
 *   1. "listarCalendarios" — lista os calendários que a conta implantada
 *      enxerga, pra alimentar o seletor em Configurações (pra escolher em
 *      qual Agenda os agendamentos criados no sistema são lançados).
 *   2. "criarEventoAgenda" — cria um evento novo na Agenda quando um
 *      agendamento é criado no sistema, e "remarcarEventoAgenda" leva a
 *      data nova pra lá. O fluxo é sempre Firestore → Agenda. A única
 *      leitura da Agenda é a do item 8.
 *   3. "gerarContratoPDF" — recebe o HTML do contrato já pronto (montado
 *      no app.js — mesmo padrão do SolarGreen-ERP: nada de Google Docs
 *      modelo, o texto inteiro já vem com os dados substituídos), converte
 *      em PDF de verdade e guarda no Google Drive, devolvendo o link. Sem
 *      isso o navegador não tem como gerar um PDF formatado nem guardá-lo
 *      em algum lugar de graça.
 *   4. "enviarParaAssinatura" — manda o PDF do contrato (já gerado no
 *      Drive) pra Autentique via API, que dispara sozinha um e-mail pro
 *      cliente com o link de assinatura digital. Fica aqui (e não no
 *      navegador) só por causa do token da API: ele mora em Script
 *      Properties (AUTENTIQUE_API_TOKEN), nunca no código-fonte, então
 *      nunca aparece no repositório público nem no navegador de quem usa
 *      o sistema.
 *   5. Webhook da YayForms (recebido em "?origem=yayforms", não é uma
 *      "action" chamada pelo app.js) — toda vez que alguém responde
 *      QUALQUER formulário cadastrado na YayForms, ela avisa este script,
 *      que busca a resposta completa na API da YayForms e cria um lead
 *      novo direto no Funil de Agendamento (etapa inicial), com o nome do
 *      formulário guardado no campo "Origem" do cliente.
 *   6. Checkout do Fast Start ("fsRegistrar", "fsContrato", "fsContratoStatus",
 *      "fsPagamento", "fsStatus")
 *      — ver a seção FAST START no fim deste arquivo.
 *   7. Cobrança das parcelas pelo WhatsApp ("cobPreparar", "cobRegistrarPush")
 *      — ver a seção COBRANÇA DAS PARCELAS no fim deste arquivo.
 *   8. Autoagendamento pelo Calendly ("autoagendamentoRotina", gatilho de
 *      15 min) — LÊ as reuniões que o Calendly lança na agenda do Benedito e
 *      leva o lead pra "Agendado". Ver a seção AUTOAGENDAMENTO no fim.
 *
 * ESCOPO — na Agenda, cria evento, muda o horário do que o sistema criou e lê
 * os do Calendly (item 8); no Drive, só cria arquivo. Nenhuma ação aqui apaga
 * evento da Agenda nem arquivo do Drive.
 *
 * COMO USAR:
 * 1. Crie uma planilha Google Sheets em branco, só para servir de "casa"
 *    pro script (o conteúdo dela não importa).
 * 2. Menu Extensões > Apps Script.
 * 3. Apague o conteúdo padrão e cole TODO este arquivo.
 * 4. Menu ⚙️ Configurações do projeto > Script Properties > "Add script
 *    property" e adicione (veja o README, seção "Apps Script", pro passo a
 *    passo completo de cada uma):
 *      AGENDA_CALENDAR_ID     = (opcional; "primary" se não preencher)
 *      AUTENTIQUE_API_TOKEN   = (opcional; token gerado em
 *                                 painel.autentique.com.br/perfil/api —
 *                                 sem isso, só o botão "Enviar para
 *                                 assinatura digital" fica indisponível)
 *      AUTENTIQUE_SANDBOX     = (opcional; "true" pra testar sem gastar
 *                                 crédito/documento real — deixe em
 *                                 branco ou "false" em produção)
 *      YAYFORMS_API_TOKEN     = (opcional; token gerado em
 *                                 yayforms.com/help/how-to-generate-a-yay-
 *                                 forms-api-token — sem isso, o webhook de
 *                                 leads não funciona)
 *      YAYFORMS_WEBHOOK_TOKEN = (opcional; uma senha longa que VOCÊ
 *                                 inventa — é o que impede qualquer pessoa
 *                                 na internet de forjar leads falsos nessa
 *                                 URL pública. Veja o README, seção
 *                                 "YayForms", pro passo a passo completo.)
 * 5. Rode a função "autorizar" uma vez direto no editor (▶) pra autorizar
 *    o acesso à Agenda e ao Drive antes de implantar.
 * 6. Menu Implantar > Nova implantação > tipo "Aplicativo da Web".
 *    - Executar como: Eu (seu e-mail)
 *    - Quem pode acessar: Qualquer pessoa
 *    Copie a URL "/exec" gerada.
 * 7. Cole essa URL na constante APPS_SCRIPT_PROXY_URL, em firebase-init.js.
 * 8. Toda vez que editar este arquivo, é preciso fazer uma NOVA implantação
 *    (ou "Gerenciar implantações > editar > Nova versão") pra que a URL
 *    publicada reflita o código novo — só salvar não é suficiente.
 */

var CONTRATOS_FOLDER_NAME = "Jornada do Milhão - Contratos";

// Rode esta função uma vez no editor (▶) antes de implantar, só pra abrir a
// tela de autorização do Google (Agenda + Drive + acesso a serviço
// externo) de forma previsível. A chamada ao UrlFetchApp aqui é só pra
// forçar o Google a listar o escopo "script.external_request" na tela de
// autorização — sem isso, quem já tinha autorizado antes de o
// enviarParaAssinatura existir (que é quem chama UrlFetchApp de verdade)
// nunca vê essa permissão de novo, e a chamada à Autentique falha com
// "Você não tem permissão para chamar UrlFetchApp.fetch" mesmo depois de
// reimplantado. Rodar esta função de novo (▶) e aceitar a tela de
// permissão resolve — não precisa reautorizar toda vez, só quando um
// escopo novo é adicionado.
function autorizar() {
  CalendarApp.getDefaultCalendar();
  DriveApp.getRootFolder();
  UrlFetchApp.fetch("https://www.google.com", { muteHttpExceptions: true });
}

function doPost(e) {
  // Webhook da YayForms não manda {action: "..."} como o app.js manda —
  // ele tem o formato de payload dela mesma. Por isso é distinguido pela
  // query string da URL (configurada na YayForms), não pelo corpo.
  if (e.parameter && e.parameter.origem === "yayforms") {
    return json_(acaoReceberLeadYayforms_(e));
  }
  if (e.parameter && e.parameter.origem === "tally") {
    return json_(acaoReceberLeadTally_(e));
  }
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  return json_(rotear_(body));
}

function rotear_(body) {
  try {
    switch (body.action) {
      case "listarCalendarios": return acaoListarCalendarios_();
      case "criarEventoAgenda": return acaoCriarEventoAgenda_(body.calendarId, body.clienteNome, body.clienteEmail, body.observacoes, body.inicio, body.duracaoMinutos);
      case "remarcarEventoAgenda": return acaoRemarcarEventoAgenda_(body);
      case "gerarContratoPDF": return acaoGerarContratoPDF_(body.html, body.clienteNome);
      case "criarPastaCliente": return acaoCriarPastaCliente_(body.agendamentoId);
      case "enviarParaAssinatura": return acaoEnviarParaAssinatura_(body.fileId, body.clienteNome, body.clienteEmail, body.nomeDocumento);
      case "statusAssinaturas": return acaoStatusAssinaturas_(body.itens);
      case "fsRegistrar": return acaoFsRegistrar_(body);
      case "fsPagamento": return acaoFsPagamento_(body);
      case "fsStatus": return acaoFsStatus_(body);
      case "fsContrato": return acaoFsContrato_(body);
      case "fsContratoStatus": return acaoFsContratoStatus_(body);
      case "cobPreparar": return acaoCobPreparar_(body);
      case "cobRegistrarPush": return acaoCobRegistrarPush_(body);
      default: return { ok: false, erro: "Ação desconhecida: " + body.action };
    }
  } catch (err) {
    return { ok: false, erro: String(err) };
  }
}

// ══════════════ GOOGLE AGENDA (criar e remarcar evento) ══════════════

// Lista os calendários que a conta que implantou este Code.gs enxerga
// (os dela + os que foram compartilhados com ela) — alimenta o seletor de
// calendário em Configurações, pra escolher em qual Agenda os
// agendamentos criados no sistema são lançados.
function acaoListarCalendarios_() {
  var calendarios = CalendarApp.getAllCalendars().map(function (cal) {
    return { id: cal.getId(), nome: cal.getName() };
  });
  return { ok: true, calendarios: calendarios };
}

// Cria um evento novo na Agenda quando um agendamento é criado no sistema
// (remarcação: acaoRemarcarEventoAgenda_, abaixo) — o fluxo é sempre
// Firestore → Agenda, nunca o contrário. "calendarId" vem do calendário
// escolhido em Configurações (guardado no Firestore); se não vier, cai
// pra Script Property AGENDA_CALENDAR_ID e, por último, pro calendário
// principal. "inicio" é uma string ISO (ex: "2026-08-10T14:00:00").
//
// Título e descrição são fixos por padrão de negócio (não vêm do
// chamador) — o Google Calendar mostra o MESMO título/descrição pra todo
// mundo que vê o evento (organizador e convidados), não existe
// personalização por destinatário. Por isso: o título usa a frase do
// ponto de vista do Benedito (é ele quem organiza / vê na própria Agenda
// primeiro) e a descrição usa a frase do ponto de vista do cliente — as
// duas ficam visíveis pra ambos, só em campos diferentes.
// Se "clienteEmail" vier preenchido, ele é adicionado como convidado e o
// Calendar dispara o convite por e-mail nativo dele (mesmo convite que
// aparece pra qualquer evento com convidado).
var AGENDA_TITULO_ = "Reunião Consultoria Jornada do Milhão com ";
function acaoCriarEventoAgenda_(calendarId, clienteNome, clienteEmail, observacoes, inicio, duracaoMinutos) {
  if (!clienteNome || !inicio) return { ok: false, erro: "Parâmetros clienteNome/inicio são obrigatórios." };
  var calendario = CalendarApp.getCalendarById(calendarId || obterCalendarId_());
  if (!calendario) return { ok: false, erro: "Calendário não encontrado: " + calendarId };

  var dataInicio = new Date(inicio);
  var duracao = duracaoMinutos || 60;
  var dataFim = new Date(dataInicio.getTime() + duracao * 60000);

  var titulo = AGENDA_TITULO_ + clienteNome;
  var descricao = "Reunião Consultoria " + clienteNome + " com Benedito Viegas - Jornada do Milhão";
  if (observacoes) descricao += "\n\n" + observacoes;

  var opcoes = { description: descricao };
  if (clienteEmail) { opcoes.guests = clienteEmail; opcoes.sendInvites = true; }

  var evento = calendario.createEvent(titulo, dataInicio, dataFim, opcoes);
  return { ok: true, googleEventId: evento.getId(), url: evento.getHtmlLink ? evento.getHtmlLink() : "" };
}

// A reunião mudou de data no sistema. Evento que ainda vai acontecer muda de
// horário, sem criar outro. Se o antigo já passou (a pessoa faltou) ou foi
// apagado, cria um novo, que manda convite, e o antigo fica como registro.
// Pode ser chamada de novo com a mesma data: não duplica.
function acaoRemarcarEventoAgenda_(p) {
  if (!p.inicio) return { ok: false, erro: "Falta a data nova." };
  var evento = agendaEventoFuturo_(p.calendarId, p.googleEventId);
  if (!evento) return acaoCriarEventoAgenda_(p.calendarId, p.clienteNome, p.clienteEmail, p.observacoes, p.inicio);
  // O Calendly não fica sabendo de mudança feita na Agenda: continuaria
  // avisando o cliente do horário antigo.
  if (/calendly\.com/i.test(evento.getDescription() || "") && evento.getTitle().indexOf(AGENDA_TITULO_) !== 0) {
    return { ok: false, erro: "esta reunião foi marcada pelo Calendly. Remarque pelo link que está no evento, para o cliente ser avisado" };
  }
  var inicio = new Date(p.inicio);
  var duracao = evento.getEndTime().getTime() - evento.getStartTime().getTime();
  if (evento.getStartTime().getTime() !== inicio.getTime()) evento.setTime(inicio, new Date(inicio.getTime() + duracao));
  return { ok: true, googleEventId: evento.getId(), movido: true };
}

// O evento, se ele existe e ainda não terminou. getEventById também devolve
// evento apagado, por isso a segunda busca, pelo horário.
function agendaEventoFuturo_(calendarId, eventoId) {
  if (!eventoId) return null;
  var cal = CalendarApp.getCalendarById(calendarId || obterCalendarId_());
  if (!cal) return null;
  var ev = cal.getEventById(eventoId);
  if (!ev || ev.getEndTime().getTime() < Date.now()) return null;
  var vivo = cal.getEvents(ev.getStartTime(), ev.getEndTime()).some(function (x) { return x.getId() === ev.getId(); });
  return vivo ? ev : null;
}

function obterCalendarId_() {
  var props = PropertiesService.getScriptProperties();
  return props.getProperty("AGENDA_CALENDAR_ID") || "primary";
}

// ══════════════ GERAÇÃO DE CONTRATO EM PDF ══════════════

// "html" já vem PRONTO do app.js (montarHtmlContrato — mesmo padrão do
// SolarGreen-ERP: o texto inteiro do contrato, com todos os dados já
// substituídos, é montado em JavaScript no navegador, não aqui). Este
// script só converte esse HTML em PDF de verdade e guarda no Drive (pasta
// "Jornada do Milhão - Contratos") — não existe mais Google Docs modelo
// nenhum no meio do caminho, o que elimina de vez qualquer formatação
// escondida (quebra de página, estilo "Título" etc.) que um Google Docs
// editado à mão podia carregar sem ninguém perceber.
function acaoGerarContratoPDF_(html, clienteNome) {
  if (!html) return { ok: false, erro: "Falta o HTML do contrato." };

  var pasta = getContratosFolder_();
  var nomeArquivo = "Contrato - " + (clienteNome || "Cliente") + " - " + Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "GMT-3", "dd-MM-yyyy HH-mm");

  var blobHtml = Utilities.newBlob(html, "text/html", nomeArquivo + ".html");
  var pdfBlob = blobHtml.getAs("application/pdf").setName(nomeArquivo + ".pdf");
  var arquivoPdf = pasta.createFile(pdfBlob);
  arquivoPdf.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  return {
    ok: true,
    url: arquivoPdf.getUrl(),
    fileId: arquivoPdf.getId()
  };
}

function getContratosFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty("CONTRATOS_FOLDER_ID");
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (err) {}
  }
  var pastas = DriveApp.getFoldersByName(CONTRATOS_FOLDER_NAME);
  var pasta = pastas.hasNext() ? pastas.next() : DriveApp.createFolder(CONTRATOS_FOLDER_NAME);
  props.setProperty("CONTRATOS_FOLDER_ID", pasta.getId());
  return pasta;
}

// ══════════════ ASSINATURA ELETRÔNICA (Autentique) ══════════════

var AUTENTIQUE_GRAPHQL_URL_ = "https://api.autentique.com.br/v2/graphql";

// Manda o PDF do contrato (já gerado no Drive por acaoGerarContratoPDF_,
// identificado por "fileId") pra Autentique via GraphQL, criando um
// documento com um único signatário (o cliente). A própria Autentique
// dispara o e-mail com o link de assinatura pro "clienteEmail" — este
// script só aciona a API e devolve o link também, como cópia de backup
// (ex: caso o Benedito precise reenviar manualmente por WhatsApp).
// Sem e-mail, o signatário entra só com o nome: a Autentique não manda
// nada e o link volta pra ser enviado pelo WhatsApp (2026-12-07), como no
// contrato do Fast Start.
function acaoEnviarParaAssinatura_(fileId, clienteNome, clienteEmail, nomeDocumento) {
  if (!fileId) return { ok: false, erro: "Falta o PDF do contrato — gere o PDF antes de enviar pra assinatura." };
  if (!clienteEmail && !clienteNome) return { ok: false, erro: "Falta o nome do cliente pra gerar o link de assinatura." };

  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty("AUTENTIQUE_API_TOKEN");
  if (!token) return { ok: false, erro: "Configure AUTENTIQUE_API_TOKEN em Project Settings > Script Properties." };
  var sandbox = props.getProperty("AUTENTIQUE_SANDBOX") === "true";

  var blob;
  try {
    blob = DriveApp.getFileById(fileId).getBlob();
  } catch (err) {
    return { ok: false, erro: "Não encontrei o PDF do contrato no Drive (fileId inválido)." };
  }

  // Segue o "GraphQL multipart request spec" que a Autentique usa pra
  // receber upload de arquivo: 3 partes no multipart — "operations" (a
  // query+variáveis, com o campo do arquivo como null), "map" (aponta
  // qual parte do multipart preenche qual variável) e a parte com o
  // arquivo em si, com o mesmo nome usado no "map" ("file").
  var query = "mutation CreateDocumentMutation($document: DocumentInput!, $signers: [SignerInput!]!, $file: Upload!) { " +
    "createDocument(document: $document, signers: $signers, file: $file, sandbox: " + (sandbox ? "true" : "false") + ") { " +
    "id name signatures { public_id email link { short_link } } } }";
  var variables = {
    document: { name: nomeDocumento || ("Contrato - " + (clienteNome || "Cliente")) },
    signers: [clienteEmail
      ? { email: clienteEmail, name: clienteNome || "", action: "SIGN" }
      : { name: clienteNome, action: "SIGN" }],
    file: null
  };
  var operations = JSON.stringify({ query: query, variables: variables });
  var map = JSON.stringify({ file: ["variables.file"] });

  var resposta = UrlFetchApp.fetch(AUTENTIQUE_GRAPHQL_URL_, {
    method: "post",
    headers: { Authorization: "Bearer " + token },
    payload: { operations: operations, map: map, file: blob },
    muteHttpExceptions: true
  });

  var json;
  try {
    json = JSON.parse(resposta.getContentText());
  } catch (err) {
    return { ok: false, erro: "Resposta inválida da Autentique: " + resposta.getContentText() };
  }
  if (json.errors && json.errors.length) {
    return { ok: false, erro: "Autentique: " + json.errors.map(function (e) { return e.message; }).join("; ") };
  }
  var documento = json.data && json.data.createDocument;
  if (!documento) return { ok: false, erro: "Autentique não retornou o documento criado." };
  // A lista traz também a conta dona do token, e ela vem primeiro (conferido
  // em 12 contratos reais, 2026-12-18): com e-mail, o cliente é achado pelo
  // e-mail; sem e-mail, é a assinatura sem e-mail (mesmo filtro do Fast Start).
  var assinaturas = documento.signatures || [];
  var emailAlvo = String(clienteEmail || "").trim().toLowerCase();
  var assinatura = (clienteEmail
    ? assinaturas.filter(function (s) { return String(s.email || "").toLowerCase() === emailAlvo; })[0]
    : assinaturas.filter(function (s) { return !s.email && s.link && s.link.short_link; })[0]) || {};
  if (!clienteEmail && !assinatura.link) return { ok: false, erro: "A Autentique não devolveu o link de assinatura." };

  return {
    ok: true,
    autentiqueDocId: documento.id,
    autentiquePublicId: assinatura.public_id || null,
    link: assinatura.link ? assinatura.link.short_link : null,
    sandbox: sandbox
  };
}

// Pergunta à Autentique quando o cliente assinou (pedido de 2026-12-18:
// "quando o cliente assinou o último contrato enviado, seja e-mail seja
// WhatsApp"). Só leitura, não manda nada pra ninguém. Recebe
// [{contratoId, docId, publicId, email}] e devolve, por contrato, a data em
// que o CLIENTE assinou, visualizou ou recusou. A assinatura do cliente é
// achada pelo public_id gravado no envio; nos envios antigos, pelo e-mail
// do cliente, ou, no envio por WhatsApp, pela assinatura sem e-mail (o
// mesmo filtro do envio). A conta dona do token nunca conta como cliente.
// Cada documento tem o próprio try: documento de sandbox some em poucos
// dias e não pode derrubar os outros.
function acaoStatusAssinaturas_(itens) {
  if (!itens || !itens.length) return { ok: true, status: [] };
  if (!PropertiesService.getScriptProperties().getProperty("AUTENTIQUE_API_TOKEN")) {
    return { ok: false, erro: "Configure AUTENTIQUE_API_TOKEN em Project Settings > Script Properties." };
  }
  var dono = "";
  try { dono = String(autentique_("query { me { email } }").me.email || "").toLowerCase(); } catch (e) { /* segue sem excluir o dono */ }
  var query = "query Doc($id: UUID!) { document(id: $id) { signatures { public_id email " +
    "viewed { created_at } signed { created_at } rejected { created_at } } } }";
  var status = itens.slice(0, 60).map(function (item) {
    try {
      var doc = autentique_(query, { id: item.docId }).document;
      if (!doc) return { contratoId: item.contratoId, erro: "Documento não encontrado na Autentique." };
      var assinaturas = (doc.signatures || []).filter(function (s) {
        return !dono || String(s.email || "").toLowerCase() !== dono;
      });
      var email = String(item.email || "").trim().toLowerCase();
      var dele = (item.publicId && assinaturas.filter(function (s) { return s.public_id === item.publicId; })[0])
        || (email && assinaturas.filter(function (s) { return String(s.email || "").toLowerCase() === email; })[0])
        || (!email && assinaturas.filter(function (s) { return !s.email; })[0])
        || (assinaturas.length === 1 ? assinaturas[0] : null);
      if (!dele) return { contratoId: item.contratoId, erro: "Assinatura do cliente não encontrada no documento." };
      return {
        contratoId: item.contratoId,
        assinadoEm: dele.signed ? dele.signed.created_at : null,
        visualizadoEm: dele.viewed ? dele.viewed.created_at : null,
        recusadoEm: dele.rejected ? dele.rejected.created_at : null
      };
    } catch (err) {
      return { contratoId: item.contratoId, erro: String(err.message || err) };
    }
  });
  return { ok: true, status: status };
}

// ══════════════ YAYFORMS → NOVO LEAD NO FUNIL DE AGENDAMENTO ══════════════
//
// Fluxo: em cada formulário da YayForms, Benedito cadastra um webhook
// apontando pra ESTA MESMA URL do Code.gs, com "?origem=yayforms&token=SEU_
// TOKEN" no final. Toda resposta enviada (não parcial) dispara um POST
// aqui — o corpo exato que a YayForms manda varia entre "versões" de
// payload, então em vez de depender do formato exato, este script só usa o
// corpo pra achar o ID da resposta, e busca os dados de verdade na API da
// YayForms (GET /responses/{id}), que tem um formato estável e testado.
//
// Segurança: Apps Script não dá acesso aos headers HTTP de quem chamou
// doPost — só à query string e ao corpo. Por isso a verificação não é por
// header de assinatura (como a YayForms oferece), e sim por um token
// simples na própria URL: sem ele batendo com YAYFORMS_WEBHOOK_TOKEN, a
// requisição é rejeitada. Como a URL deste Code.gs já é pública (está no
// app.js, que é público), esse token é a ÚNICA coisa que impede qualquer
// pessoa na internet de forjar leads falsos direto no funil.

var FIRESTORE_PROJECT_ID_ = "financeirojornadamilhao";
// Mesma chave pública que já vive em firebase-init.js — não é segredo (é
// assim que o Firebase Web funciona), só identifica o projeto.
var FIRESTORE_API_KEY_ = "AIzaSyD2ud5FQsbZeWp8Yh9tIN4W1Nlr60je3dQ";

// Igual ao rotear_(), sempre devolve um JSON {ok:...} mesmo se algo
// explodir no meio (ex: Firestore fora do ar) — nunca deixa o doPost
// devolver um erro cru pro webhook da YayForms.
function acaoReceberLeadYayforms_(e) {
  try {
    var result = acaoReceberLeadYayformsInterno_(e);
    if (!result.ok) console.error("Erro YayForms Webhook:", result.erro);
    return result;
  } catch (err) {
    console.error("Exceção YayForms Webhook:", String(err));
    return { ok: false, erro: String(err) };
  }
}

function acaoReceberLeadYayformsInterno_(e) {
  var props = PropertiesService.getScriptProperties();
  var tokenEsperado = props.getProperty("YAYFORMS_WEBHOOK_TOKEN");
  if (!tokenEsperado || !e.parameter || e.parameter.token !== tokenEsperado) {
    return { ok: false, erro: "Token do webhook ausente ou inválido." };
  }

  var corpoTexto = (e.postData && e.postData.contents) || "{}";
  console.log("Payload recebido da YayForms:", corpoTexto);
  var corpo = {};
  try { corpo = JSON.parse(corpoTexto); } catch (err) {}

  var r = corpo.payload && corpo.payload.response;
  var nomeFormulario = "Formulário YayForms";

  // Se o payload vier do webhook, tentamos buscar o nome do form na raiz (alguns webhooks mandam)
  if (corpo.payload && corpo.payload.form && corpo.payload.form.title) {
    nomeFormulario = corpo.payload.form.title;
  }

  // Idempotência: verificar se o lead já foi criado para esta resposta
  if (r && r.id) {
    var queryUrl = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents:runQuery?key=" + FIRESTORE_API_KEY_;
    var queryPayload = {
      structuredQuery: {
        from: [{ collectionId: "agendamentos" }],
        where: {
          fieldFilter: {
            field: { fieldPath: "yayformsResponseId" },
            op: "EQUAL",
            value: { stringValue: String(r.id) }
          }
        }
      }
    };
    
    var respQuery = UrlFetchApp.fetch(queryUrl, {
      method: "post", contentType: "application/json",
      headers: { Authorization: "Bearer " + obterIdTokenRobo_() },
      payload: JSON.stringify(queryPayload), muteHttpExceptions: true
    });
    var jsonQuery = JSON.parse(respQuery.getContentText());
    // runQuery retorna um array. Se o primeiro item tiver "document", já existe.
    if (jsonQuery && jsonQuery.length > 0 && jsonQuery[0].document) {
      console.log("Lead já existe para a resposta " + r.id + " (idempotência).");
      return { ok: true, jaExistia: true, formulario: nomeFormulario };
    }
  }

  // Se o payload não trouxer a resposta embutida, tentamos buscar via API como fallback
  if (!corpo.payload || !corpo.payload.response) {
    var apiToken = props.getProperty("YAYFORMS_API_TOKEN");
    if (!apiToken) return { ok: false, erro: "Payload sem dados e YAYFORMS_API_TOKEN não configurado." };
    var responseId = extrairResponseIdYayforms_(corpo, corpoTexto);
    if (!responseId) return { ok: false, erro: "Não encontrei o ID da resposta no webhook recebido." };

    var respostaHttp = UrlFetchApp.fetch("https://api.yayforms.com/responses/" + responseId, {
      headers: { Authorization: "Bearer " + apiToken }, muteHttpExceptions: true
    });
    console.log("Resposta YayForms API:", respostaHttp.getContentText());
    var dadosResposta = JSON.parse(respostaHttp.getContentText());
    r = dadosResposta && dadosResposta.data;
    if (!r) return { ok: false, erro: "Não consegui buscar a resposta " + responseId + " na API da YayForms." };
  }

  // Tenta buscar o nome real do formulário na YayForms
  if (r && r.formId) {
    var apiToken = props.getProperty("YAYFORMS_API_TOKEN");
    if (apiToken) {
      try {
        var respostaForm = UrlFetchApp.fetch("https://api.yayforms.com/forms/" + r.formId, {
          headers: { Authorization: "Bearer " + apiToken }, muteHttpExceptions: true
        });
        var dadosForm = JSON.parse(respostaForm.getContentText());
        if (dadosForm && dadosForm.data && dadosForm.data.title) nomeFormulario = dadosForm.data.title;
      } catch (err) {
        console.error("Erro ao buscar título do form:", String(err));
      }
    }
  }

  // Se 'answers' vier como um objeto (mapa de IDs), converte para array —
  // mas guarda o ID de cada campo (a chave do mapa) em "fieldId" antes de
  // achatar, porque é dele que mapearQualificacaoYayforms_ depende pra
  // saber EXATAMENTE qual pergunta é essa (ver comentário lá embaixo).
  var answersArray = [];
  if (r.answers && typeof r.answers === 'object' && !Array.isArray(r.answers)) {
    Object.keys(r.answers).forEach(function(k) {
      var a = r.answers[k];
      a.fieldId = k;
      answersArray.push(a);
    });
  } else if (Array.isArray(r.answers)) {
    answersArray = r.answers;
  }

  var extraido = extrairContatoRespostaYayforms_(answersArray);
  var qualificacao = mapearQualificacaoYayforms_(answersArray, r.formId);

  var etapaInicialId = obterPrimeiraEtapaAgendamento_();
  if (!etapaInicialId) return { ok: false, erro: "Cadastre ao menos uma etapa no Funil de Agendamento (Configurações) antes de ligar essa integração." };

  var observacoes = "Formulário: " + nomeFormulario + " (resposta " + r.id + ")";
  observacoes += r.submittedAt ? "\nStatus: respondido até o fim" : "\nStatus: PARCIAL — começou a responder mas não chegou ao fim";
  if (r.tracking && (r.tracking.utm_source || r.tracking.utm_medium || r.tracking.utm_campaign)) {
    observacoes += "\nUTM: " + [r.tracking.utm_source, r.tracking.utm_medium, r.tracking.utm_campaign].filter(function (x) { return x; }).join(" / ");
  }
  observacoes += "\n\n" + extraido.linhas.join("\n");

  var clienteId = criarDocumentoFirestore_("clientes", {
    nome: extraido.nome || ("Lead sem nome — " + nomeFormulario),
    telefone: extraido.telefone, email: extraido.email, cpfCnpj: "", endereco: "",
    representanteNome: "", representanteCpf: "", origem: nomeFormulario, observacoes: ""
  });

  criarDocumentoFirestore_("agendamentos", {
    clienteId: clienteId, clienteNome: extraido.nome || ("Lead sem nome — " + nomeFormulario),
    telefone: extraido.telefone, email: extraido.email,
    data: "", hora: "", etapa: etapaInicialId,
    convertido: false, enviadoAgenda: false, motivoPerda: "",
    observacoes: observacoes, formCompleto: !!r.submittedAt, yayformsResponseId: r.id,
    instagram: qualificacao.instagram, estabelecimento: qualificacao.estabelecimento,
    timeComercial: qualificacao.timeComercial, faturamento6meses: qualificacao.faturamento6meses,
    ondeTrava: qualificacao.ondeTrava
  });

  return { ok: true, clienteId: clienteId, formulario: nomeFormulario };
}

// ══════════════ MAPA FIXO DE PERGUNTAS POR FORMULÁRIO (1 pergunta = 1 campo) ══════════════
//
// Antes disso o casamento era por PALAVRA-CHAVE no título da pergunta —
// funcionava até duas perguntas do MESMO formulário conterem a mesma
// palavra. Foi exatamente o que aconteceu: "Qual faturamento você TEVE nos
// últimos 6 meses" e "Qual faturamento você QUER atingir nos próximos 6
// meses" continham as duas "faturamento" e "6 meses", então caíam no mesmo
// bloco de código — só não se via o efeito porque as opções de resposta da
// segunda não batiam com nenhuma faixa esperada, por sorte de redação, não
// por proteção de verdade.
//
// Agora é pelo ID do campo na YayForms (a chave de "answers", ex.:
// "6a4bf6f071fc6c335703ec48") — único por pergunta DENTRO de um formulário,
// sem ambiguidade nenhuma: 1 ID = 1 pergunta = 1 campo do CRM. Cada formId
// tem sua própria tabela porque o ID de cada campo é gerado pela YayForms e
// não se repete entre formulários diferentes, mesmo quando a pergunta
// parece igual.
//
// Formulário sem tabela aqui (ou pergunta sem entrada dentro da tabela)
// simplesmente não preenche aquele campo — a resposta continua intacta no
// texto de observações (extrairContatoRespostaYayforms_ grava TODAS as
// respostas lá, nenhuma se perde), e a SDR preenche na ligação, como
// sempre foi pra lead que não veio de formulário nenhum.
//
// Pra adicionar/completar um formulário: abra uma resposta completa na
// tela de Logs da YayForms (ícone de olho), pegue o "formId" e, pra cada
// pergunta que quiser mapear, o ID da chave dentro de "answers" e o texto
// EXATO da opção escolhida (cópia e cola, sem adivinhar acento nem
// pontuação).
var MAPAS_FORMULARIO_QUALIFICACAO_ = {
  // "Jornada do Milhão - ORGANICO"
  "6a4bf6ef71fc6c335703ec43": {
    "6a4bf6ef71fc6c335703ec47": { chave: "instagram", tipo: "texto" },
    "6a4bf6f071fc6c335703ec48": {
      chave: "estabelecimento", tipo: "opcao",
      mapa: {
        "Não, operamos de forma remota / home office": "remoto_online"
        // "Sim, temos loja/escritório físico" (ou texto equivalente) ainda
        // não apareceu numa resposta real — adicione aqui assim que uma
        // resposta escolher essa opção.
      }
    },
    "6a4bf6f071fc6c335703ec49": {
      chave: "timeComercial", tipo: "opcao",
      mapa: {
        "Trabalho sozinho ou tenho 1 vendedor": "0_1"
        // "Até 2 vendedores" / "Até 3 vendedores" / "Equipe comercial" (ou
        // texto equivalente) ainda não apareceram — adicione aqui quando
        // aparecerem.
      }
    },
    "6a4bf6f071fc6c335703ec4a": {
      chave: "faturamento6meses", tipo: "opcao",
      mapa: {
        "Menos de R$ 500.000,00": "menos_500k",
        "Entre R$ 500.000,00 e R$ 800.000,00": "500k_800k",
        "Entre R$ 800.000,00 e R$ 1,2 milhão": "800k_1_2mi",
        "Entre R$ 1,2 milhão e R$ 2 milhões": "1_2mi_2mi",
        "Acima de R$ 2 milhões": "acima_2mi"
      }
    },
    "6a4bf6f071fc6c335703ec4b": {
      chave: "ondeTrava", tipo: "multipla",
      opcoes: [
        "Margem caindo, mesmo vendendo",
        "Não consigo escalar as vendas mesmo tendo equipe",
        "Minha operação não comporta crescer mais",
        "Falta de previsibilidade - mês bom, mês ruim",
        "Gestão de time comercial",
        "Dificuldade em contratar e remunerar time comercial"
      ]
    }
    // 6a4bf6f071fc6c335703ec4c (nome da empresa/cidade), ec4f (meta de
    // faturamento), ec4e (comprometimento) e ec4d (confirmação de vaga) não
    // têm campo correspondente no CRM ainda — de propósito, ver plano.
  }
  // Outro formId aqui quando "parceiros" / "tráfego" / "tráfego (com capa)"
  // precisarem do mesmo tratamento — hoje eles ficam sem qualificação
  // automática (só o texto em observações), igual um lead sem formulário.
};

function mapearQualificacaoYayforms_(answers, formId) {
  var q = { estabelecimento: null, timeComercial: null, faturamento6meses: null, ondeTrava: [], instagram: "" };
  var mapaForm = MAPAS_FORMULARIO_QUALIFICACAO_[formId];
  if (!mapaForm) return q;

  answers.forEach(function (a) {
    var cfg = mapaForm[a.fieldId];
    if (!cfg || a.content === null || a.content === undefined) return;
    var valorTexto = Array.isArray(a.content) ? a.content.join(", ") : String(a.content);
    valorTexto = valorTexto.trim();
    if (!valorTexto) return;

    if (cfg.tipo === "texto") {
      q[cfg.chave] = valorTexto;
    } else if (cfg.tipo === "opcao") {
      // Comparação EXATA de propósito: já sabemos com certeza qual pergunta
      // é essa (foi o ID que decidiu), então não tem por que adivinhar o
      // valor por pedaço de texto — se a opção ainda não está no "mapa",
      // fica de fora (visível nos comentários acima) em vez de arriscar
      // um match errado.
      var codigo = cfg.mapa[valorTexto];
      if (codigo) q[cfg.chave] = codigo;
    } else if (cfg.tipo === "multipla") {
      var selecionados = Array.isArray(a.content) ? a.content : [String(a.content)];
      selecionados.forEach(function (sel) {
        var s = String(sel).trim();
        if (cfg.opcoes.indexOf(s) > -1 && q.ondeTrava.indexOf(s) === -1) q.ondeTrava.push(s);
      });
    }
  });
  return q;
}

// A YayForms manda o ID da resposta em algum lugar do corpo do webhook —
// como o formato exato do payload varia (v1/v2, e pode mudar), tenta
// alguns caminhos comuns e, se nenhum bater, cai pra procurar qualquer
// `"id":"<24 caracteres hexadecimais>"` no texto bruto (é assim que a
// YayForms formata IDs em toda a API — bem confiável na prática).
function extrairResponseIdYayforms_(corpo, corpoTexto) {
  var candidatos = [
    corpo && corpo.response && corpo.response.id,
    corpo && corpo.responseId,
    corpo && corpo.id,
    corpo && corpo.data && corpo.data.id,
    corpo && corpo.data && corpo.data.responseId
  ];
  for (var i = 0; i < candidatos.length; i++) {
    if (candidatos[i] && /^[a-f0-9]{24}$/i.test(candidatos[i])) return candidatos[i];
  }
  var m = corpoTexto.match(/"id"\s*:\s*"([a-f0-9]{24})"/i);
  return m ? m[1] : null;
}

// Tenta descobrir nome/telefone/e-mail nas respostas de um formulário
// (formato livre — cada form tem perguntas diferentes) combinando o texto
// da pergunta ("fieldPlainTitle") com o formato do valor respondido. Nada
// disso é perdido mesmo se a classificação errar: TODAS as respostas
// também viram texto em "linhas", que vai pras observações do lead.
function extrairContatoRespostaYayforms_(answers) {
  var nome = "", telefone = "", email = "";
  var linhas = [];
  answers.forEach(function (a) {
    if (a.content === null || a.content === undefined) return;
    var valorTexto = Array.isArray(a.content) ? a.content.join(", ") : String(a.content);
    if (!valorTexto.trim()) return;
    var tituloBase = a.fieldPlainTitle || a.fieldTitle || "Pergunta";
    // Tira as tags de html de fieldTitle se for o caso
    tituloBase = tituloBase.replace(/<[^>]*>?/gm, '');
    var tituloLower = tituloBase.toLowerCase();
    
    var pareceEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(valorTexto.trim());
    var pareceTelefone = /^[\d+()\s-]{8,20}$/.test(valorTexto.trim());
    if (!nome && !pareceEmail && !pareceTelefone && tituloLower.indexOf("nome") > -1) {
      nome = valorTexto;
    } else if (!email && (pareceEmail || tituloLower.indexOf("email") > -1 || tituloLower.indexOf("e-mail") > -1)) {
      email = valorTexto;
    } else if (!telefone && (pareceTelefone || tituloLower.indexOf("telefone") > -1 || tituloLower.indexOf("whatsapp") > -1 || tituloLower.indexOf("celular") > -1)) {
      telefone = valorTexto;
    }
    linhas.push(tituloBase + ": " + valorTexto);
  });
  return { nome: nome, telefone: telefone, email: email, linhas: linhas };
}

// ══════════════ TALLY → NOVO LEAD NO FUNIL DE AGENDAMENTO ══════════════
//
// Mesmo desenho da YayForms: no formulário do Tally, Integrations →
// Webhooks → Connect, com a URL deste Code.gs + "?origem=tally&token=...".
// O token bate com a Script Property TALLY_WEBHOOK_TOKEN (Apps Script não
// lê o header Tally-Signature, então a senha vai na URL).
//
// Diferente da YayForms, o webhook do Tally já traz a resposta inteira
// (data.fields), então não precisa de chave de API: nenhuma chamada volta
// ao Tally.
//
// Duplicado: o Tally reenvia se não receber 2xx em 10 s (5 tentativas, até
// 1 dia), e o /exec do Apps Script responde com redirecionamento. A
// conta-robô não pode LER agendamentos (regras), então em vez de consultar
// antes, cliente e lead nascem com ID fixo "tally_<responseId>": no reenvio
// o Firestore recusa criar de novo e nada se duplica.
function acaoReceberLeadTally_(e) {
  try {
    var result = acaoReceberLeadTallyInterno_(e);
    if (!result.ok) console.error("Erro Tally Webhook:", result.erro);
    return result;
  } catch (err) {
    console.error("Exceção Tally Webhook:", String(err));
    return { ok: false, erro: String(err) };
  }
}

function acaoReceberLeadTallyInterno_(e) {
  var tokenEsperado = PropertiesService.getScriptProperties().getProperty("TALLY_WEBHOOK_TOKEN");
  if (!tokenEsperado || !e.parameter || e.parameter.token !== tokenEsperado) {
    return { ok: false, erro: "Token do webhook ausente ou inválido." };
  }

  var corpoTexto = (e.postData && e.postData.contents) || "{}";
  console.log("Payload recebido do Tally:", corpoTexto);
  var corpo = {};
  try { corpo = JSON.parse(corpoTexto); } catch (err) {}
  var d = corpo.data;
  if (corpo.eventType !== "FORM_RESPONSE" || !d || !d.responseId || !Array.isArray(d.fields)) {
    return { ok: false, erro: "Webhook do Tally sem data.responseId/fields." };
  }
  var nomeFormulario = d.formName || "Formulário Tally";

  var respostas = respostasTally_(d.fields);
  var contato = extrairContatoRespostaYayforms_(respostas);
  var qualificacao = mapearQualificacaoTally_(respostas);

  var etapaInicialId = obterPrimeiraEtapaAgendamento_();
  if (!etapaInicialId) return { ok: false, erro: "Cadastre ao menos uma etapa no Funil de Agendamento (Configurações) antes de ligar essa integração." };

  var nome = contato.nome || ("Lead sem nome — " + nomeFormulario);
  var observacoes = "Formulário: " + nomeFormulario + " (Tally, resposta " + d.responseId + ")"
    + "\nStatus: respondido até o fim"
    + "\n\n" + contato.linhas.join("\n");
  var docId = "tally_" + d.responseId;

  var cliente = criarDocumentoFirestoreComId_("clientes", docId, {
    nome: nome, telefone: contato.telefone, email: contato.email, cpfCnpj: "", endereco: "",
    representanteNome: "", representanteCpf: "", origem: nomeFormulario, observacoes: ""
  });
  if (!cliente.ok && !cliente.jaExistia) return { ok: false, erro: cliente.erro };

  var lead = criarDocumentoFirestoreComId_("agendamentos", docId, {
    clienteId: docId, clienteNome: nome, telefone: contato.telefone, email: contato.email,
    data: "", hora: "", etapa: etapaInicialId,
    convertido: false, enviadoAgenda: false, motivoPerda: "",
    observacoes: observacoes, formCompleto: false, tallyResponseId: d.responseId,
    instagram: "", estabelecimento: qualificacao.estabelecimento,
    timeComercial: qualificacao.timeComercial, faturamento6meses: null,
    faturamentoMensal: qualificacao.faturamentoMensal, ondeTrava: qualificacao.ondeTrava
  });
  if (lead.jaExistia) {
    console.log("Lead já existe para a resposta Tally " + d.responseId + " (reenvio).");
    return { ok: true, jaExistia: true, formulario: nomeFormulario };
  }
  if (!lead.ok) return { ok: false, erro: lead.erro };
  return { ok: true, clienteId: docId, formulario: nomeFormulario };
}

// Converte data.fields do Tally pro formato que extrairContatoRespostaYayforms_
// já entende ({fieldPlainTitle, content}). Escolha (MULTIPLE_CHOICE,
// DROPDOWN, MULTI_SELECT...) vem como lista de IDs de opção; aqui vira o
// texto da opção. Os campos booleanos de CHECKBOXES (um por opção) saem,
// porque o campo do grupo já traz as opções marcadas.
function respostasTally_(fields) {
  var lista = [];
  fields.forEach(function (f) {
    if (typeof f.value === "boolean") return;
    var valor = f.value;
    if (Array.isArray(valor) && Array.isArray(f.options)) {
      valor = valor.map(function (id) {
        var op = f.options.filter(function (o) { return o.id === id; })[0];
        return op ? op.text : id;
      });
    } else if (valor !== null && valor !== undefined && typeof valor === "object") {
      valor = JSON.stringify(valor);
    }
    lista.push({ fieldPlainTitle: f.label || f.key, content: valor });
  });
  return lista;
}

// Qualificação do "Formulário de Qualificação | Benedito Viegas" (Tally).
// Estabelecimento, time comercial e faturamento por mês: casa pelo texto
// EXATO da opção, que é único no formulário. Opção fora daqui não preenche
// o campo e continua nas observações. "Onde trava" vai por palavra-chave
// (abaixo). O faturamento do Tally é mensal e vai pro campo
// faturamentoMensal; o de 6 meses (faturamento6meses) fica pra YayForms, e
// qualquer um dos dois satisfaz a qualificação no app.
var OPCOES_QUALIFICACAO_TALLY_ = {
  "Possuímos escritório ou ponto comercial físico, próprio ou alugado.": { chave: "estabelecimento", codigo: "ponto_fixo" },
  "Ainda trabalhamos de forma remota ou em home office, sem escritório comercial.": { chave: "estabelecimento", codigo: "remoto_online" },
  "Sempre trabalhei sozinho e não tenho intenção de contratar vendedores.": { chave: "timeComercial", codigo: "0_1" },
  "Tenho de 1 a 2 vendedores, mas ainda enfrento dificuldades de treinamento e resultados.": { chave: "timeComercial", codigo: "ate_2" },
  "Tenho 3 ou mais vendedores ativos e quero melhorar o desempenho da equipe.": { chave: "timeComercial", codigo: "equipe" },
  "Abaixo de R$ 150 mil.": { chave: "faturamentoMensal", codigo: "ate_150k" },
  "De R$ 150 mil a menos de R$ 300 mil.": { chave: "faturamentoMensal", codigo: "150k_300k" },
  "De R$ 300 mil a R$ 700 mil.": { chave: "faturamentoMensal", codigo: "300k_700k" },
  "Acima de R$ 700 mil.": { chave: "faturamentoMensal", codigo: "acima_700k" }
  // "Já tive uma equipe comercial, mas precisei reduzir ou encerrar as
  // contratações." não diz quantos vendedores há hoje: fica pra SDR.
};

// "Onde trava" por palavra-chave, só nas perguntas cujo título fala de
// "problema" ou "desafio" (no Tally são duas: o problema que limita o
// crescimento e o principal desafio comercial). Cada resposta cai na opção
// mais próxima da lista do CRM (OPCOES_ONDE_TRAVA no app.js); a ordem
// importa, a primeira regra que bate vence. Resposta sem palavra-chave não
// marca nada e continua nas observações.
var ONDE_TRAVA_POR_PALAVRA_TALLY_ = [
  { palavras: ["contrat", "trein", "desenvolver vendedor"], opcao: "Dificuldade para contratar, treinar e desenvolver vendedores" },
  { palavras: ["depend"], opcao: "As vendas dependem de mim" },
  { palavras: ["preço", "desconto", "negocia"], opcao: "Perco propostas por preço e desconto" },
  { palavras: ["margem"], opcao: "Margem caindo, mesmo vendendo" },
  { palavras: ["oscila", "previs", "instab", "queda", "oportunidade"], opcao: "Falta de previsibilidade - mês bom, mês ruim" },
  { palavras: ["gestão", "gerir", "desempenho"], opcao: "Gestão de time comercial" },
  { palavras: ["estrutura", "comporta", "capacidade"], opcao: "Minha operação não comporta crescer mais" }
];

function ondeTravaPorAproximacao_(texto) {
  var t = String(texto).toLowerCase();
  for (var i = 0; i < ONDE_TRAVA_POR_PALAVRA_TALLY_.length; i++) {
    var regra = ONDE_TRAVA_POR_PALAVRA_TALLY_[i];
    for (var j = 0; j < regra.palavras.length; j++) {
      if (t.indexOf(regra.palavras[j]) > -1) return regra.opcao;
    }
  }
  return null;
}

function mapearQualificacaoTally_(respostas) {
  var q = { estabelecimento: null, timeComercial: null, faturamentoMensal: null, ondeTrava: [] };
  respostas.forEach(function (r) {
    var valores = Array.isArray(r.content) ? r.content : [r.content];
    var titulo = String(r.fieldPlainTitle || "").toLowerCase();
    valores.forEach(function (v) {
      if (v === null || v === undefined) return;
      var cfg = OPCOES_QUALIFICACAO_TALLY_[String(v).trim()];
      if (cfg && !q[cfg.chave]) q[cfg.chave] = cfg.codigo;
      if (titulo.indexOf("problema") > -1 || titulo.indexOf("desafio") > -1) {
        var opcao = ondeTravaPorAproximacao_(v);
        if (opcao && q.ondeTrava.indexOf(opcao) === -1) q.ondeTrava.push(opcao);
      }
    });
  });
  return q;
}

// ══════════════ FIRESTORE REST (só usado pelo webhook da YayForms) ══════════════
//
// O resto deste sistema fala com o Firestore direto do navegador, via SDK
// — mas não existe "navegador" esperando quando um webhook chega aqui.
// Estas funções chamam a API REST pública do Firestore.
// Agora usando a conta-robô para respeitar as regras de firestore (papel automacao).

function obterIdTokenRobo_() {
  var cache = CacheService.getScriptCache();
  var tokenInfo = cache.get("ROBOT_AUTH_TOKEN");
  if (tokenInfo) return tokenInfo;
  
  var props = PropertiesService.getScriptProperties();
  var email = props.getProperty("FIREBASE_ROBOT_EMAIL");
  var pwd = props.getProperty("FIREBASE_ROBOT_PASSWORD");
  if (!email || !pwd) throw new Error("FIREBASE_ROBOT_EMAIL ou FIREBASE_ROBOT_PASSWORD ausente nas Script Properties.");

  var url = "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + FIRESTORE_API_KEY_;
  var resp = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ email: email, password: pwd, returnSecureToken: true }),
    muteHttpExceptions: true
  });
  
  var json = JSON.parse(resp.getContentText());
  if (json.error) throw new Error("Auth Robo Falhou: " + json.error.message);
  
  cache.put("ROBOT_AUTH_TOKEN", json.idToken, 3000); // cache por 50 min
  return json.idToken;
}

function valorFirestore_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return { doubleValue: v };
  // Faltava isso: sem checar array ANTES do "resto vira string", uma lista
  // como ondeTrava virava "String(['a','b'])" = "a,b" gravado como
  // stringValue — o app.js espera um array de verdade (chama .join nele) e
  // quebrava ao abrir o card. Recursivo pra cobrir array de objeto também,
  // se algum dia precisar.
  if (Array.isArray(v)) return { arrayValue: { values: v.map(valorFirestore_) } };
  return { stringValue: String(v) };
}

function criarDocumentoFirestore_(colecao, dados) {
  var fields = {};
  Object.keys(dados).forEach(function (k) { fields[k] = valorFirestore_(dados[k]); });
  var agora = new Date().toISOString();
  fields.createdAt = { timestampValue: agora };
  fields.updatedAt = { timestampValue: agora };
  if (colecao === "agendamentos") fields.dataEntrouEtapa = { timestampValue: agora };
  var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/" + colecao + "?key=" + FIRESTORE_API_KEY_;
  var resp = UrlFetchApp.fetch(url, {
    method: "post", contentType: "application/json",
    headers: { Authorization: "Bearer " + obterIdTokenRobo_() },
    payload: JSON.stringify({ fields: fields }), muteHttpExceptions: true
  });
  var json = JSON.parse(resp.getContentText());
  if (json.error) throw new Error("Firestore (" + colecao + "): " + json.error.message);
  var partes = json.name.split("/");
  return partes[partes.length - 1];
}

// Igual ao de cima, mas com ID escolhido. Se o documento já existe, o
// Firestore recusa a criação e nada é sobrescrito; ALREADY_EXISTS volta
// como jaExistia (reenvio do webhook).
function criarDocumentoFirestoreComId_(colecao, docId, dados) {
  var fields = {};
  Object.keys(dados).forEach(function (k) { fields[k] = valorFirestore_(dados[k]); });
  var agora = new Date().toISOString();
  fields.createdAt = { timestampValue: agora };
  fields.updatedAt = { timestampValue: agora };
  if (colecao === "agendamentos") fields.dataEntrouEtapa = { timestampValue: agora };
  var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/" + colecao
    + "?documentId=" + encodeURIComponent(docId) + "&key=" + FIRESTORE_API_KEY_;
  var resp = UrlFetchApp.fetch(url, {
    method: "post", contentType: "application/json",
    headers: { Authorization: "Bearer " + obterIdTokenRobo_() },
    payload: JSON.stringify({ fields: fields }), muteHttpExceptions: true
  });
  var json = JSON.parse(resp.getContentText());
  if (!json.error) return { ok: true };
  if (json.error.status === "ALREADY_EXISTS") return { ok: false, jaExistia: true };
  return { ok: false, erro: "Firestore (" + colecao + "): " + json.error.status + " " + json.error.message };
}

// Acha a etapa com menor "ordem" em etapasAgendamentoConfig (normalmente
// "Novo Lead") — é nela que todo lead vindo de formulário nasce, do mesmo
// jeito que um lead criado manualmente no sistema.
function obterPrimeiraEtapaAgendamento_() {
  var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/etapasAgendamentoConfig?key=" + FIRESTORE_API_KEY_ + "&pageSize=100";
  var resp = UrlFetchApp.fetch(url, { 
    headers: { Authorization: "Bearer " + obterIdTokenRobo_() },
    muteHttpExceptions: true 
  });
  var json = JSON.parse(resp.getContentText());
  var docs = json.documents || [];
  var melhor = null;
  docs.forEach(function (d) {
    var campoOrdem = d.fields && d.fields.ordem;
    var ordem = campoOrdem ? Number(campoOrdem.integerValue != null ? campoOrdem.integerValue : campoOrdem.doubleValue) : 999999;
    if (!melhor || ordem < melhor.ordem) {
      var partes = d.name.split("/");
      melhor = { id: partes[partes.length - 1], ordem: ordem };
    }
  });
  return melhor ? melhor.id : null;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ══════════════ LANÇAMENTO DIÁRIO DE ROTINAS (Frente 2) ══════════════

function instalarTriggerRotinas() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "acaoLancarRotinasDiarias_") return;
  }
  ScriptApp.newTrigger("acaoLancarRotinasDiarias_")
    .timeBased()
    .atHour(0)
    .everyDays(1)
    .create();
}

function acaoLancarRotinasDiarias_() {
  try {
    var token = obterIdTokenRobo_();
    var hoje = new Date().toISOString().slice(0, 10);
    var urlRotinas = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/rotinas?key=" + FIRESTORE_API_KEY_ + "&pageSize=300";
    var respRotinas = UrlFetchApp.fetch(urlRotinas, { headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true });
    var jsonRotinas = JSON.parse(respRotinas.getContentText());
    if (jsonRotinas.error) throw new Error("Erro ler rotinas: " + jsonRotinas.error.message);
    
    var rotinas = jsonRotinas.documents || [];
    
    var urlEtapas = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/etapasTarefaConfig?key=" + FIRESTORE_API_KEY_ + "&pageSize=100";
    var respEtapas = UrlFetchApp.fetch(urlEtapas, { headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true });
    var jsonEtapas = JSON.parse(respEtapas.getContentText());
    var docs = jsonEtapas.documents || [];
    var melhor = null;
    docs.forEach(function (d) {
      var campoOrdem = d.fields && d.fields.ordem;
      var ordem = campoOrdem ? Number(campoOrdem.integerValue != null ? campoOrdem.integerValue : campoOrdem.doubleValue) : 999999;
      if (!melhor || ordem < melhor.ordem) {
        var partes = d.name.split("/");
        melhor = { id: partes[partes.length - 1], ordem: ordem };
      }
    });
    var etapaInicialId = melhor ? melhor.id : "a_fazer";

    var diaSemanaHj = new Date().getDay(); 

    rotinas.forEach(function (r) {
      var rotinaId = r.name.split("/").pop();
      var f = r.fields || {};
      var ativa = f.ativa && f.ativa.booleanValue;
      if (!ativa) return;
      
      var diasSemana = [];
      if (f.diasSemana && f.diasSemana.arrayValue && f.diasSemana.arrayValue.values) {
        diasSemana = f.diasSemana.arrayValue.values.map(function(v) { return Number(v.integerValue != null ? v.integerValue : v.doubleValue); });
      }
      if (diasSemana.length > 0 && diasSemana.indexOf(diaSemanaHj) === -1) return;

      var queryUrl = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents:runQuery?key=" + FIRESTORE_API_KEY_;
      var queryPayload = {
        structuredQuery: {
          from: [{ collectionId: "tarefas" }],
          where: {
            compositeFilter: {
              op: "AND",
              filters: [
                { fieldFilter: { field: { fieldPath: "origemRotinaId" }, op: "EQUAL", value: { stringValue: rotinaId } } },
                { fieldFilter: { field: { fieldPath: "dataReferencia" }, op: "EQUAL", value: { stringValue: hoje } } }
              ]
            }
          }
        }
      };
      
      var respQuery = UrlFetchApp.fetch(queryUrl, {
        method: "post", contentType: "application/json",
        headers: { Authorization: "Bearer " + token },
        payload: JSON.stringify(queryPayload), muteHttpExceptions: true
      });
      var jsonQuery = JSON.parse(respQuery.getContentText());
      if (jsonQuery && jsonQuery.length > 0 && jsonQuery[0].document) {
        console.log("Tarefa já existe para rotina " + rotinaId + " na data " + hoje);
        return;
      }
      
      var subtarefasList = [];
      if (f.checklistTemplate && f.checklistTemplate.arrayValue && f.checklistTemplate.arrayValue.values) {
        subtarefasList = f.checklistTemplate.arrayValue.values.map(function(v) { 
          return { mapValue: { fields: { titulo: { stringValue: v.stringValue }, feito: { booleanValue: false } } } }; 
        });
      }

      var fields = {
        titulo: f.titulo ? f.titulo : { stringValue: "" },
        descricao: { stringValue: "Lançamento automático de rotina" },
        responsavelUid: f.responsavelUid ? f.responsavelUid : { stringValue: "" },
        etapa: { stringValue: etapaInicialId },
        origemRotinaId: { stringValue: rotinaId },
        dataReferencia: { stringValue: hoje },
        prazo: { stringValue: "" }
      };
      if (subtarefasList.length > 0) {
        fields.subtarefas = { arrayValue: { values: subtarefasList } };
      } else {
        fields.subtarefas = { arrayValue: { values: [] } };
      }
      
      var agora = new Date().toISOString();
      fields.createdAt = { timestampValue: agora };
      fields.updatedAt = { timestampValue: agora };
      fields.dataEntrouEtapa = { timestampValue: agora };
      
      var urlCreate = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/tarefas?key=" + FIRESTORE_API_KEY_;
      UrlFetchApp.fetch(urlCreate, {
        method: "post", contentType: "application/json",
        headers: { Authorization: "Bearer " + token },
        payload: JSON.stringify({ fields: fields }), muteHttpExceptions: true
      });
    });

  } catch (err) {
    console.error("Erro na acaoLancarRotinasDiarias_:", String(err));
  }
}

// ══════════════ FAST START: CHECKOUT (inscrição + Link de Pagamento PicPay) ══════════════
//
// A página pública fast-start/ (GitHub Pages) não grava no Firestore: ela
// manda os dados pra cá (crença 12), e este script grava pela conta-robô.
//
//   fsRegistrar        etapa 2 concluída: cria o cliente (produto Fast
//                      Start) e o card no Funil de Agendamento (quem parar
//                      aqui já é lead pra SDR) e a inscrição em
//                      inscricoesFastStart, que guarda o estado do checkout.
//   fsPagamento        etapa 4: cria (uma vez só) o Link de Pagamento da
//                      PicPay com cartão até 12x e Pix, e devolve o link e o
//                      código Pix (brcode).
//   fsStatus           a página pergunta se já pagou; aqui se consulta a
//                      própria PicPay (nunca se confia no navegador). Pago
//                      vira status "pago" na inscrição + uma tarefa pra
//                      equipe gerar o contrato e lançar o recebimento.
//   verificarPendentesFastStart (gatilho a cada 15 min): mesma consulta pra
//                      quem pagou e fechou a aba antes de voltar.
//
// Script Properties: PICPAY_AMBIENTE ("sandbox" ou "producao"),
// PICPAY_CLIENT_ID e PICPAY_CLIENT_SECRET (produção) e
// PICPAY_SANDBOX_CLIENT_ID e PICPAY_SANDBOX_CLIENT_SECRET (teste).
// As chamadas da API em produção podem usar PICPAY_PROXY_URL (raiz do Worker)
// e PICPAY_PROXY_SECRET (mesmo segredo BRIDGE_KEY configurado no Worker).
// Essas duas propriedades nunca entram na página pública nem no Git.
// As credenciais saem do Painel PicPay Empresas > Integrações (o secret aparece
// uma vez só). Em sandbox, cliente e card nascem com "(TESTE)" no nome.
// O link de teste da página (?modo=teste) manda teste:true e força sandbox
// na PicPay e na Autentique só pra aquela inscrição, mesmo com produção
// ligada: dá pra testar sempre sem gastar.
//
// Webhook da PicPay não é usado: Apps Script não lê o header authorization
// que ela manda, e a URL de notificação não aceita query string. A consulta
// ativa (fsStatus + gatilho) cobre o mesmo caso.

var FS_VALOR_CENTAVOS_ = 499700;
var FS_PARCELAS_MAX_ = 12;
var FS_PAGINA_ = "https://pampfelp.github.io/Jornada-milhao/fast-start/";
var FS_COLECAO_ = "inscricoesFastStart";
var FS_CAMPOS_ = ["cnpj", "razaoSocial", "cep", "numero", "endereco", "cidade", "representanteNome", "representanteCpf", "email", "whatsapp"];

// Produção usa PICPAY_CLIENT_ID/SECRET (card "Link de Pagamento - API" do
// painel); sandbox usa PICPAY_SANDBOX_CLIENT_ID/SECRET (card "Credenciais de
// teste"). Uma não funciona no ambiente da outra: dá 401 invalid_client.
// PICPAY_AMBIENTE é o padrão do link normal. O link de teste
// (?modo=teste) pede "sandbox" e cada inscrição guarda o ambiente em que
// nasceu (insc.ambiente), então produção e teste convivem ao mesmo tempo.
function picpayConfig_(ambiente) {
  var p = PropertiesService.getScriptProperties();
  var limpo = function (k) { return String(p.getProperty(k) || "").trim(); };
  var amb = String(ambiente || limpo("PICPAY_AMBIENTE") || "sandbox").toLowerCase();
  var producao = amb === "producao" || amb === "produção" || amb === "production";
  return {
    clientId: producao ? limpo("PICPAY_CLIENT_ID") : limpo("PICPAY_SANDBOX_CLIENT_ID"),
    clientSecret: producao ? limpo("PICPAY_CLIENT_SECRET") : limpo("PICPAY_SANDBOX_CLIENT_SECRET"),
    urlToken: producao ? "https://ecommerce-api.svc.picpay.com/oauth2/token" : "https://api.ms.qa.limbo.work/oauth2/token",
    urlApi: producao ? "https://ecommerce-api.svc.picpay.com/v1" : "https://api.ms.qa.limbo.work/sandbox/v1",
    ambiente: producao ? "producao" : "sandbox"
  };
}

// O Apps Script substitui este User-Agent (confirmado em 28/10). Na produção,
// a ponte opcional faz as chamadas da API fora do UrlFetchApp; o token e o
// sandbox continuam diretos. A identificação é aplicada pela ponte.
var PICPAY_USER_AGENT_ = "Mozilla/5.0 (compatible; JornadaCheckout/1.0; +https://pampfelp.github.io/Jornada-milhao/fast-start/)";

// Token da PicPay vale 5 minutos; guardado por 4 pra não pedir a cada chamada.
function picpayToken_(ambiente) {
  var cfg = picpayConfig_(ambiente);
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error(cfg.ambiente === "producao"
      ? "PICPAY_CLIENT_ID ou PICPAY_CLIENT_SECRET ausente nas Script Properties."
      : "PICPAY_SANDBOX_CLIENT_ID ou PICPAY_SANDBOX_CLIENT_SECRET ausente nas Script Properties.");
  }
  var cache = CacheService.getScriptCache();
  var chave = "PICPAY_TOKEN_" + cfg.ambiente;
  var guardado = cache.get(chave);
  if (guardado) return guardado;
  var resp = UrlFetchApp.fetch(cfg.urlToken, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    headers: { "User-Agent": PICPAY_USER_AGENT_ },
    payload: JSON.stringify({ grant_type: "client_credentials", client_id: cfg.clientId, client_secret: cfg.clientSecret })
  });
  var json = {};
  try { json = JSON.parse(resp.getContentText()); } catch (err) {}
  if (resp.getResponseCode() !== 200 || !json.access_token) {
    throw new Error("PicPay recusou as credenciais (" + resp.getResponseCode() + ", ambiente " + cfg.ambiente +
                    (json.error_description ? ": " + json.error_description : "") + ").");
  }
  cache.put(chave, json.access_token, 240);
  return json.access_token;
}

function picpay_(metodo, caminho, corpo, ambiente) {
  var cfg = picpayConfig_(ambiente);
  var opcoes = { method: metodo, muteHttpExceptions: true, headers: { Authorization: "Bearer " + picpayToken_(cfg.ambiente), Accept: "application/json", "User-Agent": PICPAY_USER_AGENT_ } };
  if (corpo) { opcoes.contentType = "application/json"; opcoes.payload = JSON.stringify(corpo); }
  var destino = cfg.urlApi + caminho;
  if (cfg.ambiente === "producao") {
    var props = PropertiesService.getScriptProperties();
    var ponte = String(props.getProperty("PICPAY_PROXY_URL") || "").trim().replace(/\/+$/, "");
    var segredo = String(props.getProperty("PICPAY_PROXY_SECRET") || "").trim();
    if (ponte || segredo) {
      if (!/^https:\/\/[^/?#]+$/.test(ponte) || !segredo) throw new Error("Configuração da integração PicPay incompleta. Fale com a equipe.");
      destino = ponte + caminho;
      opcoes.headers["X-Bridge-Key"] = segredo;
      opcoes.followRedirects = false;
    }
  }
  var resp = UrlFetchApp.fetch(destino, opcoes);
  var json = {};
  try { json = JSON.parse(resp.getContentText() || "{}"); } catch (err) {}
  if (resp.getResponseCode() >= 400) {
    console.error("PicPay " + metodo + " " + caminho + " -> " + resp.getResponseCode() + ": " + resp.getContentText().slice(0, 300));
  }
  return { status: resp.getResponseCode(), json: json };
}

// ── validação (a mesma da página; aqui é a que vale) ──

function fsDigitos_(v) { return String(v || "").replace(/\D/g, ""); }

function fsCpfValido_(v) {
  var d = fsDigitos_(v);
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  for (var t = 9; t <= 10; t++) {
    var s = 0;
    for (var i = 0; i < t; i++) s += Number(d[i]) * (t + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(d[t])) return false;
  }
  return true;
}

function fsCnpjValido_(v) {
  var d = fsDigitos_(v);
  if (d.length !== 14 || /^(\d)\1+$/.test(d)) return false;
  function calc(n) {
    var pesos = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    var s = 0;
    for (var i = 0; i < pesos.length; i++) s += Number(d[i]) * pesos[i];
    var r = s % 11;
    return r < 2 ? 0 : 11 - r;
  }
  return calc(12) === Number(d[12]) && calc(13) === Number(d[13]);
}

function fsLimparDados_(dados) {
  var limpo = {};
  FS_CAMPOS_.forEach(function (c) { limpo[c] = String((dados && dados[c]) || "").trim().slice(0, 200); });
  var problemas = [];
  if (!fsCnpjValido_(limpo.cnpj)) problemas.push("CNPJ");
  if (limpo.razaoSocial.length < 3) problemas.push("razão social");
  if (fsDigitos_(limpo.cep).length !== 8) problemas.push("CEP");
  if (!limpo.endereco || !limpo.numero || !limpo.cidade) problemas.push("endereço");
  if (limpo.representanteNome.split(/\s+/).length < 2) problemas.push("nome completo");
  if (!fsCpfValido_(limpo.representanteCpf)) problemas.push("CPF");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(limpo.email)) problemas.push("e-mail");
  var tel = fsDigitos_(limpo.whatsapp).length;
  if (tel !== 10 && tel !== 11) problemas.push("WhatsApp");
  return { dados: limpo, problemas: problemas };
}

// ── Firestore: ler e atualizar um documento (a criação já existe acima) ──

function lerDocumentoFirestore_(colecao, id) {
  var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/" + colecao + "/" + encodeURIComponent(id) + "?key=" + FIRESTORE_API_KEY_;
  var resp = UrlFetchApp.fetch(url, { headers: { Authorization: "Bearer " + obterIdTokenRobo_() }, muteHttpExceptions: true });
  if (resp.getResponseCode() === 404) return null;
  var json = JSON.parse(resp.getContentText());
  if (json.error) throw new Error("Firestore (" + colecao + "): " + json.error.message);
  var saida = {};
  Object.keys(json.fields || {}).forEach(function (k) {
    var f = json.fields[k];
    saida[k] = f.stringValue != null ? f.stringValue : f.booleanValue != null ? f.booleanValue
             : f.doubleValue != null ? f.doubleValue : f.integerValue != null ? Number(f.integerValue)
             : f.timestampValue != null ? f.timestampValue : null;
  });
  return saida;
}

function atualizarDocumentoFirestore_(colecao, id, dados) {
  var fields = {};
  var mascara = [];
  Object.keys(dados).forEach(function (k) { fields[k] = valorFirestore_(dados[k]); mascara.push("updateMask.fieldPaths=" + encodeURIComponent(k)); });
  fields.updatedAt = { timestampValue: new Date().toISOString() };
  mascara.push("updateMask.fieldPaths=updatedAt");
  var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/" + colecao + "/" + encodeURIComponent(id) + "?key=" + FIRESTORE_API_KEY_ + "&" + mascara.join("&");
  var resp = UrlFetchApp.fetch(url, {
    method: "patch", contentType: "application/json",
    headers: { Authorization: "Bearer " + obterIdTokenRobo_() },
    payload: JSON.stringify({ fields: fields }), muteHttpExceptions: true
  });
  var json = JSON.parse(resp.getContentText());
  if (json.error) throw new Error("Firestore (" + colecao + "): " + json.error.message);
}

function fsPrimeiraEtapa_(colecaoConfig, padrao) {
  var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents/" + colecaoConfig + "?key=" + FIRESTORE_API_KEY_ + "&pageSize=100";
  var resp = UrlFetchApp.fetch(url, { headers: { Authorization: "Bearer " + obterIdTokenRobo_() }, muteHttpExceptions: true });
  var docs = (JSON.parse(resp.getContentText()).documents) || [];
  var melhor = null;
  docs.forEach(function (d) {
    var o = d.fields && d.fields.ordem;
    var ordem = o ? Number(o.integerValue != null ? o.integerValue : o.doubleValue) : 999999;
    if (!melhor || ordem < melhor.ordem) melhor = { id: d.name.split("/").pop(), ordem: ordem };
  });
  return melhor ? melhor.id : padrao;
}

// A inscrição só é mexida por quem tem a chave que ela recebeu ao nascer
// (fica na sessão do navegador de quem preencheu).
function fsCarregar_(body) {
  if (!body.inscricaoId || !body.chave) return null;
  var insc = lerDocumentoFirestore_(FS_COLECAO_, String(body.inscricaoId));
  if (!insc || insc.chave !== String(body.chave)) return null;
  return insc;
}

// ── ações chamadas pela página ──

function acaoFsRegistrar_(body) {
  if (body.site) return { ok: true, inscricaoId: "", chave: "" }; // honeypot: robô preencheu o campo escondido
  var v = fsLimparDados_(body.dados);
  if (v.problemas.length) return { ok: false, erro: "Confira: " + v.problemas.join(", ") + "." };
  var d = v.dados;
  var teste = body.teste === true || picpayConfig_().ambiente !== "producao";
  var sufixo = teste ? " (TESTE)" : "";

  var existente = fsCarregar_(body);
  if (existente) {
    // Voltou e corrigiu algum dado: a inscrição guarda a versão nova. O
    // cliente já criado continua como nasceu (o robô só cria, não edita).
    var patch = {};
    FS_CAMPOS_.forEach(function (c) { patch[c] = d[c]; });
    atualizarDocumentoFirestore_(FS_COLECAO_, body.inscricaoId, patch);
    return { ok: true, inscricaoId: body.inscricaoId, chave: body.chave };
  }

  var enderecoCompleto = d.endereco + ", " + d.numero + " - " + d.cidade + " - CEP " + d.cep;
  var nome = d.razaoSocial + sufixo;
  var clienteId = criarDocumentoFirestore_("clientes", {
    nome: nome, telefone: d.whatsapp, email: d.email, cpfCnpj: d.cnpj, endereco: enderecoCompleto,
    representanteNome: d.representanteNome, representanteCpf: d.representanteCpf,
    origem: "Checkout Fast Start" + sufixo, produto: "fast_start", observacoes: ""
  });
  var hoje = Utilities.formatDate(new Date(), "America/Belem", "dd/MM/yyyy HH:mm");
  var agendamentoId = criarDocumentoFirestore_("agendamentos", {
    clienteId: clienteId, clienteNome: nome, telefone: d.whatsapp, email: d.email,
    data: "", hora: "", etapa: fsPrimeiraEtapa_("etapasAgendamentoConfig", ""),
    convertido: false, enviadoAgenda: false, motivoPerda: "", formCompleto: false,
    observacoes: "Checkout Fast Start: preencheu empresa e responsável em " + hoje + ".\n" +
                 "Representante: " + d.representanteNome + " (" + d.email + ").\n" +
                 "Se não pagar, é lead pra recuperar. Pagamento confirmado vira tarefa pra equipe."
  });
  var chave = Utilities.getUuid();
  var doc = { status: "dados", chave: chave, clienteId: clienteId, agendamentoId: agendamentoId, ambiente: teste ? "sandbox" : "producao" };
  FS_CAMPOS_.forEach(function (c) { doc[c] = d[c]; });
  var inscricaoId = criarDocumentoFirestore_(FS_COLECAO_, doc);
  return { ok: true, inscricaoId: inscricaoId, chave: chave };
}

function acaoFsPagamento_(body) {
  var insc = fsCarregar_(body);
  if (!insc) return { ok: false, erro: "Inscrição não encontrada. Recarregue a página." };
  if (insc.status === "pago") return { ok: true, pago: true };
  if (!insc.contratoAssinadoEm) return { ok: false, erro: "Assine o contrato antes do pagamento." };
  var hoje = Utilities.formatDate(new Date(), "America/Belem", "yyyy-MM-dd");
  if (insc.link && insc.brcode && insc.linkExpiraEm && insc.linkExpiraEm > hoje) {
    return { ok: true, link: insc.link, brcode: insc.brcode };
  }
  var expiraTexto = Utilities.formatDate(new Date(Date.now() + 3 * 24 * 3600 * 1000), "America/Belem", "yyyy-MM-dd");
  var r = picpay_("post", "/paymentlink/create", {
    charge: {
      name: "Fast Start",
      description: ("Inscrição Fast Start - " + insc.razaoSocial).slice(0, 120),
      order_number: String(body.inscricaoId).slice(0, 15),
      redirect_url: FS_PAGINA_ + "?retorno=" + encodeURIComponent(body.inscricaoId) + (insc.ambiente === "sandbox" ? "&modo=teste" : ""),
      payment: { methods: ["CREDIT_CARD", "BRCODE"], brcode_arrangements: ["PIX"] },
      amounts: { product: FS_VALOR_CENTAVOS_ }
    },
    options: { allow_create_pix_key: true, card_max_installment_number: FS_PARCELAS_MAX_, expired_at: expiraTexto }
  }, insc.ambiente);
  if (r.status !== 201 && r.status !== 200) {
    var msg = r.json && r.json.error && r.json.error.message;
    return { ok: false, erro: "A PicPay não criou o pagamento" + (msg ? ": " + msg : " (" + r.status + ")") + "." };
  }
  var link = r.json.link || "";
  atualizarDocumentoFirestore_(FS_COLECAO_, body.inscricaoId, {
    status: "aguardando_pagamento", link: link, linkId: link.split("/").pop(), brcode: r.json.brcode || "", linkExpiraEm: expiraTexto
  });
  return { ok: true, link: link, brcode: r.json.brcode || "" };
}

function acaoFsStatus_(body) {
  var insc = fsCarregar_(body);
  if (!insc) return { ok: false, erro: "Inscrição não encontrada." };
  return { ok: true, pago: fsConferirPagamento_(body.inscricaoId, insc) };
}

// Pergunta à PicPay se o link desta inscrição tem transação paga. Se tiver
// e ainda não estava marcado, marca como pago e cria a tarefa pra equipe.
// O lock impede que duas consultas ao mesmo tempo criem duas tarefas.
function fsConferirPagamento_(inscricaoId, insc) {
  if (insc.status === "pago") return true;
  if (!insc.linkId) return false;
  var r = picpay_("get", "/paymentlink/" + encodeURIComponent(insc.linkId) + "/transactions", null, insc.ambiente);
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.transactions)) {
    throw new Error("Não foi possível consultar a confirmação do pagamento agora. A equipe pode conferir seu pagamento.");
  }
  var pagas = ((r.json && r.json.transactions) || []).filter(function (t) { return t.status === "PAYED"; });
  if (!pagas.length) return false;

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var atual = lerDocumentoFirestore_(FS_COLECAO_, inscricaoId);
    if (atual.status === "pago") return true;
    var tx = pagas[0];
    var valor = Number(tx.amount || 0);
    var quando = Utilities.formatDate(new Date(), "America/Belem", "dd/MM/yyyy HH:mm");
    atualizarDocumentoFirestore_(FS_COLECAO_, inscricaoId, {
      status: "pago", pagoEm: new Date().toISOString(), transacaoId: tx.id || "", valorPagoCentavos: valor
    });
    criarDocumentoFirestore_("tarefas", {
      titulo: "Fast Start pago: " + atual.razaoSocial + (atual.ambiente === "sandbox" ? " (TESTE)" : ""),
      descricao: "Pagamento confirmado pela PicPay em " + quando + " (R$ " + (valor / 100).toFixed(2).replace(".", ",") + ").\n" +
                 "Empresa: " + atual.razaoSocial + " - CNPJ " + atual.cnpj + "\n" +
                 "Representante: " + atual.representanteNome + " - " + atual.email + " - " + atual.whatsapp + "\n" +
                 "Fazer: gerar o contrato do Fast Start no sistema, lançar o recebimento e mandar a data de início no WhatsApp.\n" +
                 "Inscrição " + inscricaoId + ", link PicPay " + atual.linkId + ".",
      responsavelUid: "", etapa: fsPrimeiraEtapa_("etapasTarefaConfig", "a_fazer"),
      dataReferencia: Utilities.formatDate(new Date(), "America/Belem", "yyyy-MM-dd"), prazo: "", subtarefas: []
    });
    return true;
  } finally {
    lock.releaseLock();
  }
}

// Rode uma vez no editor (▶) pra ligar a conferência a cada 15 minutos.
function instalarTriggerFastStart() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "verificarPendentesFastStart") return;
  }
  ScriptApp.newTrigger("verificarPendentesFastStart").timeBased().everyMinutes(15).create();
}

function verificarPendentesFastStart() {
  try {
    var url = "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents:runQuery?key=" + FIRESTORE_API_KEY_;
    var resp = UrlFetchApp.fetch(url, {
      method: "post", contentType: "application/json", muteHttpExceptions: true,
      headers: { Authorization: "Bearer " + obterIdTokenRobo_() },
      payload: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: FS_COLECAO_ }],
        where: { fieldFilter: { field: { fieldPath: "status" }, op: "EQUAL", value: { stringValue: "aguardando_pagamento" } } },
        limit: 50
      } })
    });
    (JSON.parse(resp.getContentText()) || []).forEach(function (linha) {
      if (!linha.document) return;
      var id = linha.document.name.split("/").pop();
      var insc = lerDocumentoFirestore_(FS_COLECAO_, id);
      if (insc) fsConferirPagamento_(id, insc);
    });
  } catch (err) {
    console.error("verificarPendentesFastStart:", String(err));
  }
}

// Rode no editor (▶) pra testar a PicPay do ambiente ligado: mostra o
// transporte usado (direto/ponte), cria um link de R$ 1,00
// e desativa na hora. "status 201" = tudo certo.
function testarPicPay() {
  var cfg = picpayConfig_();
  var usaPonte = cfg.ambiente === "producao" && !!PropertiesService.getScriptProperties().getProperty("PICPAY_PROXY_URL");
  console.log("Transporte da API: " + (usaPonte ? "ponte" : "direto"));
  var r = picpay_("post", "/paymentlink/create", {
    charge: { name: "Teste de integração", description: "Teste", order_number: "teste" + Date.now().toString().slice(-8),
              redirect_url: FS_PAGINA_, payment: { methods: ["CREDIT_CARD", "BRCODE"], brcode_arrangements: ["PIX"] },
              amounts: { product: 100 } },
    options: { allow_create_pix_key: true, card_max_installment_number: 1,
               expired_at: Utilities.formatDate(new Date(Date.now() + 24 * 3600 * 1000), "America/Belem", "yyyy-MM-dd") }
  });
  console.log("Ambiente: " + cfg.ambiente + " | status " + r.status + " | link: " + (r.json.link || JSON.stringify(r.json)));
  if (r.json.link) {
    var d = picpay_("post", "/paymentlink/" + r.json.link.split("/").pop() + "/inactive", {});
    console.log("Link de teste desativado: status " + d.status);
  }
}

// ── Fast Start: contrato e assinatura na Autentique (etapa 3) ──
//
// O contrato é montado AQUI, a partir dos dados validados da inscrição,
// nunca na página: se a página mandasse o HTML, dava pra alterar cláusula
// no navegador e a assinatura do contratado seria aplicada sozinha nesse
// texto. Por isso o modelo existe em duas cópias (esta e a do app.js,
// montarHtmlContratoFastStart); mudou o texto lá, muda aqui na mesma sessão.
//
//   fsContrato        gera o PDF, cria o documento na Autentique com dois
//                     signatários (a conta dona do AUTENTIQUE_API_TOKEN, que
//                     assina na hora pelo signDocument, e o representante,
//                     que recebe link próprio) e devolve o link dele.
//   fsContratoStatus  pergunta à Autentique se o representante já assinou.
//
// Assinatura de teste: inscrição de teste (link ?modo=teste, ou
// PICPAY_AMBIENTE diferente de "producao") cria o documento em sandbox na
// Autentique (não gasta crédito, some em alguns dias).

var FS_LOGO_URL_ = "https://pampfelp.github.io/Jornada-milhao/fast-start-logo.png";
// Cláusula 3 e quadro "Investimento" com o texto aprovado por ele em
// 2026-10-20 (página de termos): a forma é escolhida depois, no pagamento.
var FS_PAGAMENTO_CONTRATO_ = {
  destaque: "À vista no Pix ou em até 12x sem juros no cartão",
  detalhe: "Na inscrição, pela página de pagamento processada pela PicPay.",
  clausula: "à vista via PIX ou em até 12 (doze) parcelas sem juros no cartão de crédito, conforme a opção escolhida na página de inscrição, no ato da contratação."
};

function fsEsc_(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fsDataExtenso_() {
  var meses = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  var d = new Date();
  var dia = Number(Utilities.formatDate(d, "America/Belem", "d"));
  var mes = Number(Utilities.formatDate(d, "America/Belem", "M"));
  return dia + " de " + meses[mes - 1] + " de " + Utilities.formatDate(d, "America/Belem", "yyyy");
}

function fsQualificacao_(cliente) {
  var texto = "pessoa jurídica de direito privado, inscrita no CNPJ sob o nº " + fsEsc_(cliente.cpfCnpj) +
              ", com sede em " + fsEsc_(cliente.endereco);
  if (cliente.representanteNome) {
    texto += ", neste ato representada por " + fsEsc_(cliente.representanteNome);
    if (cliente.representanteCpf) texto += ", portador(a) do CPF nº " + fsEsc_(cliente.representanteCpf);
  }
  return texto;
}

function fsClienteDaInscricao_(insc) {
  return {
    nome: insc.razaoSocial, cpfCnpj: insc.cnpj, email: insc.email, telefone: insc.whatsapp,
    endereco: insc.endereco + ", " + insc.numero + " - " + insc.cidade + " - CEP " + insc.cep,
    representanteNome: insc.representanteNome, representanteCpf: insc.representanteCpf
  };
}

function fsLogoDataUri_() {
  try {
    var resp = UrlFetchApp.fetch(FS_LOGO_URL_, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) return "";
    return "data:image/png;base64," + Utilities.base64Encode(resp.getBlob().getBytes());
  } catch (err) {
    return "";
  }
}

function autentique_(query, variaveis) {
  var token = PropertiesService.getScriptProperties().getProperty("AUTENTIQUE_API_TOKEN");
  if (!token) throw new Error("Configure AUTENTIQUE_API_TOKEN nas Script Properties.");
  var resp = UrlFetchApp.fetch(AUTENTIQUE_GRAPHQL_URL_, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    headers: { Authorization: "Bearer " + token },
    payload: JSON.stringify({ query: query, variables: variaveis || {} })
  });
  var json = JSON.parse(resp.getContentText());
  if (json.errors && json.errors.length) throw new Error("Autentique: " + json.errors.map(function (e) { return e.message; }).join("; "));
  return json.data;
}

function acaoFsContrato_(body) {
  var insc = fsCarregar_(body);
  if (!insc) return { ok: false, erro: "Inscrição não encontrada. Recarregue a página." };
  if (insc.contratoAssinadoEm) return { ok: true, assinado: true };
  if (insc.contratoLink) return { ok: true, link: insc.contratoLink };

  var token = PropertiesService.getScriptProperties().getProperty("AUTENTIQUE_API_TOKEN");
  if (!token) return { ok: false, erro: "Assinatura indisponível agora." };
  var sandbox = insc.ambiente !== "producao";

  var cliente = fsClienteDaInscricao_(insc);
  var html = fsMontarContratoHtml_(cliente, fsLogoDataUri_());
  var nome = "Contrato Fast Start - " + insc.razaoSocial + (sandbox ? " (TESTE)" : "");
  var pdf = Utilities.newBlob(html, "text/html", nome + ".html").getAs("application/pdf").setName(nome + ".pdf");
  var arquivo = getContratosFolder_().createFile(pdf);

  // Dono do token: precisa estar na lista pra o signDocument assinar por ele.
  var dono = autentique_("query { me { name email } }").me;

  var query = "mutation CreateDocumentMutation($document: DocumentInput!, $signers: [SignerInput!]!, $file: Upload!) { " +
    "createDocument(document: $document, signers: $signers, file: $file, sandbox: " + (sandbox ? "true" : "false") + ") { " +
    "id signatures { public_id name email link { short_link } } } }";
  var variables = {
    document: { name: nome },
    signers: [
      { email: dono.email, action: "SIGN" },
      { name: insc.representanteNome, action: "SIGN", configs: { cpf: fsDigitos_(insc.representanteCpf) } }
    ],
    file: null
  };
  var resp = UrlFetchApp.fetch(AUTENTIQUE_GRAPHQL_URL_, {
    method: "post", muteHttpExceptions: true,
    headers: { Authorization: "Bearer " + token },
    payload: { operations: JSON.stringify({ query: query, variables: variables }), map: JSON.stringify({ file: ["variables.file"] }), file: arquivo.getBlob() }
  });
  var json = JSON.parse(resp.getContentText());
  if (json.errors && json.errors.length) return { ok: false, erro: "Autentique: " + json.errors.map(function (e) { return e.message; }).join("; ") };
  var docAut = json.data.createDocument;
  var doRepresentante = (docAut.signatures || []).filter(function (s) { return !s.email && s.link && s.link.short_link; })[0];
  if (!doRepresentante) return { ok: false, erro: "A Autentique não devolveu o link de assinatura." };

  autentique_("mutation SignDocument($id: UUID!) { signDocument(id: $id) }", { id: docAut.id });

  atualizarDocumentoFirestore_(FS_COLECAO_, body.inscricaoId, {
    contratoDocId: docAut.id, contratoPublicId: doRepresentante.public_id,
    contratoLink: doRepresentante.link.short_link, contratoPdfId: arquivo.getId()
  });
  return { ok: true, link: doRepresentante.link.short_link };
}

function acaoFsContratoStatus_(body) {
  var insc = fsCarregar_(body);
  if (!insc) return { ok: false, erro: "Inscrição não encontrada." };
  if (insc.contratoAssinadoEm) return { ok: true, assinado: true };
  if (!insc.contratoDocId) return { ok: true, assinado: false };
  var doc = autentique_("query Doc($id: UUID!) { document(id: $id) { signatures { public_id signed { created_at } } } }", { id: insc.contratoDocId }).document;
  var dele = (doc.signatures || []).filter(function (s) { return s.public_id === insc.contratoPublicId; })[0];
  if (!dele || !dele.signed) return { ok: true, assinado: false };
  atualizarDocumentoFirestore_(FS_COLECAO_, body.inscricaoId, { contratoAssinadoEm: dele.signed.created_at || new Date().toISOString() });
  return { ok: true, assinado: true };
}

// Rode no editor (▶): mostra no log de quem é a conta da Autentique. É essa
// conta que assina como CONTRATADO em todo contrato do checkout.
function testarAutentique() {
  var me = autentique_("query { me { name email cpf } }").me;
  console.log("Conta da Autentique: " + me.name + " <" + me.email + ">" + (me.cpf ? " CPF final " + String(me.cpf).slice(-4) : ""));
}


// Modelo do contrato Fast Start: cópia de montarHtmlContratoFastStart (app.js),
// trocando só os dados do contrato pelos da inscrição (valor fixo R$ 4.997,00
// e a cláusula 3 aprovada pra página de inscrição).
function fsMontarContratoHtml_(cliente, logo) {
  const nomeCliente = fsEsc_(cliente.nome);
  const ehPj = fsDigitos_(cliente.cpfCnpj).length > 11;
  const contato = [cliente.email && `e-mail ${fsEsc_(cliente.email)}`, cliente.telefone && `telefone ${fsEsc_(cliente.telefone)}`].filter(Boolean).join(", ");
  const qualificacao = fsQualificacao_(cliente) + (contato ? `, ${contato}` : "");
  const pagamento = FS_PAGAMENTO_CONTRATO_;
  const valorTotalTexto = "R$ 4.997,00";
  const logoImg = (classe) => logo ? `<img class="${classe}" src="${logo}" alt="Fast Start">` : "";
  const assinaturaContratante = ehPj
    ? `<div class="ass-nome">Razão social: ${nomeCliente}</div>
       ${cliente.representanteNome ? `<div class="ass-info">Representante: ${fsEsc_(cliente.representanteNome)}</div>` : ""}
       ${cliente.representanteCpf ? `<div class="ass-info">CPF: ${fsEsc_(cliente.representanteCpf)}</div>` : ""}`
    : `<div class="ass-nome">Nome: ${nomeCliente}</div>
       <div class="ass-info">CPF: ${fsEsc_(cliente.cpfCnpj || "—")}</div>`;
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
  <td class="invest-dir"><div class="invest-dest">${fsEsc_(pagamento.destaque)}</div><div class="invest-det">${fsEsc_(pagamento.detalhe)}</div></td>
</tr></table></div>
${p("3.1", `Pela participação no programa FAST START, a CONTRATANTE pagará ao CONTRATADO o valor total de <strong>${valorTotalTexto} (quatro mil, novecentos e noventa e sete reais)</strong>, ${fsEsc_(pagamento.clausula)}`)}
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
<p class="data">Belém/PA, ${fsDataExtenso_()}.</p>
<table class="assinaturas"><tr>
  <td><div class="ass-linha"><div class="ass-papel">CONTRATANTE</div>${assinaturaContratante}</div></td>
  <td><div class="ass-linha"><div class="ass-papel">CONTRATADO</div><div class="ass-nome">BENEDITO JOÃO VIEGAS DE MATOS</div><div class="ass-info">CPF: 925.437.152-15</div></div></td>
</tr></table>
</div>

</td></tr></tbody></table>
</body></html>`;
}

// ══════════════ COBRANÇA DAS PARCELAS (2026-11-03) ══════════════
//
// Semiautomático, como na Solar Green: o sistema cria o link PicPay da
// parcela, monta a mensagem e abre o WhatsApp; quem está com o aparelho do
// financeiro (91 98506-6464) aperta enviar. O texto mora SÓ aqui (o app.js
// pede pronto), pra botão e notificação dizerem a mesma coisa.
//
//   cobPreparar       botão "Cobrar pelo WhatsApp" do ERP. Lê e grava no
//                     Firestore com o login de quem clicou (body.idToken):
//                     sem acesso ao financeiro, o próprio Firestore recusa.
//   cobRegistrarPush  o toque na notificação conta como contato do dia;
//                     chega do service-worker.js com assinatura própria.
//   cobrancaRotina    gatilho de 15 em 15 min (instalarGatilhoCobranca):
//                     confere na PicPay os links das parcelas em aberto, dá
//                     baixa no que foi pago, cria a tarefa de agradecer e,
//                     nos horários de cobrança, manda a notificação.
//
// A rotina não tem ninguém logado: usa a conta Google dona deste script, que
// é dona do Firebase financeirojornadamilhao (ScriptApp.getOAuthToken, com
// os escopos datastore e firebase.messaging no appsscript.json). Sem chave
// guardada em lugar nenhum. Se um dia o script mudar de dono, a Script
// Property FIREBASE_SERVICE_ACCOUNT (o .json de uma conta de serviço) passa
// a valer no lugar.
//
// Link de teste: no ERP aberto com ?modo=teste, o link nasce no sandbox da
// PicPay, que dá tudo como pago. Por isso só vale em parcela de cliente com
// "teste" no nome: uma parcela real nunca recebe baixa falsa.

var COB_DIAS_LINK_ = 3;
var COB_ERP_URL_ = "https://pampfelp.github.io/Jornada-milhao/";
// Dia da semana pelo Utilities.formatDate(..., "u"): 1 = segunda ... 7 = domingo.
var COB_HORARIOS_ = { 1: [8, 15, 18], 2: [8, 15, 18], 3: [8, 15, 18], 4: [8, 15, 18], 5: [8, 15, 18], 6: [8, 12] };
// Parcela que ainda não venceu só ganha aviso às 8h, a 3 dias e no dia.
var COB_DIAS_LEMBRETE_ = [3, 0];
var COB_MESES_ = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

function cobHoje_() { return Utilities.formatDate(new Date(), "America/Belem", "yyyy-MM-dd"); }
function cobDiasAte_(iso, hoje) { return Math.round((Date.parse(iso + "T12:00:00Z") - Date.parse(hoje + "T12:00:00Z")) / 86400000); }
function cobMoeda_(v) {
  var s = (Number(v) || 0).toFixed(2).split(".");
  return "R$ " + s[0].replace(/\B(?=(\d{3})+(?!\d))/g, ".") + "," + s[1];
}
function cobDataCurta_(iso) { var p = String(iso || "").split("-"); return p.length === 3 ? p[2] + "/" + p[1] : "—"; }

// ── Firestore por REST com qualquer token (o do login ou o da conta de serviço) ──

function cobFsUrl_(caminho) {
  return "https://firestore.googleapis.com/v1/projects/" + FIRESTORE_PROJECT_ID_ + "/databases/(default)/documents" + (caminho ? "/" + caminho : "");
}
function cobFsPedir_(token, metodo, url, corpo) {
  var opcoes = { method: metodo, muteHttpExceptions: true, headers: { Authorization: "Bearer " + token } };
  if (token === COB_TOKEN_CONTA_) opcoes.headers["x-goog-user-project"] = FIRESTORE_PROJECT_ID_;
  if (corpo) { opcoes.contentType = "application/json"; opcoes.payload = JSON.stringify(corpo); }
  var resp = UrlFetchApp.fetch(url, opcoes);
  var cod = resp.getResponseCode();
  var json = {};
  try { json = JSON.parse(resp.getContentText() || "{}"); } catch (err) {}
  if (cod === 401 || cod === 403) throw new Error("Sem permissão para cobrar. Entre de novo no sistema com uma conta do financeiro.");
  if (cod >= 400 && cod !== 404) throw new Error("Firestore " + cod + ": " + ((json.error && json.error.message) || "").slice(0, 200));
  return { status: cod, json: json };
}
function cobDeValor_(f) {
  if (!f) return null;
  if (f.stringValue != null) return f.stringValue;
  if (f.booleanValue != null) return f.booleanValue;
  if (f.doubleValue != null) return Number(f.doubleValue);
  if (f.integerValue != null) return Number(f.integerValue);
  if (f.timestampValue != null) return f.timestampValue;
  if (f.arrayValue) return (f.arrayValue.values || []).map(cobDeValor_);
  if (f.mapValue) return cobDeCampos_(f.mapValue.fields);
  return null;
}
function cobDeCampos_(fields) {
  var saida = {};
  Object.keys(fields || {}).forEach(function (k) { saida[k] = cobDeValor_(fields[k]); });
  return saida;
}
function cobDoc_(d) { var o = cobDeCampos_(d.fields); o._id = d.name.split("/").pop(); return o; }
function cobLer_(token, caminho) {
  var r = cobFsPedir_(token, "get", cobFsUrl_(caminho));
  return r.status === 404 ? null : cobDoc_(r.json);
}
// Grava só os campos passados (merge). Documento que não existe nasce.
function cobGravar_(token, caminho, dados) {
  var fields = {}, mascara = [];
  Object.keys(dados).forEach(function (k) {
    var v = dados[k];
    fields[k] = v instanceof Date ? { timestampValue: v.toISOString() } : valorFirestore_(v);
    mascara.push("updateMask.fieldPaths=" + encodeURIComponent(k));
  });
  cobFsPedir_(token, "patch", cobFsUrl_(caminho) + "?" + mascara.join("&"), { fields: fields });
}
function cobConsultar_(token, colecao, campo, valor) {
  var r = cobFsPedir_(token, "post", cobFsUrl_("") + ":runQuery", { structuredQuery: {
    from: [{ collectionId: colecao }],
    where: { fieldFilter: { field: { fieldPath: campo }, op: "EQUAL", value: { stringValue: valor } } }
  } });
  return (Array.isArray(r.json) ? r.json : []).filter(function (l) { return l.document; }).map(function (l) { return cobDoc_(l.document); });
}
function cobListar_(token, colecao) {
  var r = cobFsPedir_(token, "get", cobFsUrl_(colecao) + "?pageSize=300");
  return (r.json.documents || []).map(cobDoc_);
}

// ── Texto da mensagem (o mesmo que o "Copiar cobrança" montava) ──

function cobSaudacao_() {
  var h = Number(Utilities.formatDate(new Date(), "America/Belem", "H"));
  return h < 12 ? "Bom dia" : h < 18 ? "Boa tarde" : "Boa noite";
}
function cobRefMesAno_(iso) {
  var p = String(iso || "").split("-");
  if (p.length < 2) return "—";
  var nome = COB_MESES_[Number(p[1]) - 1] || "";
  return nome.charAt(0).toUpperCase() + nome.slice(1) + "/" + p[0];
}
function cobDataExtenso_(iso) {
  var p = String(iso || "").split("-");
  if (p.length < 3) return "—";
  return Number(p[2]) + " de " + COB_MESES_[Number(p[1]) - 1] + " de " + p[0];
}
// Parcela de contrato (entrada ou número) ou cobrança da variável do
// JM-Scale (tipo "variavel", sem número, com o mês de referência).
function cobRotulo_(p, maiuscula) {
  var r = p.tipo === "variavel" ? "variável " + cobRefMesAno_(p.mesReferencia).toLowerCase()
    : p.numero === 0 ? "entrada" : "parcela " + p.numero;
  return maiuscula ? r.charAt(0).toUpperCase() + r.slice(1) : r;
}
function cobMontarTexto_(p, nome, contatos, pagamento, hoje) {
  var descricao = p.tipo === "variavel"
    ? "parcela da remuneração variável, Ref. " + cobRefMesAno_(p.mesReferencia)
    : "parcela " + (p.numero === 0 ? "de entrada" : "número " + p.numero) + ", Ref. " + cobRefMesAno_(p.vencimento);
  var dataVenc = cobDataExtenso_(p.vencimento);
  var dias = cobDiasAte_(p.vencimento, hoje);
  if (dias >= 0) {
    var quando = dias === 0 ? "vence HOJE" : "vence em " + dias + " DIA" + (dias > 1 ? "S" : "");
    return "Fala, " + nome + "!\n" + cobSaudacao_() + "\n\n" +
      "Sou Felipe, Financeiro da Jornada do M1lhão.\n" +
      "Espero que sua Jornada esteja sendo brilhante 🤩🧭\n\n" +
      "Estou passando aqui para lembrar que sua " + descricao + " " + quando + ", com vencimento para dia " + dataVenc + ", conforme contrato acordado. Abaixo está o link virtual para efetuar o pagamento online, por Pix ou cartão.\n\n" +
      pagamento + "\n\n" +
      "Atenciosamente,\nEquipe Jornada do Milhão";
  }
  var abertura = contatos === 1
    ? "Estou passando aqui sobre a sua " + descricao + ", com vencimento para dia " + dataVenc + ", que segue em aberto até o momento."
    : "Estou passando aqui novamente sobre a sua " + descricao + ", com vencimento para dia " + dataVenc + ", que segue em aberto até o momento — esse já é o nosso contato nº " + contatos + " sobre essa parcela.";
  return cobSaudacao_() + ", " + nome + "! Tudo bem?\n\n" +
    "Sou Felipe, Financeiro da Jornada do M1lhão.\n\n" +
    abertura + " Ainda não identificamos o pagamento nem retorno sobre isso.\n\n" +
    "Você tem uma previsão para que a situação seja regularizada?\n\n" +
    "Abaixo está o link virtual para pagamento, por Pix ou cartão:\n\n" +
    pagamento + "\n\n" +
    "Pedimos a gentileza de confirmar o pagamento ou nos retornar aqui explicando a situação.\n\n" +
    "Atenciosamente,\nEquipe Jornada do Milhão";
}
// Nome e último sobrenome da pessoa (pedido dele, 03/11): "Maria Clara
// Souza Lima" vira "Maria Lima". Empresa sem representante fica com o nome
// inteiro, porque o primeiro e o último termo de uma razão social não formam
// nome nenhum.
function cobNomeCurto_(cliente, p) {
  var ehPessoa = cliente && (cliente.representanteNome || String(cliente.cpfCnpj || "").replace(/\D/g, "").length <= 11);
  var nome = String((cliente && (cliente.representanteNome || cliente.nome)) || p.clienteNome || "cliente").trim();
  if (!ehPessoa) return nome;
  var partes = nome.split(/\s+/);
  return partes.length > 2 ? partes[0] + " " + partes[partes.length - 1] : nome;
}
function cobTelefone_(t) {
  var d = String(t || "").replace(/\D/g, "");
  if (d.length === 10 || d.length === 11) return "55" + d;
  if ((d.length === 12 || d.length === 13) && d.indexOf("55") === 0) return d;
  return "";
}

// ── Link PicPay da parcela ──

// Pergunta à PicPay se o link tem transação paga. Devolve a transação ou null.
function cobTransacaoPaga_(linkId, ambiente) {
  var r = picpay_("get", "/paymentlink/" + encodeURIComponent(linkId) + "/transactions", null, ambiente);
  if (r.status !== 200 || !r.json || !Array.isArray(r.json.transactions)) throw new Error("A PicPay não respondeu a consulta do pagamento (" + r.status + ").");
  return r.json.transactions.filter(function (t) { return t.status === "PAYED"; })[0] || null;
}

// Reaproveita o link enquanto vale, com o mesmo valor e ambiente. Antes de
// trocar um link, confere se ele não foi pago e o inativa, pra parcela
// nunca ficar com dois links pagáveis.
function cobGarantirLink_(token, p, ambiente, hoje) {
  var centavos = Math.round((Number(p.valor) || 0) * 100);
  if (p.cobLinkId && p.cobAmbiente === ambiente && p.cobValorCentavos === centavos && p.cobLinkExpiraEm > hoje) {
    return { link: p.cobLink, brcode: p.cobBrcode || "" };
  }
  if (p.cobLinkId) {
    var paga = cobTransacaoPaga_(p.cobLinkId, p.cobAmbiente);
    if (paga) return { pago: paga };
    picpay_("post", "/paymentlink/" + encodeURIComponent(p.cobLinkId) + "/inactive", {}, p.cobAmbiente);
  }
  var expira = Utilities.formatDate(new Date(Date.now() + COB_DIAS_LINK_ * 24 * 3600 * 1000), "America/Belem", "yyyy-MM-dd");
  var r = picpay_("post", "/paymentlink/create", {
    charge: {
      name: "Jornada do M1lhão",
      description: (cobRotulo_(p, true) + " - " + (p.clienteNome || "")).slice(0, 120),
      order_number: (String(p._id).slice(0, 8) + Date.now().toString(36).slice(-6)),
      redirect_url: COB_ERP_URL_,
      payment: { methods: ["CREDIT_CARD", "BRCODE"], brcode_arrangements: ["PIX"] },
      amounts: { product: centavos }
    },
    options: { allow_create_pix_key: true, card_max_installment_number: 1, expired_at: expira }
  }, ambiente);
  if (r.status !== 201 && r.status !== 200) {
    var msg = r.json && r.json.error && r.json.error.message;
    throw new Error("A PicPay não criou o link" + (msg ? ": " + msg : " (" + r.status + ")") + ".");
  }
  var link = r.json.link || "";
  var dados = { cobLink: link, cobLinkId: link.split("/").pop(), cobBrcode: r.json.brcode || "", cobLinkExpiraEm: expira, cobAmbiente: ambiente, cobValorCentavos: centavos };
  cobGravar_(token, "parcelas/" + p._id, dados);
  return { link: link, brcode: dados.cobBrcode };
}

// Junta tudo o que a mensagem precisa. `registrar` grava o contato do dia
// (o botão grava; a notificação só grava quando é tocada).
function cobPrepararParcela_(token, parcelaId, teste, registrar) {
  var hoje = cobHoje_();
  var p = cobLer_(token, "parcelas/" + parcelaId);
  if (!p) throw new Error("Parcela não encontrada.");
  if (p.status === "realizado") throw new Error("Esta parcela já está paga.");
  if (!p.vencimento) throw new Error("A parcela está sem vencimento.");
  if (!(Number(p.valor) >= 1)) throw new Error("A parcela está sem valor para cobrar.");
  if (teste && !/teste/i.test(p.clienteNome || "")) throw new Error("O modo de teste só cobra parcela de cliente com \"teste\" no nome.");

  // Lida primeiro: é ela que confere se quem pediu tem acesso ao financeiro.
  var dias = {};
  cobConsultar_(token, "registrosCobranca", "parcelaId", parcelaId).forEach(function (r) { dias[r.data] = true; });
  dias[hoje] = true;

  var contrato = p.contratoId ? cobLer_(token, "contratos/" + p.contratoId) : null;
  var clienteId = (contrato && contrato.clienteId) || p.clienteId;
  var cliente = clienteId ? cobLer_(token, "clientes/" + clienteId) : null;
  var nome = cobNomeCurto_(cliente, p);

  var ambiente = teste ? "sandbox" : picpayConfig_().ambiente;
  var pg = cobGarantirLink_(token, p, ambiente, hoje);
  if (pg.pago) {
    cobDarBaixa_(token, p, pg.pago);
    throw new Error("Esta parcela já foi paga pelo link anterior. A baixa foi feita agora.");
  }
  // Só o link: a página da PicPay já oferece Pix e cartão (pedido dele, 03/11).
  var texto = cobMontarTexto_(p, nome, Object.keys(dias).length, pg.link, hoje);
  if (registrar) cobGravar_(token, "registrosCobranca/" + parcelaId + "_" + hoje, { parcelaId: parcelaId, data: hoje, criadoEm: new Date() });
  var telefone = cobTelefone_(cliente && cliente.telefone);
  return {
    parcela: p, nome: nome, texto: texto, link: pg.link, brcode: pg.brcode, telefone: telefone,
    waUrl: telefone ? "https://wa.me/" + telefone + "?text=" + encodeURIComponent(texto) : ""
  };
}

function acaoCobPreparar_(body) {
  if (!body.idToken || !/^[A-Za-z0-9_-]{1,64}$/.test(String(body.parcelaId || ""))) return { ok: false, erro: "Pedido incompleto." };
  var r = cobPrepararParcela_(String(body.idToken), String(body.parcelaId), body.teste === true, true);
  return { ok: true, texto: r.texto, link: r.link, telefone: r.telefone, waUrl: r.waUrl };
}

// ── Baixa automática ──

// Marca a parcela como paga, cria a tarefa de agradecer e avisa o
// financeiro. O lock e a releitura impedem duas tarefas pelo mesmo pagamento.
function cobDarBaixa_(token, p, tx) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var atual = cobLer_(token, "parcelas/" + p._id);
    if (!atual || atual.status === "realizado") return;
    var hoje = cobHoje_();
    var valor = Number(tx.amount || 0);
    cobGravar_(token, "parcelas/" + p._id, {
      status: "realizado", dataPagamento: hoje, cobPagoEm: new Date().toISOString(), cobTransacaoId: tx.id || "", cobValorPagoCentavos: valor
    });
    var teste = atual.cobAmbiente === "sandbox";
    var rotulo = cobRotulo_(atual, false) + " (" + cobMoeda_(valor / 100) + ")";
    criarDocumentoFirestore_("tarefas", {
      titulo: "Agradecer pagamento: " + (atual.clienteNome || "mentorado") + (teste ? " (TESTE)" : ""),
      descricao: "A PicPay confirmou o pagamento da " + rotulo + " em " + Utilities.formatDate(new Date(), "America/Belem", "dd/MM/yyyy HH:mm") + ".\n" +
                 "A parcela já foi marcada como paga no sistema.\n" +
                 "Fazer: agradecer pelo WhatsApp. Se foi no cartão, lançar a taxa.\n" +
                 "Parcela " + p._id + ", link PicPay " + (atual.cobLinkId || "") + ".",
      responsavelUid: "", etapa: fsPrimeiraEtapa_("etapasTarefaConfig", "a_fazer"),
      dataReferencia: hoje, prazo: "", subtarefas: []
    });
    var cfg = fbConfig_();
    cobEnviarPush_(cfg, { titulo: (atual.clienteNome || "Mentorado") + " pagou", corpo: "A " + rotulo + " já está paga no sistema. Falta agradecer.", url: COB_ERP_URL_, tag: "cob_pago_" + p._id });
  } finally {
    lock.releaseLock();
  }
}

// ── Notificações (Firebase Cloud Messaging) ──

function fbConfig_() {
  var bruto = PropertiesService.getScriptProperties().getProperty("FIREBASE_SERVICE_ACCOUNT");
  if (!bruto) return { projeto: FIRESTORE_PROJECT_ID_, email: "conta dona do script", conta: true };
  var sa = JSON.parse(bruto);
  return { projeto: sa.project_id, email: sa.client_email, chave: sa.private_key };
}

// Token da conta dona do script: as chamadas precisam dizer em nome de qual
// projeto Google contam (x-goog-user-project), senão caem no projeto padrão
// do Apps Script, que não tem Firestore nem FCM ligados.
var COB_TOKEN_CONTA_ = null;

function fbAccessToken_(cfg) {
  if (cfg.conta) { COB_TOKEN_CONTA_ = ScriptApp.getOAuthToken(); return COB_TOKEN_CONTA_; }
  var cache = CacheService.getScriptCache();
  var guardado = cache.get("JM_FB_TOKEN");
  if (guardado) return guardado;
  var agora = Math.floor(Date.now() / 1000);
  function b64(x) { return Utilities.base64EncodeWebSafe(x).replace(/=+$/, ""); }
  var cab = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  var corpo = b64(JSON.stringify({
    iss: cfg.email, aud: "https://oauth2.googleapis.com/token", iat: agora, exp: agora + 3600,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging"
  }));
  var assinatura = b64(Utilities.computeRsaSha256Signature(cab + "." + corpo, cfg.chave));
  var resp = UrlFetchApp.fetch("https://oauth2.googleapis.com/token", {
    method: "post", muteHttpExceptions: true,
    payload: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: cab + "." + corpo + "." + assinatura }
  });
  if (resp.getResponseCode() !== 200) throw new Error("Google recusou a conta de serviço: " + resp.getContentText().slice(0, 200));
  var token = JSON.parse(resp.getContentText()).access_token;
  cache.put("JM_FB_TOKEN", token, 3000);
  return token;
}

// Aparelhos cadastrados (push_tokens) de quem enxerga a área pedida:
// "financeiro" (cobrança) ou "funis" (clientes para chamar).
function cobAparelhos_(token, area) {
  area = area || "financeiro";
  var papeis = area === "funis" ? ["admin", "gerente", "sdr"] : ["admin", "gerente"];
  var podem = {};
  return cobListar_(token, "push_tokens").filter(function (t) {
    if (!t.token || !t.uid) return false;
    if (!(t.uid in podem)) {
      var u = cobLer_(token, "usuarios/" + t.uid);
      podem[t.uid] = !!(u && u.ativo === true && (papeis.indexOf(u.papel) !== -1 || (u.areasExtras || []).indexOf(area) !== -1));
    }
    return podem[t.uid];
  });
}

function cobEnviarPush_(cfg, msg, area) {
  var token = fbAccessToken_(cfg);
  var aparelhos = cobAparelhos_(token, area);
  if (!aparelhos.length) return 0;
  var dados = {};
  Object.keys(msg).forEach(function (k) { dados[k] = String(msg[k] == null ? "" : msg[k]); });
  var pedidos = aparelhos.map(function (t) {
    return {
      url: "https://fcm.googleapis.com/v1/projects/" + cfg.projeto + "/messages:send",
      method: "post", contentType: "application/json", muteHttpExceptions: true,
      headers: cfg.conta ? { Authorization: "Bearer " + token, "x-goog-user-project": cfg.projeto } : { Authorization: "Bearer " + token },
      payload: JSON.stringify({ message: { token: t.token, data: dados, webpush: { headers: { Urgency: "high", TTL: "21600" } } } })
    };
  });
  var enviados = 0;
  UrlFetchApp.fetchAll(pedidos).forEach(function (resp, i) {
    var cod = resp.getResponseCode();
    if (cod === 200) { enviados++; return; }
    var texto = resp.getContentText();
    if (cod === 404 || texto.indexOf("UNREGISTERED") !== -1) {
      cobFsPedir_(token, "delete", cobFsUrl_("push_tokens/" + aparelhos[i]._id));
    } else {
      console.error("Push recusado (" + cod + "): " + texto.slice(0, 300));
    }
  });
  return enviados;
}

// Assinatura do toque na notificação: o service worker não tem login, então
// o Code.gs assina (parcela, dia) ao mandar e confere ao receber.
function cobSegredo_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty("COB_SEGREDO");
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); props.setProperty("COB_SEGREDO", s); }
  return s;
}
function cobAssinar_(parcelaId, dia) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(parcelaId + "|" + dia, cobSegredo_())).replace(/=+$/, "");
}

function acaoCobRegistrarPush_(body) {
  var id = String(body.parcelaId || ""), dia = String(body.dia || "");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || dia !== cobHoje_() || body.assinatura !== cobAssinar_(id, dia)) return { ok: false, erro: "Registro inválido." };
  var cfg = fbConfig_();
  cobGravar_(fbAccessToken_(cfg), "registrosCobranca/" + id + "_" + dia, { parcelaId: id, data: dia, criadoEm: new Date() });
  return { ok: true };
}

// ── Rotina de 15 em 15 minutos ──

function cobrancaRotina() {
  var cfg = fbConfig_();
  var token = fbAccessToken_(cfg);
  var hoje = cobHoje_();
  // Clientes para chamar: usa este mesmo gatilho. Erro lá não para a cobrança.
  try { chamarRotina_(cfg, token, hoje); } catch (err) { console.error("chamarRotina_: " + err); }
  var abertas = cobConsultar_(token, "parcelas", "status", "esperado");

  // 1. Baixa: link com pagamento confirmado.
  abertas = abertas.filter(function (p) {
    if (!p.cobLinkId) return true;
    try {
      var tx = cobTransacaoPaga_(p.cobLinkId, p.cobAmbiente);
      if (tx) { cobDarBaixa_(token, p, tx); return false; }
    } catch (err) { console.error("cobrancaRotina, parcela " + p._id + ": " + err); }
    return true;
  });

  // 2. Notificação, uma vez por horário de cobrança.
  var agora = new Date();
  var hora = Number(Utilities.formatDate(agora, "America/Belem", "H"));
  var horarios = COB_HORARIOS_[Number(Utilities.formatDate(agora, "America/Belem", "u"))] || [];
  if (horarios.indexOf(hora) === -1) return;
  var props = PropertiesService.getScriptProperties();
  var marca = hoje + "_" + hora;
  if (props.getProperty("COB_ULTIMO_HORARIO") === marca) return;
  props.setProperty("COB_ULTIMO_HORARIO", marca);

  var cobradasHoje = {};
  cobConsultar_(token, "registrosCobranca", "data", hoje).forEach(function (r) { cobradasHoje[r.parcelaId] = true; });
  abertas.forEach(function (p) {
    if (!p.vencimento || !(Number(p.valor) >= 1) || cobradasHoje[p._id]) return;
    var dias = cobDiasAte_(p.vencimento, hoje);
    if (!(dias < 0 || (hora === 8 && COB_DIAS_LEMBRETE_.indexOf(dias) !== -1))) return;
    // Parcela de teste só entra quando já nasceu no sandbox.
    var teste = p.cobAmbiente === "sandbox";
    if (/teste/i.test(p.clienteNome || "") !== teste) return;
    try {
      var r = cobPrepararParcela_(token, p._id, teste, false);
      var rotulo = cobRotulo_(p, true) + " de " + cobMoeda_(p.valor);
      cobEnviarPush_(cfg, {
        titulo: "Cobrar " + r.nome + (r.telefone ? " pelo WhatsApp" : " (sem celular)"),
        corpo: rotulo + (dias < 0 ? ", venceu em " + cobDataCurta_(p.vencimento) : dias === 0 ? ", vence hoje" : ", vence em " + dias + " dias") + ". Toque para abrir a mensagem.",
        // O FCM aceita até 4 KB de dados; mensagem maior (ou sem celular)
        // abre o ERP, que prepara a mesma cobrança pelo ?cobrar=.
        url: r.waUrl && r.waUrl.length < 3000 ? r.waUrl : COB_ERP_URL_ + "?cobrar=" + p._id, tag: "cob_" + p._id,
        parcelaId: p._id, dia: hoje, assinatura: cobAssinar_(p._id, hoje)
      });
    } catch (err) { console.error("cobrancaRotina, aviso " + p._id + ": " + err); }
  });
}

// Rode uma vez no editor (▶) pra ligar a rotina da cobrança.
function instalarGatilhoCobranca() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "cobrancaRotina") return;
  }
  ScriptApp.newTrigger("cobrancaRotina").timeBased().everyMinutes(15).create();
}

// Rode no editor (▶): diz se a conta de serviço entra e quantos aparelhos
// do financeiro recebem a notificação.
function conferirCobranca() {
  var cfg = fbConfig_();
  var token = fbAccessToken_(cfg);
  console.log("Acesso ao Firebase OK (" + cfg.email + "). Parcelas em aberto: " + cobConsultar_(token, "parcelas", "status", "esperado").length +
              ". Aparelhos do financeiro: " + cobAparelhos_(token).length + ".");
}

// ══════════════ AUTOAGENDAMENTO PELO CALENDLY ══════════════
//
// O formulário do Tally termina com o Calendly embutido
// (calendly.com/expansao-viegas/30min). O Tally não fica sabendo do horário
// escolhido: o webhook traz só as respostas, e o lead nasce em Novo Lead. O
// Calendly lança a reunião na agenda expansao.viegas@gmail.com, que a conta
// dona deste script enxerga (compartilhada).
//
// A rotina de 15 em 15 minutos (instalarGatilhoAutoagendamento) lê essa
// agenda, acha o lead pelo e-mail ou pelo celular do convidado e faz o mesmo
// que o ERP faz ao arrastar o card para "Agendado": grava data e hora, muda a
// etapa, cria a oportunidade no Funil de Vendas e marca enviadoAgenda (o
// evento já existe; sem isso o ERP criaria outro). Reagendamento no Calendly
// vira evento novo: o lead e a oportunidade ganham a data nova.
//
// Lê e grava pela conta dona do script, a mesma da cobrança, porque a
// conta-robô não lê agendamentos. Evento sem lead espera AGD_HORAS_SEM_LEAD_
// (a pessoa pode agendar antes de enviar o formulário); passado isso, o lead
// nasce do próprio evento, direto em "Agendado".

var AGD_CALENDARIO_PADRAO_ = "expansao.viegas@gmail.com";
var AGD_DIAS_A_FRENTE_ = 90;
var AGD_HORAS_SEM_LEAD_ = 2;
var AGD_MINUTOS_ESPERA_ = 10;

function agdCalendario_() {
  var id = PropertiesService.getScriptProperties().getProperty("CALENDLY_CALENDAR_ID") || AGD_CALENDARIO_PADRAO_;
  var cal = CalendarApp.getCalendarById(id);
  if (!cal) throw new Error("A conta dona do script não enxerga a agenda " + id + ".");
  return cal;
}

function agdSoDigitos_(t) { return String(t || "").replace(/\D/g, ""); }
function agdFinal8_(t) { var d = agdSoDigitos_(t); return d.length >= 8 ? d.slice(-8) : ""; }
function agdEmail_(t) { return String(t || "").trim().toLowerCase(); }
function agdTextoPuro_(t) { return String(t || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " "); }

// Reuniões do Calendly na janela (ontem até AGD_DIAS_A_FRENTE_). A descrição
// que o Calendly escreve sempre tem um link calendly.com (cancelar/reagendar);
// evento criado pelo ERP não tem, e fica de fora.
function agdEventosCalendly_() {
  var cal = agdCalendario_();
  var agora = new Date();
  var inicio = new Date(agora.getTime() - 24 * 3600 * 1000);
  var fim = new Date(agora.getTime() + AGD_DIAS_A_FRENTE_ * 24 * 3600 * 1000);
  var dono = agdEmail_(cal.getId());
  return cal.getEvents(inicio, fim).filter(function (ev) {
    return /calendly\.com/i.test(ev.getDescription() || "");
  }).map(function (ev) {
    var desc = agdTextoPuro_(ev.getDescription());
    var convidados = ev.getGuestList(false).filter(function (g) { return agdEmail_(g.getEmail()) !== dono; });
    // Sem os links: o código do evento no link do Calendly tem trechos que
    // parecem número de celular.
    var telefones = (desc.replace(/https?:\/\/\S+/g, " ").match(/\+?\d[\d\s().-]{8,}\d/g) || []).map(agdFinal8_).filter(Boolean);
    return {
      id: ev.getId(), inicio: ev.getStartTime(), criadoEm: ev.getDateCreated(), titulo: ev.getTitle(), descricao: desc,
      emails: convidados.map(function (g) { return agdEmail_(g.getEmail()); }).filter(Boolean),
      nomes: convidados.map(function (g) { return g.getName(); }).filter(Boolean),
      telefones: telefones
    };
  });
}

// Todos os leads, com os campos crus (pra transicoes manter timestamp).
function agdListarLeads_(token) {
  var lista = [], pagina = "";
  do {
    var r = cobFsPedir_(token, "get", cobFsUrl_("agendamentos") + "?pageSize=300" + (pagina ? "&pageToken=" + encodeURIComponent(pagina) : ""));
    (r.json.documents || []).forEach(function (d) { lista.push({ lead: cobDoc_(d), cru: d.fields || {} }); });
    pagina = r.json.nextPageToken || "";
  } while (pagina);
  return lista;
}

// Lead do convidado: e-mail igual ou mesmo final de celular. Havendo mais de
// um, o mais recente.
function agdAcharLead_(leads, ev) {
  var achados = leads.filter(function (l) {
    var e = agdEmail_(l.lead.email), t = agdFinal8_(l.lead.telefone);
    return (e && ev.emails.indexOf(e) !== -1) || (t && ev.telefones.indexOf(t) !== -1);
  });
  achados.sort(function (a, b) { return String(b.lead.createdAt || "").localeCompare(String(a.lead.createdAt || "")); });
  return achados[0] || null;
}

function agdEtapas_(token, colecao) {
  return cobListar_(token, colecao).sort(function (a, b) { return (a.ordem || 0) - (b.ordem || 0); });
}

// Igual a transicoesAtuais do app.js: card sem transicoes reconstrói a
// partir do historico antigo e do createdAt, sem inventar nada.
function agdTransicoesCruas_(token, item) {
  var cru = item.cru, lead = item.lead;
  if (cru.transicoes && cru.transicoes.arrayValue) {
    var passadas = (lead.etapasPassadas && lead.etapasPassadas.length) ? lead.etapasPassadas : [lead.etapa];
    return { passadas: passadas, transicoes: cru.transicoes.arrayValue.values || [] };
  }
  var hist = cobFsPedir_(token, "get", cobFsUrl_("agendamentos/" + lead._id + "/historico") + "?pageSize=300");
  var eventos = (hist.json.documents || []).map(function (d) { return d.fields || {}; })
    .filter(function (h) { return h.tipo && h.tipo.stringValue === "mudanca_etapa" && h.para && h.para.stringValue; })
    .sort(function (a, b) { return String((a.timestamp || {}).timestampValue || "").localeCompare(String((b.timestamp || {}).timestampValue || "")); });
  var inicial = eventos.length ? ((eventos[0].de || {}).stringValue || lead.etapa) : lead.etapa;
  var transicoes = [], vistos = [lead.etapa];
  if (inicial && cru.createdAt) transicoes.push({ mapValue: { fields: { etapa: { stringValue: inicial }, em: cru.createdAt } } });
  if (inicial && vistos.indexOf(inicial) === -1) vistos.push(inicial);
  eventos.forEach(function (h) {
    var f = { etapa: h.para, em: h.timestamp || { nullValue: null } };
    if (h.motivoPerda) f.motivo = h.motivoPerda;
    transicoes.push({ mapValue: { fields: f } });
    if (vistos.indexOf(h.para.stringValue) === -1) vistos.push(h.para.stringValue);
  });
  return { passadas: vistos, transicoes: transicoes };
}

// Grava campos já no formato do Firestore (merge).
function agdGravarCru_(token, caminho, fields) {
  var mascara = Object.keys(fields).map(function (k) { return "updateMask.fieldPaths=" + encodeURIComponent(k); });
  cobFsPedir_(token, "patch", cobFsUrl_(caminho) + "?" + mascara.join("&"), { fields: fields });
}
function agdCampos_(dados) {
  var f = {};
  Object.keys(dados).forEach(function (k) {
    var v = dados[k];
    f[k] = v instanceof Date ? { timestampValue: v.toISOString() } : valorFirestore_(v);
  });
  return f;
}
function agdTransicao_(etapaId, quando) {
  return { mapValue: { fields: { etapa: { stringValue: etapaId }, em: { timestampValue: quando.toISOString() } } } };
}

// Mesmos campos que processarAgendamentoAgendado (app.js) grava.
function agdCriarOportunidade_(token, lead, leadId, etapaVendaId, data, hora) {
  var agora = new Date();
  var fields = agdCampos_({
    clienteId: lead.clienteId || null, clienteNome: lead.clienteNome || "", telefone: lead.telefone || "",
    email: lead.email || "", nivelInteresse: lead.nivelInteresse || null,
    instagram: lead.instagram || "", estabelecimento: lead.estabelecimento || null,
    timeComercial: lead.timeComercial || null, faturamento6meses: lead.faturamento6meses || null,
    faturamentoMensal: lead.faturamentoMensal || null,
    ondeTrava: Array.isArray(lead.ondeTrava) ? lead.ondeTrava : [],
    comprometimento: lead.comprometimento != null ? lead.comprometimento : null,
    data: data, hora: hora, agendamentoId: leadId, etapa: etapaVendaId, valorProposto: 0,
    observacoes: lead.observacoes || "", perdida: false, motivoPerda: "", fechada: false,
    dataEntrouEtapa: agora, createdAt: agora, updatedAt: agora, etapasPassadas: [etapaVendaId]
  });
  fields.transicoes = { arrayValue: { values: [agdTransicao_(etapaVendaId, agora)] } };
  cobFsPedir_(token, "post", cobFsUrl_("oportunidades"), { fields: fields });
}

// Leva o lead pra "Agendado" com a data do evento (ou só troca a data, se
// já estava lá). Devolve o que fez, pro log.
function agdAplicar_(token, item, ev, ctx) {
  var lead = item.lead, id = lead._id;
  var data = Utilities.formatDate(ev.inicio, "America/Belem", "yyyy-MM-dd");
  var hora = Utilities.formatDate(ev.inicio, "America/Belem", "HH:mm");
  var agora = new Date();
  var fields = agdCampos_({ data: data, hora: hora, calendlyEventId: ev.id, enviadoAgenda: true, updatedAt: agora });
  // Evento que o ERP já criou fica como referência; o do Calendly vai em calendlyEventId.
  if (!lead.googleEventId || lead.googleEventId === lead.calendlyEventId) fields.googleEventId = { stringValue: ev.id };
  var moveu = lead.etapa !== ctx.agendado._id;
  if (moveu) {
    var base = agdTransicoesCruas_(token, item);
    var passadas = base.passadas.indexOf(ctx.agendado._id) === -1 ? base.passadas.concat([ctx.agendado._id]) : base.passadas;
    fields.etapa = { stringValue: ctx.agendado._id };
    fields.dataEntrouEtapa = { timestampValue: agora.toISOString() };
    fields.etapasPassadas = valorFirestore_(passadas);
    fields.transicoes = { arrayValue: { values: base.transicoes.concat([agdTransicao_(ctx.agendado._id, agora)]) } };
  }
  var nota = "Autoagendou pelo Calendly: " + Utilities.formatDate(ev.inicio, "America/Belem", "dd/MM/yyyy 'às' HH:mm") + ".";
  if (String(lead.observacoes || "").indexOf(nota) === -1) {
    fields.observacoes = { stringValue: (lead.observacoes ? lead.observacoes + "\n\n" : "") + nota };
  }
  agdGravarCru_(token, "agendamentos/" + id, fields);

  if (!lead.convertido) {
    if (!ctx.etapaVenda) throw new Error("Funil de Vendas sem etapa: o lead " + id + " foi para Agendado, mas sem oportunidade.");
    agdCriarOportunidade_(token, lead, id, ctx.etapaVenda._id, data, hora);
    agdGravarCru_(token, "agendamentos/" + id, { convertido: { booleanValue: true } });
    agdPastaDrive_(id);
    return (moveu ? "movido para Agendado" : "data gravada") + " e oportunidade criada";
  }
  cobConsultar_(token, "oportunidades", "agendamentoId", id).forEach(function (o) {
    agdGravarCru_(token, "oportunidades/" + o._id, agdCampos_({ data: data, hora: hora, updatedAt: agora }));
  });
  agdPastaDrive_(id);
  return (moveu ? "movido para Agendado" : "data atualizada") + ", oportunidade com a data nova";
}

// Evento que passou do prazo sem lead: cliente e lead nascem dele, com ID
// fixo (calendly_<hash do evento>), então rodar de novo não duplica.
function agdCriarLeadDoEvento_(token, ev, ctx) {
  var hash = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, ev.id).map(function (b) {
    var h = ((b + 256) % 256).toString(16); return h.length === 1 ? "0" + h : h;
  }).join("");
  var docId = "calendly_" + hash;
  var nome = ev.nomes[0] || ev.emails[0] || "Lead do Calendly";
  var email = ev.emails[0] || "";
  var telefone = (ev.descricao.match(/\+?\d[\d\s().-]{8,}\d/) || [""])[0].trim();
  var cliente = criarDocumentoFirestoreComId_("clientes", docId, {
    nome: nome, telefone: telefone, email: email, cpfCnpj: "", endereco: "",
    representanteNome: "", representanteCpf: "", origem: "Calendly", observacoes: ""
  });
  if (!cliente.ok && !cliente.jaExistia) throw new Error(cliente.erro);
  var lead = criarDocumentoFirestoreComId_("agendamentos", docId, {
    clienteId: docId, clienteNome: nome, telefone: telefone, email: email, data: "", hora: "", etapa: ctx.primeira._id,
    convertido: false, enviadoAgenda: false, motivoPerda: "",
    observacoes: "Agendou pelo Calendly, mas não chegou resposta do formulário com o mesmo e-mail ou celular.\n\n" + ev.titulo + "\n" + ev.descricao.slice(0, 1500),
    formCompleto: false, instagram: "", estabelecimento: null, timeComercial: null, faturamento6meses: null, faturamentoMensal: null, ondeTrava: []
  });
  if (!lead.ok && !lead.jaExistia) throw new Error(lead.erro);
  var lido = cobFsPedir_(token, "get", cobFsUrl_("agendamentos/" + docId));
  return { lead: cobDoc_(lido.json), cru: lido.json.fields || {} };
}

// gravar=false só diz no log o que faria (conferirAutoagendamento).
function agdProcessar_(gravar) {
  var props = PropertiesService.getScriptProperties();
  var feitos = {};
  try { feitos = JSON.parse(props.getProperty("AGD_CALENDLY_FEITOS") || "{}"); } catch (err) {}
  var eventos = agdEventosCalendly_();
  var novos = eventos.filter(function (ev) { return !feitos[ev.id]; });
  var relato = [];
  if (novos.length) {
    var token = fbAccessToken_(fbConfig_());
    var etapas = agdEtapas_(token, "etapasAgendamentoConfig");
    var ctx = {
      agendado: etapas.filter(function (e) { return e.entraFunilVendas === true; })[0],
      primeira: etapas[0],
      etapaVenda: agdEtapas_(token, "etapasVendaConfig")[0]
    };
    if (!ctx.agendado) throw new Error("Nenhuma etapa do Funil de Agendamento entra no Funil de Vendas (a \"Agendado\").");
    var leads = agdListarLeads_(token);
    novos.forEach(function (ev) {
      var quem = Utilities.formatDate(ev.inicio, "America/Belem", "dd/MM HH:mm") + " " + (ev.emails.join(",") || ev.titulo);
      try {
        var horas = (Date.now() - ev.criadoEm.getTime()) / 3600000;
        // Dá tempo de a resposta do Tally chegar: sem isso, quem já era lead
        // antigo teria o card velho movido antes de o novo nascer.
        if (horas < AGD_MINUTOS_ESPERA_ / 60) { relato.push(quem + ": recém-criado, espera o formulário"); return; }
        var item = agdAcharLead_(leads, ev);
        if (!item) {
          if (horas < AGD_HORAS_SEM_LEAD_) { relato.push(quem + ": sem lead ainda, espera o formulário"); return; }
          if (!gravar) { relato.push(quem + ": sem lead, criaria um a partir do evento"); return; }
          item = agdCriarLeadDoEvento_(token, ev, ctx);
        }
        if (!gravar) {
          var etapaAtual = etapas.filter(function (e) { return e._id === item.lead.etapa; })[0];
          relato.push(quem + ": lead " + item.lead._id + " (" + item.lead.clienteNome + "), hoje em " + (etapaAtual ? etapaAtual.nome : item.lead.etapa) +
            ", data " + (item.lead.data || "vazia") + " " + (item.lead.hora || "") + (item.lead.convertido ? ", já com oportunidade" : ""));
          return;
        }
        relato.push(quem + ": " + agdAplicar_(token, item, ev, ctx));
        feitos[ev.id] = ev.inicio.getTime();
      } catch (err) {
        relato.push(quem + ": ERRO " + err);
        console.error("Autoagendamento, evento " + ev.id + ": " + err);
      }
    });
  }
  if (gravar) {
    var limite = Date.now() - 2 * 24 * 3600 * 1000;
    Object.keys(feitos).forEach(function (k) { if (feitos[k] < limite) delete feitos[k]; });
    props.setProperty("AGD_CALENDLY_FEITOS", JSON.stringify(feitos));
  }
  return { eventos: eventos.length, novos: novos.length, relato: relato };
}

function autoagendamentoRotina() {
  var r = agdProcessar_(true);
  if (r.relato.length) console.log("Autoagendamento: " + r.relato.join(" | "));
}

// Rode no editor (▶): mostra as reuniões do Calendly e o lead de cada uma,
// sem gravar nada.
function conferirAutoagendamento() {
  agdEventosCalendly_().slice(0, 5).forEach(function (ev) {
    console.log(JSON.stringify({ id: ev.id, inicio: ev.inicio, criadoEm: ev.criadoEm, titulo: ev.titulo, emails: ev.emails, nomes: ev.nomes, telefones: ev.telefones, descricao: ev.descricao.slice(0, 800) }));
  });
  var r = agdProcessar_(false);
  console.log("Reuniões do Calendly na janela: " + r.eventos + ". Ainda não aplicadas: " + r.novos + ".\n" + r.relato.join("\n"));
}

// Rode uma vez no editor (▶) pra ligar a rotina.
function instalarGatilhoAutoagendamento() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "autoagendamentoRotina") return;
  }
  ScriptApp.newTrigger("autoagendamentoRotina").timeBased().everyMinutes(15).create();
}

// ══════════════ PASTA DO CLIENTE NO DRIVE + PLANILHA DE DIAGNÓSTICO ══════════════
//
// Quando o lead vira "Agendado" (arrastando no ERP ou pelo Calendly), cria
// PROSPECT > MENTORIA > NOME - EMPRESA > Planilha de diagnóstico e grava o
// link da pasta no agendamento e na oportunidade (botão "Abrir pasta no
// Drive" no cadastro). Cria na conta dona do script. Quem da equipe precisa
// abrir compartilha a pasta PROSPECT com essas pessoas no Drive.
//
// Idempotente: se o lead já tem pasta, devolve a que existe. Campo que o
// CRM não tem fica em branco; nada é inventado. Escopo novo: spreadsheets
// (appsscript.json). Depois de colar, rode "autorizar" uma vez no editor.

var DRV_COR_VERDE_ = "#00ff00";
var DRV_COR_AZUL_ = "#1155cc";
var DRV_LABEL_ESTAB_ = { ponto_fixo: "Ponto fixo", remoto_online: "Remoto/Online" };
var DRV_LABEL_TIME_ = { "0_1": "0 a 1 vendedores", ate_2: "Até 2 vendedores", ate_3: "Até 3 vendedores", equipe: "Equipe comercial" };
var DRV_LABEL_FAT_MES_ = {
  ate_150k: "Abaixo de R$ 150 mil", "150k_300k": "De R$ 150 mil a menos de R$ 300 mil",
  "300k_700k": "De R$ 300 mil a R$ 700 mil", acima_700k: "Acima de R$ 700 mil"
};

function acaoCriarPastaCliente_(agendamentoId) {
  if (!agendamentoId) return { ok: false, erro: "Falta o ID do agendamento." };
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var token = fbAccessToken_(fbConfig_());
    var lead = cobLer_(token, "agendamentos/" + agendamentoId);
    if (!lead) return { ok: false, erro: "Agendamento não encontrado." };
    if (lead.pastaDriveId) {
      try {
        var existente = DriveApp.getFolderById(lead.pastaDriveId);
        return { ok: true, jaExistia: true, pastaUrl: existente.getUrl(), planilhaUrl: lead.planilhaDriveUrl || "" };
      } catch (err) { /* pasta apagada: cria de novo abaixo */ }
    }
    var linhas = drvLinhasObservacoes_(lead.observacoes);
    var empresa = drvAcharEmpresa_(linhas);
    var nomePasta = drvNomePasta_(lead.clienteNome, empresa);

    // A pasta dos clientes (MENTORIA > PROSPECTS) mora no Drive do
    // expansao.viegas, compartilhada como editor com a conta dona do script.
    // O ID fica em Script Properties.
    var idMentoria = PropertiesService.getScriptProperties().getProperty("DRIVE_MENTORIA_FOLDER_ID");
    if (!idMentoria) return { ok: false, erro: "Falta a Script Property DRIVE_MENTORIA_FOLDER_ID (pasta PROSPECTS, dentro da MENTORIA, no Drive do expansao.viegas)." };
    var mentoria = DriveApp.getFolderById(idMentoria);
    var pasta = drvPastaFilha_(mentoria, nomePasta);
    var planilha = drvPlanilhaDaPasta_(pasta, nomePasta);
    drvPreencherPlanilha_(planilha, lead, linhas, empresa);

    var dados = { pastaDriveId: pasta.getId(), pastaDriveUrl: pasta.getUrl(), planilhaDriveUrl: planilha.getUrl() };
    cobGravar_(token, "agendamentos/" + agendamentoId, dados);
    cobConsultar_(token, "oportunidades", "agendamentoId", agendamentoId).forEach(function (o) {
      cobGravar_(token, "oportunidades/" + o._id, dados);
    });
    return { ok: true, pastaUrl: dados.pastaDriveUrl, planilhaUrl: dados.planilhaDriveUrl };
  } finally {
    lock.releaseLock();
  }
}

function drvPastaFilha_(pai, nome) {
  var it = pai.getFoldersByName(nome);
  return it.hasNext() ? it.next() : pai.createFolder(nome);
}

function drvNomePasta_(cliente, empresa) {
  var limpa = function (s) { return String(s || "").replace(/[\\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim().toUpperCase(); };
  var c = limpa(cliente) || "SEM NOME", e = limpa(empresa);
  return e ? c + " - " + e : c;
}

// "Pergunta: resposta", uma por linha, como o webhook grava nas observações.
// O que não tem esse formato (notas da equipe) entra com pergunta vazia.
function drvLinhasObservacoes_(obs) {
  var itens = [];
  String(obs || "").split("\n").forEach(function (l) {
    l = l.trim();
    if (!l) return;
    var i = l.indexOf(": ");
    if (i > 0 && i < 200 && !/^(Formulário|Status|UTM)$/.test(l.slice(0, i))) itens.push({ pergunta: l.slice(0, i), resposta: l.slice(i + 2).trim(), usada: false });
    else itens.push({ pergunta: "", resposta: l, usada: false });
  });
  return itens;
}

function drvAcharResposta_(linhas, regex, excluir) {
  for (var i = 0; i < linhas.length; i++) {
    var p = linhas[i].pergunta;
    if (p && regex.test(p) && !(excluir && excluir.test(p))) { linhas[i].usada = true; return linhas[i].resposta; }
  }
  return "";
}

function drvAcharEmpresa_(linhas) {
  var r = drvAcharResposta_(linhas, /empresa|negócio|negocio/i, /faturamento|funcion|tempo|vendedor|problema|desafio|equipe|cidade|site|instagram/i);
  return r.length <= 60 ? r : "";
}

// Procura uma planilha já criada na pasta; senão cria uma.
function drvPlanilhaDaPasta_(pasta, nomePasta) {
  var nome = "Planilha de diagnóstico - " + nomePasta;
  var it = pasta.getFilesByName(nome);
  if (it.hasNext()) return SpreadsheetApp.open(it.next());
  var ss = SpreadsheetApp.create(nome);
  var arq = DriveApp.getFileById(ss.getId());
  pasta.addFile(arq);
  DriveApp.getRootFolder().removeFile(arq);
  return ss;
}

function drvPreencherPlanilha_(ss, lead, linhas, empresa) {
  var sh = ss.getSheets()[0];
  sh.setName("Diagnóstico");
  sh.clear();
  var R = [];
  var titulo = function (t) { R.push({ t: t, tipo: "titulo" }); };
  var secao = function (t, cor) { R.push({ t: t, tipo: "secao", cor: cor }); };
  var linha = function (t, forte) { R.push({ t: t, tipo: forte ? "forte" : "linha" }); };
  var campo = function (rotulo, valor) { linha(rotulo + ": " + (valor || "")); };

  var achar = function (re, ex) { return drvAcharResposta_(linhas, re, ex); };
  var cidade = achar(/cidade|estado|onde (fica|você mora|voce mora)/i);
  var socio = achar(/sócio|socio/i);
  var func = achar(/funcion|colaborador/i);
  var tempo = achar(/tempo de (mercado|empresa|atua)|há quanto tempo|anos de/i);
  var gestor = achar(/gestor comercial|gerente comercial/i);
  var motivo = achar(/motivo|por que (procur|busc)|o que (te|o) (trouxe|levou)/i);

  titulo("CHECKLIST CONSULTORIA GRÁTIS");
  secao("● RAPPORT:", DRV_COR_VERDE_);
  linha(drvNomePasta_(lead.clienteNome, empresa), true);
  campo("Cidade/Estado", cidade);
  campo("Sócio", socio);
  campo("Funcionários", func);
  campo("Tempo de mercado", tempo);
  campo("Ponto fixo ou remoto", DRV_LABEL_ESTAB_[lead.estabelecimento] || "");
  campo("Time comercial", DRV_LABEL_TIME_[lead.timeComercial] || "");
  campo("Gestor comercial", gestor);
  campo("Faturamento por mês", DRV_LABEL_FAT_MES_[lead.faturamentoMensal] || "");
  linha(""); linha("");

  secao("● MOTIVO DELE ESTAR AQUI:", DRV_COR_AZUL_);
  campo("Motivo", motivo);
  campo("Principais dificuldades", Array.isArray(lead.ondeTrava) ? lead.ondeTrava.join("; ") : "");
  linha(""); linha("");

  secao("● DIAGNÓSTICO:", DRV_COR_VERDE_);
  linha(""); linha(""); linha(""); linha("");

  // Formato da planilha modelo: coluna A com ~545 px, título Arial 15 em
  // negrito, faixas Arial 11 com borda fina, linhas Calibri 11 só com borda à direita.
  sh.setColumnWidth(1, 545);
  var preto = "#000000", fino = SpreadsheetApp.BorderStyle.SOLID, grosso = SpreadsheetApp.BorderStyle.SOLID_MEDIUM;
  R.forEach(function (r, i) {
    var cel = sh.getRange(i + 1, 1);
    cel.setValue(r.t).setVerticalAlignment("middle");
    if (r.tipo === "titulo") {
      cel.setFontFamily("Arial").setFontSize(15).setFontWeight("bold").setHorizontalAlignment("center").setWrap(false)
        .setBorder(true, true, true, true, false, false, preto, grosso);
    } else if (r.tipo === "secao") {
      cel.setFontFamily("Arial").setFontSize(11).setFontWeight("bold").setBackground(r.cor).setWrap(true)
        .setBorder(true, true, true, true, false, false, preto, fino);
    } else {
      cel.setFontFamily("Calibri").setFontSize(11).setFontWeight(r.tipo === "forte" ? "bold" : "normal").setWrap(true)
        .setBorder(false, false, false, true, false, false, preto, fino);
    }
  });
  SpreadsheetApp.flush();
}

// Pasta no Drive: falhar aqui não pode desfazer o agendamento.
function agdPastaDrive_(leadId) {
  try {
    var r = acaoCriarPastaCliente_(leadId);
    if (!r.ok) console.error("Pasta do Drive, lead " + leadId + ": " + r.erro);
  } catch (err) { console.error("Pasta do Drive, lead " + leadId + ": " + err); }
}

// Rode no editor (▶): cria a pasta do lead cujo ID está na Script Property
// TESTE_AGENDAMENTO_ID e mostra o resultado no log.
function testarPastaCliente() {
  var id = PropertiesService.getScriptProperties().getProperty("TESTE_AGENDAMENTO_ID");
  console.log(JSON.stringify(acaoCriarPastaCliente_(id)));
}

// Rode no editor (▶): confirma que a conta do script enxerga a pasta
// MENTORIA configurada e pode criar dentro dela (não cria nada).
function verificarPastaMentoria() {
  var id = PropertiesService.getScriptProperties().getProperty("DRIVE_MENTORIA_FOLDER_ID");
  var pasta = DriveApp.getFolderById(id);
  console.log("Pasta: " + pasta.getName() + " | dono: " + (pasta.getOwner() ? pasta.getOwner().getEmail() : "?") + " | URL: " + pasta.getUrl());
}

// Rode no editor (▶): leads que ganharam pasta antes de a pasta de destino
// estar configurada (ficaram no Drive da conta do script) são MOVIDOS para a
// pasta configurada. O ID da pasta não muda, então links e o que a equipe
// já escreveu na planilha continuam valendo.
function migrarPastasParaDestino() {
  var destino = DriveApp.getFolderById(PropertiesService.getScriptProperties().getProperty("DRIVE_MENTORIA_FOLDER_ID"));
  var token = fbAccessToken_(fbConfig_());
  cobListar_(token, "agendamentos").forEach(function (lead) {
    if (!lead.pastaDriveId) return;
    try {
      var pasta = DriveApp.getFolderById(lead.pastaDriveId);
      var jaEsta = false, pais = pasta.getParents();
      while (pais.hasNext()) if (pais.next().getId() === destino.getId()) jaEsta = true;
      if (jaEsta) { console.log(lead.clienteNome + ": já está no destino"); return; }
      pasta.moveTo(destino);
      console.log(lead.clienteNome + ": movida para " + destino.getName());
    } catch (err) { console.error(lead.clienteNome + ": " + err); }
  });
}

// ══════════════ CLIENTES PARA CHAMAR: LOTE DO DIA E AVISOS (2026-12-23) ══════════════
//
// Como o supervisor de vendas da Solar Green: de segunda a sexta, às 9h, até
// CHA_LIMITE_LOTE_ clientes sem data marcada entram na lista "Para chamar
// hoje" (campo loteDia do card), divididos entre as etapas. Lá o limite é por
// vendedor; aqui o lead não tem dono, então é um lote só para a equipe. Quem
// não for chamado volta a concorrer no próximo dia útil; quem for ganha data
// e sai da fila.
//
// Às 9h sai uma notificação só, com o total do dia. Contato com hora marcada
// avisa na hora. Roda dentro da cobrancaRotina (gatilho de 15 em 15 min).
//
// As regras de etapa e de data repetem as do contatos.js, que o Apps Script
// não consegue importar; tests/lote.test.mjs falha se as duas divergirem.

var CHA_LIMITE_LOTE_ = 40;
var CHA_HORA_ = 9;
var CHA_HORA_FIM_ = 17; // rotina parada às 9h ainda monta o lote até as 17h

function chaNormalizar_(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
}
function chaPrimeiroNome_(nome) {
  var p = String(nome || "").trim().split(/\s+/)[0] || "";
  return p ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : "o cliente";
}
function chaSemana_(iso) { return new Date(iso + "T12:00:00Z").getUTCDay(); }
function chaDiaSemContato_(iso) {
  return chaSemana_(iso) === 0 || ["12-24", "12-25", "01-01"].indexOf(iso.slice(5)) !== -1;
}
function chaEtapaPede_(etapa) { return !!etapa && !etapa.perda && !etapa.ganho && !etapa.fechamento && !etapa.entraFunilVendas; }
function chaEhReuniao_(colecao, etapa) { return colecao === "oportunidades" && chaNormalizar_(etapa.nome) === "reuniao agendada"; }

// Quando falar com o card: { data, hora } ou null (quandoFalar do contatos.js).
function chaQuando_(colecao, card, etapa, hoje) {
  if (!chaEtapaPede_(etapa) || card.perdida || card.fechada) return null;
  if (card.proximoContatoData) return { data: card.proximoContatoData, hora: card.proximoContatoHora || "" };
  if (!chaEhReuniao_(colecao, etapa) || !card.data || card.data < hoje) return null;
  var c = card.contatosSeq && card.contatosSeq.reuniao;
  var feitos = c && c.ref === String(card.data || "") + " " + String(card.hora || "") ? Number(c.n) || 0 : 0;
  if (feitos === 0) return { data: hoje, hora: "" };
  if (feitos !== 1) return null;
  var m = /^(\d{1,2}):(\d{2})/.exec(card.hora || "");
  return { data: card.data, hora: m ? ("0" + Math.max(0, Number(m[1]) - 1)).slice(-2) + ":" + m[2] : "" };
}

// Itens { colecao, card, etapa, temTelefone } sem data marcada, na ordem de
// escolha: uma rodada pega o mais antigo de cada etapa, a próxima o segundo.
// Sem telefone vai para o fim, senão ocuparia as vagas todo dia sem dar para
// chamar. Reunião fica fora: a data dela é a da própria reunião.
function chaMontarLote_(itens, hoje, vagas) {
  var escolhidos = [];
  [true, false].forEach(function (comTelefone) {
    var porEtapa = {};
    itens.forEach(function (i) {
      if (!!i.temTelefone !== comTelefone || i.card.perdida || i.card.fechada || !chaEtapaPede_(i.etapa)) return;
      if (i.card.proximoContatoData || i.card.loteDia === hoje || chaEhReuniao_(i.colecao, i.etapa)) return;
      var k = i.colecao + "/" + i.card.etapa;
      (porEtapa[k] = porEtapa[k] || []).push(i);
    });
    function entrada(i) { return String(i.card.dataEntrouEtapa || i.card.createdAt || ""); }
    function ordem(a, b) { return entrada(a) < entrada(b) ? -1 : entrada(a) > entrada(b) ? 1 : a.card._id < b.card._id ? -1 : 1; }
    var grupos = Object.keys(porEtapa).map(function (k) { return porEtapa[k].sort(ordem); }).sort(function (a, b) { return ordem(a[0], b[0]); });
    for (var rodada = 0, pegou = true; pegou && escolhidos.length < vagas; rodada++) {
      pegou = false;
      for (var g = 0; g < grupos.length && escolhidos.length < vagas; g++) {
        if (grupos[g][rodada]) { escolhidos.push(grupos[g][rodada]); pegou = true; }
      }
    }
  });
  return escolhidos;
}

// Coleção inteira, de 300 em 300 (cobListar_ para na primeira página).
function chaListar_(token, colecao) {
  var saida = [], pagina = "";
  do {
    var r = cobFsPedir_(token, "get", cobFsUrl_(colecao) + "?pageSize=300" + (pagina ? "&pageToken=" + encodeURIComponent(pagina) : ""));
    saida = saida.concat((r.json.documents || []).map(cobDoc_));
    pagina = r.json.nextPageToken || "";
  } while (pagina);
  return saida;
}
function chaEtapas_(token) {
  var saida = { agendamentos: {}, oportunidades: {} };
  chaListar_(token, "etapasAgendamentoConfig").forEach(function (e) { saida.agendamentos[e._id] = e; });
  chaListar_(token, "etapasVendaConfig").forEach(function (e) { saida.oportunidades[e._id] = e; });
  return saida;
}
function chaTemTelefone_(card, cliente) {
  return !!cobTelefone_(card.telefone) || !!(cliente && cobTelefone_(cliente.telefone));
}
// O lead voltou para Reagendar e a oportunidade ainda tem a data velha: quem
// lembra é o card do Agendamento (esperandoRemarcar do app.js).
function chaEsperandoRemarcar_(colecao, card, etapa, lead, etapas) {
  return !!etapa && chaEhReuniao_(colecao, etapa) && !!lead && chaEtapaPede_(etapas.agendamentos[lead.etapa]);
}

// Leads que a tela mostra em Ganho: têm contrato ativo, mas no banco seguem na
// etapa antiga. Mesma ligação do ganhos.js: o lead da oportunidade do contrato
// ou o mais recente do cliente criado até a data do contrato.
function chaLeadsGanhos_(contratos, leads, oportunidades) {
  function dia(iso) { return iso ? Utilities.formatDate(new Date(iso), "America/Belem", "yyyy-MM-dd") : ""; }
  var existe = {}, daOportunidade = {}, ganhos = {};
  leads.forEach(function (l) { existe[l._id] = true; });
  oportunidades.forEach(function (o) { if (o.agendamentoId) daOportunidade[o._id] = o.agendamentoId; });
  contratos.forEach(function (c) {
    if (c.status === "cancelado") return;
    var id = c.oportunidadeId ? daOportunidade[c.oportunidadeId] : "";
    if (!existe[id]) {
      var data = c.dataContrato || String(c.dataGeracao || "").slice(0, 10);
      var candidatos = c.clienteId ? leads.filter(function (l) { return l.clienteId === c.clienteId && dia(l.createdAt) <= data; }) : [];
      candidatos.sort(function (a, b) { return dia(b.createdAt).localeCompare(dia(a.createdAt)); });
      id = candidatos.length ? candidatos[0]._id : "";
    }
    if (id) ganhos[id] = true;
  });
  return ganhos;
}

function chamarRotina_(cfg, token, hoje) {
  if (chaDiaSemContato_(hoje)) return;
  var agora = new Date();
  var hora = Number(Utilities.formatDate(agora, "America/Belem", "H"));
  var props = PropertiesService.getScriptProperties();
  if (hora >= CHA_HORA_ && hora < CHA_HORA_FIM_ && props.getProperty("CHA_ULTIMO_DIA") !== hoje) {
    chaAbrirDia_(cfg, token, hoje);
    props.setProperty("CHA_ULTIMO_DIA", hoje);
  }
  if (hora >= 7 && hora < 21) chaAvisarNaHora_(cfg, token, hoje, agora, props);
}

// Uma vez por dia: separa o lote (seg. a sex.) e manda o total. Se cair no
// meio, a próxima rodada completa: quem já tem loteDia de hoje conta na vaga.
function chaAbrirDia_(cfg, token, hoje) {
  var etapas = chaEtapas_(token), leads = {}, clientes = {}, itens = [];
  chaListar_(token, "clientes").forEach(function (c) { clientes[c._id] = c; });
  var cards = { agendamentos: chaListar_(token, "agendamentos"), oportunidades: chaListar_(token, "oportunidades") };
  var ganhos = chaLeadsGanhos_(chaListar_(token, "contratos"), cards.agendamentos, cards.oportunidades);
  ["agendamentos", "oportunidades"].forEach(function (colecao) {
    cards[colecao].forEach(function (card) {
      if (colecao === "agendamentos") {
        if (ganhos[card._id]) return;
        leads[card._id] = card;
      }
      itens.push({ colecao: colecao, card: card, etapa: etapas[colecao][card.etapa], temTelefone: chaTemTelefone_(card, clientes[card.clienteId]) });
    });
  });
  var semana = chaSemana_(hoje);
  if (semana >= 1 && semana <= 5) {
    var vagas = CHA_LIMITE_LOTE_ - itens.filter(function (i) { return i.card.loteDia === hoje; }).length;
    chaMontarLote_(itens, hoje, vagas).forEach(function (i) {
      cobGravar_(token, i.colecao + "/" + i.card._id, { loteDia: hoje });
      i.card.loteDia = hoje;
    });
  }
  var comData = 0, doLote = 0;
  itens.forEach(function (i) {
    if (!chaEtapaPede_(i.etapa) || i.card.perdida || i.card.fechada) return;
    if (chaEsperandoRemarcar_(i.colecao, i.card, i.etapa, leads[i.card.agendamentoId], etapas)) return;
    var q = chaQuando_(i.colecao, i.card, i.etapa, hoje);
    if (q) { if (q.data <= hoje) comData++; } else if (i.card.loteDia === hoje) doLote++;
  });
  var total = comData + doLote;
  if (!total) return;
  cobEnviarPush_(cfg, {
    titulo: total + (total === 1 ? " cliente para chamar hoje" : " clientes para chamar hoje"),
    corpo: (comData && doLote ? comData + " com data marcada e " + doLote + " do lote do dia. " : "") + "Toque para abrir a lista com a mensagem pronta.",
    url: COB_ERP_URL_ + "?chamar=1", tag: "chamar_" + hoje
  }, "funis");
}

// Contato de hoje com hora marcada: avisa uma vez, na rodada mais próxima.
function chaAvisarNaHora_(cfg, token, hoje, agora, props) {
  var itens = [], vistos = {};
  function juntar(colecao, campo) {
    cobConsultar_(token, colecao, campo, hoje).forEach(function (card) {
      if (vistos[card._id]) return;
      vistos[card._id] = true;
      itens.push({ colecao: colecao, card: card });
    });
  }
  juntar("agendamentos", "proximoContatoData");
  juntar("oportunidades", "proximoContatoData");
  juntar("oportunidades", "data");
  if (!itens.length) return;
  var etapas = chaEtapas_(token);
  var minutos = Number(Utilities.formatDate(agora, "America/Belem", "H")) * 60 + Number(Utilities.formatDate(agora, "America/Belem", "m"));
  var guardado = String(props.getProperty("CHA_AVISADOS") || "").split("|");
  var avisados = guardado[0] === hoje ? guardado.slice(1) : [];
  itens.forEach(function (i) {
    var etapa = etapas[i.colecao][i.card.etapa];
    var q = chaQuando_(i.colecao, i.card, etapa, hoje);
    if (!q || q.data !== hoje || !/^\d{2}:\d{2}/.test(q.hora)) return;
    var falta = Number(q.hora.slice(0, 2)) * 60 + Number(q.hora.slice(3, 5)) - minutos;
    if (falta > 10 || falta <= -60) return;
    var chave = i.card._id + "@" + q.hora;
    if (avisados.indexOf(chave) !== -1) return;
    if (chaEhReuniao_(i.colecao, etapa) && i.card.agendamentoId &&
        chaEsperandoRemarcar_(i.colecao, i.card, etapa, cobLer_(token, "agendamentos/" + i.card.agendamentoId), etapas)) return;
    if (i.colecao === "agendamentos" && i.card.clienteId && chaLeadsGanhos_(
      cobConsultar_(token, "contratos", "clienteId", i.card.clienteId),
      cobConsultar_(token, "agendamentos", "clienteId", i.card.clienteId),
      cobConsultar_(token, "oportunidades", "clienteId", i.card.clienteId))[i.card._id]) return;
    avisados.push(chave);
    props.setProperty("CHA_AVISADOS", [hoje].concat(avisados).join("|"));
    cobEnviarPush_(cfg, {
      titulo: "Falar com " + chaPrimeiroNome_(i.card.clienteNome) + " às " + q.hora,
      corpo: etapa.nome + ". Toque para abrir a mensagem pronta.",
      url: COB_ERP_URL_ + "?card=" + i.colecao + "_" + i.card._id, tag: "chamar_" + i.card._id
    }, "funis");
  });
}
