// node tests/ganhos.test.mjs
import assert from "node:assert/strict";
import { ligarContratosAosLeads as ligar, faturamentoNoPeriodo as fat } from "../ganhos.js";
import { mesesDoContrato } from "../variavel.js";

const leads = [
  { id: "l1", clienteId: "a", criado: "2026-10-01" }, { id: "l2", clienteId: "a", criado: "2026-12-01" },
  { id: "l3", clienteId: "b", criado: "2026-12-10" }, { id: "l4", clienteId: null, criado: "2026-12-01" }
];
const ops = [{ id: "o1", agendamentoId: "l3" }, { id: "o2", agendamentoId: "apagado" }, { id: "o3", agendamentoId: null }];
const r = (c) => ligar([{ id: "c", clienteId: "a", data: "2026-12-18", ...c }], leads, ops);

assert.deepEqual([...r({}).porLead], [["l2", ["c"]]]); // dois leads: o mais recente
assert.deepEqual([...r({ data: "2026-11-05" }).porLead], [["l1", ["c"]]]); // antes do segundo lead
assert.deepEqual(r({ data: "2026-09-01" }).fora, ["c"]); // já era cliente antes do funil
assert.deepEqual([...r({ clienteId: "b", data: "2026-12-10" }).porLead], [["l3", ["c"]]]); // mesmo dia
assert.deepEqual([...r({ clienteId: "z", oportunidadeId: "o1" }).porLead], [["l3", ["c"]]]); // pela oportunidade
assert.deepEqual([...r({ oportunidadeId: "o2" }).porLead], [["l2", ["c"]]]); // lead apagado: cai no cliente
assert.deepEqual(r({ clienteId: "z", oportunidadeId: "o3" }).fora, ["c"]);
assert.deepEqual(r({ clienteId: null }).fora, ["c"]); // sem cliente não casa com lead sem cliente

const c = { valorTotal: 10000, scaleApuracoes: { "2027-01": { devido: 6000 }, "2027-02": { devido: 1000.5 } } };
assert.deepEqual(fat(c, "2026-12-18", "", "", true), { conta: true, total: 17000.5 });
assert.deepEqual(fat(c, "2026-12-18", "", "", false), { conta: true, total: 10000 });
assert.deepEqual(fat(c, "2026-12-18", "2027-02-01", "2027-02-28", true), { conta: true, total: 1000.5 });
assert.deepEqual(fat(c, "2026-12-18", "2027-02-10", "2027-02-20", true), { conta: false, total: 0 });

// Variável começa no mês seguinte ao da data do contrato.
const m = mesesDoContrato("2026-12-18", 12);
assert.equal(m.length, 12); assert.equal(m[0], "2027-01"); assert.equal(m[11], "2027-12");
console.log("ok");
