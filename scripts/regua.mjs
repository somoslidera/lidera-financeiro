// Régua de cobrança automática por WhatsApp (Evolution API na VPS da Lidera).
// Etapas: 3 dias antes · no dia do pagamento · 1, 3 e 10 dias depois. As etapas contam a partir do DIA DO PAGAMENTO,
// que é o vencimento rolado para o próximo dia útil (pula sábado, domingo e feriado nacional/bancário).
// Um cliente recebe no máximo 1 mensagem por dia,
// listando todas as parcelas em aberto. Consulta o Asaas ao vivo: quem pagou não recebe nada.
// Só envia de verdade com REGUA_ATIVA=1; sem isso, só calcula a prévia. Envia de seg. a sáb., a partir das 9h (as horas seguintes, até 20h, são rede de segurança se a rodada das 9h falhar).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { webcrypto as crypto, createHash } from 'node:crypto';

const BASE = 'https://api.asaas.com/v3', KEY = process.env.ASAAS_API_KEY, ENC = process.env.ASAAS_ENC_KEY;
const ATIVA = process.env.REGUA_ATIVA === '1';
const EVO = (process.env.EVOLUTION_URL || '').replace(/\/$/, ''), TOK = EVO && process.env.EVOLUTION_KEY, INST = encodeURIComponent(process.env.EVOLUTION_INST || 'lidera');
const DESTINO = 'regua.enc.json', MAX_POR_RODADA = 40;
if (!KEY || !ENC) { console.error('Faltam ASAAS_API_KEY/ASAAS_ENC_KEY'); process.exit(1); }

const key = await crypto.subtle.importKey('raw', Buffer.from(ENC, 'base64'), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
async function cifra(obj) { const iv = crypto.getRandomValues(new Uint8Array(12)); const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(obj))); return { iv: Buffer.from(iv).toString('base64'), data: Buffer.from(new Uint8Array(ct)).toString('base64') }; }
async function decifra(p) { const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(p.iv, 'base64') }, key, Buffer.from(p.data, 'base64')); return JSON.parse(new TextDecoder().decode(pt)); }

let estado = { versao: 1, enviados: {}, porDia: {}, historico: [] };
if (existsSync(DESTINO)) { try { Object.assign(estado, await decifra(JSON.parse(readFileSync(DESTINO, 'utf8')))); } catch (e) { console.error('Estado da régua ilegível; abortando para não reenviar.'); process.exit(1); } }

// ── horário de Brasília
const brt = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const HOJE = iso(brt), HORA = brt.getHours(), DOW = brt.getDay();
const NO_HORARIO = HORA >= 9 && HORA < 20 && DOW !== 0;
const PAUSADO = !!(estado.pausaAte && HOJE <= estado.pausaAte);   // dia em que o dono já cobrou à mão
const dias = venc => Math.round((Date.parse(HOJE + 'T00:00:00Z') - Date.parse(venc + 'T00:00:00Z')) / 86400000); // >0 = atrasado

// ── dia útil bancário: o cliente só consegue pagar o boleto em dia de banco aberto
function pascoa(y) { const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), t = h + l - 7 * m + 114; return new Date(Date.UTC(y, Math.floor(t / 31) - 1, (t % 31) + 1)); }
const FER = {};
function feriados(y) {
  if (FER[y]) return FER[y];
  // fixos nacionais (20/11 virou nacional pela Lei 14.759/2023)
  const s = new Set(['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25'].map(d => `${y}-${d}`));
  const p = pascoa(y), add = n => { const x = new Date(p.getTime() + n * 86400000); s.add(`${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`); };
  add(-48); add(-47); add(-2); add(60);   // carnaval (seg e ter), sexta-feira santa, corpus christi: banco fechado
  return (FER[y] = s);
}
const ehUtil = s => { const d = new Date(s + 'T12:00:00Z').getUTCDay(); return d !== 0 && d !== 6 && !feriados(+s.slice(0, 4)).has(s); };
function diaPagamento(venc) { let s = venc; for (let i = 0; i < 12 && !ehUtil(s); i++) { const x = new Date(s + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); s = x.toISOString().slice(0, 10); } return s; }
const diasPag = venc => Math.round((Date.parse(HOJE + 'T00:00:00Z') - Date.parse(diaPagamento(venc) + 'T00:00:00Z')) / 86400000); // >0 = passou do dia de pagar

// ── Asaas
async function todos(p) { const out = []; let off = 0; for (let i = 0; i < 60; i++) { const s = p.includes('?') ? '&' : '?'; const r = await fetch(`${BASE}${p}${s}limit=100&offset=${off}`, { headers: { access_token: KEY, 'User-Agent': 'financeiro-lidera' } }); if (!r.ok) throw new Error(`Asaas ${p} ${r.status}`); const d = await r.json(); out.push(...(d.data || [])); if (!d.hasMore) break; off += 100; } return out; }
const [pend, venc, clientes] = await Promise.all([todos('/payments?status=PENDING'), todos('/payments?status=OVERDUE'), todos('/customers')]);
const CLI = {}; clientes.forEach(c => CLI[c.id] = c);
// exceções: clientes que combinaram o pagamento direto e não recebem a régua
let EXC = [];
try { EXC = (JSON.parse(readFileSync('regua-config.json', 'utf8')).excecoes || []).filter(e => e && e.id && (!e.ate || HOJE <= e.ate)); } catch {}   // 'ate' = exceção temporária (inclusive)
const EXC_IDS = new Set(EXC.map(e => e.id));
estado.excecoes = EXC.map(e => ({ id: e.id, nome: (CLI[e.id] || {}).name || e.id, motivo: e.motivo || '', desde: e.desde || '', ate: e.ate || '' }));
const abertos = pend.concat(venc).filter(p => Number(p.value) > 0);

// ── regras
const ETAPAS = [{ id: 'antes', min: -3, max: -1 }, { id: 'nodia', min: 0, max: 0 }, { id: 'd1', min: 1, max: 2 }, { id: 'd3', min: 3, max: 9 }, { id: 'd10', min: 10, max: 16 }];
const ORDEM = { antes: 0, nodia: 1, d1: 2, d3: 3, d10: 4 };
const etapaDe = d => ETAPAS.find(e => d >= e.min && d <= e.max);
// antecipar: [{ id, etapa, em }] em regua-config.json manda a etapa no dia 'em' (só nesse dia), mesmo antes do prazo normal
const ANT = {};
try { (JSON.parse(readFileSync('regua-config.json', 'utf8')).antecipar || []).forEach(a => { if (a && a.id && a.etapa in ORDEM && a.em === HOJE) ANT[a.id] = a; }); } catch {}
function fone(c) { let n = String((c && (c.mobilePhone || c.phone)) || '').replace(/\D/g, ''); if (!n) return null; if (n.length === 10 || n.length === 11) n = '55' + n; return (n.length < 12 || n.length > 13) ? null : n; }
const brl = v => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ddmm = s => s.slice(8, 10) + '/' + s.slice(5, 7);
function programa(desc) { const d = String(desc || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); if (d.includes('flow')) return 'do Sistema Flow'; if (d.includes('gestao de pessoas') || d.includes('lidera -')) return 'do Programa Lidera'; if (d.includes('consultoria lidera')) return 'da consultoria'; if (d.includes('self') || d.includes('segredos')) return 'do Segredos do Self-Service'; return 'do Lucro e Liberdade'; }
function saud(c) { const doc = String(c.cpfCnpj || '').replace(/\D/g, ''); const p = String(c.name || '').trim().split(/\s+/)[0] || ''; return (doc.length === 11 && p.length >= 3) ? `Oi, ${p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()}!` : 'Oi!'; }
function quando(b) { const d = dias(b.dueDate); if (d === -1) return 'vence amanhã'; if (d === 0) return 'vence hoje'; if (d === 1) return 'venceu ontem'; if (d < 0) return `vence dia ${ddmm(b.dueDate)}`; return `venceu dia ${ddmm(b.dueDate)}`; }
const link = b => b.bankSlipUrl || b.invoiceUrl || '';   // sempre o PDF do boleto (traz o QR do Pix)
// Cada mensagem sai em 4 blocos curtos, enviados em sequência, como alguém digitando.
function montar(etapa, c, bs) {
  const um = bs.length === 1, b = bs[0], tot = bs.reduce((a, x) => a + Number(x.value), 0), prog = programa(b.description), s = saud(c);
  const item = um ? `a parcela de R$ ${brl(b.value)} ${prog}` : `${bs.length} parcelas ${prog}, somando R$ ${brl(tot)}`;
  const itemDe = um ? `da parcela de R$ ${brl(b.value)} ${prog}` : `das ${bs.length} parcelas ${prog}, que somam R$ ${brl(tot)}`;
  const links = um ? link(b) : bs.map(x => `• R$ ${brl(x.value)}, ${quando(x)}` + (link(x) ? `\n${link(x)}` : '')).join('\n\n');
  if (etapa === 'antes') return [
    `${s.replace(/^Oi/, 'Oii')} Tudo certo?`,
    um ? `Passando para te enviar o boleto ${prog} que ${quando(b)}.` : `Passando para te enviar os ${bs.length} boletos ${prog}, que somam R$ ${brl(tot)}.`,
    `${um ? 'Deixo o link' : 'Deixo os links'} pra facilitar, dá pra pagar no Pix ou no boleto:\n${links}`];
  if (etapa === 'nodia') return [
    `${s.replace(/^Oi/, 'Oii')} Tudo bem?`,
    um
      ? (diaPagamento(b.dueDate) !== b.dueDate
          ? `Passando para lembrar que ${item} venceu dia ${ddmm(b.dueDate)} e hoje é o primeiro dia útil para pagar.`
          : `Passando para lembrar que ${item} vence hoje.`)
      : `Passando para lembrar ${itemDe}.`,
    `Deixo ${um ? 'o link' : 'os links'} aqui, dá pra pagar no Pix ou no boleto:\n${links}`];
  if (etapa === 'd1') return [
    `${s.replace(/^Oi/, 'Oii')} Tudo bem?`,
    um ? `A parcela de R$ ${brl(b.value)} ${prog} ${quando(b)} e ainda está em aberto.` : `As ${bs.length} parcelas ${prog}, que somam R$ ${brl(tot)}, estão em aberto.`,
    `Na correria pode ter passado batido, então deixo ${um ? 'o link' : 'os links'} aqui:`,
    links,
    'Se já foi pago, me avisa que eu dou baixa.'];
  const oii = `${s.replace(/^Oi/, 'Oii')}`;
  if (etapa === 'd3') return [
    `${oii} Tudo certo?`,
    um ? `Está em aberto o pagamento ${itemDe}, que ${quando(b)}.` : `Estão em aberto as ${bs.length} parcelas ${prog}, que somam R$ ${brl(tot)}.`,
    `Se ainda não pagou, ${um ? 'o link é este' : 'os links são estes'}:`,
    links,
    'Se já foi pago, me manda o comprovante que eu dou baixa na hora. Obrigada!'];
  return [
    `${oii} Tudo bem por aí?`,
    um ? `A parcela de R$ ${brl(b.value)} ${prog} está em aberto, quero ver contigo, posso programar para hoje?`
       : `As ${bs.length} parcelas ${prog}, que somam R$ ${brl(tot)}, estão em aberto, quero ver contigo, posso programar para hoje?`,
    `Se foi só esquecimento, ${um ? 'o link está aqui' : 'os links estão aqui'}:`,
    links];
}

// ── quem dispara hoje
const porCli = {};
for (const p of abertos) {
  if (EXC_IDS.has(p.customer)) continue;
  let e = etapaDe(diasPag(p.dueDate));
  const a = ANT[p.customer];   // etapa antecipada para hoje (pedido do dono); a etapa normal depois não repete
  if (a && diasPag(p.dueDate) >= 1 && (!e || ORDEM[a.etapa] > ORDEM[e.id]) && !estado.enviados[`${p.id}:${a.etapa}`]) e = { id: a.etapa };
  if (!e) continue;
  if (estado.enviados[`${p.id}:${e.id}`]) continue;
  (porCli[p.customer] = porCli[p.customer] || []).push({ p, etapa: e.id });
}
const fila = [];
for (const [cid, gat] of Object.entries(porCli)) {
  const c = CLI[cid] || { name: '?' };
  if (estado.porDia[`${cid}:${HOJE}`]) continue;                       // já falou com ele hoje
  const etapa = gat.map(g => g.etapa).sort((a, b) => ORDEM[b] - ORDEM[a])[0];
  const ids = new Set(gat.map(g => g.p.id));
  const bs = abertos.filter(p => p.customer === cid && (ids.has(p.id) || dias(p.dueDate) >= 1)).sort((a, b) => a.dueDate < b.dueDate ? -1 : 1);
  const tel = fone(c);
  fila.push({ cid, cliente: c.name, tel, etapa, gatilhos: gat.map(g => `${g.p.id}:${g.etapa}`), ids: bs.map(b => b.id), valor: +bs.reduce((a, b) => a + Number(b.value), 0).toFixed(2), blocos: montar(etapa, c, bs), semTelefone: !tel });
}
fila.sort((a, b) => ORDEM[b.etapa] - ORDEM[a.etapa]);
console.log(`Régua: ${fila.length} cliente(s) para hoje · ${EXC_IDS.size} na lista de exceções · ${ATIVA ? 'ATIVA' : 'modo teste'}${PAUSADO ? ' · PAUSADA até ' + estado.pausaAte : ''} · ${NO_HORARIO ? 'dentro do horário' : 'fora do horário (a partir das 9h, seg–sáb)'}`);

// ── envio
const sleep = ms => new Promise(r => setTimeout(r, ms));
let enviados = 0;
if (ATIVA && NO_HORARIO && TOK && !PAUSADO) {
  for (const f of fila) {
    if (enviados >= MAX_POR_RODADA || f.semTelefone) continue;
    if (enviados > 0) await sleep((8 + Math.floor(Math.random() * 13)) * 1000);
    const reg = { data: new Date().toISOString(), cid: f.cid, cliente: f.cliente, tel: f.tel, etapa: f.etapa, ids: f.ids, valor: f.valor, auto: true };
    let saiu = 0;
    try {
      for (const bloco of f.blocos) {
        if (saiu) await sleep((3 + Math.floor(Math.random() * 4)) * 1000);   // 3 a 6 s entre blocos
        const r = await fetch(`${EVO}/message/sendText/${INST}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', apikey: TOK }, body: JSON.stringify({ number: f.tel, text: bloco }) });
        if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 100)}`);
        saiu++;
      }
      estado.historico.unshift(Object.assign(reg, { ok: true, blocos: saiu }));
      console.log(`  ✓ ${f.etapa} · ${f.cliente} · ${saiu} blocos`);
    } catch (e) {
      estado.historico.unshift(Object.assign(reg, { ok: false, blocos: saiu, erro: String(e.message || e).slice(0, 140) }));
      console.log(`  ✗ ${f.etapa} · ${f.cliente} · parou no bloco ${saiu + 1} · ${e.message}`);
    }
    if (saiu) {   // se pelo menos um bloco saiu, não repete esta etapa (evita mensagem duplicada)
      f.gatilhos.forEach(k => estado.enviados[k] = reg.data);
      estado.porDia[`${f.cid}:${HOJE}`] = true; enviados++;
    }
  }
}
// limpeza: porDia só dos últimos 3 dias; histórico até 500
const corte = iso(new Date(brt.getTime() - 3 * 86400000));
for (const k of Object.keys(estado.porDia)) if (k.split(':').pop() < corte) delete estado.porDia[k];
estado.historico = estado.historico.slice(0, 500);
estado.ativa = ATIVA;
estado.etapas = ['3 dias antes', 'no dia do pagamento', '1 dia depois', '3 dias depois', '10 dias depois'];
estado.previa = fila.filter(f => !estado.porDia[`${f.cid}:${HOJE}`]);
estado.ultimaRodada = new Date().toISOString();

const assinatura = createHash('sha256').update(JSON.stringify([estado.enviados, estado.historico.length, estado.ativa, estado.previa.map(f => [f.cid, f.etapa, f.valor, f.blocos]), estado.excecoes])).digest('base64');
let antiga = null; try { antiga = JSON.parse(readFileSync(DESTINO, 'utf8')).assinatura; } catch {}
if (antiga === assinatura && !enviados) { console.log('Régua: nada mudou.'); process.exit(0); }
writeFileSync(DESTINO, JSON.stringify({ ...(await cifra(estado)), assinatura, geradoEm: estado.ultimaRodada }));
console.log(`Régua: estado salvo · ${enviados} enviada(s) agora · ${estado.previa.length} na prévia`);
