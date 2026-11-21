// Trino simulado (index.html?simular): substitui a porta USB por um Trino falso com as mesmas regras do
// firmware 0v96 (GaitaFiles.cpp), para experimentar a página sem o Trino. Começa com a Galega de origem
// e uma Asturiana antiga instalada (aparece "Versão nova").
"use strict";
(() => {
  if (!/[?&]simular\b/.test(location.search)) return;

  function crc32(p) {
    let c = ~0;
    for (const b of p) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return ~c >>> 0;
  }
  const u32 = (p, o) => (p[o] | (p[o + 1] << 8) | (p[o + 2] << 16) | (p[o + 3] << 24)) >>> 0;

  const builtin = [[{ name: "Galega", tonic: 72, drone: 48 }], [{ name: "Galega", tonic: 0, drone: 0 }]];
  const files = [[{ name: "Asturiana", size: 6900, crc: 0x12345678, tonic: 72, drone: 48 }], []];
  const mems = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let up = null, upSize = 0;

  function view(k) {
    const v = builtin[k].map((b) => ({ ...b, file: null }));
    files[k].forEach((f) => {
      const i = builtin[k].findIndex((b) => b.name === f.name);
      if (i >= 0) v[i] = { ...f, file: f, origem: true };
    });
    files[k].forEach((f) => { if (!builtin[k].some((b) => b.name === f.name)) v.push({ ...f, file: f }); });
    return v.map((x, i) => ({ ...x, origem: i < builtin[k].length }));
  }

  function handle(b, out) {
    const reply = (op, st, v = 0) => out([0xa5, 0x62, op, st, v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255, 0xb2]);
    if (b[1] === 0x60) {
      const v = view(b[2]);
      const it = v[b[3]];
      const name = it ? it.name : "";
      const r = [0xa5, 0x60, b[2], b[3], v.length, it ? it.tonic : 0, it ? it.drone : 0];
      for (let i = 0; i < 20; i++) r.push(i < name.length ? name.charCodeAt(i) : 0);
      r.push(0xb2);
      return out(r);
    }
    const op = b[2], len = b[3], d = b.subarray(4, 4 + len);
    let chk = 0;
    for (let i = 2; i < 4 + len; i++) chk ^= b[i];
    if (chk !== b[4 + len] || b[5 + len] !== 0x2b) return reply(op, 1);
    if (op === 0x01) return reply(op, 0, 1 | (1 << 8) | (view(0).length << 16) | (view(1).length << 24));
    if (op === 0x02) {
      const used = files[0].concat(files[1]).reduce((a, f) => a + Math.ceil(f.size / 4096) * 4 + 4, 8);
      return reply(op, 0, (1024 - used) | (1024 << 16));
    }
    if (op === 0x03 || op === 0x04) {
      const it = view(d[0])[d[1]];
      if (!it) return reply(op, 6);
      if (op === 0x04) return reply(op, 0, it.file ? it.file.crc : 0);
      return reply(op, 0, (it.origem ? 1 : 0) | (it.file ? 2 : 0) | (it.file ? it.file.size << 8 : 0));
    }
    if (op === 0x10) {
      upSize = u32(d, 0);
      up = new Uint8Array(upSize);
      return reply(op, upSize > 16384 ? 2 : 0, 16384);
    }
    if (op === 0x11) {
      up.set(d.subarray(4), u32(d, 0));
      return reply(op, 0, u32(d, 0) + len - 4);
    }
    if (op === 0x12) {
      if (up[0] !== 0x47 || up[1] !== 0x4d || up[3] !== 1) return reply(op, 4);
      if (crc32(up.subarray(12)) !== u32(up, 8)) return reply(op, 3);
      const k = up[2] === 0x49 ? 0 : 1;
      let name = "";
      for (let i = 12; i < 32 && up[i]; i++) name += String.fromCharCode(up[i]);
      const f = { name, size: upSize, crc: u32(up, 8), tonic: up[32], drone: up[33] };
      const i = files[k].findIndex((x) => x.name === name);
      if (i >= 0) files[k][i] = f; else files[k].push(f);
      return reply(op, 0, view(k).findIndex((x) => x.name === name) | (k << 8));
    }
    if (op === 0x20) {
      const k = d[0], idx = d[1], it = view(k)[idx];
      if (!it || !it.file) return reply(op, 6);
      files[k].splice(files[k].indexOf(it.file), 1);
      if (!it.origem && k === 0) for (let m = 0; m < 10; m++) mems[m] = mems[m] === idx ? 0 : mems[m] > idx ? mems[m] - 1 : mems[m];
      return reply(op, 0);
    }
    return reply(op, 1);
  }

  function fakePort() {
    let ctrl;
    const readable = new ReadableStream({ start(c) { ctrl = c; } });
    const out = (bytes) => setTimeout(() => ctrl.enqueue(Uint8Array.from(bytes)), 3);
    const txt = new TextEncoder().encode("Gaita CPU: motor 11.8% (max 14.0%)\r\n");
    const timer = setInterval(() => ctrl.enqueue(txt), 2000); // o relatório do firmware passa pela mesma porta
    const writable = new WritableStream({ write(chunk) { handle(Uint8Array.from(chunk), out); } });
    return {
      readable, writable,
      async open() {},
      async close() { clearInterval(timer); },
    };
  }

  const fake = { requestPort: async () => fakePort(), addEventListener() {} };
  Object.defineProperty(navigator, "serial", { value: fake, configurable: true });
  window.addEventListener("DOMContentLoaded", () => {
    document.querySelector("h1").textContent += " (simulação)";
    window.trinoSimulado = { files, mems };
  });
})();
