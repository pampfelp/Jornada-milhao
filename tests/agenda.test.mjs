// node tests/agenda.test.mjs
// Remarcação na Google Agenda (Code.gs), com calendário falso.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const AGORA = Date.parse("2026-12-28T10:00:00-03:00");
let eventos;
const evento = (id, inicio, x = {}) => {
  const e = { id, ini: new Date(inicio), fim: new Date(Date.parse(inicio) + (x.min || 60) * 60000), titulo: x.titulo || "Reunião Consultoria Jornada do Milhão com Ana", desc: x.desc || "", apagado: !!x.apagado, mudancas: 0, opcoes: x.opcoes };
  return Object.assign(e, {
    getId: () => e.id, getStartTime: () => e.ini, getEndTime: () => e.fim, getTitle: () => e.titulo, getDescription: () => e.desc,
    setTime: (a, b) => { e.ini = a; e.fim = b; e.mudancas++; }
  });
};
const cal = {
  getEventById: (id) => eventos.find((e) => e.id === id) || null,
  getEvents: (a, b) => eventos.filter((e) => !e.apagado && e.ini < b && e.fim > a),
  createEvent: (titulo, a, b, opcoes) => { const e = evento("novo" + eventos.length, a.toISOString(), { titulo, min: (b - a) / 60000, opcoes }); eventos.push(e); return e; }
};
const ctx = vm.createContext({ console, CalendarApp: { getCalendarById: (id) => (id === "agenda" ? cal : null) }, PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) } });
vm.runInContext(fs.readFileSync(new URL("../Code.gs", import.meta.url), "utf8"), ctx);
vm.runInContext(`Date.now = () => ${AGORA}`, ctx);
const remarcar = (x) => ctx.rotear_({ action: "remarcarEventoAgenda", calendarId: "agenda", clienteNome: "Ana", clienteEmail: "ana@exemplo.com", inicio: "2026-12-30T15:00:00-03:00", ...x });
const NOVA = Date.parse("2026-12-30T15:00:00-03:00");

// Reunião que ainda vai acontecer: o mesmo evento muda, com a mesma duração.
eventos = [evento("e1", "2026-12-29T14:00:00-03:00", { min: 30 })];
let r = remarcar({ googleEventId: "e1" });
assert.deepEqual([r.ok, r.googleEventId, eventos.length, +eventos[0].ini, eventos[0].fim - eventos[0].ini], [true, "e1", 1, NOVA, 30 * 60000]);
// De novo com a mesma data: nada muda.
remarcar({ googleEventId: "e1" });
assert.deepEqual([eventos.length, eventos[0].mudancas], [1, 1]);

// Faltou: o evento de 24/12 fica, nasce outro com convite, e repetir não duplica.
eventos = [evento("e1", "2026-12-24T14:00:00-03:00")];
r = remarcar({ googleEventId: "e1" });
assert.equal(r.ok, true); assert.notEqual(r.googleEventId, "e1");
assert.deepEqual([eventos.length, eventos[0].mudancas, +eventos[1].ini, eventos[1].opcoes.guests, eventos[1].opcoes.sendInvites], [2, 0, NOVA, "ana@exemplo.com", true]);
remarcar({ googleEventId: r.googleEventId });
assert.equal(eventos.length, 2);

// Apagado à mão na Agenda, ou sem evento guardado: cria.
eventos = [evento("e1", "2026-12-29T14:00:00-03:00", { apagado: true })];
remarcar({ googleEventId: "e1" }); assert.deepEqual([eventos.length, eventos[0].mudancas], [2, 0]);
eventos = []; remarcar({ googleEventId: null }); assert.equal(eventos.length, 1);

// Marcada pelo Calendly e ainda por vir: não mexe e explica.
eventos = [evento("e1", "2026-12-29T14:00:00-03:00", { titulo: "Ana e Benedito", desc: "Cancelar: https://calendly.com/x" })];
r = remarcar({ googleEventId: "e1" });
assert.equal(r.ok, false); assert.match(r.erro, /Calendly/); assert.equal(eventos[0].mudancas, 0);
// Criada pelo sistema, com link do Calendly só nas observações: muda.
eventos = [evento("e1", "2026-12-29T14:00:00-03:00", { desc: "obs: https://calendly.com/x" })];
assert.equal(remarcar({ googleEventId: "e1" }).ok, true); assert.equal(eventos[0].mudancas, 1);

assert.equal(ctx.rotear_({ action: "remarcarEventoAgenda" }).ok, false);
assert.equal(ctx.rotear_({ action: "criarEventoAgenda", calendarId: "agenda", clienteNome: "Bia", inicio: "2026-12-30T15:00:00-03:00" }).ok, true);
assert.equal(eventos.at(-1).titulo, "Reunião Consultoria Jornada do Milhão com Bia");
console.log("agenda: ok");
