// Trino — instrumentos: ligação USB (Web Serial) ao TrinoX com o firmware 0v96 e gestão dos timbres e
// digitações a partir do catálogo publicado pela Gaita Model Studio (catalogo.json + instrumentos/*.bin).
// Protocolo (ver GaitaFiles.h no firmware e gaitamodel/trinox_files.py na app):
//   5A 60 tipo índice 2B            -> A5 60 tipo índice total tónica ronco nome[20] B2   (lista)
//   5A 62 op len dados chk 2B       -> A5 62 op estado v[4] B2                           (ficheiros)
"use strict";

const CHUNK = 112;
const KIND = { timbre: 0, digitacao: 1 };
const ERRORS = {
  1: "trama inválida", 2: "tamanho errado ou grande demais", 3: "CRC errado (dados corrompidos)",
  4: "formato ou versão que o firmware não conhece", 5: "erro da flash (sem espaço?)",
  6: "não existe ou é de origem (não se apaga)", 7: "lista cheia",
};

class TrinoError extends Error {}

function findSeq(buf, head) {
  outer: for (let i = 0; i + head.length <= buf.length; i++) {
    for (let j = 0; j < head.length; j++) if (buf[i + j] !== head[j]) continue outer;
    return i;
  }
  return -1;
}

class TrinoLink {
  constructor(port) {
    this.port = port;
    this.buf = new Uint8Array(0);
    this.keep = true;
    this._wake = null;
  }

  static async connect() {
    const port = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x16c0 }] });
    try {
      await port.open({ baudRate: 115200 });
    } catch (e) {
      throw new TrinoError("Não foi possível abrir a porta: está a ser usada por outro programa " +
        "(Gaita Model Studio, monitor da PlatformIO)?");
    }
    const link = new TrinoLink(port);
    link.writer = port.writable.getWriter();
    link.loop = link._readLoop();
    return link;
  }

  async _readLoop() {
    while (this.keep && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this._push(value);
        }
      } catch (e) {
        this.error = e;
      } finally {
        this.reader.releaseLock();
      }
      if (this.error) break;
    }
  }

  _push(v) {
    const nb = new Uint8Array(this.buf.length + v.length);
    nb.set(this.buf);
    nb.set(v, this.buf.length);
    this.buf = nb.length > 65536 ? nb.slice(-4096) : nb;
    if (this._wake) this._wake();
  }

  async close() {
    this.keep = false;
    try { await this.reader?.cancel(); } catch (e) { /* já fechado */ }
    try { this.writer.releaseLock(); } catch (e) { /* idem */ }
    try { await this.port.close(); } catch (e) { /* idem */ }
  }

  async _waitFor(head, n, ms) {
    const end = performance.now() + ms;
    for (;;) {
      const i = findSeq(this.buf, head);
      if (i >= 0 && this.buf.length >= i + n) {
        const r = this.buf.slice(i, i + n);
        this.buf = this.buf.slice(i + n);
        return r;
      }
      if (i < 0 && this.buf.length > head.length) this.buf = this.buf.slice(this.buf.length - head.length + 1);
      const left = end - performance.now();
      if (left <= 0 || this.error)
        throw new TrinoError("O Trino não respondeu. Tem o firmware 0v96 (ou mais recente) gravado?");
      await new Promise((res) => { this._wake = res; setTimeout(res, Math.min(left, 50)); });
      this._wake = null;
    }
  }

  async _send(bytes) {
    this.buf = new Uint8Array(0); // o que sobrou (texto do relatório, respostas antigas) não interessa
    await this.writer.write(bytes);
  }

  async cmd(op, data = [], timeout = 3000) {
    data = Uint8Array.from(data);
    if (data.length > 120) throw new Error("dados > 120 bytes");
    let chk = op ^ data.length;
    for (const x of data) chk ^= x;
    const frame = new Uint8Array(data.length + 6);
    frame.set([0x5a, 0x62, op, data.length]);
    frame.set(data, 4);
    frame.set([chk, 0x2b], data.length + 4);
    // sem resposta: repete (menos "fim" e "apagar", que não se podem fazer duas vezes)
    const tries = op === 0x12 || op === 0x20 ? 1 : 3;
    for (let t = 0; ; t++) {
      await this._send(frame);
      try {
        const r = await this._waitFor([0xa5, 0x62, op], 9, timeout);
        if (r[8] !== 0xb2) throw new TrinoError("resposta inválida do Trino");
        return { status: r[3], value: (r[4] | (r[5] << 8) | (r[6] << 16) | (r[7] << 24)) >>> 0 };
      } catch (e) {
        if (t >= tries - 1) throw e;
      }
    }
  }

  async ok(op, data, timeout) {
    const { status, value } = await this.cmd(op, data, timeout);
    if (status) throw new TrinoError(ERRORS[status] || `erro ${status}`);
    return value;
  }

  async info() {
    const v = await this.ok(0x01);
    return { origemTimbres: v & 0xff, origemDigitacoes: (v >> 8) & 0xff, timbres: (v >> 16) & 0xff, digitacoes: v >>> 24 };
  }

  async space() {
    const v = await this.ok(0x02);
    return { livre: v & 0xffff, total: v >>> 16 };
  }

  async listItem(kind, idx) {
    await this._send(Uint8Array.from([0x5a, 0x60, kind, idx, 0x2b]));
    const r = await this._waitFor([0xa5, 0x60, kind, idx], 28, 3000);
    let name = "";
    for (let i = 7; i < 27 && r[i]; i++) name += String.fromCharCode(r[i]);
    const it = await this.cmd(0x03, [kind, idx]);
    const crc = await this.cmd(0x04, [kind, idx]);
    return {
      idx, name, kind, tonic: r[5], drone: r[6],
      origem: !it.status && !!(it.value & 1), ficheiro: !it.status && !!(it.value & 2),
      bytes: it.status ? 0 : it.value >>> 8, crc: crc.status ? 0 : crc.value,
    };
  }

  async list(kind, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await this.listItem(kind, i));
    return out;
  }

  async upload(data, progress) {
    const le = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
    await this.ok(0x10, le(data.length));
    for (let off = 0; off < data.length; off += CHUNK) {
      const part = data.subarray(off, off + CHUNK);
      const d = new Uint8Array(4 + part.length);
      d.set(le(off));
      d.set(part, 4);
      await this.ok(0x11, d);
      if (progress) progress(Math.min(data.length, off + CHUNK) / data.length);
    }
    const v = await this.ok(0x12, [], 10000); // a escrita na flash demora
    return { kind: (v >> 8) & 0xff, idx: v & 0xff };
  }

  async remove(kind, idx) {
    await this.ok(0x20, [kind, idx], 10000);
  }
}

// ------------------------------------------------------------------ interface
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const NOTES = ["Dó", "Dó#", "Ré", "Mib", "Mi", "Fá", "Fá#", "Sol", "Sol#", "Lá", "Sib", "Si"];
const noteName = (m) => (m ? NOTES[m % 12] : ""); // sem oitava (a app e o Trino Studio usam convenções diferentes)

const state = { link: null, cat: null, trino: [[], []], info: null, busy: false };

function log(msg, kind = "") {
  const el = $("#log");
  el.textContent = msg;
  el.className = "log " + kind;
}

function progress(f) {
  const p = $("#progress");
  if (f === null) { p.hidden = true; return; }
  p.hidden = false;
  p.value = f;
}

function setBusy(b) {
  state.busy = b;
  document.querySelectorAll("button[data-act]").forEach((x) => {
    x.disabled = b || (x.dataset.need === "link" && !state.link) || (x.dataset.need === "serial" && !("serial" in navigator));
  });
}

function statusOf(e, kind) {
  if (!state.link) return { key: "off", text: "—" };
  const t = state.trino[kind].find((x) => x.name === e.nome);
  if (!t) return { key: "missing", text: "Não instalado" };
  if (!t.ficheiro) return { key: "builtin", text: "De origem (no firmware)", item: t };
  if (t.crc === parseInt(e.crc, 16)) return { key: "ok", text: "Atualizado", item: t };
  return { key: "new", text: "Versão nova", item: t };
}

function renderCatalog() {
  const tb = $("#cat tbody");
  if (!state.cat) { tb.innerHTML = `<tr><td colspan="5" class="muted">Sem catálogo.</td></tr>`; return; }
  const rows = [];
  for (const [kind, list] of [[KIND.timbre, state.cat.timbres], [KIND.digitacao, state.cat.digitacoes]]) {
    list.forEach((e, i) => {
      const st = statusOf(e, kind);
      const act = st.key === "ok" ? "Reinstalar" : st.key === "new" ? "Atualizar" : "Instalar";
      const extra = kind === KIND.timbre && e.tonica ? `tónica ${noteName(e.tonica)}, ronco ${noteName(e.ronco)}` : "";
      rows.push(`<tr>
        <td><b>${esc(e.nome)}</b><div class="muted small">${esc(e.descricao || "")}${extra ? " · " + extra : ""}</div></td>
        <td>${kind === KIND.timbre ? "Timbre" : "Digitação"}</td>
        <td class="num">${(e.bytes / 1024).toFixed(1)} KB</td>
        <td><span class="pill ${st.key}">${st.text}</span></td>
        <td><button data-act="install" data-need="link" data-kind="${kind}" data-i="${i}">${act}</button></td></tr>`);
    });
  }
  tb.innerHTML = rows.join("");
  setBusy(state.busy);
}

function renderTrino() {
  for (const kind of [0, 1]) {
    const tb = $(kind ? "#dig tbody" : "#tim tbody");
    const list = state.trino[kind];
    if (!state.link) { tb.innerHTML = `<tr><td colspan="4" class="muted">Liga o Trino.</td></tr>`; continue; }
    tb.innerHTML = list.map((t) => {
      const orig = t.origem && t.ficheiro ? "substitui a de origem" : t.origem ? "de origem" : "instalado";
      const del = t.ficheiro ? `<button class="danger" data-act="remove" data-need="link" data-kind="${kind}" data-idx="${t.idx}">Apagar</button>` : "";
      return `<tr><td class="num">${t.idx}</td><td>${esc(t.name)}<div class="muted small">${orig}${t.ficheiro ? ` · ${(t.bytes / 1024).toFixed(1)} KB` : ""}</div></td><td>${del}</td></tr>`;
    }).join("") || `<tr><td colspan="3" class="muted">Vazio.</td></tr>`;
  }
  const i = state.info;
  $("#trinoInfo").textContent = state.link && i
    ? `${i.timbres} timbres, ${i.digitacoes} digitações · flash livre ${i.livre} de ${i.total} KB` : "";
  const n = state.cat ? [...state.cat.timbres.map((e) => statusOf(e, 0)), ...state.cat.digitacoes.map((e) => statusOf(e, 1))]
    .filter((s) => s.key !== "ok").length : 0;
  $("#updateAll").textContent = !state.link ? "Instalar / atualizar tudo" : n ? `Instalar / atualizar tudo (${n})` : "Tudo atualizado";
  setBusy(state.busy);
}

async function refreshTrino() {
  const L = state.link;
  const info = await L.info();
  const sp = await L.space();
  state.info = { ...info, ...sp };
  state.trino[0] = await L.list(0, info.timbres);
  state.trino[1] = await L.list(1, info.digitacoes);
  renderTrino();
  renderCatalog();
}

async function loadCatalog() {
  try {
    const r = await fetch("catalogo.json", { cache: "no-cache" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    state.cat = await r.json();
    if (state.cat.formato !== 1) log(`Catálogo no formato ${state.cat.formato}: esta página só conhece o formato 1.`, "warn");
    $("#catInfo").textContent = `Publicado em ${state.cat.gerado} · firmware mínimo ${state.cat.firmware_minimo}`;
  } catch (e) {
    state.cat = null;
    log(`Não foi possível ler o catálogo (${e.message}).`, "err");
  }
  renderCatalog();
}

async function fetchBin(e) {
  const r = await fetch(e.ficheiro, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${e.ficheiro}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function install(entries) {
  setBusy(true);
  const done = [];
  try {
    for (let j = 0; j < entries.length; j++) {
      const [kind, e] = entries[j];
      const what = `${kind ? "digitação" : "timbre"} ${e.nome}`;
      log(`A descarregar ${what}…`);
      const data = await fetchBin(e);
      const r = await state.link.upload(data, (f) => {
        progress((j + f) / entries.length);
        log(`A enviar ${what} (${j + 1}/${entries.length}): ${Math.round(f * 100)}%`);
      });
      done.push(`${e.nome} → nº ${r.idx}`);
    }
    await refreshTrino();
    log(`Instalado: ${done.join("; ")}.`, "good");
  } catch (err) {
    log(`${done.length ? "Instalado: " + done.join("; ") + ". " : ""}Erro: ${err.message}`, "err");
    try { await refreshTrino(); } catch (e2) { /* ligação perdida */ }
  } finally {
    progress(null);
    setBusy(false);
  }
}

async function onConnect() {
  if (state.link) {
    await state.link.close();
    state.link = null;
    onConnectReset();
    return;
  }
  setBusy(true);
  try {
    state.link = await TrinoLink.connect();
    log("A ler o Trino…");
    await refreshTrino();
    $("#connect").textContent = "Desligar";
    $("#conn").className = "pill ok";
    $("#conn").textContent = "Ligado";
    log("Trino lido.", "good");
  } catch (e) {
    if (state.link) await state.link.close();
    state.link = null;
    if (e.name !== "NotFoundError") log(`Erro: ${e.message}`, "err"); // NotFoundError = nenhuma porta escolhida
  } finally {
    setBusy(false);
  }
}

document.addEventListener("click", async (ev) => {
  const b = ev.target.closest("button[data-act]");
  if (!b || b.disabled) return;
  const act = b.dataset.act;
  if (act === "connect") return onConnect();
  if (act === "reload") return loadCatalog();
  if (act === "install") {
    const kind = +b.dataset.kind;
    const e = (kind ? state.cat.digitacoes : state.cat.timbres)[+b.dataset.i];
    return install([[kind, e]]);
  }
  if (act === "all") {
    const list = [
      ...state.cat.timbres.filter((e) => statusOf(e, 0).key !== "ok").map((e) => [0, e]),
      ...state.cat.digitacoes.filter((e) => statusOf(e, 1).key !== "ok").map((e) => [1, e]),
    ];
    if (!list.length) return log("Está tudo atualizado.", "good");
    return install(list);
  }
  if (act === "remove") {
    const kind = +b.dataset.kind, idx = +b.dataset.idx;
    const t = state.trino[kind][idx];
    const what = kind ? "a digitação" : "o timbre";
    const msg = t.origem
      ? `Apagar ${what} ${t.name} instalado? Volta ${what} de origem do firmware.`
      : `Apagar ${what} nº ${idx} ${t.name}?\n\nOs seguintes passam um número para trás; as memórias do Trino são ` +
        `acertadas (as que o usavam passam ao nº 0) e a configuração fica gravada no Trino.`;
    if (!confirm(msg)) return;
    setBusy(true);
    try {
      await state.link.remove(kind, idx);
      await refreshTrino();
      log(`Apagado: ${t.name}.`, "good");
    } catch (e) {
      log(`Erro: ${e.message}`, "err");
    } finally {
      setBusy(false);
    }
  }
});

window.addEventListener("DOMContentLoaded", () => {
  if (!("serial" in navigator)) {
    $("#nosupport").hidden = false;
    $("#connect").disabled = true;
  }
  if (navigator.serial) {
    navigator.serial.addEventListener?.("disconnect", () => {
      if (state.link) { state.link.close(); state.link = null; log("O Trino foi desligado.", "warn"); onConnectReset(); }
    });
  }
  loadCatalog();
  renderTrino();
});

function onConnectReset() {
  $("#connect").textContent = "Ligar ao Trino";
  $("#conn").className = "pill off";
  $("#conn").textContent = "Desligado";
  state.trino = [[], []];
  renderTrino();
  renderCatalog();
}
