// ============================================================================
//  BUNNY ROYALE · servidor online
//  Hub   = contas, amigos, convites, grupos, salas, fila, ranking, presença, chat
//  Match = uma partida (posições, tiros, bots, mortes). Cada partida roda separada.
//
//  Conversa por WebSocket. Cada mensagem é uma lista de pedidos (o jogo junta tudo de um quadro só):
//   ['s',caminho,valor] grava     ['u',caminho,{..}] grava campos   ['r',caminho] apaga
//   ['d',caminho,{..}] só o que mudou   ['t',caminho,valor] evento que não fica guardado
//   ['L',id,caminho,ordem?,qtd?] acompanhar   ['U',id] parar
//   ['o',caminho,valor] o que fazer se cair   ['c',caminho] desistir disso
//   ['g',n,caminho] ler   ['x',n,caminho,esperado,novo] trocar se ninguém mexeu   ['k',n] confirmar o que veio antes
// ============================================================================
import { DurableObject } from 'cloudflare:workers';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
const MAX_MSG = 96 * 1024, MAX_POR_SEG = 90;
const seg = (p) => String(p).split('/').filter(Boolean);
const okKey = (k) => k.length > 0 && k.length <= 96 && !/[.#$\[\]\u0000-\u001f]/.test(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype';
const isObj = (v) => v !== null && typeof v === 'object';
const vazio = (v) => v === null || v === undefined || (isObj(v) && !Object.keys(v).length);
const rnd = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, '0')).join('');

// tira nulos, resolve o carimbo de hora e barra chaves perigosas
function limpa(v, prof = 0) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return v.length > 4000 ? v.slice(0, 4000) : v;
  if (typeof v === 'boolean') return v;
  if (!isObj(v) || prof > 12) return null;
  if (v['.sv'] === 'timestamp') return Date.now();
  if (Array.isArray(v)) return v.map((x) => limpa(x, prof + 1));
  const o = {}; let n = 0;
  for (const k of Object.keys(v)) { if (!okKey(k)) continue; const x = limpa(v[k], prof + 1); if (!vazio(x) || (Array.isArray(x))) { o[k] = x; n++; } }
  return n ? o : null;
}
const le = (raiz, s) => { let o = raiz; for (const k of s) { if (!isObj(o) || !Object.hasOwn(o, k)) return null; o = o[k]; } return o === undefined ? null : o; };
// grava num objeto; devolve a raiz (ou null se ficou vazia)
function poe(raiz, s, v) {
  if (!s.length) return vazio(v) ? null : v;
  if (v === null && le(raiz, s) === null) return raiz;
  raiz = isObj(raiz) ? raiz : {};
  const pilha = []; let o = raiz;
  for (let i = 0; i < s.length - 1; i++) { pilha.push([o, s[i]]); if (!isObj(o[s[i]]) || !Object.hasOwn(o, s[i])) o[s[i]] = {}; o = o[s[i]]; }
  const k = s[s.length - 1];
  if (vazio(v)) delete o[k]; else o[k] = v;
  while (pilha.length) { const [a, b] = pilha.pop(); if (vazio(a[b])) delete a[b]; else break; }
  return Object.keys(raiz).length ? raiz : null;
}
// comparação que não depende da ordem dos campos
function igual(a, b) {
  if (vazio(a) && vazio(b)) return true;
  if (!isObj(a) || !isObj(b)) return a === b;
  const ka = Object.keys(a).filter((k) => !vazio(a[k])), kb = Object.keys(b).filter((k) => !vazio(b[k]));
  return ka.length === kb.length && ka.every((k) => igual(a[k], b[k]));
}
const comeca = (longo, curto) => curto.length <= longo.length && curto.every((k, i) => longo[i] === k);

// ---------------------------------------------------------------- peças comuns ao Hub e à partida
class Base extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.C = new Map(); this.saida = new Map(); this.tFlush = 0; }
  manda(c, m) { let l = this.saida.get(c); if (!l) this.saida.set(c, l = []); l.push(m); }
  escoa() {
    this.tFlush = 0;
    for (const [c, l] of this.saida) { try { c.ws.send(JSON.stringify(l)); } catch (_) {} }
    this.saida.clear();
  }
  // avisa quem acompanha um caminho que ele mudou
  avisa(s, v, tipo = 'c', menos = null) {
    const p = s.join('/');
    for (const c of this.C.values()) {
      if (c === menos || !c.ws) continue;
      let foi = false;
      for (const [id, q] of c.subs) {
        if (q.ord) { if (q.s.length <= s.length && comeca(s, q.s)) this.sujaLista(q); continue; }
        if (comeca(s, q.s)) { if (!foi) { this.manda(c, [tipo, p, v]); foi = true; } }        // mudou dentro do que ele vê
        else if (comeca(q.s, s)) this.manda(c, ['i', id, this.ler(q.s)]);                      // mudou algo acima: manda o valor inteiro de novo
      }
    }
  }
  sujaLista() {}
  limite(c) {
    const t = Date.now(); if (t - (c.rT || 0) > 1000) { c.rT = t; c.rN = 0; }
    return ++c.rN > MAX_POR_SEG;
  }
  grava(c, s, v, menos) { this.escreve(s, v); this.avisa(s, v, 'c', menos); }
  cai(c) {   // roda o que o jogador deixou combinado para quando caísse
    for (const [p, v] of c.od) { const s = seg(p); this.escreve(s, limpa(v)); this.avisa(s, this.ler(s)); }
    c.od.clear();
  }
}

// ============================================================================ HUB
const TOPOS = new Set(['users', 'nicks', 'rank', 'friends', 'friendReqs', 'invites', 'userParty', 'parties', 'rooms', 'queues', 'presence', 'chat']);
const SO_DONO = new Set(['friends', 'friendReqs', 'invites', 'userParty']);
const FORA_MS = 12000;   // caiu por pouco tempo (troca de Wi-Fi, app em segundo plano): espera antes de dar como fora
const FEIO = /\b(porra|caralh\w*|put[ao]s?|fdp|viad\w*|arrombad\w*|buceta|cuz[aã]o|merda|foder|foda-?se|vagabund\w*|desgra[cç]\w*|nigg\w*|fuck\w*|bitch|macac[oa]s?)\b/gi;

export class Hub extends Base {
  constructor(ctx, env) {
    super(ctx, env);
    this.docs = new Map(); this.topo = new Set(); this.sujo = new Set(); this.falhas = new Map(); this.listas = new Map();
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS docs(top TEXT,id TEXT,val TEXT,PRIMARY KEY(top,id)) WITHOUT ROWID');
    this.sql.exec('CREATE TABLE IF NOT EXISTS contas(nick TEXT PRIMARY KEY,uid TEXT,salt TEXT,h TEXT,v INTEGER,t INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS sess(tok TEXT PRIMARY KEY,uid TEXT,nick TEXT,t INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS conn(cid TEXT PRIMARY KEY,uid TEXT,nick TEXT,subs TEXT,od TEXT,fim INTEGER)');
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // acordou da soneca: refaz as conexões que continuam abertas
    const vivas = new Map(); for (const ws of ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (a && a.cid) vivas.set(a.cid, ws); }
    let morto = false;
    for (const r of this.sql.exec('SELECT * FROM conn')) {
      const c = { cid: r.cid, uid: r.uid, nick: r.nick, ws: vivas.get(r.cid) || null, subs: new Map(), od: new Map(JSON.parse(r.od || '[]')), fim: r.fim || 0 };
      for (const [id, p, ord, n] of JSON.parse(r.subs || '[]')) c.subs.set(id, { p, s: seg(p), ord, n });
      if (!c.ws && !c.fim) { c.fim = Date.now() + FORA_MS; c.muda = true; morto = true; }   // o servidor foi trocado e a conexão sumiu
      this.C.set(c.cid, c);
    }
    if (morto) { this.guardaConn(); this.despertar(); }
  }
  // ---- dados: cada "documento" é topo/id, guardado em disco; a memória é só um atalho
  doc(top, id) {
    const k = top + '/' + id; if (this.docs.has(k)) return this.docs.get(k);
    const r = this.topo.has(top) ? null : this.sql.exec('SELECT val FROM docs WHERE top=? AND id=?', top, id).toArray()[0];
    const v = r ? JSON.parse(r.val) : null; this.docs.set(k, v);
    if (this.docs.size > 20000) this.enxuga();
    return v;
  }
  enxuga() { if (this.sujo.size) return; this.docs.clear(); this.topo.clear(); }
  todos(top) {
    if (!this.topo.has(top)) { for (const r of this.sql.exec('SELECT id,val FROM docs WHERE top=?', top)) { const k = top + '/' + r.id; if (!this.docs.has(k)) this.docs.set(k, JSON.parse(r.val)); } this.topo.add(top); }
    const o = {}, pre = top + '/'; for (const [k, v] of this.docs) if (v !== null && k.startsWith(pre)) o[k.slice(pre.length)] = v; return o;
  }
  ler(s) { if (s.length < 2) return s.length ? this.todos(s[0]) : null; return le(this.doc(s[0], s[1]), s.slice(2)); }
  escreve(s, v) {
    if (s.length < 2) return;
    const k = s[0] + '/' + s[1]; this.docs.set(k, poe(this.doc(s[0], s[1]), s.slice(2), v)); this.sujo.add(k);
  }
  persiste() {
    for (const k of this.sujo) { const i = k.indexOf('/'), v = this.docs.get(k); if (vazio(v)) this.sql.exec('DELETE FROM docs WHERE top=? AND id=?', k.slice(0, i), k.slice(i + 1)); else this.sql.exec('INSERT OR REPLACE INTO docs VALUES(?,?,?)', k.slice(0, i), k.slice(i + 1), JSON.stringify(v)); }
    this.sujo.clear(); this.guardaConn();
  }
  guardaConn() {
    for (const c of this.C.values()) if (c.muda) { c.muda = false; this.sql.exec('INSERT OR REPLACE INTO conn VALUES(?,?,?,?,?,?)', c.cid, c.uid, c.nick, JSON.stringify([...c.subs].map(([id, q]) => [id, q.p, q.ord, q.n])), JSON.stringify([...c.od]), c.fim || 0); }
  }
  lista(q) {
    const t = this.todos(q.s[0]), e = Object.entries(t).sort((a, b) => (+(a[1] && a[1][q.ord]) || 0) - (+(b[1] && b[1][q.ord]) || 0)).slice(-(q.n || 50));
    return e.length ? Object.fromEntries(e) : null;
  }
  sujaLista(q) { this.listas.set(q.s[0], true); }
  mandaListas() {
    if (!this.listas.size) return; const t = [...this.listas.keys()]; this.listas.clear(); const feito = new Map();
    for (const c of this.C.values()) if (c.ws) for (const [id, q] of c.subs) if (q.ord && t.includes(q.s[0])) { const k = q.p + q.ord + q.n; if (!feito.has(k)) feito.set(k, this.lista(q)); this.manda(c, ['i', id, feito.get(k)]); }
  }

  // ---- quem pode ler e gravar o quê
  podeLer(c, s) { return s.length >= 1 && TOPOS.has(s[0]) && s.every(okKey) && (s.length >= 2 ? !(SO_DONO.has(s[0]) && s[1] !== c.uid) : s[0] === 'rooms' || s[0] === 'rank'); }
  podeGravar(c, s, v) {
    const [t, a, b] = s, eu = c.uid;
    if (s.length < 2 || !TOPOS.has(t) || !s.every(okKey)) return false;
    if (t === 'users' || t === 'presence' || t === 'userParty' || t === 'rank') return a === eu;
    if (t === 'nicks') return v === eu && a === c.nick;
    if (t === 'friends') return a === eu || (s.length === 3 && b === eu && (v === null || !!this.ler(['friendReqs', eu, a])));
    if (t === 'friendReqs') return (a === eu && v === null) || (s.length === 3 && b === eu);
    if (t === 'invites') return (a === eu && v === null) || (s.length === 3 && isObj(v) && v.from === eu && Object.keys(this.ler(['invites', a]) || {}).length < 20);
    if (t === 'chat') return false;
    return true;   // grupos, salas e fila: todos os participantes mexem (igual ao que o jogo já fazia)
  }

  async fetch(req) {
    const u = new URL(req.url);
    if (req.headers.get('upgrade') !== 'websocket') return new Response('ws', { status: 426 });
    const [a, b] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(b); b.serializeAttachment({});
    return new Response(null, { status: 101, webSocket: a });
  }
  online() { const s = new Set(); for (const c of this.C.values()) if (c.ws && c.uid) s.add(c.uid); return s.size; }
  verifica(tok) { const r = this.sql.exec('SELECT uid,nick FROM sess WHERE tok=?', String(tok || '')).toArray()[0]; return r || null; }

  async webSocketMessage(ws, d) {
    if (typeof d !== 'string' || d.length > MAX_MSG) { ws.close(1009, 'grande'); return; }
    let l; try { l = JSON.parse(d); } catch (_) { return; }
    if (!Array.isArray(l)) return;
    let c = this.C.get((ws.deserializeAttachment() || {}).cid);
    if (c && c.ws !== ws) c = null;
    if (!c) {   // a primeira mensagem é o "oi": login, cadastro ou sessão guardada
      const m = l[0]; if (!Array.isArray(m)) return;
      if (m[0] === 'entrar' || m[0] === 'criar') { ws.send(JSON.stringify([['conta', await this.conta(m[0], m[1], m[2])]])); return; }
      if (m[0] !== 'oi') { ws.send(JSON.stringify([['fora']])); return; }
      const q = this.verifica(m[1]); if (!q) { ws.send(JSON.stringify([['fora']])); return; }
      c = this.ligar(ws, String(m[2] || rnd(8)).slice(0, 40), q); l.shift();
      this.manda(c, ['oi', Date.now(), c.uid]);
    }
    if (this.limite(c)) { ws.close(1008, 'rapido demais'); return; }
    for (const m of l.slice(0, 400)) { try { this.op(c, m); } catch (e) { console.warn('op', m && m[0], String(e && e.stack || e)); } }
    this.persiste(); this.mandaListas(); this.escoa();
  }
  ligar(ws, cid, q) {
    let c = this.C.get(cid);
    if (c && c.uid !== q.uid) { cid = rnd(8); c = null; }
    if (c && c.ws) { try { c.ws.serializeAttachment({}); c.ws.close(1000, 'outra'); } catch (_) {} }
    if (!c) { c = { cid, od: new Map() }; this.C.set(cid, c); }
    Object.assign(c, { ws, uid: q.uid, nick: q.nick, subs: new Map(), fim: 0, muda: true });
    ws.serializeAttachment({ cid });
    this.faxina();
    return c;
  }
  op(c, m) {
    const [o] = m;
    if (o === 'k') return this.manda(c, ['k', m[1], c.erro || 0]), void (c.erro = 0);
    if (o === 'U') { c.subs.delete(m[1]); c.muda = true; return; }
    if (o === 'L') {
      const s = seg(m[2]); if (!this.podeLer(c, s) || c.subs.size > 600) return this.manda(c, ['i', m[1], null]);
      const q = { p: s.join('/'), s, ord: m[3] ? String(m[3]).slice(0, 20) : undefined, n: Math.min(100, m[4] | 0) }; if (s.length < 2 && !q.ord) return;
      c.subs.set(m[1], q); c.muda = true; return this.manda(c, ['i', m[1], q.ord ? this.lista(q) : this.ler(s)]);
    }
    if (o === 'g') { const s = seg(m[2]); return this.lerResp(c, m[1], s); }
    if (o === 'chat') return this.chat(c, m[1], m[2]);
    if (o === 'sair') { this.sql.exec('DELETE FROM sess WHERE tok=?', String(m[1])); return; }
    if (o === 'x') {
      const s = seg(m[2]), at = this.ler(s), nv = limpa(m[4]);
      if (!this.podeGravar(c, s, nv)) return this.manda(c, ['g', m[1], at, 2]);
      if (!igual(at, m[3])) return this.manda(c, ['g', m[1], at, 1]);
      this.grava(c, s, nv); return this.manda(c, ['g', m[1], this.ler(s), 0]);
    }
    const s = seg(m[1]);
    if (o === 'c') { c.od.delete(s.join('/')); c.muda = true; return; }
    if (o === 'o') { if (this.podeGravar(c, s, limpa(m[2])) && c.od.size < 40) { c.od.set(s.join('/'), m[2] === undefined ? null : m[2]); c.muda = true; } return; }
    if (o === 'u') { for (const k of Object.keys(m[2] || {})) { const q = [...s, ...seg(k)], v = limpa(m[2][k]); if (this.podeGravar(c, q, v)) this.grava(c, q, v); else c.erro = 1; } return; }
    if (o === 's' || o === 'r') { const v = o === 'r' ? null : limpa(m[2]); if (this.podeGravar(c, s, v)) this.grava(c, s, v); else c.erro = 1; }
  }
  async lerResp(c, n, s) {
    if (!this.podeLer(c, s) || s.length < 2) return this.manda(c, ['g', n, null, 2]);
    const v = this.ler(s);
    if (v === null && (s[0] === 'nicks' || s[0] === 'users') && s.length === 2 && this.env.FIREBASE_URL) {   // jogador que ainda não veio do servidor antigo
      try { if (s[0] === 'nicks') { const uid = await this.antigo('nicks/' + s[1]); if (typeof uid === 'string') { await this.copia(uid, s[1]); } } else await this.copia(s[1]); } catch (_) {}
      this.manda(c, ['g', n, this.ler(s), 0]); this.persiste(); this.escoa(); return;
    }
    this.manda(c, ['g', n, v, 0]);
  }
  chat(c, canal, tx) {
    if (!['ini', 'glo', 'rec'].includes(canal)) return; const t = Date.now();
    tx = String(tx || '').replace(/\s+/g, ' ').trim().slice(0, 80).replace(FEIO, (x) => '*'.repeat(x.length));
    if (!tx || t - (c.cT || 0) < 1500) return; c.cT = t;
    const at = this.ler(['chat', canal]) || {}, ks = Object.keys(at).sort(), u = this.ler(['users', c.uid]) || {};
    if (ks.length >= 40) this.grava(c, ['chat', canal, ks[0]], null);
    this.grava(c, ['chat', canal, t.toString(36) + rnd(3)], { u: c.uid, n: u.nick || c.nick, tx, t });
  }

  // ---- contas
  async deriva(pw, salt) { const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']); const b = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join(''); }
  async hashAntigo(pw, salt) { const e = new TextEncoder(), sha = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', e.encode(s)))].map((x) => x.toString(16).padStart(2, '0')).join(''); let h = await sha(salt + '|' + pw); for (let i = 0; i < 1500; i++) h = await sha(h + salt + pw); return h; }
  async antigo(p) { const r = await fetch(this.env.FIREBASE_URL + '/' + p.split('/').map(encodeURIComponent).join('/') + '.json', { signal: AbortSignal.timeout(6000) }); if (!r.ok) throw new Error('antigo ' + r.status); return r.json(); }
  async copia(uid, nick) {   // traz perfil, pontos e amigos do Firebase
    if (!okKey(uid) || this.doc('users', uid)) return;
    const [us, rk, fr] = await Promise.all(['users/', 'rank/', 'friends/'].map((p) => this.antigo(p + uid).catch(() => null)));
    if (!us || this.doc('users', uid)) return;
    const n = String(nick || us.nick || '').toLowerCase();
    this.escreve(['users', uid], limpa(us)); if (rk) this.escreve(['rank', uid], limpa(rk)); if (n && okKey(n) && !this.doc('nicks', n)) this.escreve(['nicks', n], uid);
    if (fr) this.escreve(['friends', uid], limpa({ ...fr, ...(this.doc('friends', uid) || {}) }));
    this.listas.set('rank', true);
  }
  async conta(tipo, nick, pw) {
    nick = String(nick || '').toLowerCase(); pw = String(pw || '');
    if (!/^[a-z0-9_]{3,14}$/.test(nick) || pw.length < 6 || pw.length > 200) return { erro: 'auth/invalid-credential' };
    const f = this.falhas.get(nick) || { n: 0, t: 0 }; if (Date.now() - f.t > 300000) f.n = 0;
    if (f.n >= 8) return { erro: 'auth/too-many-requests' };
    let a = this.sql.exec('SELECT * FROM contas WHERE nick=?', nick).toArray()[0], velha = null;
    if (!a && this.env.FIREBASE_URL) { try { velha = await this.antigo('auth/' + nick); } catch (e) { if (!/ 40[134]/.test(String(e))) return { erro: 'auth/network' }; } }
    if (tipo === 'criar') {
      if (a || (velha && velha.h)) return { erro: 'auth/email-already-in-use' };
      const uid = Date.now().toString(36) + rnd(6), salt = rnd(), h = await this.deriva(pw, salt);
      if (this.sql.exec('SELECT 1 FROM contas WHERE nick=?', nick).toArray().length) return { erro: 'auth/email-already-in-use' };
      this.sql.exec('INSERT INTO contas VALUES(?,?,?,?,2,?)', nick, uid, salt, h, Date.now()); a = { uid };
    } else {
      let ok = false;
      if (a) ok = (await this.deriva(pw, a.salt)) === a.h;
      else if (velha && velha.h && velha.uid) {
        ok = (await this.hashAntigo(pw, velha.salt)) === velha.h;
        if (ok) { const salt = rnd(), h = await this.deriva(pw, salt); this.sql.exec('INSERT OR REPLACE INTO contas VALUES(?,?,?,?,2,?)', nick, String(velha.uid), salt, h, Date.now()); a = { uid: String(velha.uid) }; await this.copia(a.uid, nick).catch(() => {}); this.persiste(); this.mandaListas(); this.escoa(); }
      }
      if (!ok) { f.n++; f.t = Date.now(); this.falhas.set(nick, f); return { erro: 'auth/invalid-credential' }; }
      this.falhas.delete(nick);
    }
    const tok = rnd(24); this.sql.exec('INSERT INTO sess VALUES(?,?,?,?)', tok, a.uid, nick, Date.now());
    return { uid: a.uid, k: nick, tok };
  }

  // ---- quedas
  async webSocketClose(ws, code) { this.fechou(ws, code === 1000 || code === 1001); }
  async webSocketError(ws) { this.fechou(ws, false); }
  fechou(ws, limpo) {
    const c = this.C.get((ws.deserializeAttachment() || {}).cid); if (!c || c.ws !== ws) return;
    c.ws = null; c.muda = true;
    if (limpo) this.some(c); else { c.fim = Date.now() + FORA_MS; this.despertar(); }
    this.persiste(); this.mandaListas(); this.escoa();
  }
  some(c) {
    // a mesma conta aberta em outra aba/aparelho: não apaga a presença dela
    if ([...this.C.values()].some((o) => o !== c && o.uid === c.uid && o.ws)) c.od.delete('presence/' + c.uid);
    this.cai(c); this.C.delete(c.cid); c.muda = false; this.sql.exec('DELETE FROM conn WHERE cid=?', c.cid);
  }
  async despertar() { const t = Math.min(...[...this.C.values()].filter((c) => !c.ws && c.fim).map((c) => c.fim)); if (Number.isFinite(t)) await this.ctx.storage.setAlarm(t + 200); }
  async alarm() { const t = Date.now(); for (const c of [...this.C.values()]) if (!c.ws && c.fim && c.fim <= t) this.some(c); this.persiste(); this.mandaListas(); this.escoa(); await this.despertar(); }
  faxina() {   // de hora em hora: salas, grupos e convites velhos
    const t = Date.now(); if (t - (this.fx || 0) < 3600000) return; this.fx = t;
    const velho = (top, ms, f = (v) => v.t) => { for (const [id, v] of Object.entries(this.todos(top))) if (!isObj(v) || t - (+f(v) || 0) > ms) this.escreve([top, id], null); };
    velho('rooms', 3 * 3600000); velho('queues', 600000); velho('parties', 24 * 3600000);
    velho('invites', 600000, (v) => Math.max(0, ...Object.values(v).map((i) => +(i && i.t) || 0)));
    this.sql.exec('DELETE FROM sess WHERE t<?', t - 400 * 86400000);
  }
}

// ============================================================================ PARTIDA
const FORA_P = 6000, GUARDA_MS = 15 * 60000;
export class Match extends Base {
  constructor(ctx, env) {
    super(ctx, env); this.T = null;
    ctx.blockConcurrencyWhile(async () => { this.T = (await ctx.storage.get('T')) || null; });
  }
  ler(s) { return le(this.T, s.slice(2)); }
  escreve(s, v) { this.T = poe(this.T, s.slice(2), v); }
  podeGravar(c, s) { return s[0] === 'matches' && s[1] === this.mid && s.every(okKey) && !(s[2] === 'p' && s[3] !== c.uid); }
  async fetch(req) {
    const u = new URL(req.url); this.mid = decodeURIComponent(u.pathname.split('/')[2] || '');
    if (req.headers.get('upgrade') !== 'websocket') return new Response('ws', { status: 426 });
    const q = JSON.parse(req.headers.get('x-br') || 'null'), cid = (u.searchParams.get('c') || rnd(8)).slice(0, 40);
    const [a, b] = Object.values(new WebSocketPair()); b.accept();
    let c = this.C.get(cid); if (c && c.uid !== q.uid) c = null;
    if (c) { clearTimeout(c.tm); if (c.ws) { const w = c.ws; c.ws = null; try { w.close(1000, 'outra'); } catch (_) {} } } else { c = { cid, uid: q.uid, od: new Map() }; this.C.set(cid, c); }
    c.ws = b; c.subs = new Map();
    b.addEventListener('message', (ev) => this.chegou(c, b, ev.data));
    const fim = (limpo) => { if (c.ws !== b) return; c.ws = null; if (limpo) this.some(c); else c.tm = setTimeout(() => this.some(c), FORA_P); };
    b.addEventListener('close', (ev) => { try { b.close(1000); } catch (_) {} fim(ev.code === 1000 || ev.code === 1001); }); b.addEventListener('error', () => fim(false));
    b.send(JSON.stringify([['oi', Date.now(), c.uid]]));
    if (this.alarme) { this.alarme = false; this.ctx.storage.deleteAlarm(); }
    return new Response(null, { status: 101, webSocket: a });
  }
  some(c) {
    if (c.ws) return; this.cai(c); this.C.delete(c.cid); this.escoa();
    if (![...this.C.values()].length) {   // ninguém mais: guarda por um tempo para dar para reconectar
      if (this.T) { const { hit, ev, ...r } = this.T; this.ctx.storage.put('T', r); } else this.ctx.storage.delete('T');
      this.alarme = true; this.ctx.storage.setAlarm(Date.now() + GUARDA_MS);
    }
  }
  async alarm() { if (this.C.size) return; this.T = null; await this.ctx.storage.deleteAll(); }
  chegou(c, ws, d) {
    if (c.ws !== ws) return;
    if (d === 'ping') { ws.send('pong'); return; }
    if (typeof d !== 'string' || d.length > MAX_MSG || this.limite(c)) { ws.close(1008, 'limite'); return; }
    let l; try { l = JSON.parse(d); } catch (_) { return; }
    for (const m of l.slice(0, 300)) { try { this.op(c, m); } catch (e) { console.warn('op', m && m[0], String(e)); } }
    this.escoa();
  }
  op(c, m) {
    const [o] = m;
    if (o === 'k') return this.manda(c, ['k', m[1], 0]);
    if (o === 'U') return void c.subs.delete(m[1]);
    if (o === 'L') { const s = seg(m[2]); if (s[1] !== this.mid || c.subs.size > 200) return; c.subs.set(m[1], { p: s.join('/'), s }); return this.manda(c, ['i', m[1], this.ler(s)]); }
    if (o === 'g') { const s = seg(m[2]); return this.manda(c, ['g', m[1], s[1] === this.mid ? this.ler(s) : null, 0]); }
    const s = seg(m[1]); if (o !== 'c' && !this.podeGravar(c, s)) return;
    if (o === 'c') return void c.od.delete(s.join('/'));
    if (o === 'o') return void (c.od.size < 12 && c.od.set(s.join('/'), m[2] === undefined ? null : m[2]));
    const eco = s[2] === 'p' || s[2] === 'b' ? c : null;   // posição não volta para quem mandou
    if (o === 'd') {   // só os campos que mudaram
      const at = this.ler(s), nv = isObj(at) ? at : {}, q = {}; for (const k of Object.keys(m[2] || {})) { if (!okKey(k)) continue; const v = limpa(m[2][k]); q[k] = v; if (v === null) delete nv[k]; else nv[k] = v; }
      this.escreve(s, nv); return this.avisa(s, q, 'd', eco);
    }
    if (o === 't') return this.avisa(s, limpa(m[2]), 't', c);   // tiro: passa adiante e não guarda
    if (o === 'u') { for (const k of Object.keys(m[2] || {})) { const q = [...s, ...seg(k)]; if (this.podeGravar(c, q)) this.grava(c, q, limpa(m[2][k]), eco); } return; }
    if (o === 'r' && s.length === 2 && [...this.C.values()].some((q) => q !== c && q.ws)) return;   // só apaga a partida se não tem mais ninguém
    if (o === 's' || o === 'r') this.grava(c, s, o === 'r' ? null : limpa(m[2]), eco);
  }
}

// ============================================================================ entrada
export default {
  async fetch(req, env) {
    const u = new URL(req.url), hub = () => env.HUB.get(env.HUB.idFromName('principal'), { locationHint: 'sam' });
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (u.pathname === '/hub') return hub().fetch(req);
    const m = /^\/m\/([^/]{1,96})$/.exec(u.pathname);
    if (m) {
      const q = await hub().verifica(u.searchParams.get('t')); if (!q) return new Response('sessao', { status: 401, headers: CORS });
      const r = new Request(req); r.headers.set('x-br', JSON.stringify({ uid: q.uid }));
      return env.MATCH.get(env.MATCH.idFromName(decodeURIComponent(m[1])), { locationHint: 'sam' }).fetch(r);
    }
    if (u.pathname === '/') return new Response('Servidor do Bunny Royale funcionando! Jogadores online: ' + (await hub().online()), { headers: { 'content-type': 'text/plain; charset=utf-8', ...CORS } });
    return new Response('nada aqui', { status: 404, headers: CORS });
  }
};
