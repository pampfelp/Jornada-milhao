// node tests/contatos.test.mjs
import assert from "node:assert/strict";
import * as C from "../contatos.js";

const ts = (ms) => ({ toMillis: () => ms });
const novo = { nome: "Novo Lead" }, tent = { nome: "Tentativa de Contato" }, reuniao = { nome: "Reunião Agendada" };
const card = { clienteNome: "JOÃO da Silva", etapa: "a", dataEntrouEtapa: ts(1) };
const H = { hoje: "2026-12-23" };

// Novo Lead e Tentativa dividem a mesma cadência: mudar de etapa não recomeça.
assert.equal(C.sequenciaDaEtapa("agendamentos", novo), "cadencia");
assert.equal(C.sequenciaDaEtapa("agendamentos", tent), "cadencia");
assert.equal(C.sequenciaDaEtapa("agendamentos", { nome: "Qualificação" }), "qualificacao");
assert.equal(C.sequenciaDaEtapa("oportunidades", { nome: "Etapa nova" }), "outra");
assert.equal(C.contatosFeitos("cadencia", { ...card, etapa: "b", dataEntrouEtapa: ts(9), contatosSeq: { cadencia: { n: 3, ref: "" } } }), 3);

// As outras recomeçam quando o card volta pra etapa; a reunião, quando muda a data.
const q = { ...card }; q.contatosSeq = { qualificacao: { n: 1, ref: C.referenciaDaSequencia("qualificacao", q) } };
assert.equal(C.contatosFeitos("qualificacao", q), 1);
assert.equal(C.contatosFeitos("qualificacao", { ...q, dataEntrouEtapa: ts(2) }), 0);
const r = { ...card, data: "2026-12-28", hora: "10:00" };
r.contatosSeq = { reuniao: { n: 2, ref: C.referenciaDaSequencia("reuniao", r) } };
assert.equal(C.contatosFeitos("reuniao", r), 2);
assert.equal(C.contatosFeitos("reuniao", { ...r, data: "2026-12-29" }), 0);

// Calendário do roteiro, começando em 22 e em 23/12.
const calendario = (d) => { const o = [d]; for (let n = 1; n < 7; n++) o.push(C.proximaData("cadencia", n, o[n - 1])); return o.map((x) => x.slice(8)).join(" "); };
assert.equal(calendario("2026-12-22"), "22 23 26 28 29 30 31");
assert.equal(calendario("2026-12-23"), "23 26 28 29 30 31 31");
assert.equal(C.proximaData("cadencia", 7, "2026-12-31"), "");
assert.equal(C.somarDias("2026-12-31", 1), "2027-01-02");

// Textos.
assert.equal(C.totalDePassos("cadencia"), 7);
const m1 = C.montarContato("cadencia", 1, card, H);
assert.deepEqual(m1.variantes.map((v) => v.nome), ["Juliana", "Benedito, completa", "Benedito, curta"]);
assert.match(m1.variantes[0].texto, /^Oi, João, tudo bem\? Aqui é a Juliana/);
assert.deepEqual(C.faltaPreencher(m1.variantes[0].texto), []);
assert.deepEqual(C.faltaPreencher(C.montarContato("cadencia", 5, card, H).variantes[0].texto), ["[vagas]"]);
assert.deepEqual(C.faltaPreencher(C.montarContato("cadencia", 4, card, H).variantes[0].assunto), ["[empresa]"]);
// Depois de 31/12 o texto das vagas de janeiro não sai mais.
const venc = C.montarContato("cadencia", 1, card, { hoje: "2027-01-02" }).variantes[0];
assert.deepEqual([venc.venceu, venc.texto], [true, ""]);
assert.notEqual(C.montarContato("cadencia", 6, card, { hoje: "2027-01-02" }).variantes[0].texto, "");
// Reunião com e sem data.
assert.match(C.montarContato("reuniao", 1, r, H).variantes[0].texto, /^Fechado, João: segunda, 28\/12, às 10:00, por vídeo/);
assert.deepEqual(C.faltaPreencher(C.montarContato("reuniao", 1, card, H).variantes[0].texto), ["[dia]", "[hora]"]);
// Fast Start, etapa sem texto e número além do fim: caixa vazia, sem quebrar.
assert.equal(C.montarContato("cadencia", 1, card, { ...H, jornada: false }).variantes[0].texto, "");
assert.equal(C.montarContato("retomar", 4, card, H).variantes[0].texto, "");
// Etapas fora do roteiro: três contatos, dois dias entre eles.
for (const s of ["qualificacao", "retomar", "reagendar", "followup", "negociacao"]) {
  assert.equal(C.totalDePassos(s), 3);
  for (let n = 1; n <= 3; n++) assert.match(C.montarContato(s, n, card, { hoje: "2027-02-01" }).variantes[0].texto, n === 1 && s === "qualificacao" ? /^Claro!/ : /João/);
}
assert.equal(C.proximaData("retomar", 1, "2026-12-28"), "2026-12-30");
assert.deepEqual(C.faltaPreencher(C.montarContato("reagendar", 1, r, H).variantes[0].texto), ["[dia]", "[hora]"]);
// Quem faltou à reunião de 24/12: textos próprios até 31/12, só em Reagendar e
// só enquanto a data é essa. A contagem é a mesma de Reagendar.
const ra = { nome: "Reagendar" }, faltou = { clienteNome: "JOÃO", etapa: "ra", dataEntrouEtapa: ts(9), data: "2026-12-24", contatosSeq: { reagendar: { n: 1, ref: "ra 9" } } };
const seqEm = (hoje, x = {}, e = ra) => C.sequenciaDoCard("agendamentos", { ...faltou, ...x }, e, hoje);
assert.deepEqual([seqEm("2026-12-28"), seqEm("2026-12-31"), seqEm("2027-01-01"), seqEm("2026-12-28", { data: "2026-12-30" }), seqEm("2026-12-28", {}, novo)], ["reagendarNatal", "reagendarNatal", "reagendar", "reagendar", "cadencia"]);
assert.equal(C.contatosFeitos("reagendarNatal", faltou), 1);
assert.equal(C.totalDePassos("reagendarNatal"), 4);
const natal = (n, hoje) => C.montarContato("reagendarNatal", n, faltou, { hoje }).variantes[0];
assert.match(natal(1, "2026-12-28").texto, /^Oi, João! .*nesta quinta, dia 31/s);
assert.equal(natal(2, "2026-12-29").canal, "ligacao");
assert.match(natal(3, "2026-12-30").texto, /janeiro amanhã/);
for (const n of [1, 3, 4]) assert.match(natal(n, "2026-12-31").texto, /Hoje é o último dia/);
assert.equal(natal(2, "2026-12-31").canal, "ligacao");
assert.deepEqual([[1, "28"], [2, "28"], [2, "29"], [2, "30"], [3, "30"], [3, "31"], [4, "31"]].map(([n, d]) => C.proximaData("reagendarNatal", n, "2026-12-" + d)),
  ["2026-12-29", "2026-12-30", "2026-12-30", "2026-12-31", "2026-12-31", "2027-01-04", "2027-01-04"]);
assert.equal(C.montarContato("outra", 4, card, H).variantes[0].canal, "whatsapp");
assert.equal(C.montarContato("cadencia", 8, card, H).variantes[0].texto, "");
// Último aviso só no dia 29.
assert.match(C.montarContato("followup", 1, card, { hoje: "2026-12-29" }).variantes[0].texto, /fecha em dois dias/);
assert.doesNotMatch(C.montarContato("followup", 1, card, { hoje: "2026-12-30" }).variantes[0].texto, /fecha em dois dias/);
// Sem nome.
assert.equal(C.preencher("Oi, {nome}, tudo bem?", {}), "Oi, tudo bem?");
assert.equal(C.preencher("{nome}, só uma pergunta", {}), "Só uma pergunta");
// Nada de emoji nem campo esquecido.
for (const s of Object.values(C.SEQUENCIAS)) for (const p of s.passos) for (const v of p.variantes) {
  assert.doesNotMatch(v.texto, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(C.preencher(v.texto, r), /[{}]/);
  assert.ok(C.CANAIS[v.canal]);
}

// Quando falar.
assert.equal(C.quandoFalar("agendamentos", card, novo, H.hoje), null);
assert.deepEqual(C.quandoFalar("agendamentos", { ...card, proximoContatoData: "2026-12-26" }, novo, H.hoje), { data: "2026-12-26", hora: "" });
assert.equal(C.quandoFalar("agendamentos", { ...card, proximoContatoData: "2026-12-26" }, { nome: "Perdido", perda: true }, H.hoje), null);
assert.equal(C.quandoFalar("agendamentos", { ...card, proximoContatoData: "2026-12-26" }, { nome: "Agendado", entraFunilVendas: true }, H.hoje), null);
const semContato = { ...r, contatosSeq: {} };
assert.deepEqual(C.quandoFalar("oportunidades", semContato, reuniao, H.hoje), { data: H.hoje, hora: "" });
const confirmado = { ...r, contatosSeq: { reuniao: { n: 1, ref: C.referenciaDaSequencia("reuniao", r) } } };
assert.deepEqual(C.quandoFalar("oportunidades", confirmado, reuniao, H.hoje), { data: "2026-12-28", hora: "09:00" });
assert.equal(C.quandoFalar("oportunidades", r, reuniao, H.hoje), null);
assert.equal(C.quandoFalar("oportunidades", { ...semContato, data: "2026-11-10" }, reuniao, H.hoje), null);

// Telefone montado por pedaços: nada de número real no repositório.
const F = "8888" + "1000";
assert.equal(C.telefoneWa("(91) 9" + F), "55919" + F);
assert.equal(C.telefoneWa("+55 91 " + F), "55919" + F);
assert.equal(C.telefoneWa("9999"), "");
console.log("contatos: ok");

// Aba Lembretes/Supervisão.
{
  const h = "2026-12-23", s = (x, e = tent) => C.situacaoDoLembrete({ ...card, ...x }, e, C.quandoFalar("agendamentos", { ...card, ...x }, e, h), h, "10:00");
  const feito = { lembreteFeito: { dia: h, hora: "09:30", nome: "Ana" } };
  assert.equal(s({}), null);
  assert.equal(s({ loteDia: h }), "pendente");
  assert.equal(s({ loteDia: "2026-12-22" }), null);
  assert.equal(s({ proximoContatoData: "2026-12-22" }), "pendente");
  assert.equal(s({ proximoContatoData: h }), "pendente");
  assert.equal(s({ proximoContatoData: h, proximoContatoHora: "14:00" }), "depois");
  assert.equal(s({ proximoContatoData: "2026-12-26" }), null);
  assert.equal(s({ proximoContatoData: "2026-12-26", ...feito }), "feito");
  assert.equal(s({ loteDia: h, proximoContatoData: "2026-12-26" }), "feito");
  assert.equal(s({ loteDia: h, ...feito }), "feito"); // 7º contato: fica sem data
  assert.equal(s({ loteDia: h }, { nome: "Perdido", perda: true }), "feito");
  assert.equal(s({ proximoContatoData: h, proximoContatoHora: "16:00", ...feito }), "depois"); // falar de novo no mesmo dia
}

// Contato registrado: Novo Lead vai para Tentativa de Contato; as outras ficam.
{
  const etapas = [["nl", "Novo Lead"], ["tc", "Tentativa de Contato"], ["rc", "Retomar Contato"], ["ql", "Qualificação"], ["pa", "Perdido"]].map(([id, nome], i) => ({ id, nome, ordem: i + 1 }));
  assert.deepEqual(etapas.map((e) => C.etapaDepoisDoContato(e, etapas)?.id || null), ["tc", null, null, null, null]);
  assert.equal(C.etapaDepoisDoContato(etapas[0], [etapas[0]]), null);
  assert.equal(C.etapaDepoisDoContato(undefined, etapas), null);
}
