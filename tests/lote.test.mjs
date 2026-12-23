// node tests/lote.test.mjs
// Lote do dia e avisos do Code.gs, com banco, relógio e push falsos.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import * as C from "../contatos.js";
import { ligarContratosAosLeads } from "../ganhos.js";

let agora, props, banco, pushes, gravacoes;
const ctx = vm.createContext({
  console,
  Utilities: { formatDate: (d, fuso, f) => {
    const b = new Date(d.getTime() - 3 * 3600e3).toISOString(); // Belém
    return f === "H" ? String(Number(b.slice(11, 13))) : f === "m" ? String(Number(b.slice(14, 16))) : b.slice(0, 10);
  } },
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) }
});
vm.runInContext(fs.readFileSync(new URL("../Code.gs", import.meta.url), "utf8"), ctx);
vm.runInContext("Date = class extends Date { constructor(...a) { if (a.length) super(...a); else super(agoraMs()); } }", Object.assign(ctx, { agoraMs: () => agora }));
Object.assign(ctx, {
  chaListar_: (t, col) => Object.values(banco[col] || {}),
  cobConsultar_: (t, col, campo, valor) => Object.values(banco[col] || {}).filter((d) => d[campo] === valor),
  cobLer_: (t, caminho) => { const [c, id] = caminho.split("/"); return banco[c][id] || null; },
  cobGravar_: (t, caminho, dados) => { const [c, id] = caminho.split("/"); Object.assign(banco[c][id], dados); gravacoes.push([caminho, dados]); },
  cobEnviarPush_: (cfg, msg, area) => { pushes.push({ ...msg, area }); }
});

const por = (l) => Object.fromEntries(l.map((d) => [d._id, d]));
const TEL = "91" + "9" + "88881000";
const etapasAg = [["nl", "Novo Lead"], ["tc", "Tentativa de Contato"], ["rc", "Retomar Contato"], ["ag", "Agendado", { entraFunilVendas: true }], ["ra", "Reagendar"], ["ga", "Ganho", { ganho: true }], ["pa", "Perdido", { perda: true }]];
const etapasVe = [["re", "Reunião Agendada"], ["fu", "Follow Up"], ["fe", "Fechado", { fechamento: true }]];
const cfg = (l) => por(l.map(([_id, nome, x]) => ({ _id, nome, ...x })));
function novoBanco(agendamentos, oportunidades = []) {
  props = {}; pushes = []; gravacoes = [];
  banco = { etapasAgendamentoConfig: cfg(etapasAg), etapasVendaConfig: cfg(etapasVe), clientes: por([{ _id: "c1", telefone: TEL }]), agendamentos: por(agendamentos), oportunidades: por(oportunidades) };
}
const lead = (n, x = {}) => ({ _id: "l" + String(n).padStart(3, "0"), clienteNome: "JOÃO " + n, telefone: TEL, etapa: "nl", dataEntrouEtapa: "2026-12-23T10:00:00Z", ...x });
const rodar = (iso) => { agora = Date.parse(iso + ":00-03:00"); ctx.chamarRotina_({}, "t", iso.slice(0, 10)); };
const doLote = (dia) => Object.values(banco.agendamentos).filter((a) => a.loteDia === dia).length;

// 187 sem data viram lotes de 40 por dia útil, sem 24 e 25/12 nem fim de semana.
novoBanco(Array.from({ length: 187 }, (_, i) => lead(i)));
const dias = [];
for (const dia of ["23", "24", "25", "26", "27", "28", "29", "30", "31"].map((d) => "2026-12-" + d)) {
  rodar(dia + "T08:45"); assert.equal(doLote(dia), 0);
  rodar(dia + "T09:00"); rodar(dia + "T09:15"); rodar(dia + "T16:45");
  if (doLote(dia)) dias.push(dia.slice(8) + ":" + doLote(dia));
  // A equipe chama todos: cada um ganha data e sai da fila.
  Object.values(banco.agendamentos).forEach((a) => { if (a.loteDia === dia) a.proximoContatoData = "2027-02-01"; });
}
assert.deepEqual(dias, ["23:40", "28:40", "29:40", "30:40", "31:27"]);
assert.equal(pushes.length, 5);
assert.equal(pushes[0].titulo, "40 clientes para chamar hoje");
assert.equal(pushes[0].area, "funis");

// Quem não foi chamado volta no dia seguinte, sem somar outro lote por cima.
novoBanco(Array.from({ length: 60 }, (_, i) => lead(i)));
rodar("2026-12-28T09:00"); rodar("2026-12-29T09:00");
assert.equal(doLote("2026-12-29"), 40);
assert.equal(doLote("2026-12-28"), 0);
// Rotina que parou no meio completa o que faltava, não passa de 40.
props = {}; Object.values(banco.agendamentos).filter((a) => a.loteDia).slice(0, 15).forEach((a) => { a.loteDia = ""; });
rodar("2026-12-29T10:00");
assert.equal(doLote("2026-12-29"), 40);
// Depois das 17h o lote fica para o próximo dia útil.
novoBanco([lead(1)]); rodar("2026-12-28T17:00"); assert.equal(gravacoes.length, 0);

// Rodízio entre as etapas, o mais antigo primeiro; sem telefone por último; fora: perdido, agendado, com data.
const itens = [lead(1), lead(2, { dataEntrouEtapa: "2026-12-01T10:00:00Z" }), lead(3, { etapa: "rc" }), lead(4, { etapa: "rc", telefone: "" }),
  lead(5, { etapa: "pa" }), lead(6, { etapa: "ag" }), lead(7, { proximoContatoData: "2026-12-20" }), lead(8, { telefone: "", clienteId: "c1" })];
novoBanco(itens); rodar("2026-12-28T09:00");
assert.deepEqual(gravacoes.map(([c]) => c.slice(-1)).join(""), "23184");
assert.equal(pushes[0].corpo, "1 com data marcada e 5 do lote do dia. Toque para abrir a lista com a mensagem pronta.");
// Sábado: sem lote, mas avisa quem tem data.
novoBanco(itens.map((l) => ({ ...l, loteDia: "" }))); rodar("2026-12-26T09:00");
assert.equal(gravacoes.length, 0); assert.equal(pushes[0].titulo, "1 cliente para chamar hoje");
// Ninguém para chamar: sem push.
novoBanco([lead(1, { proximoContatoData: "2027-01-10" })]); rodar("2026-12-28T09:00"); assert.equal(pushes.length, 0);

// Hora marcada: uma vez só, perto da hora; remarcou, avisa de novo.
novoBanco([lead(1, { proximoContatoData: "2026-12-28", proximoContatoHora: "14:00" })]);
props.CHA_ULTIMO_DIA = "2026-12-28";
rodar("2026-12-28T13:30"); assert.equal(pushes.length, 0);
rodar("2026-12-28T13:50"); rodar("2026-12-28T14:05");
assert.deepEqual(pushes.map((p) => [p.titulo, p.url.split("?")[1]]), [["Falar com João às 14:00", "card=agendamentos_l001"]]);
banco.agendamentos.l001.proximoContatoHora = "16:00"; rodar("2026-12-28T16:05"); assert.equal(pushes.length, 2);
// Reunião confirmada avisa uma hora antes; lead de volta em Reagendar cala a reunião velha.
const op = { _id: "o1", clienteNome: "RITA", telefone: TEL, etapa: "re", agendamentoId: "l001", data: "2026-12-28", hora: "10:00", contatosSeq: { reuniao: { n: 1, ref: "2026-12-28 10:00" } } };
novoBanco([lead(1, { etapa: "ag" })], [op]); props.CHA_ULTIMO_DIA = "2026-12-28"; rodar("2026-12-28T08:55");
assert.equal(pushes[0].titulo, "Falar com Rita às 09:00");
novoBanco([lead(1, { etapa: "ra", proximoContatoData: "2027-01-10" })], [op]); rodar("2026-12-28T09:00"); assert.equal(pushes.length, 0);

// Quem a tela mostra em Ganho (contrato ativo) não entra no lote nem no aviso da hora; cancelado entra.
const cli = (n, x) => lead(n, { clienteId: "k" + n, createdAt: "2026-12-01T12:00:00Z", ...x });
novoBanco([cli(1), cli(2), cli(3), cli(4)], [{ _id: "o9", agendamentoId: "l003", clienteNome: "X", etapa: "fe" }]);
banco.contratos = por([{ _id: "a", clienteId: "k1", dataContrato: "2026-12-10" }, { _id: "b", clienteId: "k2", dataContrato: "2026-12-10", status: "cancelado" },
  { _id: "c", oportunidadeId: "o9", dataContrato: "2026-12-10" }, { _id: "d", clienteId: "k4", dataContrato: "2026-11-01" }]);
rodar("2026-12-28T09:00");
assert.deepEqual(gravacoes.map(([c]) => c.slice(-1)), ["2", "4"]);
Object.assign(banco.agendamentos.l001, { proximoContatoData: "2026-12-28", proximoContatoHora: "14:00" });
Object.assign(banco.agendamentos.l002, { proximoContatoData: "2026-12-28", proximoContatoHora: "14:00" });
pushes = []; rodar("2026-12-28T14:00");
assert.deepEqual(pushes.map((p) => p.url.split("_").pop()), ["l002"]);
{
  const ls = Object.values(banco.agendamentos), cs = Object.values(banco.contratos), os = Object.values(banco.oportunidades);
  const daTela = ligarContratosAosLeads(cs.filter((c) => c.status !== "cancelado").map((c) => ({ id: c._id, clienteId: c.clienteId, oportunidadeId: c.oportunidadeId, data: c.dataContrato })),
    ls.map((l) => ({ id: l._id, clienteId: l.clienteId, criado: l.createdAt.slice(0, 10) })), os.map((o) => ({ id: o._id, agendamentoId: o.agendamentoId })));
  assert.deepEqual(Object.keys(ctx.chaLeadsGanhos_(cs, ls, os)).sort(), [...daTela.porLead.keys()].sort());
}

// As regras daqui e as do contatos.js têm de dar o mesmo resultado.
const H = "2026-12-28", nomes = [...etapasAg.map((e) => ["agendamentos", e]), ...etapasVe.map((e) => ["oportunidades", e])];
let comparados = 0;
for (const [col, [, nome, x]] of nomes) for (const data of ["", "2026-12-20", H, "2026-12-30"]) for (const hora of ["", "10:00", "9:30"])
  for (const prox of ["", "2026-12-27", H]) for (const n of [0, 1, 2]) for (const ref of [data + " " + hora, "velha"]) for (const perdida of [false, true]) {
    const card = { data, hora, proximoContatoData: prox, proximoContatoHora: prox && "11:00", contatosSeq: { reuniao: { n, ref } }, perdida };
    const etapa = { nome, ...x };
    assert.deepEqual({ ...ctx.chaQuando_(col, card, etapa, H) }, { ...C.quandoFalar(col, card, etapa, H) }); comparados++;
  }
for (let d = 1; d <= 31; d++) for (const m of ["2026-12-", "2027-01-"]) {
  const iso = m + String(d).padStart(2, "0");
  assert.equal(ctx.chaDiaSemContato_(iso), C.somarDias(iso, 0) !== iso);
}
console.log("lote: ok (" + comparados + " casos iguais aos do contatos.js)");
